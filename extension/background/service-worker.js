import {
  CAPTURE_STATES,
  DEFAULT_SETTINGS,
  MSG,
  OFFSCREEN_PATH,
  REMOVAL_ENGINES,
  TARGETS,
  isDefaultSettings,
  sanitizeSettings,
} from '../shared/constants.js';
import {
  cleanYouTubeTitle,
  getPageKind,
  isCapturableUrl,
  parseYouTubeVideoId,
} from '../shared/youtube.js';
import {
  deleteSongMemory,
  getSongMemory,
  saveSongMemory,
} from '../shared/song-memory.js';
import {
  canTransition,
  computeNextSongSettings,
  formatBadgeText,
  getBadgeColor,
} from '../shared/state-helpers.js';

const SESSION_STORAGE_KEY = 'tabSessions';
const OFFSCREEN_PING_RETRIES = 5;
const OFFSCREEN_PING_DELAY_MS = 50;

// In-flight deduplication handles only (never store persistent tab/capture state in globals).
let offscreenCreatePromise = null;
let sessionWriteChain = null;
let aiDownloadInFlightCount = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeTabId(tabId) {
  if (
    tabId === null ||
    tabId === undefined ||
    typeof tabId === 'boolean' ||
    (typeof tabId === 'string' && tabId.trim() === '')
  ) {
    return null;
  }
  const num = Number(tabId);
  return Number.isInteger(num) && num >= 0 ? num : null;
}

function formatCaptureError(err) {
  const raw =
    typeof err === 'string'
      ? err.trim()
      : typeof err?.message === 'string'
        ? err.message.trim()
        : '';

  if (raw && /[\u4e00-\u9fff]/.test(raw)) {
    return raw;
  }

  const lower = raw.toLowerCase();
  if (
    lower.includes('active stream') ||
    lower.includes('already being captured') ||
    lower.includes('already captured')
  ) {
    return '此分頁正在被其他程式擷取音訊，請先停止後再試。';
  }
  if (
    lower.includes('chrome pages cannot be captured') ||
    (lower.includes('chrome://') && lower.includes('capture'))
  ) {
    return 'Chrome 內建頁面無法擷取音訊，請切換至一般網頁或 YouTube 分頁。';
  }
  if (lower.includes('extension has not been invoked') || lower.includes('activetab')) {
    return '瀏覽器要求先授權目前分頁，請點擊擴充功能圖示後再試。';
  }
  if (lower.includes('notallowederror') || lower.includes('permission')) {
    return '無法取得分頁音訊權限，請確認分頁未受限後再試。';
  }
  if (lower.includes('no tab with id') || lower.includes('tab not found')) {
    return '找不到目標分頁，請重新開啟分頁後再試。';
  }
  if (lower.includes('receiving end does not exist') || lower.includes('offscreen')) {
    return '音訊處理引擎尚未就緒，請再試一次。';
  }

  return raw ? `音訊處理啟動失敗：${raw}` : '音訊處理啟動失敗，請稍後再試。';
}

// ---------------------------------------------------------------------------
// Session Storage Helpers (chrome.storage.session -> 'tabSessions')
// ---------------------------------------------------------------------------

function normalizeSessionEntry(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const validStates = new Set(Object.values(CAPTURE_STATES));
  const captureState = validStates.has(raw.captureState)
    ? raw.captureState
    : CAPTURE_STATES.IDLE;
  return {
    captureState,
    settings: sanitizeSettings(raw.settings),
    videoId: typeof raw.videoId === 'string' ? raw.videoId : null,
    title: typeof raw.title === 'string' ? raw.title : '',
    lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
  };
}

async function readTabSessions() {
  const stored = await chrome.storage.session.get(SESSION_STORAGE_KEY);
  const map = stored?.[SESSION_STORAGE_KEY];
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    return {};
  }
  const normalized = {};
  for (const [key, value] of Object.entries(map)) {
    const entry = normalizeSessionEntry(value);
    if (entry) {
      normalized[key] = entry;
    }
  }
  return normalized;
}

async function getTabSession(tabId) {
  const id = normalizeTabId(tabId);
  if (id === null) {
    return null;
  }
  const sessions = await readTabSessions();
  return sessions[String(id)] ?? null;
}

async function mutateTabSessions(mutator) {
  const previous = sessionWriteChain;
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  sessionWriteChain = current;

  if (previous) {
    await previous;
  }

  try {
    const sessions = await readTabSessions();
    const result = await mutator(sessions);
    await chrome.storage.session.set({ [SESSION_STORAGE_KEY]: sessions });
    return result;
  } finally {
    if (sessionWriteChain === current) {
      sessionWriteChain = null;
    }
    release();
  }
}

// ---------------------------------------------------------------------------
// Per-Tab Badge & Popup Broadcast Helpers
// ---------------------------------------------------------------------------

async function updateTabBadge(tabId, active, settings) {
  const id = normalizeTabId(tabId);
  if (id === null) {
    return;
  }
  const text = formatBadgeText(active, settings);
  const color = getBadgeColor(active, settings);
  try {
    await chrome.action.setBadgeText({ tabId: id, text });
    if (text) {
      await chrome.action.setBadgeBackgroundColor({ tabId: id, color });
      if (typeof chrome.action.setBadgeTextColor === 'function') {
        await chrome.action.setBadgeTextColor({ tabId: id, color: '#FFFFFF' });
      }
    }
  } catch {
    // Tab may have closed before the badge update finished.
  }
}

async function broadcastStateChanged(statePayload) {
  if (!statePayload || normalizeTabId(statePayload.tabId) === null) {
    return;
  }
  for (const target of [TARGETS.POPUP, TARGETS.SIDEPANEL]) {
    try {
      await chrome.runtime.sendMessage({
        target,
        type: MSG.STATE_CHANGED,
        ...statePayload,
        state: statePayload,
      });
    } catch {
      // Expected when the popup or side panel is not currently open.
    }
  }
}

// ---------------------------------------------------------------------------
// Offscreen Document Lifecycle (Singleton + Race-Free)
// ---------------------------------------------------------------------------

async function hasOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_PATH);
  if (typeof chrome.runtime.getContexts === 'function') {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl],
    });
    return contexts.length > 0;
  }
  return false;
}

function extractActiveTabIds(response) {
  const rawList = Array.isArray(response?.activeTabIds)
    ? response.activeTabIds
    : Array.isArray(response?.tabIds)
      ? response.tabIds
      : null;
  if (!rawList) {
    return null;
  }
  return rawList.map(normalizeTabId).filter((id) => id !== null);
}

async function pingOffscreen(
  retries = OFFSCREEN_PING_RETRIES,
  delayMs = OFFSCREEN_PING_DELAY_MS,
) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await chrome.runtime.sendMessage({
        target: TARGETS.OFFSCREEN,
        type: MSG.PING,
      });
      if (response?.ok) {
        return response;
      }
      lastError = new Error(response?.error || 'Offscreen ping returned non-ok.');
    } catch (err) {
      lastError = err;
    }
    if (attempt < retries) {
      await sleep(delayMs);
    }
  }
  throw lastError || new Error('Offscreen document failed readiness check.');
}

async function createOffscreenOnce() {
  if (await hasOffscreenDocument()) {
    return;
  }
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK', 'WEB_RTC'],
      justification:
        'Capture and process tab audio for real-time vocal removal, pitch shifting, microphone KTV reverb, and WebRTC room streaming.',
    });
  } catch (err) {
    const msg = String(err?.message ?? err ?? '');
    if (!msg.includes('Only a single offscreen document')) {
      throw err;
    }
  }
}

async function ensureOffscreenDocument() {
  if (!(await hasOffscreenDocument())) {
    let pending = offscreenCreatePromise;
    if (!pending) {
      pending = createOffscreenOnce();
      offscreenCreatePromise = pending;
    }
    try {
      await pending;
    } finally {
      if (offscreenCreatePromise === pending) {
        offscreenCreatePromise = null;
      }
    }
  }
  await pingOffscreen(OFFSCREEN_PING_RETRIES, OFFSCREEN_PING_DELAY_MS);
}

async function getOffscreenActiveTabIds() {
  if (!(await hasOffscreenDocument())) {
    return [];
  }
  try {
    const response = await chrome.runtime.sendMessage({
      target: TARGETS.OFFSCREEN,
      type: MSG.GET_ACTIVE_TABS,
    });
    const ids = extractActiveTabIds(response);
    if (ids !== null) {
      return ids;
    }
  } catch {
    // Fallback to PING below.
  }

  try {
    const pingRes = await pingOffscreen(1, 30);
    const ids = extractActiveTabIds(pingRes);
    if (ids !== null) {
      return ids;
    }
  } catch {
    // Offscreen unavailable.
  }
  return [];
}

async function isOffscreenRtcActive(pingRes = null) {
  if (typeof pingRes?.rtcActive === 'boolean') {
    return pingRes.rtcActive;
  }
  if (!(await hasOffscreenDocument())) {
    return false;
  }
  try {
    const statusRes = await chrome.runtime.sendMessage({
      target: TARGETS.OFFSCREEN,
      type: MSG.GET_RTC_STATUS,
    });
    if (typeof statusRes?.rtcActive === 'boolean') {
      return statusRes.rtcActive;
    }
    if (typeof statusRes?.role === 'string' && statusRes.role !== 'idle') {
      return true;
    }
  } catch {
    // Offscreen unreachable or does not report RTC status.
  }
  return false;
}

function hasBusyOrActiveSession(sessions) {
  return Object.values(sessions).some(
    (entry) =>
      entry &&
      (entry.captureState === CAPTURE_STATES.ACTIVE ||
        entry.captureState === CAPTURE_STATES.STARTING ||
        entry.captureState === CAPTURE_STATES.STOPPING),
  );
}

async function maybeCloseOffscreenDocument() {
  if (aiDownloadInFlightCount > 0) {
    return;
  }

  const sessions = await readTabSessions();
  if (hasBusyOrActiveSession(sessions)) {
    return;
  }

  if (!(await hasOffscreenDocument())) {
    return;
  }

  let activeTabIds = null;
  let rtcActive = false;
  let aiDownloading = false;
  try {
    const pingRes = await chrome.runtime.sendMessage({
      target: TARGETS.OFFSCREEN,
      type: MSG.PING,
    });
    activeTabIds = extractActiveTabIds(pingRes);
    if (activeTabIds === null) {
      activeTabIds = await getOffscreenActiveTabIds();
    }
    rtcActive = await isOffscreenRtcActive(pingRes);
    aiDownloading = Boolean(pingRes?.aiDownloading);
  } catch {
    // If offscreen is unreachable, treat as having no active pipelines.
    activeTabIds = [];
    rtcActive = false;
    aiDownloading = false;
  }

  if (activeTabIds.length > 0 || rtcActive || aiDownloading || aiDownloadInFlightCount > 0) {
    return;
  }

  // Re-check sessions right before closing to avoid racing with a new start.
  const latestSessions = await readTabSessions();
  if (hasBusyOrActiveSession(latestSessions) || aiDownloadInFlightCount > 0) {
    return;
  }

  try {
    await chrome.offscreen.closeDocument();
  } catch {
    // Ignore if already closed.
  }
}

// ---------------------------------------------------------------------------
// Tab Resolution & State Reconciliation
// ---------------------------------------------------------------------------

async function resolveTargetTab(requestedTabId) {
  const explicitId = normalizeTabId(requestedTabId);
  if (explicitId !== null) {
    try {
      return await chrome.tabs.get(explicitId);
    } catch {
      return null;
    }
  }

  try {
    const [activeTab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (activeTab) {
      return activeTab;
    }
    const [lastFocusedTab] = await chrome.tabs.query({
      active: true,
      lastFocusedWindow: true,
    });
    return lastFocusedTab ?? null;
  } catch {
    return null;
  }
}

async function reconcileTabSession(tabId) {
  const id = normalizeTabId(tabId);
  if (id === null) {
    return null;
  }

  const hasOffscreen = await hasOffscreenDocument();
  const offscreenTabIds = hasOffscreen ? await getOffscreenActiveTabIds() : [];
  const isOffscreenActive = offscreenTabIds.includes(id);

  let badgeNeedsClear = false;
  let badgeNeedsRestore = null;

  const reconciled = await mutateTabSessions((sessions) => {
    const key = String(id);
    const current = sessions[key] ?? null;

    if (
      current?.captureState === CAPTURE_STATES.STARTING ||
      current?.captureState === CAPTURE_STATES.STOPPING
    ) {
      return current;
    }

    if (current?.captureState === CAPTURE_STATES.ACTIVE && !isOffscreenActive) {
      const updated = {
        ...current,
        captureState: CAPTURE_STATES.IDLE,
      };
      sessions[key] = updated;
      badgeNeedsClear = true;
      return updated;
    }

    if (isOffscreenActive && current?.captureState !== CAPTURE_STATES.ACTIVE) {
      const updated = {
        captureState: CAPTURE_STATES.ACTIVE,
        settings: sanitizeSettings(current?.settings),
        videoId: current?.videoId ?? null,
        title: current?.title ?? '',
        lastError: null,
      };
      sessions[key] = updated;
      badgeNeedsRestore = updated.settings;
      return updated;
    }

    return current;
  });

  if (badgeNeedsClear) {
    await updateTabBadge(id, false, DEFAULT_SETTINGS);
  } else if (badgeNeedsRestore) {
    await updateTabBadge(id, true, badgeNeedsRestore);
  }

  return reconciled;
}

async function buildTabStatePayload(tab, session, errorOverride = undefined) {
  const tabId = tab.id;
  const url = tab.url ?? '';
  const urlCheck = isCapturableUrl(url);
  const pageKind = getPageKind(url);
  const videoId = parseYouTubeVideoId(url);
  const title = cleanYouTubeTitle(tab.title || session?.title || '');
  const savedEntry = videoId ? await getSongMemory(videoId) : null;
  const hasSavedMemory = Boolean(savedEntry);

  const captureState = session?.captureState ?? CAPTURE_STATES.IDLE;
  const active = captureState === CAPTURE_STATES.ACTIVE;

  const settings =
    active || captureState === CAPTURE_STATES.STARTING
      ? sanitizeSettings(session?.settings)
      : savedEntry?.settings
        ? sanitizeSettings(savedEntry.settings)
        : { ...DEFAULT_SETTINGS };

  const error =
    errorOverride !== undefined
      ? errorOverride
      : (session?.lastError ?? null);

  return {
    ok: true,
    tabId,
    captureState,
    active,
    settings,
    videoId,
    pageKind,
    title,
    hasSavedMemory,
    savedEntry,
    capturable: urlCheck.ok,
    unsupportedReason: urlCheck.ok ? null : (urlCheck.reason ?? '此頁面不支援音訊擷取。'),
    error,
  };
}

// ---------------------------------------------------------------------------
// Core Capture State Machine Operations
// ---------------------------------------------------------------------------

async function startCaptureForTab(tabId, patch = null, preAcquiredStreamId = null) {
  const tab = await resolveTargetTab(tabId);
  if (!tab || normalizeTabId(tab.id) === null) {
    return { ok: false, error: '找不到目標分頁，請重新開啟分頁後再試。' };
  }

  const targetTabId = tab.id;
  const urlCheck = isCapturableUrl(tab.url);
  if (!urlCheck.ok) {
    const reason = urlCheck.reason || '此頁面不支援音訊擷取。';
    const session = await getTabSession(targetTabId);
    const payload = await buildTabStatePayload(tab, session, reason);
    return { ...payload, ok: false, error: reason };
  }

  const videoId = parseYouTubeVideoId(tab.url);
  const title = cleanYouTubeTitle(tab.title || '');
  const savedEntry = videoId ? await getSongMemory(videoId) : null;
  const baseSettings = savedEntry?.settings
    ? sanitizeSettings(savedEntry.settings)
    : { ...DEFAULT_SETTINGS };
  const hasPatch = Boolean(
    patch && typeof patch === 'object' && Object.keys(patch).length > 0,
  );
  const initialSettings = hasPatch
    ? sanitizeSettings({ ...baseSettings, ...patch }, baseSettings)
    : baseSettings;

  // Reconcile stale session before locking.
  await reconcileTabSession(targetTabId);

  // Atomically verify state and lock captureState = 'starting'.
  const lockResult = await mutateTabSessions((sessions) => {
    const key = String(targetTabId);
    const current = sessions[key] ?? {
      captureState: CAPTURE_STATES.IDLE,
      settings: { ...DEFAULT_SETTINGS },
      videoId,
      title,
      lastError: null,
    };

    if (
      current.captureState === CAPTURE_STATES.STARTING ||
      current.captureState === CAPTURE_STATES.STOPPING
    ) {
      return { status: 'busy', session: current };
    }

    if (current.captureState === CAPTURE_STATES.ACTIVE) {
      return { status: 'already-active', session: current };
    }

    if (!canTransition(current.captureState, CAPTURE_STATES.STARTING)) {
      return { status: 'invalid', session: current };
    }

    const nextSession = {
      captureState: CAPTURE_STATES.STARTING,
      settings: initialSettings,
      videoId,
      title,
      lastError: null,
    };
    sessions[key] = nextSession;
    return { status: 'locked', session: nextSession };
  });

  if (lockResult.status === 'busy') {
    const payload = await buildTabStatePayload(tab, lockResult.session);
    return { ...payload, ok: false, error: '音訊狀態切換中，請稍候再試。' };
  }

  if (lockResult.status === 'already-active') {
    if (hasPatch) {
      return handleUpdateSettings({
        tabId: targetTabId,
        patch,
        autoStart: false,
      });
    }
    const payload = await buildTabStatePayload(tab, lockResult.session, null);
    return payload;
  }

  if (lockResult.status !== 'locked') {
    const payload = await buildTabStatePayload(tab, lockResult.session);
    return { ...payload, ok: false, error: '目前狀態無法啟動音訊擷取。' };
  }

  try {
    // Step 2: Ensure offscreen document is created and ready BEFORE consuming streamId.
    await ensureOffscreenDocument();

    const callerStreamId =
      typeof preAcquiredStreamId === 'string' && preAcquiredStreamId.trim().length > 0
        ? preAcquiredStreamId.trim()
        : null;
    let cleanedOwnPipeline = false;

    // Step 3: Check whether another extension/client is already capturing this tab.
    if (typeof chrome.tabCapture.getCapturedTabs === 'function') {
      const capturedTabs = await chrome.tabCapture.getCapturedTabs();
      const activeCapture = capturedTabs.find(
        (item) =>
          item.tabId === targetTabId &&
          (item.status === 'active' || item.status === 'pending'),
      );
      if (activeCapture) {
        const offscreenTabIds = await getOffscreenActiveTabIds();
        if (!offscreenTabIds.includes(targetTabId)) {
          if (!callerStreamId) {
            throw new Error('此分頁正在被其他程式擷取音訊，請先停止後再試。');
          }
        } else {
          // Clean up any leftover pipeline owned by our own offscreen document before re-capturing.
          cleanedOwnPipeline = true;
          try {
            await chrome.runtime.sendMessage({
              target: TARGETS.OFFSCREEN,
              type: MSG.STOP_CAPTURE,
              tabId: targetTabId,
            });
          } catch {
            // Ignore cleanup errors and proceed.
          }
        }
      }
    }

    // Step 4: Use gesture-acquired streamId if available, otherwise request one from tabCapture.
    let streamId = !cleanedOwnPipeline ? callerStreamId : null;
    if (!streamId) {
      streamId = await chrome.tabCapture.getMediaStreamId({
        targetTabId,
      });
    }
    if (!streamId) {
      throw new Error('無法取得分頁音訊串流代碼，請再試一次。');
    }

    // Step 5: Immediately hand off streamId + initial settings to offscreen document.
    let startResponse = await chrome.runtime.sendMessage({
      target: TARGETS.OFFSCREEN,
      type: MSG.START_CAPTURE,
      tabId: targetTabId,
      streamId,
      settings: initialSettings,
    });

    // If a pre-acquired streamId was stale/invalid, retry once with a fresh SW streamId.
    if (!startResponse?.ok && callerStreamId && streamId === callerStreamId) {
      try {
        const fallbackStreamId = await chrome.tabCapture.getMediaStreamId({
          targetTabId,
        });
        if (fallbackStreamId) {
          startResponse = await chrome.runtime.sendMessage({
            target: TARGETS.OFFSCREEN,
            type: MSG.START_CAPTURE,
            tabId: targetTabId,
            streamId: fallbackStreamId,
            settings: initialSettings,
          });
        }
      } catch {
        // Keep original startResponse error if fallback fails.
      }
    }

    if (!startResponse?.ok) {
      throw new Error(startResponse?.error || '無法啟動音訊處理引擎。');
    }

    // Step 6: Transition starting -> active, update badge, persist song memory if needed.
    const activeSession = await mutateTabSessions((sessions) => {
      const key = String(targetTabId);
      const current = sessions[key];
      if (!current || !canTransition(current.captureState, CAPTURE_STATES.ACTIVE)) {
        return null;
      }
      const updated = {
        ...current,
        captureState: CAPTURE_STATES.ACTIVE,
        settings: initialSettings,
        videoId,
        title,
        lastError: null,
      };
      sessions[key] = updated;
      return updated;
    });

    if (!activeSession) {
      // Tab was removed or stopped while starting; ensure offscreen stops it cleanly.
      try {
        await chrome.runtime.sendMessage({
          target: TARGETS.OFFSCREEN,
          type: MSG.STOP_CAPTURE,
          tabId: targetTabId,
        });
      } catch {
        // Ignore.
      }
      await maybeCloseOffscreenDocument();
      return { ok: false, error: '分頁在啟動期間已關閉或停止。' };
    }

    await updateTabBadge(targetTabId, true, initialSettings);

    if (videoId && (!isDefaultSettings(initialSettings) || hasPatch)) {
      await saveSongMemory(videoId, title, initialSettings);
    }

    const payload = await buildTabStatePayload(tab, activeSession, null);
    await broadcastStateChanged(payload);
    return payload;
  } catch (err) {
    // Step 7: Revert to idle, clear badge, and return friendly Traditional Chinese error.
    const friendlyError = formatCaptureError(err);
    const revertedSession = await mutateTabSessions((sessions) => {
      const key = String(targetTabId);
      const current = sessions[key];
      const reverted = {
        captureState: CAPTURE_STATES.IDLE,
        settings: current?.settings ?? initialSettings,
        videoId,
        title,
        lastError: friendlyError,
      };
      sessions[key] = reverted;
      return reverted;
    });

    await updateTabBadge(targetTabId, false, DEFAULT_SETTINGS);
    await maybeCloseOffscreenDocument();

    const payload = await buildTabStatePayload(tab, revertedSession, friendlyError);
    await broadcastStateChanged(payload);
    return { ...payload, ok: false, error: friendlyError };
  }
}

async function stopCaptureForTab(tabId) {
  const tab = await resolveTargetTab(tabId);
  const targetTabId = tab?.id ?? normalizeTabId(tabId);
  if (targetTabId === null) {
    return { ok: false, error: '找不到目標分頁。' };
  }

  const lockResult = await mutateTabSessions((sessions) => {
    const key = String(targetTabId);
    const current = sessions[key];

    if (!current || current.captureState === CAPTURE_STATES.IDLE) {
      return { status: 'already-idle', session: current ?? null };
    }

    if (
      current.captureState === CAPTURE_STATES.STARTING ||
      current.captureState === CAPTURE_STATES.STOPPING
    ) {
      return { status: 'busy', session: current };
    }

    if (!canTransition(current.captureState, CAPTURE_STATES.STOPPING)) {
      return { status: 'invalid', session: current };
    }

    const stopping = {
      ...current,
      captureState: CAPTURE_STATES.STOPPING,
      lastError: null,
    };
    sessions[key] = stopping;
    return { status: 'locked', session: stopping };
  });

  if (lockResult.status === 'busy') {
    if (tab) {
      const payload = await buildTabStatePayload(tab, lockResult.session);
      return { ...payload, ok: false, error: '音訊狀態切換中，請稍候再試。' };
    }
    return { ok: false, error: '音訊狀態切換中，請稍候再試。' };
  }

  if (lockResult.status === 'already-idle') {
    await updateTabBadge(targetTabId, false, DEFAULT_SETTINGS);
    await maybeCloseOffscreenDocument();
    if (tab) {
      return buildTabStatePayload(tab, lockResult.session, null);
    }
    return { ok: true, tabId: targetTabId, captureState: CAPTURE_STATES.IDLE, active: false };
  }

  if (lockResult.status !== 'locked') {
    return { ok: false, error: '目前狀態無法停止音訊擷取。' };
  }

  try {
    if (await hasOffscreenDocument()) {
      await chrome.runtime.sendMessage({
        target: TARGETS.OFFSCREEN,
        type: MSG.STOP_CAPTURE,
        tabId: targetTabId,
      });
    }
  } catch {
    // Offscreen may already be closed; still finalize transition to idle.
  }

  const idleSession = await mutateTabSessions((sessions) => {
    const key = String(targetTabId);
    const current = sessions[key];
    if (!current) {
      return null;
    }
    const updated = {
      ...current,
      captureState: CAPTURE_STATES.IDLE,
      lastError: null,
    };
    sessions[key] = updated;
    return updated;
  });

  await updateTabBadge(targetTabId, false, DEFAULT_SETTINGS);
  await maybeCloseOffscreenDocument();

  if (!tab) {
    return { ok: true, tabId: targetTabId, captureState: CAPTURE_STATES.IDLE, active: false };
  }

  const payload = await buildTabStatePayload(tab, idleSession, null);
  await broadcastStateChanged(payload);
  return payload;
}

// ---------------------------------------------------------------------------
// Popup & Offscreen Message Handlers
// ---------------------------------------------------------------------------

async function handleGetTabState(message) {
  const tab = await resolveTargetTab(message?.tabId);
  if (!tab || normalizeTabId(tab.id) === null) {
    return { ok: false, error: '找不到目前作用中的分頁。' };
  }
  const session = await reconcileTabSession(tab.id);
  return buildTabStatePayload(tab, session);
}

async function handleEnableCapture(message) {
  const patch = message?.patch ?? message?.settings ?? null;
  const streamId = typeof message?.streamId === 'string' ? message.streamId : null;
  return startCaptureForTab(message?.tabId, patch, streamId);
}

async function handleDisableCapture(message) {
  return stopCaptureForTab(message?.tabId);
}

async function handleUpdateSettings(message) {
  const tab = await resolveTargetTab(message?.tabId);
  if (!tab || normalizeTabId(tab.id) === null) {
    return { ok: false, error: '找不到目標分頁。' };
  }

  const targetTabId = tab.id;
  const patch = message?.patch ?? message?.settings ?? {};
  const autoStart = message?.autoStart !== false;
  const streamId = typeof message?.streamId === 'string' ? message.streamId : null;

  const session = await reconcileTabSession(targetTabId);
  const currentState = session?.captureState ?? CAPTURE_STATES.IDLE;

  if (
    currentState === CAPTURE_STATES.STARTING ||
    currentState === CAPTURE_STATES.STOPPING
  ) {
    const payload = await buildTabStatePayload(tab, session);
    return { ...payload, ok: false, error: '音訊狀態切換中，請稍候再試。' };
  }

  if (currentState === CAPTURE_STATES.IDLE) {
    if (autoStart) {
      return startCaptureForTab(targetTabId, patch, streamId);
    }

    const videoId = parseYouTubeVideoId(tab.url);
    const title = cleanYouTubeTitle(tab.title || '');
    const savedEntry = videoId ? await getSongMemory(videoId) : null;
    const baseSettings = savedEntry?.settings
      ? sanitizeSettings(savedEntry.settings)
      : { ...DEFAULT_SETTINGS };
    const nextSettings = sanitizeSettings({ ...baseSettings, ...patch }, baseSettings);

    const updatedSession = await mutateTabSessions((sessions) => {
      const key = String(targetTabId);
      const updated = {
        captureState: CAPTURE_STATES.IDLE,
        settings: nextSettings,
        videoId,
        title,
        lastError: null,
      };
      sessions[key] = updated;
      return updated;
    });

    if (videoId) {
      await saveSongMemory(videoId, title, nextSettings);
    }

    const payload = await buildTabStatePayload(tab, updatedSession, null);
    await broadcastStateChanged(payload);
    return payload;
  }

  // Active state: apply settings live to offscreen document.
  const videoId = parseYouTubeVideoId(tab.url);
  const title = cleanYouTubeTitle(tab.title || session?.title || '');
  const nextSettings = sanitizeSettings(
    { ...session.settings, ...patch },
    session.settings,
  );

  try {
    const applyResponse = await chrome.runtime.sendMessage({
      target: TARGETS.OFFSCREEN,
      type: MSG.APPLY_SETTINGS,
      tabId: targetTabId,
      settings: nextSettings,
    });
    if (!applyResponse?.ok) {
      throw new Error(applyResponse?.error || '無法套用音訊設定。');
    }
  } catch (err) {
    const friendlyError = formatCaptureError(err);
    const offscreenTabIds = await getOffscreenActiveTabIds();
    if (!offscreenTabIds.includes(targetTabId)) {
      // Pipeline disappeared; cleanly reset to idle.
      const idleSession = await mutateTabSessions((sessions) => {
        const key = String(targetTabId);
        const updated = {
          captureState: CAPTURE_STATES.IDLE,
          settings: nextSettings,
          videoId,
          title,
          lastError: friendlyError,
        };
        sessions[key] = updated;
        return updated;
      });
      await updateTabBadge(targetTabId, false, DEFAULT_SETTINGS);
      await maybeCloseOffscreenDocument();
      const payload = await buildTabStatePayload(tab, idleSession, friendlyError);
      await broadcastStateChanged(payload);
      return { ...payload, ok: false, error: friendlyError };
    }

    const payload = await buildTabStatePayload(tab, session, friendlyError);
    return { ...payload, ok: false, error: friendlyError };
  }

  const updatedSession = await mutateTabSessions((sessions) => {
    const key = String(targetTabId);
    const current = sessions[key];
    if (!current || current.captureState !== CAPTURE_STATES.ACTIVE) {
      return current ?? null;
    }
    const updated = {
      ...current,
      settings: nextSettings,
      videoId,
      title,
      lastError: null,
    };
    sessions[key] = updated;
    return updated;
  });

  await updateTabBadge(targetTabId, true, nextSettings);

  if (videoId) {
    await saveSongMemory(videoId, title, nextSettings);
  }

  const payload = await buildTabStatePayload(tab, updatedSession, null);
  await broadcastStateChanged(payload);
  return payload;
}

async function handleResetSettings(message) {
  const tab = await resolveTargetTab(message?.tabId);
  if (!tab || normalizeTabId(tab.id) === null) {
    return { ok: false, error: '找不到目標分頁。' };
  }

  const targetTabId = tab.id;
  const session = await reconcileTabSession(targetTabId);
  const currentState = session?.captureState ?? CAPTURE_STATES.IDLE;

  if (
    currentState === CAPTURE_STATES.STARTING ||
    currentState === CAPTURE_STATES.STOPPING
  ) {
    const payload = await buildTabStatePayload(tab, session);
    return { ...payload, ok: false, error: '音訊狀態切換中，請稍候再試。' };
  }

  const videoId = parseYouTubeVideoId(tab.url);
  const title = cleanYouTubeTitle(tab.title || session?.title || '');
  const resetSettings = { ...DEFAULT_SETTINGS };

  if (currentState === CAPTURE_STATES.ACTIVE) {
    try {
      const applyResponse = await chrome.runtime.sendMessage({
        target: TARGETS.OFFSCREEN,
        type: MSG.APPLY_SETTINGS,
        tabId: targetTabId,
        settings: resetSettings,
      });
      if (!applyResponse?.ok) {
        throw new Error(applyResponse?.error || '無法重設音訊設定。');
      }
    } catch (err) {
      const friendlyError = formatCaptureError(err);
      const payload = await buildTabStatePayload(tab, session, friendlyError);
      return { ...payload, ok: false, error: friendlyError };
    }
  }

  const updatedSession = await mutateTabSessions((sessions) => {
    const key = String(targetTabId);
    const current = sessions[key];
    const updated = {
      captureState: current?.captureState ?? CAPTURE_STATES.IDLE,
      settings: resetSettings,
      videoId,
      title,
      lastError: null,
    };
    sessions[key] = updated;
    return updated;
  });

  if (updatedSession.captureState === CAPTURE_STATES.ACTIVE) {
    await updateTabBadge(targetTabId, true, resetSettings);
  } else {
    await updateTabBadge(targetTabId, false, DEFAULT_SETTINGS);
  }

  if (videoId) {
    await deleteSongMemory(videoId);
  }

  const payload = await buildTabStatePayload(tab, updatedSession, null);
  await broadcastStateChanged(payload);
  return payload;
}

async function handleClearSongMemory(message) {
  const tab = await resolveTargetTab(message?.tabId);
  const explicitVideoId =
    typeof message?.videoId === 'string' && message.videoId.trim()
      ? message.videoId.trim()
      : null;

  if (!tab && !explicitVideoId) {
    return { ok: false, error: '找不到目標分頁或歌曲資訊。' };
  }

  const targetTabId = tab?.id ?? null;
  const videoId = explicitVideoId ?? (tab ? parseYouTubeVideoId(tab.url) : null);

  if (videoId) {
    await deleteSongMemory(videoId);
  }

  if (!tab || targetTabId === null) {
    return { ok: true, videoId, hasSavedMemory: false };
  }

  let session = await reconcileTabSession(targetTabId);

  if (
    message?.resetToDefault &&
    session?.captureState === CAPTURE_STATES.ACTIVE
  ) {
    const resetSettings = { ...DEFAULT_SETTINGS };
    try {
      const applyResponse = await chrome.runtime.sendMessage({
        target: TARGETS.OFFSCREEN,
        type: MSG.APPLY_SETTINGS,
        tabId: targetTabId,
        settings: resetSettings,
      });
      if (!applyResponse?.ok) {
        throw new Error(applyResponse?.error || '無法還原預設音訊設定。');
      }
    } catch (err) {
      const friendlyError = formatCaptureError(err);
      const payload = await buildTabStatePayload(tab, session, friendlyError);
      return { ...payload, ok: false, error: friendlyError };
    }

    session = await mutateTabSessions((sessions) => {
      const key = String(targetTabId);
      const current = sessions[key];
      if (!current) {
        return null;
      }
      const updated = {
        ...current,
        settings: resetSettings,
        lastError: null,
      };
      sessions[key] = updated;
      return updated;
    });

    await updateTabBadge(targetTabId, true, resetSettings);
  }

  const payload = await buildTabStatePayload(tab, session, null);
  await broadcastStateChanged(payload);
  return payload;
}

async function handleCaptureEndedOrError(message, isError) {
  const targetTabId = normalizeTabId(message?.tabId);
  if (targetTabId === null) {
    return { ok: false, error: '缺少有效的 tabId。' };
  }

  const friendlyError = isError
    ? formatCaptureError(message?.error || message?.reason || '音訊擷取中斷。')
    : null;

  const updatedSession = await mutateTabSessions((sessions) => {
    const key = String(targetTabId);
    const current = sessions[key];
    if (!current) {
      return null;
    }
    const updated = {
      ...current,
      captureState: CAPTURE_STATES.IDLE,
      lastError: friendlyError,
    };
    sessions[key] = updated;
    return updated;
  });

  await updateTabBadge(targetTabId, false, DEFAULT_SETTINGS);
  await maybeCloseOffscreenDocument();

  const tab = await resolveTargetTab(targetTabId);
  if (tab) {
    const payload = await buildTabStatePayload(tab, updatedSession, friendlyError);
    await broadcastStateChanged(payload);
  }

  return { ok: true };
}

// ---------------------------------------------------------------------------
// Multiplayer KTV Room, Side Panel, YouTube Sync, Mic Setup & WebRTC Routing
// ---------------------------------------------------------------------------

const KTV_ROOM_CONTEXT_MENU_ID = 'open-ktv-room';
const YOUTUBE_URL_PATTERNS = [
  'https://www.youtube.com/*',
  'https://m.youtube.com/*',
  'https://music.youtube.com/*',
];
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

function isYouTubePageKind(kind) {
  return (
    kind === 'youtube' ||
    kind === 'youtube-music' ||
    kind === 'youtube-shorts'
  );
}

async function resolveYouTubeTab(requestedTabId) {
  const explicitId = normalizeTabId(requestedTabId);
  if (explicitId !== null) {
    try {
      return await chrome.tabs.get(explicitId);
    } catch {
      return null;
    }
  }

  const activeTab = await resolveTargetTab(null);
  if (activeTab && isYouTubePageKind(getPageKind(activeTab.url))) {
    return activeTab;
  }

  try {
    const ytTabsCurrent = await chrome.tabs.query({
      url: YOUTUBE_URL_PATTERNS,
      currentWindow: true,
    });
    if (ytTabsCurrent.length > 0) {
      return ytTabsCurrent[0];
    }
    const ytTabsLast = await chrome.tabs.query({
      url: YOUTUBE_URL_PATTERNS,
      lastFocusedWindow: true,
    });
    if (ytTabsLast.length > 0) {
      return ytTabsLast[0];
    }
  } catch {
    // Ignore query errors and fall back to activeTab.
  }

  return activeTab;
}

async function relayToSidePanel(payload) {
  try {
    await chrome.runtime.sendMessage({
      ...payload,
      target: TARGETS.SIDEPANEL,
    });
  } catch {
    // Expected when the side panel is not currently open.
  }
}

async function handleOpenSidePanel(message, sender) {
  if (typeof chrome.sidePanel?.open !== 'function') {
    return { ok: false, error: '目前瀏覽器版本不支援側邊欄 API。' };
  }

  const explicitWindowId =
    typeof message?.windowId === 'number'
      ? message.windowId
      : typeof sender?.tab?.windowId === 'number'
        ? sender.tab.windowId
        : null;

  if (explicitWindowId !== null) {
    await chrome.sidePanel.open({ windowId: explicitWindowId });
    return { ok: true, windowId: explicitWindowId };
  }

  if (typeof chrome.windows?.getLastFocused === 'function') {
    const win = await chrome.windows.getLastFocused();
    if (typeof win?.id === 'number') {
      await chrome.sidePanel.open({ windowId: win.id });
      return { ok: true, windowId: win.id };
    }
  }

  return { ok: false, error: '找不到作用中的瀏覽器視窗。' };
}

async function handleGetActiveTabInfo(message) {
  let tab = await resolveTargetTab(message?.tabId);
  if (
    message?.preferYouTube &&
    normalizeTabId(message?.tabId) === null &&
    (!tab || !isYouTubePageKind(getPageKind(tab.url)))
  ) {
    const offscreenTabIds = await getOffscreenActiveTabIds();
    const focusedIsCaptured = tab && offscreenTabIds.includes(tab.id);
    if (!focusedIsCaptured) {
      // First prefer an already-captured tab so KTV room controls stay bound to it
      for (const capturedId of offscreenTabIds) {
        const capturedTab = await resolveTargetTab(capturedId);
        if (capturedTab && normalizeTabId(capturedTab.id) !== null) {
          tab = capturedTab;
          break;
        }
      }
      // Otherwise prefer a YouTube tab in the current/last-focused window
      if (!tab || (!offscreenTabIds.includes(tab.id) && !isYouTubePageKind(getPageKind(tab.url)))) {
        const ytTab = await resolveYouTubeTab(null);
        if (ytTab && normalizeTabId(ytTab.id) !== null) {
          tab = ytTab;
        }
      }
    }
  }
  if (!tab || normalizeTabId(tab.id) === null) {
    return { ok: false, error: '找不到目前作用中的分頁。' };
  }
  const session = await reconcileTabSession(tab.id);
  const payload = await buildTabStatePayload(tab, session);
  const rtcActive = await isOffscreenRtcActive();
  return {
    ...payload,
    url: tab.url ?? '',
    windowId: tab.windowId ?? null,
    rtcActive,
  };
}

async function handleGetCaptureState(message) {
  const activeTabIds = await getOffscreenActiveTabIds();
  const rtcActive = await isOffscreenRtcActive();
  const tab = await resolveTargetTab(message?.tabId);
  if (!tab || normalizeTabId(tab.id) === null) {
    return {
      ok: true,
      tabId: null,
      active: false,
      captureState: CAPTURE_STATES.IDLE,
      activeTabIds,
      rtcActive,
    };
  }
  const session = await reconcileTabSession(tab.id);
  const payload = await buildTabStatePayload(tab, session);
  return {
    ...payload,
    activeTabIds,
    rtcActive,
  };
}

async function handleNavigateYouTubeVideo(message) {
  const videoId =
    typeof message?.videoId === 'string' ? message.videoId.trim() : '';
  if (!VIDEO_ID_RE.test(videoId)) {
    return { ok: false, error: '無效的 YouTube 影片代碼。' };
  }

  const targetUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const explicitId = normalizeTabId(message?.tabId);

  if (explicitId !== null) {
    try {
      const updated = await chrome.tabs.update(explicitId, {
        url: targetUrl,
        active: true,
      });
      return { ok: true, tabId: updated?.id ?? explicitId, videoId, url: targetUrl };
    } catch {
      // Explicit tab closed; fall through to locate or create a YouTube tab.
    }
  }

  const existingYtTab = await resolveYouTubeTab(null);
  if (
    existingYtTab &&
    normalizeTabId(existingYtTab.id) !== null &&
    isYouTubePageKind(getPageKind(existingYtTab.url))
  ) {
    const updated = await chrome.tabs.update(existingYtTab.id, {
      url: targetUrl,
      active: true,
    });
    return {
      ok: true,
      tabId: updated?.id ?? existingYtTab.id,
      videoId,
      url: targetUrl,
    };
  }

  const created = await chrome.tabs.create({ url: targetUrl, active: true });
  return { ok: true, tabId: created?.id ?? null, videoId, url: targetUrl };
}

async function handleSyncYouTubePlayback(message) {
  const targetTab = await resolveYouTubeTab(message?.tabId);
  if (!targetTab || normalizeTabId(targetTab.id) === null) {
    return { ok: false, error: '找不到開啟中的 YouTube 分頁。' };
  }

  try {
    const response = await chrome.tabs.sendMessage(targetTab.id, {
      target: TARGETS.CONTENT,
      type: MSG.SYNC_YT_PLAYBACK,
      action: message?.action || 'getStatus',
      positionSec: message?.positionSec,
      muted: message?.muted,
      status: message?.status,
      driftThresholdSec: message?.driftThresholdSec,
    });
    if (!response) {
      return { ok: false, error: 'YouTube 播放器尚未回應。', tabId: targetTab.id };
    }
    return { ...response, tabId: targetTab.id };
  } catch {
    return {
      ok: false,
      error: 'YouTube 播放器尚未就緒，請確認分頁已載入完成。',
      tabId: targetTab.id,
    };
  }
}

async function handleYouTubePlayerEvent(message, sender) {
  await relayToSidePanel({
    type: MSG.YT_PLAYER_EVENT,
    tabId: sender?.tab?.id ?? normalizeTabId(message?.tabId),
    event: message?.event ?? null,
    videoId: message?.videoId ?? null,
    title: typeof message?.title === 'string' ? message.title : '',
    status: message?.status ?? 'idle',
    positionSec:
      typeof message?.positionSec === 'number' && Number.isFinite(message.positionSec)
        ? message.positionSec
        : 0,
    durationSec:
      typeof message?.durationSec === 'number' && Number.isFinite(message.durationSec)
        ? message.durationSec
        : 0,
  });
  return { ok: true };
}

async function handleOpenMicSetup() {
  const created = await chrome.tabs.create({
    url: chrome.runtime.getURL('permissions/mic-setup.html'),
    active: true,
  });
  return { ok: true, tabId: created?.id ?? null };
}

async function handleMicPermissionGranted() {
  await relayToSidePanel({
    type: MSG.MIC_PERMISSION_GRANTED,
    granted: true,
  });
  return { ok: true };
}

async function forwardRtcToOffscreen(message, { requireOffscreen = true, closeAfter = false } = {}) {
  if (!requireOffscreen && !(await hasOffscreenDocument())) {
    return {
      ok: true,
      role: 'idle',
      state: 'idle',
      peerCount: 0,
      micActive: false,
      micLevel: 0,
      rtcActive: false,
    };
  }

  if (requireOffscreen) {
    await ensureOffscreenDocument();
  }

  let response;
  try {
    response = await chrome.runtime.sendMessage({
      ...message,
      target: TARGETS.OFFSCREEN,
    });
  } catch (err) {
    if (closeAfter) {
      await maybeCloseOffscreenDocument();
      return { ok: true, role: 'idle', state: 'idle', rtcActive: false };
    }
    return {
      ok: false,
      error: formatCaptureError(err),
    };
  }

  if (closeAfter) {
    await maybeCloseOffscreenDocument();
  }

  return response ?? { ok: false, error: '音訊引擎未回應 WebRTC 請求。' };
}

async function handleRtcSignalOut(message) {
  await relayToSidePanel({
    type: MSG.RTC_SIGNAL_OUT,
    toUid: message?.toUid,
    sessionId: message?.sessionId,
    kind: message?.kind,
    payload: message?.payload,
  });
  return { ok: true };
}

async function handleRtcStatus(message) {
  await relayToSidePanel({
    type: MSG.RTC_STATUS,
    role: message?.role ?? 'idle',
    state: message?.state ?? 'idle',
    roomId: message?.roomId ?? null,
    sessionId: message?.sessionId ?? null,
    peerCount: typeof message?.peerCount === 'number' ? message.peerCount : 0,
    singerUid: message?.singerUid ?? null,
    micActive: Boolean(message?.micActive),
    micLevel: typeof message?.micLevel === 'number' ? message.micLevel : 0,
    error: message?.error ?? null,
  });

  if (message?.role === 'idle') {
    await maybeCloseOffscreenDocument();
  }

  return { ok: true };
}

async function broadcastAiStatusChanged(statusPayload) {
  for (const target of [TARGETS.POPUP, TARGETS.SIDEPANEL]) {
    try {
      await chrome.runtime.sendMessage({
        target,
        type: MSG.AI_STATUS_CHANGED,
        ...statusPayload,
      });
    } catch {
      // Expected when the popup or side panel is not currently open.
    }
  }
}

async function forwardAiToOffscreen(message, { trackDownload = false } = {}) {
  if (trackDownload) {
    aiDownloadInFlightCount += 1;
  }
  try {
    await ensureOffscreenDocument();
    const response = await chrome.runtime.sendMessage({
      ...message,
      target: TARGETS.OFFSCREEN,
    });
    return response ?? { ok: false, error: 'AI 音訊引擎未回應請求。' };
  } catch (err) {
    return {
      ok: false,
      error: formatCaptureError(err),
    };
  } finally {
    if (trackDownload) {
      aiDownloadInFlightCount = Math.max(0, aiDownloadInFlightCount - 1);
    }
  }
}

async function handleAiStatusChanged(message) {
  const statusPayload = {
    ok: true,
    webgpuAvailable: Boolean(message?.webgpuAvailable),
    backend: typeof message?.backend === 'string' ? message.backend : 'none',
    state: typeof message?.state === 'string' ? message.state : 'idle',
    activeModelId:
      typeof message?.activeModelId === 'string'
        ? message.activeModelId
        : DEFAULT_SETTINGS.aiModelId,
    downloadProgress: message?.downloadProgress ?? null,
    cachedModels: Array.isArray(message?.cachedModels) ? message.cachedModels : [],
    rtf:
      typeof message?.rtf === 'number' && Number.isFinite(message.rtf)
        ? message.rtf
        : null,
    latencySec:
      typeof message?.latencySec === 'number' && Number.isFinite(message.latencySec)
        ? message.latencySec
        : null,
    fallbackReason:
      typeof message?.fallbackReason === 'string' ? message.fallbackReason : null,
    error: typeof message?.error === 'string' ? message.error : null,
  };

  await broadcastAiStatusChanged(statusPayload);

  const explicitTabId = normalizeTabId(message?.tabId);
  if (
    statusPayload.state === 'fallback' ||
    (statusPayload.state === 'error' && explicitTabId !== null)
  ) {
    const updatedTabEntries = await mutateTabSessions((sessions) => {
      const updated = [];
      for (const [key, entry] of Object.entries(sessions)) {
        const entryTabId = normalizeTabId(key);
        if (entryTabId === null || !entry || entry.captureState !== CAPTURE_STATES.ACTIVE) {
          continue;
        }
        const matchesTab = explicitTabId !== null ? entryTabId === explicitTabId : true;
        if (!matchesTab) {
          continue;
        }
        if (
          entry.settings?.removalEngine === REMOVAL_ENGINES.AI ||
          explicitTabId === entryTabId
        ) {
          const nextSettings = sanitizeSettings(
            { ...entry.settings, removalEngine: REMOVAL_ENGINES.DSP },
            entry.settings,
          );
          const nextEntry = {
            ...entry,
            settings: nextSettings,
          };
          sessions[key] = nextEntry;
          updated.push({ tabId: entryTabId, session: nextEntry });
        }
      }
      return updated;
    });

    for (const { tabId, session } of updatedTabEntries) {
      await updateTabBadge(tabId, true, session.settings);
      const tab = await resolveTargetTab(tabId);
      if (tab) {
        const payload = await buildTabStatePayload(tab, session, null);
        await broadcastStateChanged(payload);
      }
    }
  }

  return { ok: true };
}

async function routeBackgroundMessage(message, sender) {
  switch (message.type) {
    case MSG.GET_TAB_STATE:
      return handleGetTabState(message);
    case MSG.GET_CAPTURE_STATE:
      return handleGetCaptureState(message);
    case MSG.ENABLE_CAPTURE:
      return handleEnableCapture(message);
    case MSG.DISABLE_CAPTURE:
      return handleDisableCapture(message);
    case MSG.UPDATE_SETTINGS:
      return handleUpdateSettings(message);
    case MSG.RESET_SETTINGS:
      return handleResetSettings(message);
    case MSG.CLEAR_SONG_MEMORY:
      return handleClearSongMemory(message);
    case MSG.CAPTURE_ENDED:
      return handleCaptureEndedOrError(message, false);
    case MSG.CAPTURE_ERROR:
      return handleCaptureEndedOrError(message, true);
    case MSG.OPEN_SIDEPANEL:
      return handleOpenSidePanel(message, sender);
    case MSG.GET_ACTIVE_TAB_INFO:
      return handleGetActiveTabInfo(message);
    case MSG.NAVIGATE_YT_VIDEO:
      return handleNavigateYouTubeVideo(message);
    case MSG.SYNC_YT_PLAYBACK:
      return handleSyncYouTubePlayback(message);
    case MSG.YT_PLAYER_EVENT:
      return handleYouTubePlayerEvent(message, sender);
    case MSG.OPEN_MIC_SETUP:
      return handleOpenMicSetup();
    case MSG.MIC_PERMISSION_GRANTED:
      return handleMicPermissionGranted();
    case MSG.AI_GET_STATUS:
    case MSG.AI_DELETE_MODEL:
    case MSG.AI_IMPORT_MODEL:
      return forwardAiToOffscreen(message);
    case MSG.AI_DOWNLOAD_MODEL:
      return forwardAiToOffscreen(message, { trackDownload: true });
    case MSG.AI_STATUS_CHANGED:
      return handleAiStatusChanged(message);
    case MSG.GET_RTC_STATUS:
      return forwardRtcToOffscreen(message, { requireOffscreen: false });
    case MSG.RTC_START_BROADCAST:
    case MSG.RTC_UPDATE_MIC:
    case MSG.RTC_START_LISTENER:
    case MSG.RTC_SET_REMOTE_VOLUME:
    case MSG.RTC_SIGNAL_IN:
      return forwardRtcToOffscreen(message, { requireOffscreen: true });
    case MSG.RTC_STOP_BROADCAST:
    case MSG.RTC_STOP_LISTENER:
      return forwardRtcToOffscreen(message, {
        requireOffscreen: false,
        closeAfter: true,
      });
    case MSG.RTC_SIGNAL_OUT:
      return handleRtcSignalOut(message);
    case MSG.RTC_STATUS:
      return handleRtcStatus(message);
    default:
      return { ok: false, error: `不支援的訊息類型：${String(message.type)}` };
  }
}

// ---------------------------------------------------------------------------
// YouTube SPA Navigation Auto-Memory & Tab Cleanup
// ---------------------------------------------------------------------------

async function handleTabUpdated(tabId, changeInfo, tab) {
  if (!changeInfo?.url && !changeInfo?.title && changeInfo?.status !== 'complete') {
    return;
  }

  const id = normalizeTabId(tabId);
  if (id === null) {
    return;
  }

  const session = await getTabSession(id);
  if (!session || session.captureState !== CAPTURE_STATES.ACTIVE) {
    return;
  }

  const nextUrl = changeInfo.url ?? tab?.url ?? '';
  const nextVideoId = parseYouTubeVideoId(nextUrl);
  const nextTitle = cleanYouTubeTitle(
    changeInfo.title ?? tab?.title ?? session.title ?? '',
  );

  // Case 1: Navigated to a different YouTube video (or left/entered a video page).
  if (nextVideoId !== session.videoId) {
    const savedEntry = nextVideoId ? await getSongMemory(nextVideoId) : null;
    const nextSettings = computeNextSongSettings(session.settings, savedEntry);

    try {
      const applyResponse = await chrome.runtime.sendMessage({
        target: TARGETS.OFFSCREEN,
        type: MSG.APPLY_SETTINGS,
        tabId: id,
        settings: nextSettings,
      });
      if (!applyResponse?.ok) {
        await reconcileTabSession(id);
        return;
      }
    } catch {
      await reconcileTabSession(id);
      return;
    }

    const updatedSession = await mutateTabSessions((sessions) => {
      const key = String(id);
      const current = sessions[key];
      if (!current || current.captureState !== CAPTURE_STATES.ACTIVE) {
        return current ?? null;
      }
      const updated = {
        ...current,
        videoId: nextVideoId,
        title: nextTitle,
        settings: nextSettings,
        lastError: null,
      };
      sessions[key] = updated;
      return updated;
    });

    await updateTabBadge(id, true, nextSettings);

    if (tab && updatedSession) {
      const payload = await buildTabStatePayload(tab, updatedSession, null);
      await broadcastStateChanged(payload);
    }
    return;
  }

  // Case 2: Same videoId, updated title (YouTube SPA updates document.title asynchronously).
  if (nextTitle && nextTitle !== session.title) {
    const updatedSession = await mutateTabSessions((sessions) => {
      const key = String(id);
      const current = sessions[key];
      if (!current || current.captureState !== CAPTURE_STATES.ACTIVE) {
        return current ?? null;
      }
      const updated = {
        ...current,
        title: nextTitle,
      };
      sessions[key] = updated;
      return updated;
    });

    if (nextVideoId) {
      const savedEntry = await getSongMemory(nextVideoId);
      if (savedEntry && savedEntry.title !== nextTitle) {
        await saveSongMemory(
          nextVideoId,
          nextTitle,
          savedEntry.settings,
          savedEntry.updatedAt,
        );
      }
    }

    if (tab && updatedSession) {
      const payload = await buildTabStatePayload(tab, updatedSession, null);
      await broadcastStateChanged(payload);
    }
  }
}

async function handleTabRemoved(tabId) {
  const id = normalizeTabId(tabId);
  if (id === null) {
    return;
  }

  const removedSession = await mutateTabSessions((sessions) => {
    const key = String(id);
    const existing = sessions[key] ?? null;
    if (existing) {
      delete sessions[key];
    }
    return existing;
  });

  if (
    removedSession &&
    removedSession.captureState !== CAPTURE_STATES.IDLE &&
    (await hasOffscreenDocument())
  ) {
    try {
      await chrome.runtime.sendMessage({
        target: TARGETS.OFFSCREEN,
        type: MSG.STOP_CAPTURE,
        tabId: id,
      });
    } catch {
      // Ignore if offscreen already cleaned up the ended track.
    }
  }

  await maybeCloseOffscreenDocument();
}

// ---------------------------------------------------------------------------
// Keyboard Shortcuts (chrome.commands)
// ---------------------------------------------------------------------------

async function handleCommand(command) {
  const tab = await resolveTargetTab(null);
  if (!tab || normalizeTabId(tab.id) === null) {
    return;
  }

  const targetTabId = tab.id;
  if (command === 'reset-audio') {
    await handleResetSettings({ tabId: targetTabId });
    return;
  }

  const session = await reconcileTabSession(targetTabId);
  let baseSettings;
  if (session?.captureState === CAPTURE_STATES.ACTIVE) {
    baseSettings = sanitizeSettings(session.settings);
  } else {
    const videoId = parseYouTubeVideoId(tab.url);
    const savedEntry = videoId ? await getSongMemory(videoId) : null;
    baseSettings = savedEntry?.settings
      ? sanitizeSettings(savedEntry.settings)
      : { ...DEFAULT_SETTINGS };
  }

  if (command === 'toggle-vocal-remover') {
    await handleUpdateSettings({
      tabId: targetTabId,
      patch: { vocalRemovalEnabled: !baseSettings.vocalRemovalEnabled },
      autoStart: true,
    });
    return;
  }

  if (command === 'pitch-up') {
    const { pitchSemitones } = sanitizeSettings({
      pitchSemitones: baseSettings.pitchSemitones + 1,
    });
    await handleUpdateSettings({
      tabId: targetTabId,
      patch: { pitchSemitones },
      autoStart: true,
    });
    return;
  }

  if (command === 'pitch-down') {
    const { pitchSemitones } = sanitizeSettings({
      pitchSemitones: baseSettings.pitchSemitones - 1,
    });
    await handleUpdateSettings({
      tabId: targetTabId,
      patch: { pitchSemitones },
      autoStart: true,
    });
  }
}

// ---------------------------------------------------------------------------
// Top-Level Synchronous Chrome Event Listener Registration (MV3 Requirement)
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => {
  (async () => {
    try {
      const stored = await chrome.storage.session.get(SESSION_STORAGE_KEY);
      if (!stored?.[SESSION_STORAGE_KEY]) {
        await chrome.storage.session.set({ [SESSION_STORAGE_KEY]: {} });
      }
      if (typeof chrome.action?.setBadgeTextColor === 'function') {
        await chrome.action.setBadgeTextColor({ color: '#FFFFFF' });
      }
    } catch {
      // Ignore initialization errors if session storage is momentarily unavailable.
    }

    try {
      if (
        typeof chrome.contextMenus?.removeAll === 'function' &&
        typeof chrome.contextMenus?.create === 'function'
      ) {
        await chrome.contextMenus.removeAll();
        chrome.contextMenus.create({
          id: KTV_ROOM_CONTEXT_MENU_ID,
          title: '開啟 YouTube KTV 多人包廂（側邊欄）',
          contexts: ['page', 'action'],
        });
      }
    } catch {
      // Ignore context menu registration errors if unavailable in test environment.
    }
  })();
});

if (chrome.contextMenus?.onClicked) {
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info?.menuItemId !== KTV_ROOM_CONTEXT_MENU_ID) {
      return;
    }

    (async () => {
      try {
        if (typeof chrome.sidePanel?.open !== 'function') {
          return;
        }
        if (typeof tab?.windowId === 'number') {
          // Call open() immediately before any await to preserve user gesture.
          await chrome.sidePanel.open({ windowId: tab.windowId });
          return;
        }
        if (typeof chrome.windows?.getLastFocused === 'function') {
          const win = await chrome.windows.getLastFocused();
          if (typeof win?.id === 'number') {
            await chrome.sidePanel.open({ windowId: win.id });
          }
        }
      } catch (err) {
        console.error('[YouTube KTV] Context menu side panel open failed:', err);
      }
    })();
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target !== TARGETS.BACKGROUND) {
    return;
  }

  (async () => {
    try {
      const result = await routeBackgroundMessage(message, sender);
      sendResponse(result);
    } catch (err) {
      sendResponse({
        ok: false,
        error: formatCaptureError(err),
      });
    }
  })();

  return true;
});

chrome.commands.onCommand.addListener((command) => {
  (async () => {
    try {
      await handleCommand(command);
    } catch (err) {
      console.error('[YouTube KTV] Command handler failed:', command, err);
    }
  })();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  (async () => {
    try {
      await handleTabUpdated(tabId, changeInfo, tab);
    } catch (err) {
      console.error('[YouTube KTV] Tab update handler failed:', tabId, err);
    }
  })();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  (async () => {
    try {
      await handleTabRemoved(tabId);
    } catch (err) {
      console.error('[YouTube KTV] Tab removal handler failed:', tabId, err);
    }
  })();
});
