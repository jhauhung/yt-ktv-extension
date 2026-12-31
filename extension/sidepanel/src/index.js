import {
  AI_MODEL_IDS,
  DEFAULT_SETTINGS,
  REMOVAL_ENGINES,
  sanitizeSettings,
} from '../../shared/constants.js';
import { getAiModelSpec } from '../../offscreen/ai/model-catalog.js';
import { formatPitchLabel } from '../../shared/state-helpers.js';
import { canControlRoom, normalizeRoomId } from '../../shared/room-protocol.js';
import { RoomController } from './room-controller.js';

const SLIDER_THROTTLE_MS = 80;

const SYNC_LABELS = Object.freeze({
  idle: '待機中',
  synced: '已同步',
  syncing: '同步中…',
  singer: '演唱廣播中',
  listening: '收聽主唱中',
});

const CLIENT_TYPE_LABELS = Object.freeze({
  extension: '擴充功能',
  web: '網頁版',
});

const el = {
  shell: document.getElementById('sp-shell'),
  headerSignInBtn: document.getElementById('header-signin-btn'),
  userChip: document.getElementById('user-chip'),
  userAvatar: document.getElementById('user-avatar'),
  userDisplayName: document.getElementById('user-display-name'),
  headerSignOutBtn: document.getElementById('header-signout-btn'),

  errorBanner: document.getElementById('error-banner'),
  errorMessage: document.getElementById('error-message'),
  dismissErrorBtn: document.getElementById('dismiss-error-btn'),
  noticeBanner: document.getElementById('notice-banner'),
  noticeMessage: document.getElementById('notice-message'),

  // Lobby
  lobbyView: document.getElementById('lobby-view'),
  configNoticeBanner: document.getElementById('config-notice-banner'),
  createRoomForm: document.getElementById('create-room-form'),
  roomNameInput: document.getElementById('room-name-input'),
  lobbyCurrentSongBox: document.getElementById('lobby-current-song-box'),
  lobbyCurrentSongTitle: document.getElementById('lobby-current-song-title'),
  includeCurrentSong: document.getElementById('include-current-song'),
  createRoomBtn: document.getElementById('create-room-btn'),
  lobbyAuthHint: document.getElementById('lobby-auth-hint'),

  joinRoomForm: document.getElementById('join-room-form'),
  joinRoomIdInput: document.getElementById('join-room-id-input'),
  joinRoomBtn: document.getElementById('join-room-btn'),

  // Active Room
  roomView: document.getElementById('room-view'),
  roomNameHeading: document.getElementById('room-name-heading'),
  roomMemberCount: document.getElementById('room-member-count'),
  leaveRoomBtn: document.getElementById('leave-room-btn'),
  roomIdCode: document.getElementById('room-id-code'),
  copyIdBtn: document.getElementById('copy-id-btn'),
  copyInviteBtn: document.getElementById('copy-invite-btn'),

  // Now Playing & KTV
  syncStatusBadge: document.getElementById('sync-status-badge'),
  nowPlayingThumb: document.getElementById('now-playing-thumb'),
  nowPlayingThumbFallback: document.getElementById('now-playing-thumb-fallback'),
  nowPlayingTitle: document.getElementById('now-playing-title'),
  nowPlayingRequester: document.getElementById('now-playing-requester'),

  audioEngineStrip: document.getElementById('audio-engine-strip'),
  audioEngineText: document.getElementById('audio-engine-text'),
  activateAudioBtn: document.getElementById('activate-audio-btn'),

  controllerControls: document.getElementById('controller-controls'),
  playPauseBtn: document.getElementById('play-pause-btn'),
  nextSongBtn: document.getElementById('next-song-btn'),
  roomVocalToggle: document.getElementById('room-vocal-toggle'),
  roomEngineSegmented: document.getElementById('room-engine-segmented'),
  roomEngineDspBtn: document.getElementById('room-engine-dsp-btn'),
  roomEngineAiBtn: document.getElementById('room-engine-ai-btn'),
  roomDspStrengthGroup: document.getElementById('room-dsp-strength-group'),
  roomVocalStrength: document.getElementById('room-vocal-strength'),
  roomVocalStrengthValue: document.getElementById('room-vocal-strength-value'),
  roomAiPanel: document.getElementById('room-ai-panel'),
  roomAiStatusBox: document.getElementById('room-ai-status-box'),
  roomAiStatusText: document.getElementById('room-ai-status-text'),
  roomAiActionBtn: document.getElementById('room-ai-action-btn'),
  roomAiProgress: document.getElementById('room-ai-progress'),
  roomAiVocalMix: document.getElementById('room-ai-vocal-mix'),
  roomAiVocalMixValue: document.getElementById('room-ai-vocal-mix-value'),
  roomAiPresetButtons: Array.from(document.querySelectorAll('.ai-preset-btn')),
  roomPitchDown: document.getElementById('room-pitch-down'),
  roomPitchReset: document.getElementById('room-pitch-reset'),
  roomPitchReadout: document.getElementById('room-pitch-readout'),
  roomPitchUp: document.getElementById('room-pitch-up'),
  roomPitchSlider: document.getElementById('room-pitch-slider'),

  listenerControls: document.getElementById('listener-controls'),
  listenerVocalPill: document.getElementById('listener-vocal-pill'),
  listenerPitchPill: document.getElementById('listener-pitch-pill'),
  remoteVolumeGroup: document.getElementById('remote-volume-group'),
  remoteVolumeSlider: document.getElementById('remote-volume-slider'),
  remoteVolumeValue: document.getElementById('remote-volume-value'),
  listenerAudioHint: document.getElementById('listener-audio-hint'),

  // Mic Stage
  micStageCard: document.getElementById('mic-stage-card'),
  stageLivePill: document.getElementById('stage-live-pill'),
  stageSingerText: document.getElementById('stage-singer-text'),
  stageSubText: document.getElementById('stage-sub-text'),
  micQueueStrip: document.getElementById('mic-queue-strip'),
  micQueueChips: document.getElementById('mic-queue-chips'),
  toggleMicQueueBtn: document.getElementById('toggle-mic-queue-btn'),
  claimStageBtn: document.getElementById('claim-stage-btn'),
  stepDownBtn: document.getElementById('step-down-btn'),

  singerMixerDeck: document.getElementById('singer-mixer-deck'),
  micPermBanner: document.getElementById('mic-perm-banner'),
  openMicSetupBtn: document.getElementById('open-mic-setup-btn'),
  broadcastPeerCount: document.getElementById('broadcast-peer-count'),
  micMuteBtn: document.getElementById('mic-mute-btn'),
  micGainSlider: document.getElementById('mic-gain-slider'),
  micGainValue: document.getElementById('mic-gain-value'),
  micReverbSlider: document.getElementById('mic-reverb-slider'),
  micReverbValue: document.getElementById('mic-reverb-value'),
  micMonitorToggle: document.getElementById('mic-monitor-toggle'),

  // Tabs
  tabs: [
    document.getElementById('tab-queue'),
    document.getElementById('tab-members'),
    document.getElementById('tab-reactions'),
  ],
  panels: [
    document.getElementById('panel-queue'),
    document.getElementById('panel-members'),
    document.getElementById('panel-reactions'),
  ],
  tabQueueCount: document.getElementById('tab-queue-count'),
  tabMembersCount: document.getElementById('tab-members-count'),

  addCurrentTabBtn: document.getElementById('add-current-tab-btn'),
  addSongForm: document.getElementById('add-song-form'),
  songUrlInput: document.getElementById('song-url-input'),
  addSongSubmitBtn: document.getElementById('add-song-submit-btn'),
  queueList: document.getElementById('queue-list'),
  queueEmpty: document.getElementById('queue-empty'),

  membersList: document.getElementById('members-list'),
  membersEmpty: document.getElementById('members-empty'),

  emojiButtons: Array.from(document.querySelectorAll('.emoji-btn')),
  reactionForm: document.getElementById('reaction-form'),
  reactionTextInput: document.getElementById('reaction-text-input'),
  reactionSubmitBtn: document.getElementById('reaction-submit-btn'),
  reactionsList: document.getElementById('reactions-list'),
  reactionsEmpty: document.getElementById('reactions-empty'),
};

let activeSliderId = null;
let ktvThrottleTimer = null;
let pendingKtvPatch = null;
let aiMixThrottleTimer = null;
let pendingAiMix = null;
let micThrottleTimer = null;
let pendingMicPatch = null;
let lastThumbVideoId = '';
let lastRenderedReactionsKey = '';

const controller = new RoomController(render);

function formatMb(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
    return '0.0';
  }
  return (bytes / (1024 * 1024)).toFixed(1);
}

function syncAiPresetButtons(pct) {
  for (const btn of el.roomAiPresetButtons) {
    const targetPct = Number(btn.dataset.aiMix);
    btn.setAttribute('aria-pressed', String(pct === targetPct));
  }
}

function syncSliderVisual(slider, ariaText) {
  if (!slider) return;
  slider.style.setProperty('--attr-min', slider.min || '0');
  slider.style.setProperty('--attr-max', slider.max || '100');
  slider.style.setProperty('--control-value', slider.value);
  if (typeof ariaText === 'string') {
    slider.setAttribute('aria-valuetext', ariaText);
  }
}

function getInitials(name) {
  const cleaned = typeof name === 'string' ? name.trim() : '';
  return cleaned ? cleaned.slice(0, 1).toUpperCase() : 'K';
}

function renderAvatar(container, displayName, photoURL) {
  container.textContent = '';
  if (typeof photoURL === 'string' && /^https?:\/\//i.test(photoURL)) {
    const img = document.createElement('img');
    img.src = photoURL;
    img.alt = '';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => {
      container.textContent = getInitials(displayName);
    });
    container.appendChild(img);
    return;
  }
  container.textContent = getInitials(displayName);
}

async function copyText(text, successMsg) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    controller.showNotice(successMsg);
  } catch {
    controller.setError('複製失敗，請手動選取文字複製。');
  }
}

function flushKtvPatch() {
  ktvThrottleTimer = null;
  if (!pendingKtvPatch) return;
  const patch = pendingKtvPatch;
  pendingKtvPatch = null;
  void controller.updateKtvSettings(patch);
}

function queueKtvPatch(patch) {
  pendingKtvPatch = { ...(pendingKtvPatch || {}), ...patch };
  if (!ktvThrottleTimer) {
    ktvThrottleTimer = setTimeout(flushKtvPatch, SLIDER_THROTTLE_MS);
  }
}

function flushAiMix() {
  aiMixThrottleTimer = null;
  if (pendingAiMix === null) return;
  const mix = pendingAiMix;
  pendingAiMix = null;
  void controller.setAiVocalMix(mix);
}

function queueAiMix(mix) {
  pendingAiMix = mix;
  if (!aiMixThrottleTimer) {
    aiMixThrottleTimer = setTimeout(flushAiMix, SLIDER_THROTTLE_MS);
  }
}

function flushMicPatch() {
  micThrottleTimer = null;
  if (!pendingMicPatch) return;
  const patch = pendingMicPatch;
  pendingMicPatch = null;
  void controller.updateMicSettings(patch);
}

function queueMicPatch(patch) {
  pendingMicPatch = { ...(pendingMicPatch || {}), ...patch };
  if (!micThrottleTimer) {
    micThrottleTimer = setTimeout(flushMicPatch, SLIDER_THROTTLE_MS);
  }
}

function selectTab(index) {
  el.tabs.forEach((tab, i) => {
    const active = i === index;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    el.panels[i].hidden = !active;
  });
}

function renderHeader(state) {
  const { user, configured, busy } = state;
  if (user) {
    el.headerSignInBtn.hidden = true;
    el.userChip.hidden = false;
    el.userDisplayName.textContent = user.displayName;
    el.userDisplayName.title = user.displayName;
    renderAvatar(el.userAvatar, user.displayName, user.photoURL);
    el.headerSignOutBtn.disabled = busy;
  } else {
    el.userChip.hidden = true;
    el.headerSignInBtn.hidden = false;
    el.headerSignInBtn.disabled = !configured || busy;
  }
}

function renderBanners(state) {
  if (state.error) {
    el.errorMessage.textContent = state.error;
    el.errorBanner.hidden = false;
  } else {
    el.errorBanner.hidden = true;
    el.errorMessage.textContent = '';
  }

  if (state.notice) {
    el.noticeMessage.textContent = state.notice;
    el.noticeBanner.hidden = false;
  } else {
    el.noticeBanner.hidden = true;
    el.noticeMessage.textContent = '';
  }
}

function renderLobby(state) {
  const { configured, user, activeTab, busy } = state;
  el.configNoticeBanner.hidden = configured;
  el.createRoomBtn.disabled = !configured || busy;
  el.joinRoomBtn.disabled = !configured || busy;
  el.roomNameInput.disabled = !configured || busy;
  el.joinRoomIdInput.disabled = !configured || busy;

  el.lobbyAuthHint.hidden = Boolean(user) || !configured;

  if (activeTab?.videoId) {
    el.lobbyCurrentSongBox.hidden = false;
    const title = activeTab.title || `YouTube 影片 (${activeTab.videoId})`;
    el.lobbyCurrentSongTitle.textContent = title;
    el.lobbyCurrentSongTitle.title = title;
  } else {
    el.lobbyCurrentSongBox.hidden = true;
  }
}

function renderAiControls(state, ktv) {
  const localAudio = state.localAudioSettings || DEFAULT_SETTINGS;
  const aiStatus = state.aiStatus || {};
  const isAiEngine = localAudio.removalEngine === REMOVAL_ENGINES.AI;

  if (el.roomEngineDspBtn && el.roomEngineAiBtn) {
    el.roomEngineDspBtn.setAttribute('aria-pressed', String(!isAiEngine));
    el.roomEngineAiBtn.setAttribute('aria-pressed', String(isAiEngine));
  }
  if (el.roomDspStrengthGroup) {
    el.roomDspStrengthGroup.hidden = isAiEngine;
  }
  if (el.roomAiPanel) {
    el.roomAiPanel.hidden = !isAiEngine;
  }

  if (!isAiEngine) {
    return;
  }

  const activeModelId =
    localAudio.aiModelId || aiStatus.activeModelId || AI_MODEL_IDS.MDX_KARA;
  const isCached = controller.isModelCached(activeModelId);
  const aiState = aiStatus.state || 'idle';

  if (el.roomAiStatusBox) {
    el.roomAiStatusBox.dataset.aiState = aiState;
  }

  let statusText = '';
  let showProgress = false;
  let progressValue = null;
  let actionLabel = '';

  if (aiState === 'downloading') {
    showProgress = true;
    const dp = aiStatus.downloadProgress;
    if (dp && typeof dp.percent === 'number' && Number.isFinite(dp.percent)) {
      progressValue = Math.min(100, Math.max(0, Math.round(dp.percent)));
      statusText =
        dp.total > 0
          ? `下載 AI 模型中 ${progressValue}% · ${formatMb(dp.loaded)} / ${formatMb(dp.total)} MB`
          : `下載 AI 模型中 ${progressValue}%`;
    } else {
      statusText = '下載 AI 模型中…';
    }
  } else if (aiState === 'loading') {
    showProgress = true;
    statusText = '載入 AI 模型中…';
  } else if (aiState === 'warming') {
    showProgress = true;
    statusText = 'AI 暖機緩衝中…';
  } else if (aiState === 'ready') {
    const latency =
      typeof aiStatus.latencySec === 'number' &&
      Number.isFinite(aiStatus.latencySec) &&
      aiStatus.latencySec > 0
        ? aiStatus.latencySec.toFixed(1)
        : '2.0';
    if (!ktv.vocalRemovalEnabled) {
      statusText = 'AI 引擎就緒（開啟即時去人聲立即生效）';
    } else if (aiStatus.backend === 'webgpu') {
      statusText = `WebGPU 加速中 · 延遲 ~${latency}s`;
    } else if (aiStatus.backend === 'wasm') {
      statusText = `WASM CPU 模式 · 延遲 ~${latency}s`;
    } else {
      statusText = `AI 伴奏運行中 · 延遲 ~${latency}s`;
    }
  } else if (aiState === 'fallback') {
    statusText = aiStatus.fallbackReason
      ? `算力不足已自動切回 DSP（${aiStatus.fallbackReason}）`
      : '算力不足，已自動切回極速 DSP';
    actionLabel = '重試 AI';
  } else if (aiState === 'error') {
    statusText = aiStatus.error || 'AI 引擎發生錯誤';
    actionLabel = '重試';
  } else if (!isCached) {
    if (activeModelId === AI_MODEL_IDS.CUSTOM) {
      statusText = '尚未匯入本機 .onnx 模型（請至擴充彈窗匯入）';
    } else {
      const spec = getAiModelSpec(activeModelId);
      const approxMb =
        spec.sizeBytes > 0 ? Math.round(spec.sizeBytes / (1024 * 1024)) : 30;
      statusText = `尚未下載 AI 模型（約 ${approxMb} MB）`;
      actionLabel = '下載';
    }
  } else if (!state.activeTab?.active) {
    statusText = 'AI 模型已就緒（啟用本機音效後生效）';
  } else if (!ktv.vocalRemovalEnabled) {
    statusText = 'AI 模型已就緒（開啟即時去人聲即可使用）';
  } else {
    statusText = aiStatus.webgpuAvailable
      ? 'WebGPU 就緒 · 啟動 AI 伴奏中…'
      : 'AI 模型已就緒 · 啟動中…';
  }

  if (el.roomAiStatusText) {
    el.roomAiStatusText.textContent = statusText;
  }

  if (el.roomAiProgress) {
    el.roomAiProgress.hidden = !showProgress;
    if (showProgress) {
      if (progressValue === null) {
        el.roomAiProgress.removeAttribute('value');
      } else {
        el.roomAiProgress.value = progressValue;
      }
    }
  }

  if (el.roomAiActionBtn) {
    el.roomAiActionBtn.hidden = !actionLabel;
    if (actionLabel) {
      el.roomAiActionBtn.textContent = actionLabel;
    }
  }

  const mixPct = Math.round((localAudio.aiVocalMix ?? 0) * 100);
  if (el.roomAiVocalMix) {
    if (activeSliderId !== el.roomAiVocalMix.id) {
      el.roomAiVocalMix.value = String(mixPct);
    }
    const displayedPct = Number(el.roomAiVocalMix.value);
    if (el.roomAiVocalMixValue) {
      el.roomAiVocalMixValue.textContent = `${displayedPct}%`;
    }
    syncSliderVisual(el.roomAiVocalMix, `${displayedPct}%`);
    syncAiPresetButtons(displayedPct);
  }
}

function renderNowPlaying(state) {
  const { room, user, syncStatus, remoteVolume, rtcStatus } = state;
  const song = room?.currentSong || {};
  const videoId = song.videoId || '';
  const isController = canControlRoom(room, user?.uid);
  const ktv = sanitizeSettings(room?.ktvSettings || DEFAULT_SETTINGS);
  const isPlaying = room?.playback?.status === 'playing';
  const isListeningRemote = Boolean(
    room?.activeSingerUid && user && room.activeSingerUid !== user.uid,
  );

  // Sync status badge
  el.syncStatusBadge.dataset.sync = syncStatus || 'idle';
  el.syncStatusBadge.textContent = SYNC_LABELS[syncStatus] || SYNC_LABELS.idle;

  // Song thumbnail & meta
  if (videoId) {
    if (videoId !== lastThumbVideoId) {
      lastThumbVideoId = videoId;
      el.nowPlayingThumb.src = `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/hqdefault.jpg`;
      el.nowPlayingThumb.hidden = false;
      el.nowPlayingThumbFallback.hidden = true;
    }
    el.nowPlayingTitle.textContent = song.title || `YouTube 歌曲 (${videoId})`;
    el.nowPlayingTitle.title = el.nowPlayingTitle.textContent;
    el.nowPlayingRequester.textContent = song.requestedByName
      ? `點歌人：${song.requestedByName}`
      : '包廂播放中';
  } else {
    lastThumbVideoId = '';
    el.nowPlayingThumb.hidden = true;
    el.nowPlayingThumb.removeAttribute('src');
    el.nowPlayingThumbFallback.hidden = false;
    el.nowPlayingTitle.textContent = '尚未選擇歌曲';
    el.nowPlayingTitle.title = '';
    el.nowPlayingRequester.textContent = '從下方點歌單新增歌曲即可開始';
  }

  // Local audio engine status strip (hidden while listening to a remote singer stream)
  if (el.audioEngineStrip && el.audioEngineText && el.activateAudioBtn) {
    const tab = state.activeTab;
    const isAudioActive = Boolean(tab?.active);
    const isAiActive =
      state.localAudioSettings?.removalEngine === REMOVAL_ENGINES.AI &&
      ktv.vocalRemovalEnabled;
    el.audioEngineStrip.hidden = isListeningRemote;
    el.audioEngineStrip.dataset.active = String(isAudioActive);
    if (isAudioActive) {
      el.audioEngineText.textContent = isAiActive
        ? '本機音效已啟用・AI 伴奏與升降 Key 即時生效'
        : '本機音效引擎已啟用・去人聲與升降 Key 即時生效';
      el.activateAudioBtn.hidden = true;
    } else if (tab?.capturable === false) {
      el.audioEngineText.textContent = '請切換至 YouTube 分頁以啟用即時去人聲與升降 Key';
      el.activateAudioBtn.hidden = true;
    } else {
      el.audioEngineText.textContent = '本機音效未啟用（點擊右側按鈕或右上角擴充圖示授權）';
      el.activateAudioBtn.hidden = false;
    }
  }

  // Controller vs Listener UI
  el.controllerControls.hidden = !isController;
  el.listenerControls.hidden = isController;

  if (isController) {
    el.playPauseBtn.textContent = isPlaying ? '暫停' : '播放';
    const hasNext = state.queue.some((item) => item.status === 'queued');
    el.nextSongBtn.disabled = !hasNext;

    el.roomVocalToggle.checked = ktv.vocalRemovalEnabled;
    const vocalPct = Math.round(ktv.vocalStrength * 100);
    if (activeSliderId !== el.roomVocalStrength.id) {
      el.roomVocalStrength.value = String(vocalPct);
    }
    el.roomVocalStrengthValue.textContent = `${vocalPct}%`;
    syncSliderVisual(el.roomVocalStrength, `${vocalPct}%`);

    renderAiControls(state, ktv);

    const pitchLabel = formatPitchLabel(ktv.pitchSemitones);
    el.roomPitchReadout.textContent = pitchLabel;
    el.roomPitchDown.disabled = ktv.pitchSemitones <= -12;
    el.roomPitchUp.disabled = ktv.pitchSemitones >= 12;
    if (activeSliderId !== el.roomPitchSlider.id) {
      el.roomPitchSlider.value = String(ktv.pitchSemitones);
    }
    syncSliderVisual(el.roomPitchSlider, pitchLabel);
  } else {
    const vocalPct = Math.round(ktv.vocalStrength * 100);
    el.listenerVocalPill.textContent = ktv.vocalRemovalEnabled
      ? `去人聲：開啟 (${vocalPct}%)`
      : '去人聲：關閉';
    el.listenerPitchPill.textContent = `音調：${formatPitchLabel(ktv.pitchSemitones)}`;

    const volPct = Math.round(remoteVolume * 100);
    if (activeSliderId !== el.remoteVolumeSlider.id) {
      el.remoteVolumeSlider.value = String(volPct);
    }
    el.remoteVolumeValue.textContent = `${volPct}%`;
    el.remoteVolumeSlider.disabled = !isListeningRemote;
    syncSliderVisual(el.remoteVolumeSlider, `${volPct}%`);

    if (isListeningRemote) {
      const rtcStateText =
        rtcStatus.state === 'connected'
          ? '已連線主唱即時歌聲（本地影片已自動靜音同步）。'
          : '正在連線主唱即時歌聲…（本地影片已自動靜音同步）';
      el.listenerAudioHint.textContent = rtcStateText;
    } else {
      el.listenerAudioHint.textContent = '目前無人上麥，待主唱開麥後可在此調整歌聲串流音量。';
    }
  }
}

function renderMicStage(state) {
  const { room, user, members, rtcStatus, micSettings, pendingMicPermission } = state;
  if (!room || !user) return;

  const memberNameByUid = new Map(
    members.map((m) => [m.uid || m.id, m.displayName || '歌友']),
  );

  const singerUid = room.activeSingerUid || '';
  const isMeSinging = Boolean(singerUid && singerUid === user.uid);
  const isHost = room.hostUid === user.uid;
  const micQueue = Array.isArray(room.micQueue) ? room.micQueue : [];
  const myQueueIndex = micQueue.indexOf(user.uid);
  const isQueued = myQueueIndex !== -1;

  el.micStageCard.dataset.stageState = singerUid ? 'singing' : 'open';
  el.stageLivePill.hidden = !singerUid;

  if (singerUid) {
    const sourceLabel =
      CLIENT_TYPE_LABELS[room.activeSingerSource] || '包廂裝置';
    const singerLabel = isMeSinging
      ? '你正在舞台獻唱中！'
      : `目前主唱：${room.activeSingerName || '歌友'}`;
    el.stageSingerText.textContent = singerLabel;
    el.stageSubText.textContent = isMeSinging
      ? `來源：${sourceLabel}・已向包廂廣播去人聲伴奏與歌聲`
      : `來源：${sourceLabel}・同步收聽主唱即時演出`;
  } else if (micQueue.length > 0 && micQueue[0] === user.uid) {
    el.stageSingerText.textContent = '輪到你上麥了！';
    el.stageSubText.textContent = '舞台已空閒，點擊下方「立即上麥開唱」開始演出。';
  } else {
    el.stageSingerText.textContent = '目前舞台空閒，快來搶麥！';
    el.stageSubText.textContent = '';
  }

  // Mic queue chips
  if (micQueue.length > 0) {
    el.micQueueStrip.hidden = false;
    el.micQueueChips.textContent = '';
    micQueue.forEach((uid, idx) => {
      const chip = document.createElement('span');
      chip.className = uid === user.uid ? 'mic-chip is-me' : 'mic-chip';
      const label = uid === user.uid ? '我' : memberNameByUid.get(uid) || '歌友';
      chip.textContent = `#${idx + 1} ${label}`;
      el.micQueueChips.appendChild(chip);
    });
  } else {
    el.micQueueStrip.hidden = true;
    el.micQueueChips.textContent = '';
  }

  // Stage action buttons
  el.toggleMicQueueBtn.hidden = isMeSinging;
  el.toggleMicQueueBtn.textContent = isQueued
    ? `退出排麥 (#${myQueueIndex + 1})`
    : '加入排麥';

  const canClaimNow = !singerUid || isHost;
  el.claimStageBtn.hidden = isMeSinging;
  el.claimStageBtn.disabled = !canClaimNow;
  el.claimStageBtn.textContent =
    singerUid && isHost && !isMeSinging ? '房主接麥開唱' : '立即上麥開唱';

  el.stepDownBtn.hidden = !(isMeSinging || (isHost && Boolean(singerUid)));
  el.stepDownBtn.textContent = isMeSinging ? '下麥' : '請目前主唱下麥';

  // Singer mixer deck
  el.singerMixerDeck.hidden = !isMeSinging;
  if (isMeSinging) {
    el.micPermBanner.hidden = !pendingMicPermission;
    el.broadcastPeerCount.textContent = `目前聽眾：${rtcStatus.peerCount || 0} 人`;

    el.micMuteBtn.setAttribute('aria-pressed', String(micSettings.micMuted));
    el.micMuteBtn.textContent = micSettings.micMuted ? '麥克風已靜音' : '麥克風開啟中';

    const gainPct = Math.round(micSettings.micGain * 100);
    if (activeSliderId !== el.micGainSlider.id) {
      el.micGainSlider.value = String(gainPct);
    }
    el.micGainValue.textContent = `${gainPct}%`;
    syncSliderVisual(el.micGainSlider, `${gainPct}%`);

    const reverbPct = Math.round(micSettings.reverbMix * 100);
    if (activeSliderId !== el.micReverbSlider.id) {
      el.micReverbSlider.value = String(reverbPct);
    }
    el.micReverbValue.textContent = `${reverbPct}%`;
    syncSliderVisual(el.micReverbSlider, `${reverbPct}%`);

    el.micMonitorToggle.checked = micSettings.monitorSelf;
  }
}

function renderQueueTab(state) {
  const { room, user, queue, activeTab } = state;
  const isController = canControlRoom(room, user?.uid);
  const visibleItems = queue.filter((item) => item.status !== 'played');

  el.tabQueueCount.textContent = String(visibleItems.length);

  if (activeTab?.videoId) {
    const shortTitle = (activeTab.title || activeTab.videoId).slice(0, 22);
    el.addCurrentTabBtn.textContent = `＋ 加入目前歌曲：${shortTitle}`;
    el.addCurrentTabBtn.disabled = false;
  } else {
    el.addCurrentTabBtn.textContent = '＋ 加入目前 YouTube 歌曲（請先切換至 YouTube）';
    el.addCurrentTabBtn.disabled = false;
  }

  el.queueList.textContent = '';
  el.queueEmpty.hidden = visibleItems.length > 0;

  for (const item of visibleItems) {
    const li = document.createElement('li');
    const isPlayingItem =
      item.status === 'playing' ||
      (room?.currentSong?.queueItemId && room.currentSong.queueItemId === item.id);
    li.className = isPlayingItem ? 'list-row is-playing' : 'list-row';

    const main = document.createElement('div');
    main.className = 'list-row-main';

    const textWrap = document.createElement('div');
    textWrap.className = 'list-row-text';

    const titleEl = document.createElement('p');
    titleEl.className = 'list-row-title';
    titleEl.textContent = item.title || item.videoId;
    titleEl.title = titleEl.textContent;

    const subEl = document.createElement('p');
    subEl.className = 'list-row-sub';
    if (isPlayingItem) {
      const playingTag = document.createElement('span');
      playingTag.className = 'mini-tag tag-playing';
      playingTag.textContent = '播放中';
      subEl.appendChild(playingTag);
    }
    const reqSpan = document.createElement('span');
    reqSpan.textContent = `點歌：${item.requestedByName || '歌友'}`;
    subEl.appendChild(reqSpan);

    if (typeof item.pitchSemitones === 'number' && item.pitchSemitones !== 0) {
      const keyTag = document.createElement('span');
      keyTag.className = 'mini-tag';
      keyTag.textContent = formatPitchLabel(item.pitchSemitones);
      subEl.appendChild(keyTag);
    }

    textWrap.appendChild(titleEl);
    textWrap.appendChild(subEl);
    main.appendChild(textWrap);
    li.appendChild(main);

    const actions = document.createElement('div');
    actions.className = 'list-row-actions';

    if (isController && !isPlayingItem) {
      const playBtn = document.createElement('button');
      playBtn.type = 'button';
      playBtn.className = 'btn-outline-sm';
      playBtn.textContent = '播放';
      playBtn.addEventListener('click', () => {
        void controller.playQueueItem(item.id);
      });
      actions.appendChild(playBtn);
    }

    const canRemove = isController || (user && item.requestedByUid === user.uid);
    if (canRemove) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-ghost-xs';
      delBtn.textContent = '移除';
      delBtn.setAttribute('aria-label', `從點歌單移除 ${item.title || item.videoId}`);
      delBtn.addEventListener('click', () => {
        void controller.removeQueueItem(item.id);
      });
      actions.appendChild(delBtn);
    }

    if (actions.childElementCount > 0) {
      li.appendChild(actions);
    }
    el.queueList.appendChild(li);
  }
}

function renderMembersTab(state) {
  const { room, user, members } = state;
  el.tabMembersCount.textContent = String(members.length);
  el.membersList.textContent = '';
  el.membersEmpty.hidden = members.length > 0;

  const sorted = [...members].sort((a, b) => {
    const aUid = a.uid || a.id;
    const bUid = b.uid || b.id;
    const aScore =
      (aUid === room?.hostUid ? 2 : 0) + (aUid === room?.activeSingerUid ? 1 : 0);
    const bScore =
      (bUid === room?.hostUid ? 2 : 0) + (bUid === room?.activeSingerUid ? 1 : 0);
    return bScore - aScore;
  });

  for (const member of sorted) {
    const uid = member.uid || member.id;
    const li = document.createElement('li');
    li.className = 'list-row';

    const main = document.createElement('div');
    main.className = 'list-row-main';

    const avatar = document.createElement('span');
    avatar.className = 'avatar-circle avatar-md';
    avatar.setAttribute('aria-hidden', 'true');
    renderAvatar(avatar, member.displayName || '歌友', member.photoURL);

    const textWrap = document.createElement('div');
    textWrap.className = 'list-row-text';

    const nameEl = document.createElement('p');
    nameEl.className = 'list-row-title';
    nameEl.textContent =
      uid === user?.uid
        ? `${member.displayName || '歌友'}（我）`
        : member.displayName || '歌友';

    const tagsEl = document.createElement('p');
    tagsEl.className = 'list-row-sub';

    const clientTag = document.createElement('span');
    clientTag.className = 'mini-tag';
    clientTag.textContent = CLIENT_TYPE_LABELS[member.clientType] || '裝置';
    tagsEl.appendChild(clientTag);

    if (uid === room?.hostUid) {
      const hostTag = document.createElement('span');
      hostTag.className = 'mini-tag tag-host';
      hostTag.textContent = '房主';
      tagsEl.appendChild(hostTag);
    }
    if (uid === room?.activeSingerUid) {
      const singerTag = document.createElement('span');
      singerTag.className = 'mini-tag tag-singer';
      singerTag.textContent = '主唱中';
      tagsEl.appendChild(singerTag);
    }

    textWrap.appendChild(nameEl);
    textWrap.appendChild(tagsEl);
    main.appendChild(avatar);
    main.appendChild(textWrap);
    li.appendChild(main);
    el.membersList.appendChild(li);
  }
}

function renderReactionsTab(state) {
  const { reactions } = state;
  const key = reactions.map((r) => r.id).join(',');
  if (key === lastRenderedReactionsKey) {
    el.reactionsEmpty.hidden = reactions.length > 0;
    return;
  }
  lastRenderedReactionsKey = key;

  el.reactionsList.textContent = '';
  el.reactionsEmpty.hidden = reactions.length > 0;

  for (const item of reactions) {
    const li = document.createElement('li');
    li.className = 'reaction-item';

    const sender = document.createElement('span');
    sender.className = 'reaction-sender';
    sender.textContent = item.senderName || '歌友';
    li.appendChild(sender);

    if (item.emoji) {
      const emoji = document.createElement('span');
      emoji.className = 'reaction-emoji';
      emoji.textContent = item.emoji;
      li.appendChild(emoji);
    }

    if (item.text) {
      const text = document.createElement('span');
      text.className = 'reaction-text';
      text.textContent = item.text;
      li.appendChild(text);
    }

    el.reactionsList.appendChild(li);
  }

  el.reactionsList.scrollTop = el.reactionsList.scrollHeight;
}

function renderRoom(state) {
  const { room, roomId, members } = state;
  const displayRoomId = room?.roomId || roomId || '------';
  el.roomNameHeading.textContent = room?.name || 'K 歌包廂';
  el.roomNameHeading.title = el.roomNameHeading.textContent;
  el.roomIdCode.textContent = displayRoomId;

  const memberCount = Math.max(
    members.length,
    Array.isArray(room?.memberIds) ? room.memberIds.length : 1,
  );
  el.roomMemberCount.textContent = `${memberCount} 人在線`;
  el.copyInviteBtn.disabled = !controller.getInviteUrl();

  renderNowPlaying(state);
  renderMicStage(state);
  renderQueueTab(state);
  renderMembersTab(state);
  renderReactionsTab(state);
}

function render(state) {
  const inRoom = Boolean(state.roomId && state.room);
  el.shell.dataset.view = inRoom ? 'room' : 'lobby';
  el.lobbyView.hidden = inRoom;
  el.roomView.hidden = !inRoom;

  renderHeader(state);
  renderBanners(state);

  if (inRoom) {
    renderRoom(state);
  } else {
    renderLobby(state);
  }
}

function bindEvents() {
  // Auth header
  el.headerSignInBtn.addEventListener('click', () => {
    void controller.signIn().catch(() => {});
  });
  el.headerSignOutBtn.addEventListener('click', () => {
    void controller.signOut();
  });
  el.dismissErrorBtn.addEventListener('click', () => {
    controller.clearError();
  });

  // Thumbnail fallback on error
  el.nowPlayingThumb.addEventListener('error', () => {
    el.nowPlayingThumb.hidden = true;
    el.nowPlayingThumbFallback.hidden = false;
  });

  // Lobby: Create room
  el.createRoomForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void controller.createRoom({
      roomName: el.roomNameInput.value,
      includeCurrentSong: el.includeCurrentSong.checked,
    });
  });

  // Lobby: Join room
  el.joinRoomIdInput.addEventListener('input', () => {
    const normalized = normalizeRoomId(el.joinRoomIdInput.value).slice(0, 6);
    if (el.joinRoomIdInput.value !== normalized) {
      el.joinRoomIdInput.value = normalized;
    }
  });
  el.joinRoomForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void controller.joinRoom(el.joinRoomIdInput.value);
  });

  // Room Header actions
  el.leaveRoomBtn.addEventListener('click', () => {
    void controller.leaveRoom();
  });
  el.copyIdBtn.addEventListener('click', () => {
    const code = el.roomIdCode.textContent?.trim() || '';
    if (code && code !== '------') {
      void copyText(code, `已複製房間 ID：${code}`);
    }
  });
  el.copyInviteBtn.addEventListener('click', () => {
    const url = controller.getInviteUrl();
    if (url) {
      void copyText(url, '已複製網頁邀請連結，可傳給沒裝擴充功能的朋友！');
    } else {
      controller.setError('尚未設定網頁邀請連結網址。');
    }
  });

  // Now Playing & KTV controls
  if (el.activateAudioBtn) {
    el.activateAudioBtn.addEventListener('click', () => {
      void controller.activateLocalAudio();
    });
  }
  el.playPauseBtn.addEventListener('click', () => {
    void controller.togglePlayPause();
  });
  el.nextSongBtn.addEventListener('click', () => {
    void controller.playNextSong();
  });

  el.roomVocalToggle.addEventListener('change', () => {
    void controller.updateKtvSettings({
      vocalRemovalEnabled: el.roomVocalToggle.checked,
    });
  });

  if (el.roomEngineDspBtn) {
    el.roomEngineDspBtn.addEventListener('click', () => {
      void controller.setRemovalEngine(REMOVAL_ENGINES.DSP);
    });
  }
  if (el.roomEngineAiBtn) {
    el.roomEngineAiBtn.addEventListener('click', () => {
      void controller.setRemovalEngine(REMOVAL_ENGINES.AI);
    });
  }
  if (el.roomAiActionBtn) {
    el.roomAiActionBtn.addEventListener('click', () => {
      void controller.setRemovalEngine(REMOVAL_ENGINES.AI);
    });
  }

  el.roomVocalStrength.addEventListener('pointerdown', () => {
    activeSliderId = el.roomVocalStrength.id;
  });
  el.roomVocalStrength.addEventListener('input', () => {
    const pct = Number(el.roomVocalStrength.value);
    el.roomVocalStrengthValue.textContent = `${pct}%`;
    syncSliderVisual(el.roomVocalStrength, `${pct}%`);
    queueKtvPatch({ vocalStrength: pct / 100 });
  });
  el.roomVocalStrength.addEventListener('change', () => {
    activeSliderId = null;
    const pct = Number(el.roomVocalStrength.value);
    syncSliderVisual(el.roomVocalStrength, `${pct}%`);
    void controller.updateKtvSettings({ vocalStrength: pct / 100 });
  });

  if (el.roomAiVocalMix) {
    el.roomAiVocalMix.addEventListener('pointerdown', () => {
      activeSliderId = el.roomAiVocalMix.id;
    });
    el.roomAiVocalMix.addEventListener('input', () => {
      const pct = Number(el.roomAiVocalMix.value);
      if (el.roomAiVocalMixValue) {
        el.roomAiVocalMixValue.textContent = `${pct}%`;
      }
      syncSliderVisual(el.roomAiVocalMix, `${pct}%`);
      syncAiPresetButtons(pct);
      queueAiMix(pct / 100);
    });
    el.roomAiVocalMix.addEventListener('change', () => {
      activeSliderId = null;
      if (aiMixThrottleTimer) {
        clearTimeout(aiMixThrottleTimer);
        aiMixThrottleTimer = null;
      }
      pendingAiMix = null;
      const pct = Number(el.roomAiVocalMix.value);
      if (el.roomAiVocalMixValue) {
        el.roomAiVocalMixValue.textContent = `${pct}%`;
      }
      syncSliderVisual(el.roomAiVocalMix, `${pct}%`);
      syncAiPresetButtons(pct);
      void controller.setAiVocalMix(pct / 100);
    });
  }

  for (const btn of el.roomAiPresetButtons) {
    btn.addEventListener('click', () => {
      const pct = Number(btn.dataset.aiMix);
      if (!Number.isFinite(pct)) return;
      if (aiMixThrottleTimer) {
        clearTimeout(aiMixThrottleTimer);
        aiMixThrottleTimer = null;
      }
      pendingAiMix = null;
      if (el.roomAiVocalMix) {
        el.roomAiVocalMix.value = String(pct);
        syncSliderVisual(el.roomAiVocalMix, `${pct}%`);
      }
      if (el.roomAiVocalMixValue) {
        el.roomAiVocalMixValue.textContent = `${pct}%`;
      }
      syncAiPresetButtons(pct);
      void controller.setAiVocalMix(pct / 100);
    });
  }

  el.roomPitchDown.addEventListener('click', () => {
    const cur = sanitizeSettings(controller.getState().room?.ktvSettings).pitchSemitones;
    void controller.updateKtvSettings({ pitchSemitones: Math.max(-12, cur - 1) });
  });
  el.roomPitchUp.addEventListener('click', () => {
    const cur = sanitizeSettings(controller.getState().room?.ktvSettings).pitchSemitones;
    void controller.updateKtvSettings({ pitchSemitones: Math.min(12, cur + 1) });
  });
  el.roomPitchReset.addEventListener('click', () => {
    void controller.updateKtvSettings({ pitchSemitones: 0 });
  });

  el.roomPitchSlider.addEventListener('pointerdown', () => {
    activeSliderId = el.roomPitchSlider.id;
  });
  el.roomPitchSlider.addEventListener('input', () => {
    const pitch = Number(el.roomPitchSlider.value);
    const label = formatPitchLabel(pitch);
    el.roomPitchReadout.textContent = label;
    syncSliderVisual(el.roomPitchSlider, label);
    queueKtvPatch({ pitchSemitones: pitch });
  });
  el.roomPitchSlider.addEventListener('change', () => {
    activeSliderId = null;
    const pitch = Number(el.roomPitchSlider.value);
    syncSliderVisual(el.roomPitchSlider, formatPitchLabel(pitch));
    void controller.updateKtvSettings({ pitchSemitones: pitch });
  });

  // Listener remote volume
  el.remoteVolumeSlider.addEventListener('pointerdown', () => {
    activeSliderId = el.remoteVolumeSlider.id;
  });
  el.remoteVolumeSlider.addEventListener('input', () => {
    const pct = Number(el.remoteVolumeSlider.value);
    el.remoteVolumeValue.textContent = `${pct}%`;
    syncSliderVisual(el.remoteVolumeSlider, `${pct}%`);
    void controller.setRemoteVolume(pct / 100);
  });
  el.remoteVolumeSlider.addEventListener('change', () => {
    activeSliderId = null;
  });

  // Mic Stage actions
  el.toggleMicQueueBtn.addEventListener('click', () => {
    void controller.toggleMicQueue();
  });
  el.claimStageBtn.addEventListener('click', () => {
    void controller.claimStage();
  });
  el.stepDownBtn.addEventListener('click', () => {
    void controller.stepDownStage();
  });
  el.openMicSetupBtn.addEventListener('click', () => {
    void controller.openMicSetupManually();
  });

  el.micMuteBtn.addEventListener('click', () => {
    const curMuted = controller.getState().micSettings.micMuted;
    void controller.updateMicSettings({ micMuted: !curMuted });
  });

  el.micGainSlider.addEventListener('pointerdown', () => {
    activeSliderId = el.micGainSlider.id;
  });
  el.micGainSlider.addEventListener('input', () => {
    const pct = Number(el.micGainSlider.value);
    el.micGainValue.textContent = `${pct}%`;
    syncSliderVisual(el.micGainSlider, `${pct}%`);
    queueMicPatch({ micGain: pct / 100 });
  });
  el.micGainSlider.addEventListener('change', () => {
    activeSliderId = null;
    void controller.updateMicSettings({
      micGain: Number(el.micGainSlider.value) / 100,
    });
  });

  el.micReverbSlider.addEventListener('pointerdown', () => {
    activeSliderId = el.micReverbSlider.id;
  });
  el.micReverbSlider.addEventListener('input', () => {
    const pct = Number(el.micReverbSlider.value);
    el.micReverbValue.textContent = `${pct}%`;
    syncSliderVisual(el.micReverbSlider, `${pct}%`);
    queueMicPatch({ reverbMix: pct / 100 });
  });
  el.micReverbSlider.addEventListener('change', () => {
    activeSliderId = null;
    void controller.updateMicSettings({
      reverbMix: Number(el.micReverbSlider.value) / 100,
    });
  });

  el.micMonitorToggle.addEventListener('change', () => {
    void controller.updateMicSettings({
      monitorSelf: el.micMonitorToggle.checked,
    });
  });

  // Global slider pointerup safety reset
  window.addEventListener('pointerup', () => {
    activeSliderId = null;
  });

  // Accessible tabs (click + Left/Right/Home/End keyboard nav)
  el.tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => {
      selectTab(index);
    });
    tab.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        const next = (index + 1) % el.tabs.length;
        selectTab(next);
        el.tabs[next].focus();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        const prev = (index - 1 + el.tabs.length) % el.tabs.length;
        selectTab(prev);
        el.tabs[prev].focus();
      } else if (event.key === 'Home') {
        event.preventDefault();
        selectTab(0);
        el.tabs[0].focus();
      } else if (event.key === 'End') {
        event.preventDefault();
        const last = el.tabs.length - 1;
        selectTab(last);
        el.tabs[last].focus();
      }
    });
  });

  // Queue actions
  el.addCurrentTabBtn.addEventListener('click', () => {
    void controller.addCurrentTabToQueue();
  });
  el.addSongForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const raw = el.songUrlInput.value.trim();
    if (!raw) return;
    const ok = await controller.addSongToQueue({ urlOrId: raw });
    if (ok) {
      el.songUrlInput.value = '';
    }
  });

  // Reactions actions
  for (const btn of el.emojiButtons) {
    btn.addEventListener('click', () => {
      const emoji = btn.dataset.emoji || '';
      if (emoji) {
        void controller.sendReaction({ emoji });
      }
    });
  }
  el.reactionForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const text = el.reactionTextInput.value.trim();
    if (!text) return;
    const ok = await controller.sendReaction({ text });
    if (ok) {
      el.reactionTextInput.value = '';
    }
  });

  // Initialize slider progress CSS vars
  for (const slider of [
    el.roomVocalStrength,
    el.roomAiVocalMix,
    el.roomPitchSlider,
    el.remoteVolumeSlider,
    el.micGainSlider,
    el.micReverbSlider,
  ]) {
    syncSliderVisual(slider);
  }
}

bindEvents();
void controller.init();
