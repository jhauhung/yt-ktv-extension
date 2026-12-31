import {
  AI_MODEL_IDS,
  CAPTURE_STATES,
  DEFAULT_SETTINGS,
  MSG,
  REMOVAL_ENGINES,
  TARGETS,
  sanitizeSettings,
} from '../shared/constants.js';
import { formatPitchLabel } from '../shared/state-helpers.js';
import { getAiModelSpec } from '../offscreen/ai/model-catalog.js';
import { listCachedModels, saveCustomModel } from '../offscreen/ai/model-cache.js';

const SLIDER_THROTTLE_MS = 40;

const HF_PERMISSION_ORIGINS = Object.freeze([
  'https://huggingface.co/*',
  'https://*.hf.co/*',
]);

const HF_PERMISSION_DENIED_MESSAGE =
  '需要授權連線至 Hugging Face 才能自動下載 AI 模型；若不想授予權限，也可在下方「進階微調與快捷鍵 → AI 模型管理」匯入本機 .onnx 模型。';

const PAGE_KIND_LABELS = Object.freeze({
  youtube: 'YouTube',
  'youtube-music': 'YT Music',
  'youtube-shorts': 'Shorts',
  web: '網頁音訊',
  restricted: '不支援',
});

const FALLBACK_SHORTCUT_DESCRIPTIONS = Object.freeze({
  'toggle-vocal-remover': '切換去人聲開關',
  'pitch-up': '升 1 個半音 (+1 Key)',
  'pitch-down': '降 1 個半音 (-1 Key)',
  'reset-audio': '還原原曲',
});

const VALID_AI_STATES = new Set([
  'idle',
  'downloading',
  'loading',
  'warming',
  'ready',
  'fallback',
  'error',
]);

const VALID_AI_BACKENDS = new Set(['webgpu', 'wasm', 'none']);

const el = {
  shell: document.getElementById('popup-shell'),
  pageBadge: document.getElementById('page-badge'),
  statusDot: document.getElementById('status-dot'),
  powerBtn: document.getElementById('power-btn'),
  trackTitle: document.getElementById('track-title'),
  openRoomPanelBtn: document.getElementById('open-room-panel-btn'),
  alertBanner: document.getElementById('alert-banner'),
  alertMessage: document.getElementById('alert-message'),

  vocalCard: document.getElementById('vocal-card'),
  vocalToggle: document.getElementById('vocal-toggle'),
  engineDspBtn: document.getElementById('engine-dsp-btn'),
  engineAiBtn: document.getElementById('engine-ai-btn'),
  vocalDspPanel: document.getElementById('vocal-dsp-panel'),
  vocalAiPanel: document.getElementById('vocal-ai-panel'),
  vocalStrength: document.getElementById('vocal-strength'),
  vocalStrengthValue: document.getElementById('vocal-strength-value'),

  aiStatusBox: document.getElementById('ai-status-box'),
  aiStatusText: document.getElementById('ai-status-text'),
  aiStatusActionBtn: document.getElementById('ai-status-action-btn'),
  aiDownloadProgress: document.getElementById('ai-download-progress'),
  aiVocalMix: document.getElementById('ai-vocal-mix'),
  aiVocalMixValue: document.getElementById('ai-vocal-mix-value'),
  aiMixPresetInst: document.getElementById('ai-mix-preset-inst'),
  aiMixPresetGuide: document.getElementById('ai-mix-preset-guide'),

  pitchCard: document.getElementById('pitch-card'),
  pitchDownBtn: document.getElementById('pitch-down-btn'),
  pitchReadout: document.getElementById('pitch-readout'),
  pitchReadoutValue: document.getElementById('pitch-readout-value'),
  pitchUpBtn: document.getElementById('pitch-up-btn'),
  pitchSlider: document.getElementById('pitch-slider'),

  memoryBar: document.getElementById('memory-bar'),
  memoryText: document.getElementById('memory-text'),
  clearMemoryBtn: document.getElementById('clear-memory-btn'),

  advancedDetails: document.getElementById('advanced-details'),
  bassPreserve: document.getElementById('bass-preserve'),
  bassPreserveValue: document.getElementById('bass-preserve-value'),
  bassCutoff: document.getElementById('bass-cutoff'),
  bassCutoffValue: document.getElementById('bass-cutoff-value'),
  formantToggle: document.getElementById('formant-toggle'),
  outputGain: document.getElementById('output-gain'),
  outputGainValue: document.getElementById('output-gain-value'),

  aiCacheBadge: document.getElementById('ai-cache-badge'),
  aiModelSelect: document.getElementById('ai-model-select'),
  aiModelOptionCustom: document.getElementById('ai-model-option-custom'),
  aiModelMeta: document.getElementById('ai-model-meta'),
  aiDownloadBtn: document.getElementById('ai-download-btn'),
  aiImportBtn: document.getElementById('ai-import-btn'),
  aiDeleteBtn: document.getElementById('ai-delete-btn'),
  aiImportInput: document.getElementById('ai-import-input'),

  shortcutsList: document.getElementById('shortcuts-list'),
  openShortcutsBtn: document.getElementById('open-shortcuts-btn'),
  resetBtn: document.getElementById('reset-btn'),
};

const ALL_SLIDERS = [
  el.vocalStrength,
  el.aiVocalMix,
  el.pitchSlider,
  el.bassPreserve,
  el.bassCutoff,
  el.outputGain,
];

let state = {
  tabId: null,
  captureState: CAPTURE_STATES.IDLE,
  active: false,
  settings: { ...DEFAULT_SETTINGS },
  videoId: null,
  pageKind: 'web',
  title: '',
  hasSavedMemory: false,
  savedEntry: null,
  capturable: true,
  unsupportedReason: '',
  error: '',
};

let aiStatus = {
  webgpuAvailable: false,
  backend: 'none',
  state: 'idle',
  activeModelId: null,
  downloadProgress: null,
  cachedModels: [],
  rtf: null,
  latencySec: null,
  fallbackReason: null,
  error: null,
};

let currentWindowId = null;
let pendingPatch = null;
let pendingAutoStart = false;
let pendingStreamIdPromise = null;
let throttleTimerId = null;
let isSendingUpdate = false;
let isPowerActionPending = false;
let isAiActionPending = false;
let aiAlert = '';
let activeSliderId = null;
let rollbackSnapshot = null;

async function acquireStreamIdForGesture() {
  if (
    state.active ||
    !state.capturable ||
    state.tabId === null ||
    typeof chrome.tabCapture?.getMediaStreamId !== 'function'
  ) {
    return null;
  }
  try {
    // Invoked synchronously before the first await so the user gesture is preserved.
    const id = await chrome.tabCapture.getMediaStreamId({ targetTabId: state.tabId });
    return typeof id === 'string' && id.trim().length > 0 ? id.trim() : null;
  } catch {
    return null;
  }
}

async function resolveOptionalStreamId(promise) {
  if (!promise) return null;
  try {
    const id = await promise;
    return typeof id === 'string' && id.trim().length > 0 ? id.trim() : null;
  } catch {
    return null;
  }
}

function cloneState(source) {
  return {
    ...source,
    settings: { ...source.settings },
  };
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

function setAlert(message) {
  const text = typeof message === 'string' ? message.trim() : '';
  if (!text) {
    el.alertBanner.hidden = true;
    el.alertMessage.textContent = '';
    return;
  }
  el.alertMessage.textContent = text;
  el.alertBanner.hidden = false;
}

function normalizeBackgroundState(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const source = payload.state && typeof payload.state === 'object' ? payload.state : payload;
  const nextCaptureState = source.captureState || (source.active ? CAPTURE_STATES.ACTIVE : CAPTURE_STATES.IDLE);
  const nextActive = typeof source.active === 'boolean'
    ? source.active
    : nextCaptureState === CAPTURE_STATES.ACTIVE;

  return {
    tabId: source.tabId ?? state.tabId,
    captureState: nextCaptureState,
    active: nextActive,
    settings: sanitizeSettings(source.settings, state.settings),
    videoId: source.videoId !== undefined ? source.videoId : state.videoId,
    pageKind: source.pageKind || state.pageKind || 'web',
    title: typeof source.title === 'string' ? source.title : state.title,
    hasSavedMemory:
      typeof source.hasSavedMemory === 'boolean'
        ? source.hasSavedMemory
        : Boolean(source.savedEntry),
    savedEntry: source.savedEntry !== undefined ? source.savedEntry : state.savedEntry,
    capturable: typeof source.capturable === 'boolean' ? source.capturable : state.capturable,
    unsupportedReason:
      source.unsupportedReason !== undefined
        ? source.unsupportedReason || ''
        : state.unsupportedReason,
    error: typeof source.error === 'string' ? source.error : '',
  };
}

function formatMb(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return '0.0';
  return (num / (1024 * 1024)).toFixed(1);
}

function formatAiVocalMixAria(pct) {
  const rounded = Math.round(pct);
  if (rounded === 0) return '0%（純伴奏）';
  if (rounded === 25) return '25%（輕導唱）';
  if (rounded === 100) return '100%（原曲）';
  return `${rounded}%`;
}

function formatImportError(err) {
  const raw = typeof err?.message === 'string' ? err.message.trim() : '';
  if (raw && /[\u4e00-\u9fff]/.test(raw)) {
    return raw;
  }
  const lower = raw.toLowerCase();
  if (lower.includes('invalid onnx') || lower.includes('too small') || lower.includes('protobuf')) {
    return '匯入失敗：檔案不是有效的 .onnx 模型，請確認檔案格式後再試。';
  }
  if (lower.includes('quota')) {
    return '匯入失敗：瀏覽器本機儲存空間不足，請先清除部分快取後再試。';
  }
  return raw ? `匯入本機模型失敗：${raw}` : '匯入本機模型失敗，請確認 .onnx 檔案是否完整。';
}

function getCachedModelSummary(modelId) {
  if (!modelId || !Array.isArray(aiStatus.cachedModels)) return null;
  return aiStatus.cachedModels.find((item) => item && item.id === modelId) || null;
}

function isModelCached(modelId) {
  return Boolean(getCachedModelSummary(modelId));
}

function upsertCachedModelSummary(summary) {
  if (!summary || !summary.id) return;
  const list = Array.isArray(aiStatus.cachedModels) ? [...aiStatus.cachedModels] : [];
  const idx = list.findIndex((item) => item && item.id === summary.id);
  if (idx >= 0) {
    list[idx] = summary;
  } else {
    list.push(summary);
  }
  aiStatus.cachedModels = list;
}

function removeCachedModelSummary(modelId) {
  if (!modelId || !Array.isArray(aiStatus.cachedModels)) return;
  aiStatus.cachedModels = aiStatus.cachedModels.filter((item) => item && item.id !== modelId);
}

function normalizeAiStatus(payload) {
  if (!payload || typeof payload !== 'object') return false;
  const source =
    payload.status && typeof payload.status === 'object' ? payload.status : payload;

  if (typeof source.webgpuAvailable === 'boolean') {
    aiStatus.webgpuAvailable = source.webgpuAvailable;
  }
  if (typeof source.backend === 'string' && VALID_AI_BACKENDS.has(source.backend)) {
    aiStatus.backend = source.backend;
  }
  if (typeof source.state === 'string' && VALID_AI_STATES.has(source.state)) {
    aiStatus.state = source.state;
  }
  if (source.activeModelId !== undefined) {
    aiStatus.activeModelId =
      typeof source.activeModelId === 'string' && source.activeModelId
        ? source.activeModelId
        : null;
  }
  if (source.downloadProgress !== undefined) {
    aiStatus.downloadProgress =
      source.downloadProgress && typeof source.downloadProgress === 'object'
        ? { ...source.downloadProgress }
        : null;
  } else if (source.state && source.state !== 'downloading') {
    aiStatus.downloadProgress = null;
  }
  if (Array.isArray(source.cachedModels)) {
    aiStatus.cachedModels = source.cachedModels.filter((item) => item && item.id);
  }
  if (source.rtf !== undefined) {
    aiStatus.rtf =
      typeof source.rtf === 'number' && Number.isFinite(source.rtf) ? source.rtf : null;
  }
  if (source.latencySec !== undefined) {
    aiStatus.latencySec =
      typeof source.latencySec === 'number' && Number.isFinite(source.latencySec)
        ? source.latencySec
        : null;
  }
  if (source.fallbackReason !== undefined) {
    aiStatus.fallbackReason =
      typeof source.fallbackReason === 'string' && source.fallbackReason.trim()
        ? source.fallbackReason.trim()
        : null;
  }
  if (source.error !== undefined) {
    aiStatus.error =
      typeof source.error === 'string' && source.error.trim()
        ? source.error.trim()
        : null;
  }
  return true;
}

/**
 * Synchronously invokes chrome.permissions.request inside a user click gesture.
 * Resolves to true if granted (or if optional permissions API is unavailable).
 */
function requestHfDownloadPermission() {
  if (typeof chrome.permissions?.request !== 'function') {
    return Promise.resolve(true);
  }
  try {
    return Promise.resolve(
      chrome.permissions.request({ origins: [...HF_PERMISSION_ORIGINS] }),
    )
      .then((granted) => Boolean(granted))
      .catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}

function computeAiStatusPresentation(settings) {
  const selectedModelId = settings.aiModelId || AI_MODEL_IDS.MDX_KARA;
  const spec = getAiModelSpec(selectedModelId);
  const cached = isModelCached(selectedModelId);
  const dp = aiStatus.downloadProgress;
  const isDownloading = aiStatus.state === 'downloading';

  if (isDownloading) {
    const downloadingSpec = getAiModelSpec(dp?.modelId || selectedModelId);
    const loaded = typeof dp?.loaded === 'number' && Number.isFinite(dp.loaded) ? dp.loaded : 0;
    const total =
      typeof dp?.total === 'number' && Number.isFinite(dp.total) && dp.total > 0
        ? dp.total
        : downloadingSpec.sizeBytes || 0;

    if (total > 0) {
      const pct =
        typeof dp?.percent === 'number' && Number.isFinite(dp.percent)
          ? Math.min(100, Math.max(0, Math.round(dp.percent)))
          : Math.min(100, Math.max(0, Math.round((loaded / total) * 100)));
      const text = `下載 AI 模型中 ${pct}% · ${formatMb(loaded)} / ${formatMb(total)} MB`;
      return {
        visualState: 'downloading',
        text,
        title: text,
        showProgress: true,
        progressPercent: pct,
        actionLabel: '',
        actionKind: '',
      };
    }

    return {
      visualState: 'downloading',
      text: '下載 AI 模型中…',
      title: '下載 AI 模型中…',
      showProgress: true,
      progressPercent: null,
      actionLabel: '',
      actionKind: '',
    };
  }

  if (!cached) {
    if (selectedModelId === AI_MODEL_IDS.CUSTOM) {
      return {
        visualState: 'uncached',
        text: '尚未匯入自訂 .onnx 模型',
        title: '請匯入本機 .onnx 模型後再啟用 AI 伴奏',
        showProgress: false,
        progressPercent: null,
        actionLabel: '匯入 .onnx',
        actionKind: 'import',
      };
    }
    const text = `模型未下載（約 ${formatMb(spec.sizeBytes)} MB）`;
    return {
      visualState: 'uncached',
      text,
      title: text,
      showProgress: false,
      progressPercent: null,
      actionLabel: '下載模型',
      actionKind: 'download',
    };
  }

  if (aiStatus.state === 'loading') {
    return {
      visualState: 'loading',
      text: '載入模型中…',
      title: '正在初始化 ONNX 推論工作執行緒…',
      showProgress: true,
      progressPercent: null,
      actionLabel: '',
      actionKind: '',
    };
  }

  if (aiStatus.state === 'warming') {
    return {
      visualState: 'warming',
      text: '暖機緩衝中…',
      title: '正在進行首次推論暖機與音訊緩衝…',
      showProgress: true,
      progressPercent: null,
      actionLabel: '',
      actionKind: '',
    };
  }

  if (aiStatus.state === 'fallback') {
    return {
      visualState: 'fallback',
      text: '算力不足已自動切回 DSP',
      title: aiStatus.fallbackReason || '推論速度低於即時需求，已自動切換回極速 DSP 模式。',
      showProgress: false,
      progressPercent: null,
      actionLabel: '重試 AI',
      actionKind: 'retry',
    };
  }

  if (aiStatus.state === 'error') {
    const errMsg = aiStatus.error ? `AI 錯誤：${aiStatus.error}` : 'AI 引擎發生錯誤';
    return {
      visualState: 'error',
      text: errMsg,
      title: aiStatus.error || errMsg,
      showProgress: false,
      progressPercent: null,
      actionLabel: '重試',
      actionKind: 'retry',
    };
  }

  if (aiStatus.state === 'ready') {
    const hasLatency =
      typeof aiStatus.latencySec === 'number' &&
      Number.isFinite(aiStatus.latencySec) &&
      aiStatus.latencySec > 0;
    const latencyLabel = hasLatency ? aiStatus.latencySec.toFixed(1) : '2.0';

    let text;
    if (aiStatus.backend === 'webgpu') {
      text = `WebGPU 加速中 · 延遲 ~${latencyLabel}s`;
    } else if (aiStatus.backend === 'wasm') {
      text = hasLatency ? `WASM CPU 模式 · 延遲 ~${latencyLabel}s` : 'WASM CPU 模式';
    } else {
      text = `AI 伴奏執行中 · 延遲 ~${latencyLabel}s`;
    }
    return {
      visualState: 'ready',
      text,
      title: text,
      showProgress: false,
      progressPercent: null,
      actionLabel: '',
      actionKind: '',
    };
  }

  // Idle & cached
  let idleText;
  if (!settings.vocalRemovalEnabled) {
    idleText = '模型已快取 · 開啟去人聲後啟動';
  } else if (!state.active) {
    idleText = '模型已快取 · 啟用音訊後啟動';
  } else if (aiStatus.backend === 'webgpu' || aiStatus.webgpuAvailable) {
    idleText = '模型已就緒 · WebGPU 待命';
  } else {
    idleText = '模型已就緒 · WASM CPU 待命';
  }

  return {
    visualState: 'idle',
    text: idleText,
    title: idleText,
    showProgress: false,
    progressPercent: null,
    actionLabel: '',
    actionKind: '',
  };
}

function renderAiSection(s, controlsDisabled, skipActiveSlider) {
  const isAiEngine = s.removalEngine === REMOVAL_ENGINES.AI;
  const selectedModelId = s.aiModelId || AI_MODEL_IDS.MDX_KARA;
  const spec = getAiModelSpec(selectedModelId);
  const cachedSummary = getCachedModelSummary(selectedModelId);
  const cached = Boolean(cachedSummary);
  const customSummary = getCachedModelSummary(AI_MODEL_IDS.CUSTOM);
  const isDownloadingAny = aiStatus.state === 'downloading';
  const isDownloadingSelected =
    isDownloadingAny &&
    (!aiStatus.downloadProgress?.modelId || aiStatus.downloadProgress.modelId === selectedModelId);

  // Segmented engine toggle inside #vocal-card
  el.vocalCard.dataset.engine = s.removalEngine;
  el.engineDspBtn.setAttribute('aria-pressed', String(!isAiEngine));
  el.engineAiBtn.setAttribute('aria-pressed', String(isAiEngine));
  el.engineDspBtn.disabled = controlsDisabled;
  el.engineAiBtn.disabled = controlsDisabled || isAiActionPending;

  // Toggle DSP vs AI panel inside #vocal-card
  el.vocalDspPanel.hidden = isAiEngine;
  el.vocalAiPanel.hidden = !isAiEngine;

  // AI status pill & progress bar
  const presentation = computeAiStatusPresentation(s);
  el.aiStatusBox.dataset.aiState = presentation.visualState;
  el.aiStatusText.textContent = presentation.text;
  el.aiStatusText.title = presentation.title;

  if (presentation.actionLabel) {
    el.aiStatusActionBtn.hidden = false;
    el.aiStatusActionBtn.textContent = presentation.actionLabel;
    el.aiStatusActionBtn.dataset.action = presentation.actionKind;
    el.aiStatusActionBtn.disabled =
      isAiActionPending ||
      (presentation.actionKind === 'retry' && controlsDisabled);
  } else {
    el.aiStatusActionBtn.hidden = true;
    el.aiStatusActionBtn.dataset.action = '';
  }

  if (presentation.showProgress) {
    el.aiDownloadProgress.hidden = false;
    el.aiDownloadProgress.max = 100;
    if (typeof presentation.progressPercent === 'number') {
      el.aiDownloadProgress.value = presentation.progressPercent;
    } else {
      el.aiDownloadProgress.removeAttribute('value');
    }
  } else {
    el.aiDownloadProgress.hidden = true;
  }

  // AI vocal mix slider & preset chips
  const mixPct = Math.round(s.aiVocalMix * 100);
  if (!(skipActiveSlider && activeSliderId === el.aiVocalMix.id)) {
    el.aiVocalMix.value = String(mixPct);
  }
  el.aiVocalMix.disabled = controlsDisabled;
  el.aiVocalMixValue.textContent = `${mixPct}%`;
  syncSliderVisual(el.aiVocalMix, formatAiVocalMixAria(mixPct));

  el.aiMixPresetInst.setAttribute('aria-pressed', String(mixPct === 0));
  el.aiMixPresetGuide.setAttribute('aria-pressed', String(mixPct === 25));
  el.aiMixPresetInst.disabled = controlsDisabled;
  el.aiMixPresetGuide.disabled = controlsDisabled;

  // AI Model Management subsection inside <details>
  const showCustomOption =
    Boolean(customSummary) || selectedModelId === AI_MODEL_IDS.CUSTOM;
  el.aiModelOptionCustom.hidden = !showCustomOption;
  el.aiModelOptionCustom.disabled = !showCustomOption;
  el.aiModelOptionCustom.textContent = customSummary?.name
    ? `自訂：${customSummary.name} (${formatMb(customSummary.sizeBytes)} MB)`
    : '自訂本機模型 (.onnx)';

  el.aiModelSelect.value = selectedModelId;
  el.aiModelSelect.disabled = isAiActionPending || isDownloadingAny;

  if (isDownloadingSelected) {
    el.aiCacheBadge.dataset.cached = 'downloading';
    const pct = aiStatus.downloadProgress?.percent;
    el.aiCacheBadge.textContent =
      typeof pct === 'number' && Number.isFinite(pct) ? `下載中 ${Math.round(pct)}%` : '下載中…';
  } else if (cached) {
    el.aiCacheBadge.dataset.cached = 'true';
    el.aiCacheBadge.textContent = '已快取';
  } else {
    el.aiCacheBadge.dataset.cached = 'false';
    el.aiCacheBadge.textContent = '未下載';
  }

  if (selectedModelId === AI_MODEL_IDS.CUSTOM) {
    el.aiModelMeta.textContent = customSummary
      ? `本機檔案：${customSummary.name}（${formatMb(customSummary.sizeBytes)} MB）`
      : '支援匯入本機 UVR5 MDX-Net .onnx 模型。';
  } else if (cachedSummary) {
    el.aiModelMeta.textContent = `${spec.description}（已快取 ${formatMb(cachedSummary.sizeBytes)} MB）`;
  } else {
    el.aiModelMeta.textContent = spec.description;
  }

  const isCustomSelected = selectedModelId === AI_MODEL_IDS.CUSTOM;
  el.aiDownloadBtn.hidden = isCustomSelected;
  el.aiDownloadBtn.disabled = isAiActionPending || isDownloadingAny || cached;
  el.aiDownloadBtn.textContent = isDownloadingSelected
    ? '下載中…'
    : cached
      ? '已下載'
      : '下載模型';

  el.aiImportBtn.disabled = isAiActionPending || isDownloadingAny;
  el.aiDeleteBtn.disabled = isAiActionPending || isDownloadingAny || !cached;
}

function render(options = {}) {
  const { skipActiveSlider = false } = options;
  const s = sanitizeSettings(state.settings);
  const isTransitioning =
    state.captureState === CAPTURE_STATES.STARTING ||
    state.captureState === CAPTURE_STATES.STOPPING;
  const controlsDisabled = !state.capturable || state.tabId === null;

  // Shell state
  el.shell.dataset.captureState = state.captureState;

  // Page badge
  const kind = state.capturable ? state.pageKind || 'web' : 'restricted';
  el.pageBadge.dataset.kind = kind;
  el.pageBadge.textContent = PAGE_KIND_LABELS[kind] || PAGE_KIND_LABELS.web;

  // Power button
  el.powerBtn.disabled = controlsDisabled || isTransitioning || isPowerActionPending;
  el.powerBtn.setAttribute('aria-pressed', String(state.active));
  if (state.captureState === CAPTURE_STATES.STARTING) {
    el.powerBtn.textContent = '啟用中…';
  } else if (state.captureState === CAPTURE_STATES.STOPPING) {
    el.powerBtn.textContent = '停用中…';
  } else {
    el.powerBtn.textContent = state.active ? '停用' : '啟用';
  }

  // Track title
  const displayTitle = state.title || (state.capturable ? '目前分頁' : '此頁面不支援音訊處理');
  el.trackTitle.textContent = displayTitle;
  el.trackTitle.title = displayTitle;

  // Alert banner
  if (!state.capturable) {
    setAlert(state.unsupportedReason || '此頁面受瀏覽器安全限制，無法擷取音訊。');
  } else if (state.error) {
    setAlert(state.error);
  } else if (aiAlert) {
    setAlert(aiAlert);
  } else {
    setAlert('');
  }

  // Vocal remover card
  el.vocalCard.dataset.vocalActive = String(s.vocalRemovalEnabled);
  el.vocalToggle.checked = s.vocalRemovalEnabled;
  el.vocalToggle.disabled = controlsDisabled;

  const vocalPct = Math.round(s.vocalStrength * 100);
  if (!(skipActiveSlider && activeSliderId === el.vocalStrength.id)) {
    el.vocalStrength.value = String(vocalPct);
  }
  el.vocalStrength.disabled = controlsDisabled;
  el.vocalStrengthValue.textContent = `${vocalPct}%`;
  syncSliderVisual(el.vocalStrength, `${vocalPct}%`);

  renderAiSection(s, controlsDisabled, skipActiveSlider);

  // Pitch shift card
  const pitch = s.pitchSemitones;
  const pitchLabel = formatPitchLabel(pitch);
  el.pitchCard.dataset.pitchShifted = String(pitch !== 0);
  el.pitchReadoutValue.textContent = pitchLabel;
  el.pitchReadout.setAttribute('aria-label', `目前音高：${pitchLabel}，點擊恢復原調`);
  el.pitchReadout.disabled = controlsDisabled;
  el.pitchDownBtn.disabled = controlsDisabled || pitch <= -12;
  el.pitchUpBtn.disabled = controlsDisabled || pitch >= 12;

  if (!(skipActiveSlider && activeSliderId === el.pitchSlider.id)) {
    el.pitchSlider.value = String(pitch);
  }
  el.pitchSlider.disabled = controlsDisabled;
  syncSliderVisual(el.pitchSlider, pitchLabel);

  // Song memory bar (only when YouTube videoId exists)
  if (state.videoId) {
    el.memoryBar.hidden = false;
    el.memoryBar.dataset.saved = String(state.hasSavedMemory);
    el.memoryText.textContent = state.hasSavedMemory
      ? '已自動記憶此曲設定'
      : '調整後將自動記憶此曲設定';
    el.clearMemoryBtn.disabled = controlsDisabled || !state.hasSavedMemory;
  } else {
    el.memoryBar.hidden = true;
  }

  // Advanced controls
  const bassPct = Math.round(s.bassPreserve * 100);
  if (!(skipActiveSlider && activeSliderId === el.bassPreserve.id)) {
    el.bassPreserve.value = String(bassPct);
  }
  el.bassPreserve.disabled = controlsDisabled;
  el.bassPreserveValue.textContent = `${bassPct}%`;
  syncSliderVisual(el.bassPreserve, `${bassPct}%`);

  const cutoffHz = Math.round(s.bassCutoffHz);
  if (!(skipActiveSlider && activeSliderId === el.bassCutoff.id)) {
    el.bassCutoff.value = String(cutoffHz);
  }
  el.bassCutoff.disabled = controlsDisabled;
  el.bassCutoffValue.textContent = `${cutoffHz} Hz`;
  syncSliderVisual(el.bassCutoff, `${cutoffHz} Hz`);

  el.formantToggle.checked = s.formantCompensation;
  el.formantToggle.disabled = controlsDisabled;

  const gainPct = Math.round(s.outputGain * 100);
  if (!(skipActiveSlider && activeSliderId === el.outputGain.id)) {
    el.outputGain.value = String(gainPct);
  }
  el.outputGain.disabled = controlsDisabled;
  el.outputGainValue.textContent = `${gainPct}%`;
  syncSliderVisual(el.outputGain, `${gainPct}%`);

  // Footer reset button
  el.resetBtn.disabled = controlsDisabled;
}

async function sendToBackground(payload) {
  try {
    const response = await chrome.runtime.sendMessage({
      target: TARGETS.BACKGROUND,
      ...payload,
    });
    if (!response) {
      return { ok: false, error: '無法連線至背景服務，請重新開啟面板再試。' };
    }
    return response;
  } catch (err) {
    return {
      ok: false,
      error: err?.message || '與背景服務通訊時發生錯誤。',
    };
  }
}

async function refreshTabState() {
  if (state.tabId === null) return;
  const res = await sendToBackground({
    type: MSG.GET_TAB_STATE,
    tabId: state.tabId,
  });

  if (res.ok) {
    const normalized = normalizeBackgroundState(res);
    if (normalized) {
      state = normalized;
      render({ skipActiveSlider: Boolean(activeSliderId) });
    }
  } else {
    state.error = res.error || '無法取得目前分頁狀態。';
    render();
  }
}

async function refreshAiStatus() {
  const res = await sendToBackground({ type: MSG.AI_GET_STATUS });
  let hasCachedList = false;

  if (res?.ok) {
    normalizeAiStatus(res);
    const source = res.status && typeof res.status === 'object' ? res.status : res;
    hasCachedList = Array.isArray(source.cachedModels);
  }

  if (!hasCachedList) {
    try {
      const localCached = await listCachedModels();
      if (Array.isArray(localCached)) {
        aiStatus.cachedModels = localCached;
      }
    } catch {
      // Ignore IDB fallback errors in restricted environments
    }
  }

  render({ skipActiveSlider: Boolean(activeSliderId) });
}

function applyOptimisticPatch(patch) {
  if (!rollbackSnapshot) {
    rollbackSnapshot = cloneState(state);
  }
  state.settings = sanitizeSettings(patch, state.settings);
  state.error = '';
  render({ skipActiveSlider: Boolean(activeSliderId) });
}

async function flushPendingSettings() {
  if (throttleTimerId !== null) {
    clearTimeout(throttleTimerId);
    throttleTimerId = null;
  }

  if (isSendingUpdate || !pendingPatch || state.tabId === null || !state.capturable) {
    return;
  }

  const patchToSend = pendingPatch;
  pendingPatch = null;
  const autoStartForThisBatch = pendingAutoStart;
  pendingAutoStart = false;
  const streamPromiseForThisBatch = pendingStreamIdPromise;
  pendingStreamIdPromise = null;
  isSendingUpdate = true;

  const snapshotForThisBatch = rollbackSnapshot || cloneState(state);

  try {
    const streamId =
      !state.active && autoStartForThisBatch
        ? await resolveOptionalStreamId(streamPromiseForThisBatch)
        : null;

    const payload = {
      type: MSG.UPDATE_SETTINGS,
      tabId: state.tabId,
      patch: patchToSend,
      autoStart: autoStartForThisBatch,
    };
    if (streamId) {
      payload.streamId = streamId;
    }

    const res = await sendToBackground(payload);

    if (res.ok) {
      rollbackSnapshot = null;
      const normalized = normalizeBackgroundState(res);
      if (normalized) {
        if (pendingPatch) {
          // Keep user's newer unsent local edits on top of server metadata
          normalized.settings = sanitizeSettings(pendingPatch, normalized.settings);
        }
        state = normalized;
        render({ skipActiveSlider: Boolean(activeSliderId) });
      }
    } else {
      pendingPatch = null;
      pendingAutoStart = false;
      pendingStreamIdPromise = null;
      rollbackSnapshot = null;
      state = cloneState(snapshotForThisBatch);
      state.error = res.error || '無法套用音訊設定，請稍後再試。';
      render();
    }
  } finally {
    isSendingUpdate = false;
    if (pendingPatch) {
      await flushPendingSettings();
    }
  }
}

function queueSettingsUpdate(
  patch,
  { immediate = false, autoStart = true, streamIdPromise = null } = {},
) {
  if (!state.capturable || state.tabId === null) return;

  // Grab tabCapture streamId synchronously inside the user gesture before any await/timer
  if (autoStart && !state.active && !pendingStreamIdPromise) {
    pendingStreamIdPromise = streamIdPromise || acquireStreamIdForGesture();
  }

  applyOptimisticPatch(patch);
  pendingPatch = pendingPatch ? { ...pendingPatch, ...patch } : { ...patch };
  pendingAutoStart = pendingAutoStart || autoStart;

  if (immediate) {
    void flushPendingSettings();
    return;
  }

  if (throttleTimerId === null) {
    throttleTimerId = setTimeout(() => {
      throttleTimerId = null;
      void flushPendingSettings();
    }, SLIDER_THROTTLE_MS);
  }
}

async function startModelDownload(modelId, { skipPermissionRequest = false } = {}) {
  const targetModelId = modelId || AI_MODEL_IDS.MDX_KARA;
  const spec = getAiModelSpec(targetModelId);

  if (!spec.downloadable) {
    aiAlert = '自訂模型無法自動下載，請使用「匯入 .onnx」選擇本機檔案。';
    render();
    return false;
  }

  if (aiStatus.state === 'downloading' || isAiActionPending) {
    return false;
  }

  // Request optional host permission synchronously inside the click gesture before any await
  const permPromise = skipPermissionRequest
    ? Promise.resolve(true)
    : requestHfDownloadPermission();

  const granted = await permPromise;
  if (!granted) {
    aiAlert = HF_PERMISSION_DENIED_MESSAGE;
    render();
    return false;
  }

  aiAlert = '';
  isAiActionPending = true;
  aiStatus.state = 'downloading';
  aiStatus.error = null;
  aiStatus.fallbackReason = null;
  aiStatus.downloadProgress = {
    modelId: targetModelId,
    loaded: 0,
    total: spec.sizeBytes || 0,
    percent: 0,
  };
  render();

  try {
    const res = await sendToBackground({
      type: MSG.AI_DOWNLOAD_MODEL,
      modelId: targetModelId,
    });

    if (res?.ok) {
      normalizeAiStatus(res);
      await refreshAiStatus();
      return true;
    }

    const errMsg = res?.error || 'AI 模型下載失敗，請檢查網路連線後再試。';
    aiStatus.state = 'error';
    aiStatus.error = errMsg;
    aiStatus.downloadProgress = null;
    aiAlert = errMsg;
    return false;
  } finally {
    isAiActionPending = false;
    render();
  }
}

async function handleEngineSwitch(targetEngine) {
  if (!state.capturable || state.tabId === null) return;

  if (targetEngine === REMOVAL_ENGINES.DSP) {
    aiAlert = '';
    queueSettingsUpdate({ removalEngine: REMOVAL_ENGINES.DSP }, { immediate: true });
    return;
  }

  if (targetEngine !== REMOVAL_ENGINES.AI) return;

  const s = sanitizeSettings(state.settings);
  const modelId = s.aiModelId || AI_MODEL_IDS.MDX_KARA;

  if (isModelCached(modelId)) {
    aiAlert = '';
    queueSettingsUpdate(
      {
        removalEngine: REMOVAL_ENGINES.AI,
        aiModelId: modelId,
        vocalRemovalEnabled: true,
      },
      { immediate: true },
    );
    return;
  }

  if (modelId === AI_MODEL_IDS.CUSTOM) {
    aiAlert =
      '尚未匯入自訂 .onnx 模型，請在下方「進階微調與快捷鍵 → AI 模型管理」點擊「匯入 .onnx」，或改選內建模型。';
    if (el.advancedDetails) {
      el.advancedDetails.open = true;
    }
    render();
    return;
  }

  // Model not yet cached: synchronously capture BOTH tabCapture streamId and optional host permission
  // inside the click gesture before the first await!
  const streamIdPromise = !state.active ? acquireStreamIdForGesture() : null;
  const permPromise = requestHfDownloadPermission();

  const granted = await permPromise;
  if (!granted) {
    aiAlert = HF_PERMISSION_DENIED_MESSAGE;
    render();
    return;
  }

  aiAlert = '';
  queueSettingsUpdate(
    {
      removalEngine: REMOVAL_ENGINES.AI,
      aiModelId: modelId,
      vocalRemovalEnabled: true,
    },
    { immediate: true, autoStart: true, streamIdPromise },
  );

  if (aiStatus.state !== 'downloading') {
    void startModelDownload(modelId, { skipPermissionRequest: true });
  }
}

function handleAiStatusAction() {
  const action = el.aiStatusActionBtn.dataset.action;
  const s = sanitizeSettings(state.settings);
  const modelId = s.aiModelId || AI_MODEL_IDS.MDX_KARA;

  if (action === 'import') {
    el.aiImportInput?.click();
    return;
  }

  if (action === 'download') {
    void startModelDownload(modelId);
    return;
  }

  if (action === 'retry') {
    if (!isModelCached(modelId) && modelId !== AI_MODEL_IDS.CUSTOM) {
      void startModelDownload(modelId);
      return;
    }
    aiAlert = '';
    aiStatus.error = null;
    aiStatus.fallbackReason = null;
    queueSettingsUpdate(
      {
        removalEngine: REMOVAL_ENGINES.AI,
        aiModelId: modelId,
        vocalRemovalEnabled: true,
      },
      { immediate: true },
    );
  }
}

function handleModelSelectChange() {
  const nextModelId = el.aiModelSelect.value;
  if (!nextModelId) return;

  aiAlert = '';
  const s = sanitizeSettings(state.settings);

  if (!state.capturable || state.tabId === null) {
    state.settings = sanitizeSettings({ aiModelId: nextModelId }, state.settings);
    render();
    return;
  }

  const shouldAutoStart =
    s.removalEngine === REMOVAL_ENGINES.AI && (state.active || s.vocalRemovalEnabled);

  queueSettingsUpdate(
    { aiModelId: nextModelId },
    { immediate: true, autoStart: shouldAutoStart },
  );
}

async function handleDeleteModel() {
  const s = sanitizeSettings(state.settings);
  const modelId = s.aiModelId || AI_MODEL_IDS.MDX_KARA;

  if (!isModelCached(modelId) || isAiActionPending || aiStatus.state === 'downloading') {
    return;
  }

  aiAlert = '';
  isAiActionPending = true;
  render();

  try {
    const res = await sendToBackground({
      type: MSG.AI_DELETE_MODEL,
      modelId,
    });

    if (res?.ok) {
      removeCachedModelSummary(modelId);
      normalizeAiStatus(res);

      if (modelId === AI_MODEL_IDS.CUSTOM) {
        if (state.capturable && state.tabId !== null) {
          queueSettingsUpdate(
            { aiModelId: AI_MODEL_IDS.MDX_KARA },
            { immediate: true, autoStart: false },
          );
        } else {
          state.settings = sanitizeSettings(
            { aiModelId: AI_MODEL_IDS.MDX_KARA },
            state.settings,
          );
        }
      }
      await refreshAiStatus();
    } else {
      aiAlert = res?.error || '清除模型快取失敗，請稍後再試。';
    }
  } finally {
    isAiActionPending = false;
    render();
  }
}

async function handleImportFileSelected(event) {
  const input = event.target;
  const file = input?.files?.[0];
  if (input) {
    input.value = '';
  }
  if (!file || isAiActionPending) return;

  // Preserve gesture for tabCapture before awaiting file.arrayBuffer()
  const streamIdPromise =
    state.capturable && !state.active ? acquireStreamIdForGesture() : null;

  aiAlert = '';
  isAiActionPending = true;
  render();

  try {
    const arrayBuffer = await file.arrayBuffer();
    const summary = await saveCustomModel(arrayBuffer, file.name);
    upsertCachedModelSummary(summary);

    const res = await sendToBackground({
      type: MSG.AI_IMPORT_MODEL,
      modelId: AI_MODEL_IDS.CUSTOM,
      name: file.name,
      sizeBytes: file.size,
    });

    if (res?.ok) {
      normalizeAiStatus(res);
    } else if (res?.error) {
      aiAlert = res.error;
    }

    if (state.capturable && state.tabId !== null) {
      queueSettingsUpdate(
        {
          aiModelId: AI_MODEL_IDS.CUSTOM,
          removalEngine: REMOVAL_ENGINES.AI,
          vocalRemovalEnabled: true,
        },
        { immediate: true, autoStart: true, streamIdPromise },
      );
    } else {
      state.settings = sanitizeSettings(
        {
          aiModelId: AI_MODEL_IDS.CUSTOM,
          removalEngine: REMOVAL_ENGINES.AI,
          vocalRemovalEnabled: true,
        },
        state.settings,
      );
    }

    await refreshAiStatus();
  } catch (err) {
    aiAlert = formatImportError(err);
  } finally {
    isAiActionPending = false;
    render();
  }
}

async function handlePowerToggle() {
  if (!state.capturable || state.tabId === null || isPowerActionPending) return;

  const turningOn = !state.active;
  // Grab streamId synchronously inside the click gesture before any await
  const streamIdPromise = turningOn ? acquireStreamIdForGesture() : null;

  // Flush any pending slider changes before toggling power
  if (pendingPatch) {
    await flushPendingSettings();
  }

  const snapshot = cloneState(state);

  isPowerActionPending = true;
  state.captureState = turningOn ? CAPTURE_STATES.STARTING : CAPTURE_STATES.STOPPING;
  state.error = '';
  render();

  try {
    const payload = {
      type: turningOn ? MSG.ENABLE_CAPTURE : MSG.DISABLE_CAPTURE,
      tabId: state.tabId,
    };
    if (turningOn) {
      const streamId = await resolveOptionalStreamId(streamIdPromise);
      if (streamId) {
        payload.streamId = streamId;
      }
    }

    const res = await sendToBackground(payload);

    if (res.ok) {
      const normalized = normalizeBackgroundState(res);
      if (normalized) {
        state = normalized;
      }
    } else {
      state = cloneState(snapshot);
      state.error = res.error || (turningOn ? '無法啟用音訊處理。' : '無法停用音訊處理。');
    }
  } finally {
    isPowerActionPending = false;
    render();
  }
}

async function handleResetSettings() {
  if (!state.capturable || state.tabId === null) return;

  if (throttleTimerId !== null) {
    clearTimeout(throttleTimerId);
    throttleTimerId = null;
  }
  pendingPatch = null;
  pendingAutoStart = false;
  aiAlert = '';

  const snapshot = cloneState(state);
  state.settings = { ...DEFAULT_SETTINGS };
  state.error = '';
  render();

  const res = await sendToBackground({
    type: MSG.RESET_SETTINGS,
    tabId: state.tabId,
  });

  if (res.ok) {
    const normalized = normalizeBackgroundState(res);
    if (normalized) {
      state = normalized;
    }
  } else {
    state = cloneState(snapshot);
    state.error = res.error || '還原設定失敗。';
  }
  render();
}

async function handleClearMemory() {
  if (!state.capturable || state.tabId === null || !state.videoId) return;

  if (throttleTimerId !== null) {
    clearTimeout(throttleTimerId);
    throttleTimerId = null;
  }
  pendingPatch = null;
  pendingAutoStart = false;
  aiAlert = '';

  const snapshot = cloneState(state);
  state.hasSavedMemory = false;
  state.savedEntry = null;
  state.settings = { ...DEFAULT_SETTINGS };
  state.error = '';
  render();

  const res = await sendToBackground({
    type: MSG.CLEAR_SONG_MEMORY,
    tabId: state.tabId,
    resetToDefault: true,
  });

  if (res.ok) {
    const normalized = normalizeBackgroundState(res);
    if (normalized) {
      state = normalized;
    }
  } else {
    state = cloneState(snapshot);
    state.error = res.error || '清除歌曲記憶失敗。';
  }
  render();
}

function stepPitch(delta) {
  if (!state.capturable || state.tabId === null) return;
  const current = sanitizeSettings(state.settings).pitchSemitones;
  const next = sanitizeSettings({ pitchSemitones: current + delta }).pitchSemitones;
  if (next === current && state.active) return;
  queueSettingsUpdate({ pitchSemitones: next }, { immediate: true });
}

function bindSlider(slider, { toPatch, formatText }) {
  slider.addEventListener('pointerdown', () => {
    activeSliderId = slider.id;
  });

  const endDrag = () => {
    if (activeSliderId === slider.id) {
      activeSliderId = null;
    }
  };
  slider.addEventListener('pointerup', endDrag);
  slider.addEventListener('pointercancel', endDrag);
  slider.addEventListener('blur', endDrag);

  slider.addEventListener('input', () => {
    const rawNum = Number(slider.value);
    syncSliderVisual(slider, formatText(rawNum));
    queueSettingsUpdate(toPatch(rawNum), { immediate: false });
  });

  slider.addEventListener('change', () => {
    activeSliderId = null;
    const rawNum = Number(slider.value);
    syncSliderVisual(slider, formatText(rawNum));
    queueSettingsUpdate(toPatch(rawNum), { immediate: true });
  });
}

async function loadShortcuts() {
  if (!chrome.commands?.getAll) return;

  try {
    const commands = await chrome.commands.getAll();
    el.shortcutsList.textContent = '';

    const visibleCommands = commands.filter(
      (cmd) => cmd.name && cmd.name !== '_execute_action',
    );

    if (visibleCommands.length === 0) {
      const li = document.createElement('li');
      li.className = 'shortcut-item';
      li.textContent = '尚未設定快捷鍵';
      el.shortcutsList.appendChild(li);
      return;
    }

    for (const cmd of visibleCommands) {
      const li = document.createElement('li');
      li.className = 'shortcut-item';

      const desc = document.createElement('span');
      desc.className = 'shortcut-desc';
      desc.textContent =
        cmd.description || FALLBACK_SHORTCUT_DESCRIPTIONS[cmd.name] || cmd.name;

      const kbd = document.createElement('kbd');
      kbd.className = cmd.shortcut ? 'shortcut-key' : 'shortcut-key unset';
      kbd.textContent = cmd.shortcut || '未設定';

      li.append(desc, kbd);
      el.shortcutsList.appendChild(li);
    }
  } catch {
    // Non-critical if commands API is unavailable in a test harness
  }
}

async function handleOpenSidePanel() {
  try {
    // Synchronously start both sidePanel.open and tabCapture streamId acquisition inside the user click gesture
    const shouldPreCapture =
      state.capturable && !state.active && state.tabId !== null;
    const streamIdPromise = shouldPreCapture ? acquireStreamIdForGesture() : null;

    let opened = false;
    if (typeof chrome.sidePanel?.open === 'function') {
      if (typeof currentWindowId === 'number') {
        await chrome.sidePanel.open({ windowId: currentWindowId });
        opened = true;
      } else {
        const currentWindow = await chrome.windows.getCurrent();
        if (typeof currentWindow?.id === 'number') {
          await chrome.sidePanel.open({ windowId: currentWindow.id });
          opened = true;
        }
      }
    }

    if (!opened) {
      const res = await sendToBackground({
        type: MSG.OPEN_SIDEPANEL,
        windowId: currentWindowId,
      });
      if (res?.ok) {
        opened = true;
      } else {
        setAlert(res?.error || '無法開啟多人 K 歌房側邊欄。');
        return;
      }
    }

    if (shouldPreCapture) {
      try {
        const streamId = await resolveOptionalStreamId(streamIdPromise);
        const enablePayload = {
          type: MSG.ENABLE_CAPTURE,
          tabId: state.tabId,
          settings: state.settings,
        };
        if (streamId) {
          enablePayload.streamId = streamId;
        }
        await sendToBackground(enablePayload);
      } catch {
        // Non-fatal: side panel is already open and shows audio status.
      }
    }

    window.close();
  } catch (err) {
    setAlert(err?.message || '無法開啟多人 K 歌房側邊欄。');
  }
}

function bindEvents() {
  el.powerBtn.addEventListener('click', () => {
    void handlePowerToggle();
  });

  if (el.openRoomPanelBtn) {
    el.openRoomPanelBtn.addEventListener('click', () => {
      void handleOpenSidePanel();
    });
  }

  el.vocalToggle.addEventListener('change', () => {
    queueSettingsUpdate(
      { vocalRemovalEnabled: el.vocalToggle.checked },
      { immediate: true },
    );
  });

  el.engineDspBtn.addEventListener('click', () => {
    void handleEngineSwitch(REMOVAL_ENGINES.DSP);
  });

  el.engineAiBtn.addEventListener('click', () => {
    void handleEngineSwitch(REMOVAL_ENGINES.AI);
  });

  el.aiStatusActionBtn.addEventListener('click', () => {
    handleAiStatusAction();
  });

  bindSlider(el.vocalStrength, {
    toPatch: (val) => ({ vocalStrength: val / 100 }),
    formatText: (val) => `${Math.round(val)}%`,
  });

  bindSlider(el.aiVocalMix, {
    toPatch: (val) => ({ aiVocalMix: val / 100 }),
    formatText: (val) => formatAiVocalMixAria(val),
  });

  el.aiMixPresetInst.addEventListener('click', () => {
    queueSettingsUpdate({ aiVocalMix: 0 }, { immediate: true });
  });

  el.aiMixPresetGuide.addEventListener('click', () => {
    queueSettingsUpdate({ aiVocalMix: 0.25 }, { immediate: true });
  });

  el.pitchDownBtn.addEventListener('click', () => stepPitch(-1));
  el.pitchUpBtn.addEventListener('click', () => stepPitch(1));
  el.pitchReadout.addEventListener('click', () => {
    if (!state.capturable || state.tabId === null) return;
    if (sanitizeSettings(state.settings).pitchSemitones === 0) return;
    queueSettingsUpdate({ pitchSemitones: 0 }, { immediate: true });
  });

  bindSlider(el.pitchSlider, {
    toPatch: (val) => ({ pitchSemitones: val }),
    formatText: (val) => formatPitchLabel(val),
  });

  el.clearMemoryBtn.addEventListener('click', () => {
    void handleClearMemory();
  });

  bindSlider(el.bassPreserve, {
    toPatch: (val) => ({ bassPreserve: val / 100 }),
    formatText: (val) => `${Math.round(val)}%`,
  });

  bindSlider(el.bassCutoff, {
    toPatch: (val) => ({ bassCutoffHz: val }),
    formatText: (val) => `${Math.round(val)} Hz`,
  });

  el.formantToggle.addEventListener('change', () => {
    queueSettingsUpdate(
      { formantCompensation: el.formantToggle.checked },
      { immediate: true },
    );
  });

  bindSlider(el.outputGain, {
    toPatch: (val) => ({ outputGain: val / 100 }),
    formatText: (val) => `${Math.round(val)}%`,
  });

  el.aiModelSelect.addEventListener('change', () => {
    handleModelSelectChange();
  });

  el.aiDownloadBtn.addEventListener('click', () => {
    const modelId = sanitizeSettings(state.settings).aiModelId || AI_MODEL_IDS.MDX_KARA;
    void startModelDownload(modelId);
  });

  el.aiImportBtn.addEventListener('click', () => {
    el.aiImportInput?.click();
  });

  el.aiImportInput.addEventListener('change', (event) => {
    void handleImportFileSelected(event);
  });

  el.aiDeleteBtn.addEventListener('click', () => {
    void handleDeleteModel();
  });

  el.openShortcutsBtn.addEventListener('click', async () => {
    try {
      await chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
    } catch (err) {
      setAlert(err?.message || '無法開啟快捷鍵設定頁面。');
    }
  });

  el.resetBtn.addEventListener('click', () => {
    void handleResetSettings();
  });

  // Popup keyboard convenience without interfering with native slider/input controls
  document.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (!state.capturable || state.tabId === null) return;

    const target = event.target;
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement
    ) {
      return;
    }

    if (event.key === 'ArrowUp' || event.key === '+' || event.key === '=') {
      event.preventDefault();
      stepPitch(1);
    } else if (event.key === 'ArrowDown' || event.key === '-' || event.key === '_') {
      event.preventDefault();
      stepPitch(-1);
    }
  });

  // Stay in sync with background state changes & live AI status updates
  if (chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((message) => {
      if (!message || typeof message !== 'object') return;
      if (message.target && message.target !== TARGETS.POPUP) return;

      if (message.type === MSG.AI_STATUS_CHANGED) {
        if (normalizeAiStatus(message)) {
          if (aiStatus.state === 'ready' || aiStatus.state === 'downloading') {
            aiAlert = '';
          } else if (aiStatus.state === 'fallback') {
            aiAlert =
              aiStatus.fallbackReason ||
              '算力不足（AI 推論速度低於即時需求），已自動切回極速 DSP 模式。';
          }
          render({ skipActiveSlider: Boolean(activeSliderId) });
        }
        return;
      }

      if (message.type !== MSG.STATE_CHANGED) return;

      const msgTabId = message.tabId ?? message.state?.tabId;
      if (state.tabId !== null && msgTabId !== undefined && msgTabId !== state.tabId) {
        return;
      }

      const normalized = normalizeBackgroundState(message);
      if (normalized) {
        if (pendingPatch) {
          normalized.settings = sanitizeSettings(pendingPatch, normalized.settings);
        }
        state = normalized;
        render({ skipActiveSlider: Boolean(activeSliderId) });
      }
    });
  }
}

async function init() {
  // Initialize slider CSS custom properties immediately before async hydration
  for (const slider of ALL_SLIDERS) {
    syncSliderVisual(slider);
  }

  bindEvents();

  try {
    const [activeTab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });

    if (typeof activeTab?.windowId === 'number') {
      currentWindowId = activeTab.windowId;
    } else if (typeof chrome.windows?.getCurrent === 'function') {
      const win = await chrome.windows.getCurrent();
      if (typeof win?.id === 'number') {
        currentWindowId = win.id;
      }
    }

    if (!activeTab || typeof activeTab.id !== 'number') {
      state.capturable = false;
      state.unsupportedReason = '找不到作用中的分頁。';
      render();
      await Promise.all([refreshAiStatus(), loadShortcuts()]);
      return;
    }

    state.tabId = activeTab.id;
    await Promise.all([refreshTabState(), refreshAiStatus(), loadShortcuts()]);
  } catch (err) {
    state.capturable = false;
    state.unsupportedReason = err?.message || '初始化面板時發生錯誤。';
    render();
    await refreshAiStatus();
  }
}

document.addEventListener('DOMContentLoaded', () => {
  void init();
});
