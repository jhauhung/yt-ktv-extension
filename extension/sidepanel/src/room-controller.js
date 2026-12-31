import {
  AI_MODEL_IDS,
  DEFAULT_SETTINGS,
  MSG,
  REMOVAL_ENGINES,
  TARGETS,
  sanitizeSettings,
} from '../../shared/constants.js';
import { cleanYouTubeTitle, parseYouTubeVideoId } from '../../shared/youtube.js';
import {
  buildRoomInviteUrl,
  canControlRoom,
  computeExpectedPositionSec,
  computeSyncDecision,
  generateRoomId,
  isValidRoomId,
  normalizeRoomId,
  sanitizeDisplayName,
  sanitizeReaction,
  sanitizeRoomName,
} from '../../shared/room-protocol.js';
import {
  OperationType,
  collection,
  deleteDoc,
  doc,
  getCurrentUser,
  getDbInstance,
  getDoc,
  getWebAppUrl,
  handleFirestoreError,
  initFirebase,
  isFirebaseConfigured,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  signInWithGoogleExtension,
  signOutUser,
  subscribeAuthState,
  updateDoc,
  where,
} from './firebase-client.js';

const HEARTBEAT_INTERVAL_MS = 45_000;
const DRIFT_SYNC_INTERVAL_MS = 4_000;
const ECHO_SUPPRESS_WINDOW_MS = 1_200;
const PLAYBACK_EVENT_THROTTLE_MS = 350;
const MAX_ROOM_MEMBERS = 20;
const MAX_SIGNAL_PAYLOAD_LEN = 24_000;

const DEFAULT_MIC_SETTINGS = Object.freeze({
  micGain: 1.0,
  reverbMix: 0.25,
  monitorSelf: false,
  micMuted: false,
});

const DEFAULT_RTC_STATUS = Object.freeze({
  role: 'idle',
  state: 'idle',
  peerCount: 0,
  micActive: false,
  micLevel: 0,
  error: '',
});

const HF_PERMISSION_ORIGINS = Object.freeze([
  'https://huggingface.co/*',
  'https://*.hf.co/*',
]);

const DEFAULT_LOCAL_AUDIO_SETTINGS = Object.freeze({
  removalEngine: DEFAULT_SETTINGS.removalEngine,
  aiModelId: DEFAULT_SETTINGS.aiModelId,
  aiVocalMix: DEFAULT_SETTINGS.aiVocalMix,
});

const DEFAULT_AI_STATUS = Object.freeze({
  webgpuAvailable: false,
  backend: 'none',
  state: 'idle',
  activeModelId: DEFAULT_SETTINGS.aiModelId,
  downloadProgress: null,
  cachedModels: [],
  rtf: null,
  latencySec: null,
  fallbackReason: null,
  error: null,
});

const SIGNAL_KIND_ORDER = Object.freeze({
  'join-request': 0,
  offer: 1,
  answer: 2,
  ice: 3,
});

function hasChromeRuntime() {
  return (
    typeof chrome !== 'undefined' &&
    Boolean(chrome.runtime) &&
    typeof chrome.runtime.sendMessage === 'function'
  );
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function buildSingerSessionId(roomId, singerUid) {
  const safeRoom = normalizeRoomId(roomId || '') || 'ROOM';
  const safeUid = typeof singerUid === 'string' ? singerUid.trim() : '';
  return `${safeRoom}-${safeUid}`.slice(0, 64);
}

function serializeSignalPayload(payload) {
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    return (trimmed || '{}').slice(0, MAX_SIGNAL_PAYLOAD_LEN);
  }
  try {
    const encoded = JSON.stringify(payload ?? {});
    return (encoded || '{}').slice(0, MAX_SIGNAL_PAYLOAD_LEN);
  } catch {
    return '{}';
  }
}

function deserializeSignalPayload(rawPayload) {
  if (typeof rawPayload !== 'string') {
    return rawPayload ?? {};
  }
  const trimmed = rawPayload.trim();
  if (!trimmed) {
    return {};
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
}

function extractVideoIdInput(rawInput) {
  if (typeof rawInput !== 'string') {
    return null;
  }
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return null;
  }
  if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) {
    return trimmed;
  }
  return parseYouTubeVideoId(trimmed);
}

// Strictly serialize ONLY the 7 Firestore-schema-allowed ktvSettings keys
// (firestore.rules enforces hasOnly on rooms/{roomId}.ktvSettings).
// AI fields (removalEngine, aiModelId, aiVocalMix) are kept strictly local.
function serializeKtvSettings(settings, base = DEFAULT_SETTINGS) {
  const clean = sanitizeSettings(settings, base);
  return {
    vocalRemovalEnabled: Boolean(clean.vocalRemovalEnabled),
    vocalStrength: Number(clean.vocalStrength),
    bassPreserve: Number(clean.bassPreserve),
    bassCutoffHz: Number(clean.bassCutoffHz),
    pitchSemitones: Number(clean.pitchSemitones),
    formantCompensation: Boolean(clean.formantCompensation),
    outputGain: Number(clean.outputGain),
  };
}

function extractLocalAudioSettings(raw, base = DEFAULT_LOCAL_AUDIO_SETTINGS) {
  const clean = sanitizeSettings(raw, { ...DEFAULT_SETTINGS, ...base });
  return {
    removalEngine: clean.removalEngine,
    aiModelId: clean.aiModelId,
    aiVocalMix: clean.aiVocalMix,
  };
}

function normalizeAiStatus(raw, prev = DEFAULT_AI_STATUS) {
  const source =
    raw && typeof raw.status === 'object' && raw.status !== null
      ? raw.status
      : raw && typeof raw === 'object'
        ? raw
        : {};
  const has = (key) => Object.prototype.hasOwnProperty.call(source, key);

  let downloadProgress = prev.downloadProgress ? { ...prev.downloadProgress } : null;
  if (has('downloadProgress')) {
    const dp = source.downloadProgress;
    if (dp && typeof dp === 'object') {
      downloadProgress = {
        modelId:
          typeof dp.modelId === 'string' && dp.modelId
            ? dp.modelId
            : typeof source.activeModelId === 'string'
              ? source.activeModelId
              : prev.activeModelId,
        loaded:
          typeof dp.loaded === 'number' && Number.isFinite(dp.loaded) ? dp.loaded : 0,
        total: typeof dp.total === 'number' && Number.isFinite(dp.total) ? dp.total : 0,
        percent:
          typeof dp.percent === 'number' && Number.isFinite(dp.percent)
            ? clamp(Math.round(dp.percent), 0, 100)
            : null,
      };
    } else {
      downloadProgress = null;
    }
  }

  return {
    webgpuAvailable:
      typeof source.webgpuAvailable === 'boolean'
        ? source.webgpuAvailable
        : prev.webgpuAvailable,
    backend: typeof source.backend === 'string' ? source.backend : prev.backend,
    state: typeof source.state === 'string' ? source.state : prev.state,
    activeModelId:
      typeof source.activeModelId === 'string' && source.activeModelId
        ? source.activeModelId
        : prev.activeModelId,
    downloadProgress,
    cachedModels: Array.isArray(source.cachedModels)
      ? source.cachedModels.map((item) =>
          item && typeof item === 'object' ? { ...item } : item,
        )
      : Array.isArray(prev.cachedModels)
        ? [...prev.cachedModels]
        : [],
    rtf: has('rtf')
      ? typeof source.rtf === 'number' && Number.isFinite(source.rtf)
        ? source.rtf
        : null
      : prev.rtf,
    latencySec: has('latencySec')
      ? typeof source.latencySec === 'number' && Number.isFinite(source.latencySec)
        ? source.latencySec
        : null
      : prev.latencySec,
    fallbackReason: has('fallbackReason')
      ? typeof source.fallbackReason === 'string' && source.fallbackReason
        ? source.fallbackReason
        : null
      : prev.fallbackReason,
    error: has('error')
      ? typeof source.error === 'string' && source.error
        ? source.error
        : null
      : prev.error,
  };
}

function ktvSettingsEqual(a, b) {
  if (!a || !b) return false;
  return (
    Boolean(a.vocalRemovalEnabled) === Boolean(b.vocalRemovalEnabled) &&
    Math.abs((a.vocalStrength ?? 0) - (b.vocalStrength ?? 0)) < 1e-4 &&
    Math.abs((a.bassPreserve ?? 0) - (b.bassPreserve ?? 0)) < 1e-4 &&
    Math.abs((a.bassCutoffHz ?? 0) - (b.bassCutoffHz ?? 0)) < 1e-4 &&
    Math.abs((a.pitchSemitones ?? 0) - (b.pitchSemitones ?? 0)) < 1e-4 &&
    Boolean(a.formantCompensation) === Boolean(b.formantCompensation) &&
    Math.abs((a.outputGain ?? 1) - (b.outputGain ?? 1)) < 1e-4
  );
}

function toTimestampMs(value) {
  if (!value) return 0;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (typeof value.seconds === 'number') {
    return value.seconds * 1000 + Math.floor((value.nanoseconds || 0) / 1e6);
  }
  return 0;
}

export class RoomController {
  constructor(onStateChange) {
    this._onStateChange =
      typeof onStateChange === 'function' ? onStateChange : () => {};

    this._state = {
      configured: isFirebaseConfigured(),
      webAppUrl: getWebAppUrl(),
      authReady: false,
      user: null,
      roomId: null,
      room: null,
      members: [],
      queue: [],
      reactions: [],
      activeTab: null,
      rtcStatus: { ...DEFAULT_RTC_STATUS },
      micSettings: { ...DEFAULT_MIC_SETTINGS },
      localAudioSettings: { ...DEFAULT_LOCAL_AUDIO_SETTINGS },
      aiStatus: { ...DEFAULT_AI_STATUS, cachedModels: [] },
      remoteVolume: 0.9,
      syncStatus: 'idle',
      pendingMicPermission: false,
      busy: false,
      error: '',
      notice: '',
    };

    this._unsubAuth = null;
    this._roomUnsubs = [];
    this._heartbeatTimer = null;
    this._driftTimer = null;
    this._noticeTimer = null;

    this._processedSignalIds = new Set();
    this._activeBroadcastKey = '';
    this._activeListenerKey = '';
    this._didMuteLocalYouTube = false;
    this._lastNavigatedVideoId = '';
    this._lastAppliedPlaybackKey = '';
    this._lastAppliedKtvSettings = null;
    this._suppressPlayerReportUntil = 0;
    this._lastPlayerReportMs = 0;
    this._reconcileInFlight = false;
    this._hasLocalAudioSelection = false;
    this._aiDownloadInFlight = false;

    this._handleRuntimeMessage = this._handleRuntimeMessage.bind(this);
    this._handleTabChange = this._handleTabChange.bind(this);
  }

  getState() {
    return {
      ...this._state,
      micSettings: { ...this._state.micSettings },
      rtcStatus: { ...this._state.rtcStatus },
      localAudioSettings: { ...this._state.localAudioSettings },
      aiStatus: {
        ...this._state.aiStatus,
        cachedModels: Array.isArray(this._state.aiStatus.cachedModels)
          ? [...this._state.aiStatus.cachedModels]
          : [],
        downloadProgress: this._state.aiStatus.downloadProgress
          ? { ...this._state.aiStatus.downloadProgress }
          : null,
      },
    };
  }

  _emit() {
    this._onStateChange(this.getState());
  }

  _setState(patch) {
    this._state = { ...this._state, ...patch };
    this._emit();
  }

  setError(message) {
    this._setState({ error: typeof message === 'string' ? message : '' });
  }

  clearError() {
    if (this._state.error) {
      this._setState({ error: '' });
    }
  }

  showNotice(message, durationMs = 2800) {
    clearTimeout(this._noticeTimer);
    this._setState({ notice: message || '' });
    if (message && durationMs > 0) {
      this._noticeTimer = setTimeout(() => {
        this._setState({ notice: '' });
      }, durationMs);
    }
  }

  async init() {
    const configured = isFirebaseConfigured();
    if (configured) {
      initFirebase();
    }

    if (hasChromeRuntime() && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener(this._handleRuntimeMessage);
    }

    if (typeof chrome !== 'undefined' && chrome.tabs) {
      if (chrome.tabs.onActivated) {
        chrome.tabs.onActivated.addListener(this._handleTabChange);
      }
      if (chrome.tabs.onUpdated) {
        chrome.tabs.onUpdated.addListener(this._handleTabChange);
      }
    }

    await this.refreshActiveTab();
    await this._refreshRtcStatus();
    await this.refreshAiStatus();

    this._unsubAuth = subscribeAuthState((firebaseUser) => {
      const prevUid = this._state.user?.uid ?? null;
      const nextUser = firebaseUser
        ? {
            uid: firebaseUser.uid,
            displayName: sanitizeDisplayName(
              firebaseUser.displayName || firebaseUser.email?.split('@')[0] || '歌友',
            ),
            photoURL:
              typeof firebaseUser.photoURL === 'string'
                ? firebaseUser.photoURL.slice(0, 512)
                : '',
            email: firebaseUser.email || '',
          }
        : null;

      if (!nextUser && this._state.roomId) {
        void this._teardownRoomSession({ writeFirestore: false });
      } else if (nextUser && prevUid && nextUser.uid !== prevUid && this._state.roomId) {
        void this._teardownRoomSession({ writeFirestore: false });
      }

      this._setState({
        configured: isFirebaseConfigured(),
        webAppUrl: getWebAppUrl(),
        authReady: true,
        user: nextUser,
      });
    });
  }

  destroy() {
    clearTimeout(this._noticeTimer);
    this._detachRoomListeners();
    if (this._unsubAuth) {
      this._unsubAuth();
      this._unsubAuth = null;
    }
    if (hasChromeRuntime() && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.removeListener(this._handleRuntimeMessage);
    }
    if (typeof chrome !== 'undefined' && chrome.tabs) {
      if (chrome.tabs.onActivated) {
        chrome.tabs.onActivated.removeListener(this._handleTabChange);
      }
      if (chrome.tabs.onUpdated) {
        chrome.tabs.onUpdated.removeListener(this._handleTabChange);
      }
    }
  }

  async _sendToBackground(type, payload = {}) {
    if (!hasChromeRuntime()) {
      return { ok: false, error: 'Chrome 擴充功能環境不可用。' };
    }
    try {
      const response = await chrome.runtime.sendMessage({
        target: TARGETS.BACKGROUND,
        type,
        ...payload,
      });
      return response || { ok: false };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  _handleTabChange() {
    void this.refreshActiveTab();
  }

  _buildLocalEngineSettings(roomKtvSettings, localOverride = null) {
    const baseRoom = serializeKtvSettings(
      roomKtvSettings || this._state.room?.ktvSettings || DEFAULT_SETTINGS,
    );
    const local = localOverride
      ? extractLocalAudioSettings(localOverride, this._state.localAudioSettings)
      : this._state.localAudioSettings;
    return sanitizeSettings({
      ...baseRoom,
      removalEngine: local.removalEngine,
      aiModelId: local.aiModelId,
      aiVocalMix: local.aiVocalMix,
    });
  }

  _syncLocalAudioSettingsFromPayload(payload) {
    if (!payload || typeof payload !== 'object' || !payload.settings) {
      return null;
    }
    const isAuthoritative =
      Boolean(payload.active) ||
      payload.captureState === 'starting' ||
      Boolean(payload.hasSavedMemory);
    if (!isAuthoritative && this._hasLocalAudioSelection) {
      return null;
    }
    return extractLocalAudioSettings(payload.settings, this._state.localAudioSettings);
  }

  isModelCached(modelId) {
    const list = this._state.aiStatus?.cachedModels;
    if (!Array.isArray(list) || !modelId) {
      return false;
    }
    return list.some((entry) =>
      typeof entry === 'string' ? entry === modelId : entry?.id === modelId,
    );
  }

  async _requestModelDownloadPermission() {
    if (
      typeof chrome === 'undefined' ||
      !chrome.permissions ||
      typeof chrome.permissions.request !== 'function'
    ) {
      return true;
    }
    try {
      return Boolean(
        await chrome.permissions.request({
          origins: [...HF_PERMISSION_ORIGINS],
        }),
      );
    } catch {
      return false;
    }
  }

  async refreshAiStatus() {
    const res = await this._sendToBackground(MSG.AI_GET_STATUS);
    if (res && res.ok) {
      this._onAiStatusChanged(res);
    }
    return this._state.aiStatus;
  }

  _onAiStatusChanged(message) {
    const prevState = this._state.aiStatus?.state;
    const nextAiStatus = normalizeAiStatus(message, this._state.aiStatus);
    this._setState({ aiStatus: nextAiStatus });
    if (prevState !== 'fallback' && nextAiStatus.state === 'fallback') {
      this.showNotice(
        nextAiStatus.fallbackReason || '算力不足，已自動切回極速 DSP 模式。',
        6000,
      );
    }
  }

  async refreshActiveTab() {
    const prevActive = Boolean(this._state.activeTab?.active);
    const res = await this._sendToBackground(MSG.GET_ACTIVE_TAB_INFO, {
      preferYouTube: Boolean(this._state.roomId),
    });
    if (res && res.ok) {
      const tabInfo = {
        tabId: res.tabId ?? null,
        url: typeof res.url === 'string' ? res.url : '',
        title: cleanYouTubeTitle(res.title || ''),
        videoId: res.videoId || parseYouTubeVideoId(res.url || '') || null,
        pageKind: res.pageKind || 'web',
        capturable: Boolean(res.capturable),
        active: Boolean(res.active),
      };
      const syncedLocal = this._syncLocalAudioSettingsFromPayload(res);
      const statePatch = { activeTab: tabInfo };
      if (syncedLocal) {
        statePatch.localAudioSettings = syncedLocal;
      }
      this._setState(statePatch);

      // If local capture just became active while inside a room, immediately push room KTV settings
      // while preserving local AI engine settings.
      if (!prevActive && tabInfo.active && this._state.room?.ktvSettings) {
        const myUid = this._state.user?.uid;
        const isListeningToRemote = Boolean(
          this._state.room.activeSingerUid &&
            myUid &&
            this._state.room.activeSingerUid !== myUid,
        );
        if (!isListeningToRemote) {
          const sanitized = serializeKtvSettings(this._state.room.ktvSettings);
          const applyRes = await this._sendToBackground(MSG.UPDATE_SETTINGS, {
            tabId: tabInfo.tabId,
            settings: this._buildLocalEngineSettings(sanitized),
          });
          if (applyRes?.ok) {
            this._lastAppliedKtvSettings = sanitized;
          }
        }
      }

      return tabInfo;
    }
    return this._state.activeTab;
  }

  async _tryAcquireStreamIdForTab(tabId) {
    if (
      typeof tabId !== 'number' ||
      typeof chrome === 'undefined' ||
      typeof chrome.tabCapture?.getMediaStreamId !== 'function'
    ) {
      return null;
    }
    try {
      const id = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
      return typeof id === 'string' && id.trim().length > 0 ? id.trim() : null;
    } catch {
      return null;
    }
  }

  _formatLocalCaptureHint(rawError) {
    const msg = typeof rawError === 'string' ? rawError.trim() : '';
    if (
      !msg ||
      msg.includes('授權') ||
      msg.includes('圖示') ||
      msg.toLowerCase().includes('activetab') ||
      msg.toLowerCase().includes('not been invoked')
    ) {
      return 'Chrome 安全限制要求先授權目前 YouTube 分頁：請點擊右上角「YouTube KTV」擴充圖示一次（或按 Alt+Shift+V），授權後去人聲與升降 Key 就會即時生效。';
    }
    return msg;
  }

  async activateLocalAudio() {
    const currentTab = this._state.activeTab;
    const streamIdPromise =
      currentTab?.tabId && currentTab.capturable && !currentTab.active
        ? this._tryAcquireStreamIdForTab(currentTab.tabId)
        : null;

    const tab = currentTab?.tabId ? currentTab : await this.refreshActiveTab();
    if (!tab?.tabId || !tab.capturable) {
      this.setError('請先切換至可播放音樂的 YouTube 分頁，再啟用本機音效處理。');
      return false;
    }

    const desiredSettings = serializeKtvSettings(
      this._state.room?.ktvSettings || DEFAULT_SETTINGS,
    );
    const localEngineSettings = this._buildLocalEngineSettings(desiredSettings);
    const streamId = streamIdPromise ? await streamIdPromise : null;
    const payload = {
      tabId: tab.tabId,
      settings: localEngineSettings,
    };
    if (streamId) {
      payload.streamId = streamId;
    }

    const res = await this._sendToBackground(
      tab.active ? MSG.UPDATE_SETTINGS : MSG.ENABLE_CAPTURE,
      payload,
    );
    await this.refreshActiveTab();

    if (res && res.ok) {
      this._lastAppliedKtvSettings = desiredSettings;
      this.clearError();
      this.showNotice('本機音訊處理引擎已啟用！去人聲與升降 Key 現在會即時生效。');
      return true;
    }

    this.setError(this._formatLocalCaptureHint(res?.error));
    return false;
  }

  async _refreshRtcStatus() {
    const res = await this._sendToBackground(MSG.GET_RTC_STATUS);
    if (res && res.ok) {
      const source = res.status && typeof res.status === 'object' ? res.status : res;
      if (typeof source.role === 'string') {
        this._setState({
          rtcStatus: {
            ...DEFAULT_RTC_STATUS,
            role: source.role || 'idle',
            state: source.state || 'idle',
            peerCount:
              typeof source.peerCount === 'number' && Number.isFinite(source.peerCount)
                ? source.peerCount
                : 0,
            micActive: Boolean(source.micActive),
            micLevel:
              typeof source.micLevel === 'number' && Number.isFinite(source.micLevel)
                ? source.micLevel
                : 0,
            error: typeof source.error === 'string' ? source.error : '',
          },
        });
      }
    }
  }

  _handleRuntimeMessage(message) {
    if (!message || typeof message !== 'object') {
      return;
    }
    if (
      message.target &&
      message.target !== TARGETS.SIDEPANEL &&
      message.type !== MSG.STATE_CHANGED &&
      message.type !== MSG.AI_STATUS_CHANGED
    ) {
      return;
    }

    switch (message.type) {
      case MSG.YT_PLAYER_EVENT:
        void this._onYouTubePlayerEvent(message);
        break;
      case MSG.RTC_SIGNAL_OUT:
        void this._onOutgoingRtcSignal(message);
        break;
      case MSG.RTC_STATUS:
        this._onRtcStatusUpdate(message);
        break;
      case MSG.MIC_PERMISSION_GRANTED:
        void this._onMicPermissionGranted();
        break;
      case MSG.AI_STATUS_CHANGED:
        this._onAiStatusChanged(message);
        break;
      case MSG.STATE_CHANGED: {
        const statePayload =
          message.state && typeof message.state === 'object' ? message.state : message;
        const activeTabId = this._state.activeTab?.tabId ?? null;
        if (
          statePayload.settings &&
          (activeTabId === null || statePayload.tabId === activeTabId)
        ) {
          const syncedLocal = this._syncLocalAudioSettingsFromPayload(statePayload);
          if (syncedLocal) {
            this._setState({ localAudioSettings: syncedLocal });
          }
        }
        void this.refreshActiveTab();
        break;
      }
      default:
        break;
    }
  }

  async _onYouTubePlayerEvent(msg) {
    const currentTab = this._state.activeTab;
    const nextVideoId = msg.videoId || currentTab?.videoId || null;
    const nextTitle = msg.title
      ? cleanYouTubeTitle(msg.title)
      : currentTab?.title || '';

    if (nextVideoId || nextTitle) {
      this._setState({
        activeTab: {
          ...(currentTab || {
            tabId: msg.tabId ?? null,
            url: '',
            pageKind: 'youtube',
            capturable: true,
            active: false,
          }),
          tabId: msg.tabId ?? currentTab?.tabId ?? null,
          videoId: nextVideoId,
          title: nextTitle,
        },
      });
    }

    const { room, user } = this._state;
    if (!room || !user || !canControlRoom(room, user.uid)) {
      return;
    }

    const roomVideoId = room.currentSong?.videoId || '';
    if (!roomVideoId || (msg.videoId && msg.videoId !== roomVideoId)) {
      return;
    }

    if (msg.event === 'ended' || msg.status === 'ended') {
      const nextQueued = this._state.queue.find((item) => item.status === 'queued');
      if (nextQueued) {
        await this.playQueueItem(nextQueued.id);
      } else {
        await this.updatePlayback('paused', msg.positionSec || 0);
      }
      return;
    }

    const now = Date.now();
    if (now < this._suppressPlayerReportUntil) {
      return;
    }
    if (now - this._lastPlayerReportMs < PLAYBACK_EVENT_THROTTLE_MS) {
      return;
    }
    this._lastPlayerReportMs = now;

    const status = msg.status === 'playing' ? 'playing' : 'paused';
    const positionSec =
      typeof msg.positionSec === 'number' && Number.isFinite(msg.positionSec)
        ? clamp(msg.positionSec, 0, 86_400)
        : 0;
    await this.updatePlayback(status, positionSec, { syncLocal: false });
  }

  async _onOutgoingRtcSignal(msg) {
    const db = getDbInstance();
    const { roomId, user } = this._state;
    if (!db || !roomId || !user) {
      return;
    }

    const toUid = typeof msg.toUid === 'string' ? msg.toUid.trim() : '';
    const kind = typeof msg.kind === 'string' ? msg.kind.trim() : '';
    if (!toUid || !['offer', 'answer', 'ice', 'join-request'].includes(kind)) {
      return;
    }

    const room = this._state.room;
    const fallbackSession = buildSingerSessionId(
      roomId,
      room?.activeSingerUid || user.uid,
    );
    const sessionId =
      typeof msg.sessionId === 'string' && msg.sessionId.trim()
        ? msg.sessionId.trim().slice(0, 64)
        : fallbackSession;

    const sigRef = doc(collection(db, 'rooms', roomId, 'signals'));
    const path = `rooms/${roomId}/signals/${sigRef.id}`;
    try {
      await setDoc(sigRef, {
        id: sigRef.id,
        fromUid: user.uid,
        toUid,
        sessionId,
        kind,
        payload: serializeSignalPayload(msg.payload),
        createdAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, path);
    }
  }

  _onRtcStatusUpdate(msg) {
    const source = msg.status && typeof msg.status === 'object' ? msg.status : msg;
    const nextStatus = {
      role: source.role || 'idle',
      state: source.state || 'idle',
      peerCount:
        typeof source.peerCount === 'number' && Number.isFinite(source.peerCount)
          ? source.peerCount
          : 0,
      micActive:
        typeof source.micActive === 'boolean'
          ? source.micActive
          : source.role === 'broadcaster',
      micLevel:
        typeof source.micLevel === 'number' && Number.isFinite(source.micLevel)
          ? source.micLevel
          : 0,
      error: typeof source.error === 'string' ? source.error : '',
    };
    this._setState({ rtcStatus: nextStatus });
  }

  async _onMicPermissionGranted() {
    this.showNotice('麥克風授權成功，正在為你開啟舞台廣播…');
    if (!this._state.pendingMicPermission) {
      return;
    }
    this._setState({ pendingMicPermission: false });
    const { room, user } = this._state;
    if (room && user && room.activeSingerUid === user.uid) {
      this._activeBroadcastKey = '';
      await this._startSingerBroadcast(room);
    }
  }

  async signIn() {
    this.clearError();
    this._setState({ busy: true });
    try {
      const firebaseUser = await signInWithGoogleExtension();
      this.showNotice(`歡迎回來，${sanitizeDisplayName(firebaseUser.displayName || '歌友')}！`);
      return firebaseUser;
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Google 登入失敗。';
      this.setError(msg);
      throw error;
    } finally {
      this._setState({ busy: false });
    }
  }

  async ensureSignedIn() {
    const existing = getCurrentUser();
    if (existing && this._state.user) {
      return this._state.user;
    }
    const firebaseUser = await this.signIn();
    return {
      uid: firebaseUser.uid,
      displayName: sanitizeDisplayName(
        firebaseUser.displayName || firebaseUser.email?.split('@')[0] || '歌友',
      ),
      photoURL:
        typeof firebaseUser.photoURL === 'string'
          ? firebaseUser.photoURL.slice(0, 512)
          : '',
      email: firebaseUser.email || '',
    };
  }

  async signOut() {
    this.clearError();
    this._setState({ busy: true });
    try {
      if (this._state.roomId) {
        await this.leaveRoom();
      }
      await signOutUser();
      this.showNotice('已登出帳號。');
    } catch (error) {
      this.setError(error instanceof Error ? error.message : '登出失敗。');
    } finally {
      this._setState({ busy: false });
    }
  }

  async createRoom({ roomName, includeCurrentSong = true } = {}) {
    this.clearError();
    if (!isFirebaseConfigured()) {
      this.setError('多人包廂服務尚未完成設定，請稍後再試。');
      return null;
    }

    this._setState({ busy: true });
    try {
      const user = await this.ensureSignedIn();
      const db = getDbInstance();
      if (!db) {
        throw new Error('無法連線至包廂服務。');
      }

      let roomId = '';
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const candidate = generateRoomId(6);
        const snap = await getDoc(doc(db, 'rooms', candidate));
        if (!snap.exists()) {
          roomId = candidate;
          break;
        }
      }
      if (!roomId) {
        throw new Error('建立包廂代碼失敗，請再試一次。');
      }

      const tab = await this.refreshActiveTab();
      const hasCurrentVideo = Boolean(includeCurrentSong && tab?.videoId);
      const initialSong = hasCurrentVideo
        ? {
            videoId: tab.videoId,
            title: (tab.title || `YouTube 影片 (${tab.videoId})`).slice(0, 140),
            requestedByUid: user.uid,
            requestedByName: user.displayName,
            queueItemId: '',
          }
        : {
            videoId: '',
            title: '',
            requestedByUid: '',
            requestedByName: '',
            queueItemId: '',
          };

      const roomPath = `rooms/${roomId}`;
      const roomDoc = {
        roomId,
        name: sanitizeRoomName(roomName || `${user.displayName} 的 K 歌包廂`),
        hostUid: user.uid,
        hostName: user.displayName,
        memberIds: [user.uid],
        activeSingerUid: '',
        activeSingerName: '',
        activeSingerSource: 'none',
        micQueue: [],
        currentSong: initialSong,
        playback: {
          status: 'idle',
          positionSec: 0,
          updatedAtMs: Date.now(),
          updatedByUid: user.uid,
        },
        ktvSettings: serializeKtvSettings(DEFAULT_SETTINGS),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      try {
        await setDoc(doc(db, 'rooms', roomId), roomDoc);
      } catch (error) {
        handleFirestoreError(error, OperationType.CREATE, roomPath, { rethrow: true });
      }

      await this._upsertMemberDoc(roomId, user);
      this._lastNavigatedVideoId = hasCurrentVideo ? tab.videoId : '';
      this._attachRoomListeners(roomId, user.uid);
      this.showNotice(`已建立包廂 ${roomId}！分享代碼邀請朋友一起唱。`);
      return roomId;
    } catch (error) {
      const msg = error instanceof Error ? error.message : '建立包廂失敗。';
      this.setError(msg);
      return null;
    } finally {
      this._setState({ busy: false });
    }
  }

  async joinRoom(rawRoomId) {
    this.clearError();
    if (!isFirebaseConfigured()) {
      this.setError('多人包廂服務尚未完成設定，請稍後再試。');
      return false;
    }

    const roomId = normalizeRoomId(rawRoomId);
    if (!isValidRoomId(roomId)) {
      this.setError('請輸入正確的 6 碼房間 ID（大寫英文字母與數字 2-9）。');
      return false;
    }

    this._setState({ busy: true });
    try {
      const user = await this.ensureSignedIn();
      const db = getDbInstance();
      if (!db) {
        throw new Error('無法連線至包廂服務。');
      }

      const roomRef = doc(db, 'rooms', roomId);
      const roomPath = `rooms/${roomId}`;

      try {
        await runTransaction(db, async (tx) => {
          const snap = await tx.get(roomRef);
          if (!snap.exists()) {
            const err = new Error('找不到此房間 ID，請確認房間是否仍開啟。');
            err.code = 'not-found';
            throw err;
          }
          const data = snap.data();
          const currentMembers = Array.isArray(data.memberIds) ? data.memberIds : [];
          if (!currentMembers.includes(user.uid)) {
            if (currentMembers.length >= MAX_ROOM_MEMBERS) {
              throw new Error(`此包廂已達人數上限（${MAX_ROOM_MEMBERS} 人）。`);
            }
            tx.update(roomRef, {
              memberIds: [...currentMembers, user.uid],
              updatedAt: serverTimestamp(),
            });
          }
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, roomPath, { rethrow: true });
      }

      await this._upsertMemberDoc(roomId, user);
      this._attachRoomListeners(roomId, user.uid);
      this.showNotice(`已加入包廂 ${roomId}！`);
      return true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : '加入包廂失敗。';
      this.setError(msg);
      return false;
    } finally {
      this._setState({ busy: false });
    }
  }

  async _upsertMemberDoc(roomId, user) {
    const db = getDbInstance();
    if (!db) return;
    const memberRef = doc(db, 'rooms', roomId, 'members', user.uid);
    const memberPath = `rooms/${roomId}/members/${user.uid}`;
    try {
      const existing = await getDoc(memberRef);
      if (existing.exists()) {
        await updateDoc(memberRef, {
          displayName: user.displayName,
          photoURL: user.photoURL || '',
          clientType: 'extension',
          lastSeenAt: serverTimestamp(),
        });
      } else {
        await setDoc(memberRef, {
          uid: user.uid,
          displayName: user.displayName,
          photoURL: user.photoURL || '',
          clientType: 'extension',
          joinedAt: serverTimestamp(),
          lastSeenAt: serverTimestamp(),
        });
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, memberPath, { rethrow: true });
    }
  }

  async leaveRoom() {
    this.clearError();
    this._setState({ busy: true });
    try {
      await this._teardownRoomSession({ writeFirestore: true });
      this.showNotice('已離開包廂。');
    } finally {
      this._setState({ busy: false });
    }
  }

  async _teardownRoomSession({ writeFirestore = true } = {}) {
    const { roomId, room, user } = this._state;
    this._detachRoomListeners();

    await this._stopAllRtc(roomId);
    if (this._didMuteLocalYouTube) {
      await this._setLocalYouTubeMuted(false);
    }

    if (writeFirestore && roomId && user) {
      const db = getDbInstance();
      if (db) {
        try {
          await deleteDoc(doc(db, 'rooms', roomId, 'members', user.uid));
        } catch (error) {
          handleFirestoreError(
            error,
            OperationType.DELETE,
            `rooms/${roomId}/members/${user.uid}`,
          );
        }

        const roomRef = doc(db, 'rooms', roomId);
        try {
          await runTransaction(db, async (tx) => {
            const snap = await tx.get(roomRef);
            if (!snap.exists()) return;
            const data = snap.data();
            const isHost = data.hostUid === user.uid;
            const currentMembers = Array.isArray(data.memberIds) ? data.memberIds : [];
            const currentMicQueue = Array.isArray(data.micQueue) ? data.micQueue : [];
            const wasSinger = data.activeSingerUid === user.uid;

            const patch = { updatedAt: serverTimestamp() };
            let hasMutation = false;

            if (!isHost && currentMembers.includes(user.uid)) {
              patch.memberIds = currentMembers.filter((id) => id !== user.uid);
              hasMutation = true;
            }
            if (currentMicQueue.includes(user.uid)) {
              patch.micQueue = currentMicQueue.filter((id) => id !== user.uid);
              hasMutation = true;
            }
            if (wasSinger) {
              patch.activeSingerUid = '';
              patch.activeSingerName = '';
              patch.activeSingerSource = 'none';
              hasMutation = true;
            }

            if (hasMutation) {
              tx.update(roomRef, patch);
            }
          });
        } catch (error) {
          handleFirestoreError(error, OperationType.UPDATE, `rooms/${roomId}`);
        }
      }
    }

    this._processedSignalIds.clear();
    this._activeBroadcastKey = '';
    this._activeListenerKey = '';
    this._lastNavigatedVideoId = '';
    this._lastAppliedPlaybackKey = '';
    this._lastAppliedKtvSettings = null;

    if (room || roomId) {
      this._setState({
        roomId: null,
        room: null,
        members: [],
        queue: [],
        reactions: [],
        rtcStatus: { ...DEFAULT_RTC_STATUS },
        syncStatus: 'idle',
        pendingMicPermission: false,
      });
    }
  }

  _detachRoomListeners() {
    for (const unsub of this._roomUnsubs) {
      try {
        unsub();
      } catch {
        // Ignore unsubscribe failure.
      }
    }
    this._roomUnsubs = [];

    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    if (this._driftTimer) {
      clearInterval(this._driftTimer);
      this._driftTimer = null;
    }
  }

  _attachRoomListeners(roomId, uid) {
    const db = getDbInstance();
    if (!db || !uid) return;

    this._detachRoomListeners();
    this._processedSignalIds.clear();
    this._setState({ roomId });

    const roomPath = `rooms/${roomId}`;
    const unsubRoom = onSnapshot(
      doc(db, 'rooms', roomId),
      (snap) => {
        if (!snap.exists()) {
          this.setError('此包廂已關閉。');
          void this._teardownRoomSession({ writeFirestore: false });
          return;
        }
        const prevRoom = this._state.room;
        const nextRoom = { id: snap.id, ...snap.data() };
        this._setState({ room: nextRoom });
        void this._reconcileRoomEffects(prevRoom, nextRoom);
      },
      (error) => {
        this.setError(handleFirestoreError(error, OperationType.GET, roomPath));
      },
    );

    const membersPath = `rooms/${roomId}/members`;
    const unsubMembers = onSnapshot(
      collection(db, 'rooms', roomId, 'members'),
      (snapshot) => {
        const list = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
        list.sort((a, b) => toTimestampMs(a.joinedAt) - toTimestampMs(b.joinedAt));
        this._setState({ members: list });
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, membersPath);
      },
    );

    const queuePath = `rooms/${roomId}/queue`;
    const queueQuery = query(
      collection(db, 'rooms', roomId, 'queue'),
      orderBy('createdAt', 'asc'),
      limit(100),
    );
    const unsubQueue = onSnapshot(
      queueQuery,
      (snapshot) => {
        const list = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
        this._setState({ queue: list });
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, queuePath);
      },
    );

    const reactionsPath = `rooms/${roomId}/reactions`;
    const reactionsQuery = query(
      collection(db, 'rooms', roomId, 'reactions'),
      orderBy('createdAt', 'desc'),
      limit(40),
    );
    const unsubReactions = onSnapshot(
      reactionsQuery,
      (snapshot) => {
        const list = snapshot.docs
          .map((d) => ({ id: d.id, ...d.data() }))
          .reverse();
        this._setState({ reactions: list });
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, reactionsPath);
      },
    );

    // Query strictly filtered by toUid == auth.uid to satisfy Firestore security rules
    // without requiring a composite index.
    const signalsPath = `rooms/${roomId}/signals`;
    const signalsQuery = query(
      collection(db, 'rooms', roomId, 'signals'),
      where('toUid', '==', uid),
    );
    const unsubSignals = onSnapshot(
      signalsQuery,
      (snapshot) => {
        const added = snapshot
          .docChanges()
          .filter((change) => change.type === 'added')
          .map((change) => ({
            ref: change.doc.ref,
            data: { id: change.doc.id, ...change.doc.data() },
          }));

        added.sort((a, b) => {
          const kindDiff =
            (SIGNAL_KIND_ORDER[a.data.kind] ?? 9) -
            (SIGNAL_KIND_ORDER[b.data.kind] ?? 9);
          if (kindDiff !== 0) return kindDiff;
          return toTimestampMs(a.data.createdAt) - toTimestampMs(b.data.createdAt);
        });

        for (const item of added) {
          void this._consumeIncomingSignal(item.ref, item.data);
        }
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, signalsPath);
      },
    );

    this._roomUnsubs = [
      unsubRoom,
      unsubMembers,
      unsubQueue,
      unsubReactions,
      unsubSignals,
    ];

    this._heartbeatTimer = setInterval(() => {
      const curUser = this._state.user;
      if (!curUser || !this._state.roomId) return;
      void updateDoc(doc(db, 'rooms', this._state.roomId, 'members', curUser.uid), {
        lastSeenAt: serverTimestamp(),
      }).catch(() => {});
    }, HEARTBEAT_INTERVAL_MS);

    this._driftTimer = setInterval(() => {
      void this._checkPlaybackDrift();
    }, DRIFT_SYNC_INTERVAL_MS);
  }

  async _consumeIncomingSignal(docRef, data) {
    if (!data || !data.id || this._processedSignalIds.has(data.id)) {
      return;
    }
    this._processedSignalIds.add(data.id);
    if (this._processedSignalIds.size > 400) {
      const oldest = this._processedSignalIds.values().next().value;
      this._processedSignalIds.delete(oldest);
    }

    await this._sendToBackground(MSG.RTC_SIGNAL_IN, {
      signal: {
        id: data.id,
        fromUid: data.fromUid,
        toUid: data.toUid,
        sessionId: data.sessionId,
        kind: data.kind,
        payload: deserializeSignalPayload(data.payload),
      },
    });

    try {
      await deleteDoc(docRef);
    } catch {
      // Ignore delete race if already removed.
    }
  }

  async _reconcileRoomEffects(prevRoom, nextRoom) {
    if (this._reconcileInFlight || !nextRoom || !this._state.user) {
      return;
    }
    this._reconcileInFlight = true;
    try {
      const myUid = this._state.user.uid;
      const roomId = nextRoom.roomId || this._state.roomId;
      const singerUid = nextRoom.activeSingerUid || '';
      const isMeSinging = Boolean(singerUid && singerUid === myUid);
      const isListeningToRemote = Boolean(singerUid && singerUid !== myUid);

      // 1. Handle WebRTC role transitions & YouTube mute state
      if (isMeSinging) {
        if (this._activeListenerKey) {
          await this._sendToBackground(MSG.RTC_STOP_LISTENER, { roomId });
          this._activeListenerKey = '';
        }
        if (this._didMuteLocalYouTube) {
          await this._setLocalYouTubeMuted(false);
        }
        const broadcastKey = buildSingerSessionId(roomId, myUid);
        if (this._activeBroadcastKey !== broadcastKey && !this._state.pendingMicPermission) {
          await this._startSingerBroadcast(nextRoom);
        }
        this._setState({ syncStatus: 'singer' });
      } else if (isListeningToRemote) {
        if (this._activeBroadcastKey) {
          await this._sendToBackground(MSG.RTC_STOP_BROADCAST, { roomId });
          this._activeBroadcastKey = '';
        }
        this._setState({ pendingMicPermission: false });
        if (!this._didMuteLocalYouTube) {
          await this._setLocalYouTubeMuted(true);
        }
        const listenerKey = buildSingerSessionId(roomId, singerUid);
        if (this._activeListenerKey !== listenerKey) {
          this._activeListenerKey = listenerKey;
          const res = await this._sendToBackground(MSG.RTC_START_LISTENER, {
            roomId,
            sessionId: listenerKey,
            singerUid,
            remoteVolume: this._state.remoteVolume,
          });
          if (res && !res.ok && res.error) {
            this.setError(res.error);
          }
        }
        this._setState({ syncStatus: 'listening' });
      } else {
        if (this._activeBroadcastKey || this._activeListenerKey) {
          await this._stopAllRtc(roomId);
        }
        this._setState({ pendingMicPermission: false });
        if (this._didMuteLocalYouTube) {
          await this._setLocalYouTubeMuted(false);
        }
        this._setState({
          syncStatus: nextRoom.currentSong?.videoId ? 'synced' : 'idle',
        });
      }

      // 2. Navigate YouTube tab when room song changes
      const nextVideoId = nextRoom.currentSong?.videoId || '';
      const prevVideoId = prevRoom?.currentSong?.videoId || '';
      const tab = await this.refreshActiveTab();
      if (
        nextVideoId &&
        (nextVideoId !== prevVideoId ||
          (nextVideoId !== this._lastNavigatedVideoId && tab?.videoId !== nextVideoId))
      ) {
        this._lastNavigatedVideoId = nextVideoId;
        await this._sendToBackground(MSG.NAVIGATE_YT_VIDEO, {
          tabId: tab?.tabId ?? undefined,
          videoId: nextVideoId,
        });
        this._lastAppliedPlaybackKey = '';
      }

      // 3. Apply room KTV settings to local Offscreen engine when not listening to remote singer,
      // preserving local-only AI settings (removalEngine, aiModelId, aiVocalMix).
      if (!isListeningToRemote && nextRoom.ktvSettings) {
        const sanitized = serializeKtvSettings(nextRoom.ktvSettings);
        if (!ktvSettingsEqual(this._lastAppliedKtvSettings, sanitized)) {
          if (tab?.tabId && tab.active) {
            const applyRes = await this._sendToBackground(MSG.UPDATE_SETTINGS, {
              tabId: tab.tabId,
              settings: this._buildLocalEngineSettings(sanitized),
            });
            if (applyRes?.ok) {
              this._lastAppliedKtvSettings = sanitized;
            }
          }
        }
      }

      // 4. Sync YouTube playback position & play/pause state
      const playback = nextRoom.playback;
      if (playback && nextVideoId) {
        const pbKey = `${nextVideoId}|${playback.status}|${Math.round((playback.positionSec || 0) * 10)}|${playback.updatedAtMs || 0}|${playback.updatedByUid || ''}`;
        if (pbKey !== this._lastAppliedPlaybackKey) {
          this._lastAppliedPlaybackKey = pbKey;
          if (playback.updatedByUid !== myUid || !prevRoom) {
            await this._applyRemotePlaybackToYouTube(nextRoom, isListeningToRemote);
          }
        }
      }
    } finally {
      this._reconcileInFlight = false;
    }
  }

  async _startSingerBroadcast(room) {
    const roomId = room.roomId || this._state.roomId;
    const myUid = this._state.user?.uid;
    if (!roomId || !myUid) return;

    const sessionId = buildSingerSessionId(roomId, myUid);
    const tab = await this.refreshActiveTab();

    // Ensure tabCapture is active on the YouTube tab so backing track enters the broadcast mix bus
    if (tab?.tabId && tab.capturable && !tab.active) {
      const enableRes = await this._sendToBackground(MSG.ENABLE_CAPTURE, {
        tabId: tab.tabId,
        settings: this._buildLocalEngineSettings(room.ktvSettings || DEFAULT_SETTINGS),
      });
      await this.refreshActiveTab();
      if (!enableRes?.ok) {
        this.setError(this._formatLocalCaptureHint(enableRes?.error));
      }
    } else if (tab?.tabId && tab.active && room.ktvSettings) {
      await this._sendToBackground(MSG.UPDATE_SETTINGS, {
        tabId: tab.tabId,
        settings: this._buildLocalEngineSettings(room.ktvSettings),
      });
    }

    const latestTab = this._state.activeTab;
    const { micGain, reverbMix, monitorSelf } = this._state.micSettings;
    const res = await this._sendToBackground(MSG.RTC_START_BROADCAST, {
      tabId: latestTab?.tabId ?? null,
      roomId,
      sessionId,
      micGain,
      reverbMix,
      monitorSelf,
    });

    if (res && res.ok) {
      this._activeBroadcastKey = sessionId;
      this._setState({ pendingMicPermission: false });
      this.showNotice('已上麥開唱！朋友們現在可以即時收聽你的歌聲。');
      return;
    }

    if (res && res.errorCode === 'MIC_PERMISSION_REQUIRED') {
      this._activeBroadcastKey = '';
      this._setState({ pendingMicPermission: true });
      this.showNotice('請在新分頁授權麥克風權限，授權後將自動開麥！', 6000);
      await this._sendToBackground(MSG.OPEN_MIC_SETUP);
      return;
    }

    this._activeBroadcastKey = '';
    this.setError(res?.error || '無法啟動麥克風廣播，請確認麥克風裝置。');
  }

  async _stopAllRtc(roomId) {
    const targetRoomId = roomId || this._state.roomId || '';
    if (this._activeBroadcastKey) {
      this._activeBroadcastKey = '';
      await this._sendToBackground(MSG.RTC_STOP_BROADCAST, { roomId: targetRoomId });
    }
    if (this._activeListenerKey) {
      this._activeListenerKey = '';
      await this._sendToBackground(MSG.RTC_STOP_LISTENER, { roomId: targetRoomId });
    }
  }

  async _setLocalYouTubeMuted(muted) {
    const tab = this._state.activeTab || (await this.refreshActiveTab());
    this._didMuteLocalYouTube = Boolean(muted);
    if (!tab?.tabId) return;
    await this._sendToBackground(MSG.SYNC_YT_PLAYBACK, {
      tabId: tab.tabId,
      action: 'setMuted',
      muted: Boolean(muted),
    });
  }

  async _applyRemotePlaybackToYouTube(room, muted) {
    const tab = this._state.activeTab || (await this.refreshActiveTab());
    if (!tab?.tabId || !room?.playback) return;

    const targetPos = computeExpectedPositionSec(room.playback, Date.now());
    this._suppressPlayerReportUntil = Date.now() + ECHO_SUPPRESS_WINDOW_MS;
    await this._sendToBackground(MSG.SYNC_YT_PLAYBACK, {
      tabId: tab.tabId,
      action: 'sync',
      status: room.playback.status,
      positionSec: targetPos,
      muted: Boolean(muted),
      driftThresholdSec: 0.45,
    });
  }

  async _checkPlaybackDrift() {
    const { room, user, activeTab } = this._state;
    if (!room || !user || !activeTab?.tabId) return;
    if (!room.currentSong?.videoId || room.playback?.status !== 'playing') return;
    // Only auto-correct listeners / non-controllers so we don't fight the controller
    if (canControlRoom(room, user.uid)) return;

    const statusRes = await this._sendToBackground(MSG.SYNC_YT_PLAYBACK, {
      tabId: activeTab.tabId,
      action: 'getStatus',
    });
    if (!statusRes || !statusRes.ok || !statusRes.hasVideo) return;
    if (statusRes.videoId && statusRes.videoId !== room.currentSong.videoId) return;

    const decision = computeSyncDecision(
      { status: statusRes.status, positionSec: statusRes.positionSec },
      room.playback,
      Date.now(),
      0.45,
    );

    const isListeningToRemote = Boolean(
      room.activeSingerUid && room.activeSingerUid !== user.uid,
    );

    if (decision.shouldSeek || decision.shouldPlay || decision.shouldPause) {
      this._suppressPlayerReportUntil = Date.now() + ECHO_SUPPRESS_WINDOW_MS;
      await this._sendToBackground(MSG.SYNC_YT_PLAYBACK, {
        tabId: activeTab.tabId,
        action: 'sync',
        status: decision.shouldPlay
          ? 'playing'
          : decision.shouldPause
            ? 'paused'
            : room.playback.status,
        positionSec: decision.targetPositionSec,
        muted: isListeningToRemote,
        driftThresholdSec: 0.45,
      });
    }
  }

  // =========================================================================
  // KTV & Playback Controls (Host / Active Singer)
  // =========================================================================

  async updateKtvSettings(patch) {
    const { room, roomId, user, activeTab } = this._state;
    if (!room || !roomId || !user) return;
    if (!canControlRoom(room, user.uid)) {
      this.setError('只有房主或目前主唱可以調整包廂 KTV 音效。');
      return;
    }

    const nextSettings = serializeKtvSettings(patch, room.ktvSettings || DEFAULT_SETTINGS);
    const localEngineSettings = this._buildLocalEngineSettings(nextSettings);

    // Synchronously try to grab streamId inside the user click gesture when capture is not yet active
    const streamIdPromise =
      activeTab?.tabId && activeTab.capturable && !activeTab.active
        ? this._tryAcquireStreamIdForTab(activeTab.tabId)
        : null;

    // Immediately apply to local Offscreen engine for zero-latency feedback (preserving local AI settings)
    const targetTab = activeTab?.tabId ? activeTab : await this.refreshActiveTab();
    if (targetTab?.tabId && targetTab.capturable) {
      let captureRes;
      if (!targetTab.active) {
        const streamId = streamIdPromise ? await streamIdPromise : null;
        const enablePayload = {
          tabId: targetTab.tabId,
          settings: localEngineSettings,
        };
        if (streamId) {
          enablePayload.streamId = streamId;
        }
        captureRes = await this._sendToBackground(MSG.ENABLE_CAPTURE, enablePayload);
        await this.refreshActiveTab();
      } else {
        captureRes = await this._sendToBackground(MSG.UPDATE_SETTINGS, {
          tabId: targetTab.tabId,
          settings: localEngineSettings,
        });
      }

      if (captureRes && captureRes.ok) {
        this._lastAppliedKtvSettings = nextSettings;
        this.clearError();
      } else {
        this.setError(this._formatLocalCaptureHint(captureRes?.error));
      }
    } else {
      this.setError('找不到可處理音訊的 YouTube 分頁，請先切換至 YouTube 播放頁面。');
    }

    const db = getDbInstance();
    if (!db) return;
    const roomPath = `rooms/${roomId}`;
    try {
      await updateDoc(doc(db, 'rooms', roomId), {
        ktvSettings: nextSettings,
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      this.setError(handleFirestoreError(error, OperationType.UPDATE, roomPath));
    }
  }

  async setRemovalEngine(engine) {
    const { room, roomId, user, activeTab } = this._state;
    if (!room || !roomId || !user) return false;
    if (!canControlRoom(room, user.uid)) {
      this.setError('只有房主或目前主唱可以切換去人聲引擎。');
      return false;
    }

    const nextEngine =
      engine === REMOVAL_ENGINES.AI ? REMOVAL_ENGINES.AI : REMOVAL_ENGINES.DSP;
    let targetModelId =
      this._state.localAudioSettings.aiModelId ||
      this._state.aiStatus.activeModelId ||
      AI_MODEL_IDS.MDX_KARA;

    if (
      nextEngine === REMOVAL_ENGINES.AI &&
      targetModelId === AI_MODEL_IDS.CUSTOM &&
      !this.isModelCached(AI_MODEL_IDS.CUSTOM)
    ) {
      targetModelId = AI_MODEL_IDS.MDX_KARA;
    }

    const needsDownload =
      nextEngine === REMOVAL_ENGINES.AI &&
      targetModelId !== AI_MODEL_IDS.CUSTOM &&
      !this.isModelCached(targetModelId);

    // Kick off user-gesture-sensitive Chrome APIs synchronously before any await.
    const permissionPromise = needsDownload
      ? this._requestModelDownloadPermission()
      : null;
    const shouldAutoCapture =
      nextEngine === REMOVAL_ENGINES.AI ||
      Boolean(room.ktvSettings?.vocalRemovalEnabled);
    const streamIdPromise =
      shouldAutoCapture &&
      activeTab?.tabId &&
      activeTab.capturable &&
      !activeTab.active
        ? this._tryAcquireStreamIdForTab(activeTab.tabId)
        : null;

    if (permissionPromise) {
      const granted = await permissionPromise;
      if (!granted) {
        this.setError(
          '需要授權連線至 Hugging Face 才能下載 AI 伴奏模型（約 30 MB）；你也可以在擴充功能彈窗匯入本機 .onnx 模型。',
        );
        return false;
      }
    }

    this.clearError();
    const nextLocal = extractLocalAudioSettings(
      { removalEngine: nextEngine, aiModelId: targetModelId },
      this._state.localAudioSettings,
    );
    this._hasLocalAudioSelection = true;
    this._setState({ localAudioSettings: nextLocal });

    const currentRoomKtv = serializeKtvSettings(room.ktvSettings || DEFAULT_SETTINGS);
    const nextRoomKtv =
      nextEngine === REMOVAL_ENGINES.AI
        ? serializeKtvSettings({ vocalRemovalEnabled: true }, currentRoomKtv)
        : currentRoomKtv;
    const localEngineSettings = this._buildLocalEngineSettings(nextRoomKtv, nextLocal);

    // Consume streamIdPromise immediately (before any network model download) so the
    // single-use tabCapture streamId never expires, DSP vocal removal starts right away,
    // and offscreen.js knows the pipeline is waiting in AI mode to auto-load upon completion.
    const targetTab = activeTab?.tabId ? activeTab : await this.refreshActiveTab();
    if (targetTab?.tabId && targetTab.capturable) {
      let captureRes;
      if (!targetTab.active && shouldAutoCapture) {
        const streamId = streamIdPromise ? await streamIdPromise : null;
        const enablePayload = {
          tabId: targetTab.tabId,
          settings: localEngineSettings,
        };
        if (streamId) {
          enablePayload.streamId = streamId;
        }
        captureRes = await this._sendToBackground(MSG.ENABLE_CAPTURE, enablePayload);
        await this.refreshActiveTab();
      } else {
        captureRes = await this._sendToBackground(MSG.UPDATE_SETTINGS, {
          tabId: targetTab.tabId,
          settings: localEngineSettings,
          autoStart: shouldAutoCapture,
        });
      }

      if (captureRes && captureRes.ok) {
        this._lastAppliedKtvSettings = nextRoomKtv;
        this.clearError();
      } else {
        this.setError(this._formatLocalCaptureHint(captureRes?.error));
      }
    } else if (shouldAutoCapture) {
      this.setError('找不到可處理音訊的 YouTube 分頁，請先切換至 YouTube 播放頁面。');
    }

    // Only sync the 7 Firestore-schema-allowed ktvSettings keys (AI settings stay strictly local).
    if (
      nextEngine === REMOVAL_ENGINES.AI &&
      !currentRoomKtv.vocalRemovalEnabled
    ) {
      const db = getDbInstance();
      if (db) {
        const roomPath = `rooms/${roomId}`;
        try {
          await updateDoc(doc(db, 'rooms', roomId), {
            ktvSettings: nextRoomKtv,
            updatedAt: serverTimestamp(),
          });
        } catch (error) {
          this.setError(handleFirestoreError(error, OperationType.UPDATE, roomPath));
        }
      }
    }

    if (needsDownload && !this._aiDownloadInFlight) {
      this._aiDownloadInFlight = true;
      if (
        this._state.aiStatus.state !== 'downloading' &&
        this._state.aiStatus.state !== 'loading'
      ) {
        this._setState({
          aiStatus: {
            ...this._state.aiStatus,
            state: 'downloading',
            activeModelId: targetModelId,
            error: null,
            fallbackReason: null,
          },
        });
      }
      try {
        const dlRes = await this._sendToBackground(MSG.AI_DOWNLOAD_MODEL, {
          modelId: targetModelId,
        });
        if (!dlRes || !dlRes.ok) {
          const errMsg = dlRes?.error || 'AI 模型下載失敗，已維持極速 DSP 模式。';
          const revertedLocal = {
            ...this._state.localAudioSettings,
            removalEngine: REMOVAL_ENGINES.DSP,
          };
          this._setState({
            localAudioSettings: revertedLocal,
            aiStatus: {
              ...this._state.aiStatus,
              state: 'error',
              error: errMsg,
            },
          });
          this.setError(errMsg);

          const latestTab = this._state.activeTab;
          if (latestTab?.tabId && latestTab.capturable) {
            const revertedEngineSettings = this._buildLocalEngineSettings(
              this._state.room?.ktvSettings || nextRoomKtv,
              revertedLocal,
            );
            await this._sendToBackground(MSG.UPDATE_SETTINGS, {
              tabId: latestTab.tabId,
              settings: revertedEngineSettings,
              autoStart: false,
            });
          }
          return false;
        }
        await this.refreshAiStatus();
      } finally {
        this._aiDownloadInFlight = false;
      }
    }

    return true;
  }

  async setAiVocalMix(mix) {
    const { room, roomId, user, activeTab } = this._state;
    if (!room || !roomId || !user) return false;
    if (!canControlRoom(room, user.uid)) {
      this.setError('只有房主或目前主唱可以調整原唱導唱音量。');
      return false;
    }

    const safeMix = clamp(Number(mix) || 0, 0, 1);
    const nextLocal = extractLocalAudioSettings(
      { aiVocalMix: safeMix },
      this._state.localAudioSettings,
    );
    this._hasLocalAudioSelection = true;
    this._setState({ localAudioSettings: nextLocal });

    const streamIdPromise =
      activeTab?.tabId && activeTab.capturable && !activeTab.active
        ? this._tryAcquireStreamIdForTab(activeTab.tabId)
        : null;

    const currentRoomKtv = serializeKtvSettings(room.ktvSettings || DEFAULT_SETTINGS);
    const nextRoomKtv = serializeKtvSettings(
      { vocalRemovalEnabled: true },
      currentRoomKtv,
    );
    const localEngineSettings = this._buildLocalEngineSettings(nextRoomKtv, nextLocal);

    const targetTab = activeTab?.tabId ? activeTab : await this.refreshActiveTab();
    if (targetTab?.tabId && targetTab.capturable) {
      let captureRes;
      if (!targetTab.active) {
        const streamId = streamIdPromise ? await streamIdPromise : null;
        const enablePayload = {
          tabId: targetTab.tabId,
          settings: localEngineSettings,
        };
        if (streamId) {
          enablePayload.streamId = streamId;
        }
        captureRes = await this._sendToBackground(MSG.ENABLE_CAPTURE, enablePayload);
        await this.refreshActiveTab();
      } else {
        captureRes = await this._sendToBackground(MSG.UPDATE_SETTINGS, {
          tabId: targetTab.tabId,
          settings: localEngineSettings,
        });
      }

      if (captureRes && captureRes.ok) {
        this._lastAppliedKtvSettings = nextRoomKtv;
        this.clearError();
      } else {
        this.setError(this._formatLocalCaptureHint(captureRes?.error));
      }
    } else {
      this.setError('找不到可處理音訊的 YouTube 分頁，請先切換至 YouTube 播放頁面。');
    }

    // Keep Firestore strictly conforming to the 7 allowed ktvSettings keys.
    if (!currentRoomKtv.vocalRemovalEnabled) {
      const db = getDbInstance();
      if (db) {
        const roomPath = `rooms/${roomId}`;
        try {
          await updateDoc(doc(db, 'rooms', roomId), {
            ktvSettings: nextRoomKtv,
            updatedAt: serverTimestamp(),
          });
        } catch (error) {
          this.setError(handleFirestoreError(error, OperationType.UPDATE, roomPath));
        }
      }
    }

    return true;
  }

  async updatePlayback(status, positionSec, { syncLocal = true } = {}) {
    const { room, roomId, user, activeTab } = this._state;
    if (!room || !roomId || !user) return;
    if (!canControlRoom(room, user.uid)) {
      this.setError('只有房主或目前主唱可以控制播放。');
      return;
    }

    const safeStatus =
      status === 'playing' || status === 'paused' ? status : 'idle';
    let safePos =
      typeof positionSec === 'number' && Number.isFinite(positionSec)
        ? clamp(positionSec, 0, 86_400)
        : computeExpectedPositionSec(room.playback, Date.now());

    if (syncLocal && activeTab?.tabId) {
      const curStatus = await this._sendToBackground(MSG.SYNC_YT_PLAYBACK, {
        tabId: activeTab.tabId,
        action: 'getStatus',
      });
      if (
        positionSec === undefined &&
        curStatus?.ok &&
        typeof curStatus.positionSec === 'number'
      ) {
        safePos = clamp(curStatus.positionSec, 0, 86_400);
      }

      this._suppressPlayerReportUntil = Date.now() + ECHO_SUPPRESS_WINDOW_MS;
      await this._sendToBackground(MSG.SYNC_YT_PLAYBACK, {
        tabId: activeTab.tabId,
        action: safeStatus === 'playing' ? 'play' : 'pause',
        positionSec: safePos,
      });
    }

    const db = getDbInstance();
    if (!db) return;
    const roomPath = `rooms/${roomId}`;
    const updatedAtMs = Date.now();
    try {
      await updateDoc(doc(db, 'rooms', roomId), {
        playback: {
          status: safeStatus,
          positionSec: safePos,
          updatedAtMs,
          updatedByUid: user.uid,
        },
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      this.setError(handleFirestoreError(error, OperationType.UPDATE, roomPath));
    }
  }

  async togglePlayPause() {
    const { room } = this._state;
    if (!room?.currentSong?.videoId) {
      const nextQueued = this._state.queue.find((item) => item.status === 'queued');
      if (nextQueued) {
        await this.playQueueItem(nextQueued.id);
      } else {
        this.showNotice('點歌單還是空的，先點一首歌吧！');
      }
      return;
    }
    const nextStatus = room.playback?.status === 'playing' ? 'paused' : 'playing';
    await this.updatePlayback(nextStatus, undefined, { syncLocal: true });
  }

  // =========================================================================
  // Mic Stage & Queue (輪流上麥)
  // =========================================================================

  async toggleMicQueue() {
    const { roomId, user } = this._state;
    const db = getDbInstance();
    if (!db || !roomId || !user) return;

    this.clearError();
    const roomRef = doc(db, 'rooms', roomId);
    const roomPath = `rooms/${roomId}`;
    try {
      let joined = false;
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(roomRef);
        if (!snap.exists()) return;
        const data = snap.data();
        const queue = Array.isArray(data.micQueue) ? data.micQueue : [];
        let nextQueue;
        if (queue.includes(user.uid)) {
          nextQueue = queue.filter((id) => id !== user.uid);
          joined = false;
        } else {
          if (queue.length >= MAX_ROOM_MEMBERS) {
            throw new Error('排麥人數已滿。');
          }
          nextQueue = [...queue, user.uid];
          joined = true;
        }
        tx.update(roomRef, {
          micQueue: nextQueue,
          updatedAt: serverTimestamp(),
        });
      });
      this.showNotice(joined ? '已加入排麥隊伍！' : '已退出排麥隊伍。');
    } catch (error) {
      this.setError(handleFirestoreError(error, OperationType.UPDATE, roomPath));
    }
  }

  async claimStage() {
    const { roomId, user } = this._state;
    const db = getDbInstance();
    if (!db || !roomId || !user) return;

    this.clearError();
    const roomRef = doc(db, 'rooms', roomId);
    const roomPath = `rooms/${roomId}`;
    try {
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(roomRef);
        if (!snap.exists()) {
          throw new Error('找不到包廂。');
        }
        const data = snap.data();
        const isHost = data.hostUid === user.uid;
        if (data.activeSingerUid && data.activeSingerUid !== user.uid && !isHost) {
          throw new Error('目前已有朋友正在演唱中，請先排麥等待！');
        }
        const queue = Array.isArray(data.micQueue) ? data.micQueue : [];
        const nextQueue = queue.filter((id) => id !== user.uid);
        tx.update(roomRef, {
          activeSingerUid: user.uid,
          activeSingerName: user.displayName,
          activeSingerSource: 'extension',
          micQueue: nextQueue,
          updatedAt: serverTimestamp(),
        });
      });
    } catch (error) {
      this.setError(handleFirestoreError(error, OperationType.UPDATE, roomPath));
    }
  }

  async stepDownStage() {
    const { roomId, user } = this._state;
    const db = getDbInstance();
    if (!db || !roomId || !user) return;

    this.clearError();
    const roomRef = doc(db, 'rooms', roomId);
    const roomPath = `rooms/${roomId}`;
    try {
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(roomRef);
        if (!snap.exists()) return;
        const data = snap.data();
        const canStepDown =
          data.activeSingerUid === user.uid || data.hostUid === user.uid;
        if (!canStepDown) {
          throw new Error('只有目前主唱或房主可以下麥。');
        }
        tx.update(roomRef, {
          activeSingerUid: '',
          activeSingerName: '',
          activeSingerSource: 'none',
          updatedAt: serverTimestamp(),
        });
      });
      this.showNotice('已下麥，舞台開放給下一位歌友！');
    } catch (error) {
      this.setError(handleFirestoreError(error, OperationType.UPDATE, roomPath));
    }
  }

  async updateMicSettings(patch) {
    const next = {
      ...this._state.micSettings,
      ...patch,
    };
    next.micGain = clamp(Number(next.micGain) || 0, 0, 2);
    next.reverbMix = clamp(Number(next.reverbMix) || 0, 0, 0.8);
    next.monitorSelf = Boolean(next.monitorSelf);
    next.micMuted = Boolean(next.micMuted);

    this._setState({ micSettings: next });
    await this._sendToBackground(MSG.RTC_UPDATE_MIC, next);
  }

  async setRemoteVolume(volume) {
    const clamped = clamp(Number(volume) || 0, 0, 1);
    this._setState({ remoteVolume: clamped });
    await this._sendToBackground(MSG.RTC_SET_REMOTE_VOLUME, { volume: clamped });
  }

  async openMicSetupManually() {
    this._setState({ pendingMicPermission: true });
    await this._sendToBackground(MSG.OPEN_MIC_SETUP);
  }

  // =========================================================================
  // Song Queue (點歌單)
  // =========================================================================

  async addSongToQueue({ urlOrId, title, pitchSemitones = 0 }) {
    const { roomId, user } = this._state;
    const db = getDbInstance();
    if (!db || !roomId || !user) return false;

    this.clearError();
    const videoId = extractVideoIdInput(urlOrId);
    if (!videoId) {
      this.setError('請貼上有效的 YouTube 影片網址或 11 碼影片 ID。');
      return false;
    }

    const cleanTitle =
      (cleanYouTubeTitle(title || '') || `YouTube 歌曲 (${videoId})`).slice(0, 140);
    const safePitch = sanitizeSettings({ pitchSemitones }).pitchSemitones;

    const itemRef = doc(collection(db, 'rooms', roomId, 'queue'));
    const path = `rooms/${roomId}/queue/${itemRef.id}`;
    try {
      await setDoc(itemRef, {
        id: itemRef.id,
        videoId,
        title: cleanTitle,
        requestedByUid: user.uid,
        requestedByName: user.displayName,
        pitchSemitones: safePitch,
        status: 'queued',
        createdAt: serverTimestamp(),
      });
      this.showNotice(`已加入點歌單：${cleanTitle}`);

      // If room currently has no active song and user can control room, auto-play immediately
      const room = this._state.room;
      if (room && !room.currentSong?.videoId && canControlRoom(room, user.uid)) {
        await this.playQueueItem(itemRef.id, {
          id: itemRef.id,
          videoId,
          title: cleanTitle,
          requestedByUid: user.uid,
          requestedByName: user.displayName,
          pitchSemitones: safePitch,
        });
      }
      return true;
    } catch (error) {
      this.setError(handleFirestoreError(error, OperationType.CREATE, path));
      return false;
    }
  }

  async addCurrentTabToQueue() {
    const tab = await this.refreshActiveTab();
    if (!tab?.videoId) {
      this.setError('目前分頁不是 YouTube 影片頁面，請切換至 YouTube 影片或貼上連結點歌。');
      return false;
    }
    return this.addSongToQueue({
      urlOrId: tab.videoId,
      title: tab.title || `YouTube 歌曲 (${tab.videoId})`,
      pitchSemitones: 0,
    });
  }

  async playQueueItem(itemId, fallbackItem = null) {
    const { room, roomId, user } = this._state;
    const db = getDbInstance();
    if (!db || !room || !roomId || !user) return;
    if (!canControlRoom(room, user.uid)) {
      this.setError('只有房主或目前主唱可以切歌。');
      return;
    }

    const target =
      fallbackItem || this._state.queue.find((q) => q.id === itemId);
    if (!target) return;

    this.clearError();
    const prevQueueItemId = room.currentSong?.queueItemId || '';
    if (prevQueueItemId && prevQueueItemId !== target.id) {
      await updateDoc(doc(db, 'rooms', roomId, 'queue', prevQueueItemId), {
        status: 'played',
      }).catch(() => {});
    }

    try {
      await updateDoc(doc(db, 'rooms', roomId, 'queue', target.id), {
        status: 'playing',
      });
    } catch (error) {
      handleFirestoreError(
        error,
        OperationType.UPDATE,
        `rooms/${roomId}/queue/${target.id}`,
      );
    }

    const nextSettings = serializeKtvSettings(
      {
        ...(room.ktvSettings || DEFAULT_SETTINGS),
        pitchSemitones:
          typeof target.pitchSemitones === 'number' ? target.pitchSemitones : 0,
      },
      room.ktvSettings || DEFAULT_SETTINGS,
    );

    const roomPath = `rooms/${roomId}`;
    try {
      await updateDoc(doc(db, 'rooms', roomId), {
        currentSong: {
          videoId: target.videoId,
          title: String(target.title || '').slice(0, 140),
          requestedByUid: target.requestedByUid || user.uid,
          requestedByName: sanitizeDisplayName(target.requestedByName || user.displayName),
          queueItemId: target.id,
        },
        playback: {
          status: 'playing',
          positionSec: 0,
          updatedAtMs: Date.now(),
          updatedByUid: user.uid,
        },
        ktvSettings: nextSettings,
        updatedAt: serverTimestamp(),
      });
      this.showNotice(`切歌：${target.title}`);
    } catch (error) {
      this.setError(handleFirestoreError(error, OperationType.UPDATE, roomPath));
    }
  }

  async playNextSong() {
    const nextQueued = this._state.queue.find((item) => item.status === 'queued');
    if (!nextQueued) {
      this.showNotice('目前沒有下一首待播歌曲。');
      return;
    }
    await this.playQueueItem(nextQueued.id);
  }

  async removeQueueItem(itemId) {
    const { roomId } = this._state;
    const db = getDbInstance();
    if (!db || !roomId || !itemId) return;

    this.clearError();
    const path = `rooms/${roomId}/queue/${itemId}`;
    try {
      await deleteDoc(doc(db, 'rooms', roomId, 'queue', itemId));
    } catch (error) {
      this.setError(handleFirestoreError(error, OperationType.DELETE, path));
    }
  }

  // =========================================================================
  // Reactions (互動彈幕)
  // =========================================================================

  async sendReaction({ emoji = '', text = '' }) {
    const { roomId, user } = this._state;
    const db = getDbInstance();
    if (!db || !roomId || !user) return false;

    const clean = sanitizeReaction({ emoji, text });
    if (!clean.emoji && !clean.text) {
      return false;
    }

    const ref = doc(collection(db, 'rooms', roomId, 'reactions'));
    const path = `rooms/${roomId}/reactions/${ref.id}`;
    try {
      await setDoc(ref, {
        id: ref.id,
        senderUid: user.uid,
        senderName: user.displayName,
        emoji: clean.emoji,
        text: clean.text,
        createdAt: serverTimestamp(),
      });
      return true;
    } catch (error) {
      this.setError(handleFirestoreError(error, OperationType.CREATE, path));
      return false;
    }
  }

  getInviteUrl() {
    if (!this._state.roomId) return '';
    return buildRoomInviteUrl(getWebAppUrl(), this._state.roomId);
  }
}
