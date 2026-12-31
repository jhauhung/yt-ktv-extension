import {
  TARGETS,
  MSG,
  DEFAULT_SETTINGS,
  REMOVAL_ENGINES,
  sanitizeSettings,
} from '../shared/constants.js';
import SignalsmithStretch from './vendor/SignalsmithStretch.mjs';
import { createKtvReverbBuffer } from './dsp/ktv-reverb.js';
import { KtvWebRtcManager } from './webrtc-manager.js';
import {
  DEFAULT_AI_MODEL_ID,
  isKnownAiModelId,
} from './ai/model-catalog.js';
import {
  listCachedModels,
  hasCachedModel,
  deleteCachedModel,
  downloadAndCacheModel,
  saveCustomModel,
} from './ai/model-cache.js';

const VOCAL_WORKLET_PATH = 'offscreen/dsp/vocal-remover-worklet.js';
const AI_WORKLET_PATH = 'offscreen/dsp/ai-ring-bridge-worklet.js';
const AI_WORKER_PATH = 'offscreen/ai/mdx-worker.js';
const ORT_WASM_DIR_PATH = 'offscreen/vendor/ort/';
const STRETCH_VENDOR_PATH = 'offscreen/vendor/SignalsmithStretch.mjs';
const PITCH_EPSILON = 1e-4;
const CROSSFADE_SEC = 0.03;
const AI_CROSSFADE_SEC = 0.05;
const AI_PROGRESS_THROTTLE_MS = 150;
const MASTER_GAIN_TAU_SEC = 0.015;
const MIC_GAIN_TAU_SEC = 0.015;
const DEFAULT_STRETCH_LATENCY_SEC = 0.08;
const STRETCH_BLOCK_MS = 110;
const STRETCH_INTERVAL_MS = 22;
const TONALITY_HZ = 6500;

const DEFAULT_MIC_SETTINGS = Object.freeze({
  micGain: 1.0,
  reverbMix: 0.28,
  monitorSelf: false,
  micMuted: false,
});

// Set static module URL before instantiating SignalsmithStretch so MV3 CSP never sees a blob: URL
SignalsmithStretch.moduleUrl = chrome.runtime.getURL(STRETCH_VENDOR_PATH);

/** @type {Map<number, object>} */
const pipelines = new Map();

const broadcastState = {
  active: false,
  roomId: null,
  tabId: null,
  ownsAudioContext: false,
  audioContext: null,
  mixDest: null,
  micStream: null,
  micSource: null,
  micGainNode: null,
  reverbConvolver: null,
  reverbWetGainNode: null,
  monitorGainNode: null,
  micTrackListeners: [],
  micSettings: { ...DEFAULT_MIC_SETTINGS },
};

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function readFiniteNumber(raw, fallback) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

function sanitizeMicSettings(input, base = DEFAULT_MIC_SETTINGS) {
  const safeBase = base && typeof base === 'object' ? base : DEFAULT_MIC_SETTINGS;
  const raw = input && typeof input === 'object' ? input : {};
  return {
    micGain: clamp(
      readFiniteNumber(raw.micGain, readFiniteNumber(safeBase.micGain, DEFAULT_MIC_SETTINGS.micGain)),
      0,
      2
    ),
    reverbMix: clamp(
      readFiniteNumber(raw.reverbMix, readFiniteNumber(safeBase.reverbMix, DEFAULT_MIC_SETTINGS.reverbMix)),
      0,
      0.8
    ),
    monitorSelf:
      raw.monitorSelf === undefined
        ? Boolean(safeBase.monitorSelf)
        : Boolean(raw.monitorSelf),
    micMuted:
      raw.micMuted === undefined
        ? Boolean(safeBase.micMuted)
        : Boolean(raw.micMuted),
  };
}

function getActiveTabIds() {
  return Array.from(pipelines.keys());
}

async function notifyBackground(type, payload) {
  try {
    await chrome.runtime.sendMessage({
      target: TARGETS.BACKGROUND,
      type,
      ...payload,
    });
  } catch {
    // Service worker may be asleep or unavailable during shutdown
  }
}

function safeDisconnect(node) {
  if (!node) {
    return;
  }
  try {
    node.disconnect();
  } catch {
    // Ignore already-disconnected nodes
  }
}

function rampGain(audioParam, targetValue, now, durationSec) {
  try {
    const currentValue = Number.isFinite(audioParam.value) ? audioParam.value : targetValue;
    audioParam.cancelScheduledValues(now);
    audioParam.setValueAtTime(currentValue, now);
    audioParam.linearRampToValueAtTime(targetValue, now + durationSec);
  } catch {
    try {
      audioParam.setValueAtTime(targetValue, now);
    } catch {
      // Ignore if AudioContext is closing
    }
  }
}

function smoothGain(audioParam, targetValue, now, tauSec, immediate = false) {
  if (!audioParam) {
    return;
  }
  try {
    if (immediate) {
      audioParam.cancelScheduledValues(now);
      audioParam.setValueAtTime(targetValue, now);
    } else {
      audioParam.setTargetAtTime(targetValue, now, tauSec);
    }
  } catch {
    try {
      audioParam.value = targetValue;
    } catch {
      // Ignore if AudioContext is closing
    }
  }
}

function getRtcStatusPayload(overrideError = undefined) {
  const base = webrtcManager.getStatus();
  const micActive = Boolean(broadcastState.active && broadcastState.micStream);
  return {
    ...base,
    error: overrideError !== undefined ? overrideError : base.error,
    micActive,
    micMuted: Boolean(broadcastState.micSettings.micMuted),
    micLevel: 0,
    micSettings: { ...broadcastState.micSettings },
    hasTabAudio: Boolean(broadcastState.active && !broadcastState.ownsAudioContext),
  };
}

const webrtcManager = new KtvWebRtcManager({
  onSignalOut: async (signalOut) => {
    await notifyBackground(MSG.RTC_SIGNAL_OUT, {
      roomId: signalOut.roomId ?? null,
      toUid: signalOut.toUid,
      sessionId: signalOut.sessionId ?? null,
      kind: signalOut.kind,
      payload: signalOut.payload,
    });
  },
  onStatusChange: async () => {
    await notifyBackground(MSG.RTC_STATUS, getRtcStatusPayload());
  },
});

function applyMicSettingsToGraph(settings, { immediate = false } = {}) {
  if (!broadcastState.active || !broadcastState.audioContext) {
    return;
  }
  const now = broadcastState.audioContext.currentTime;
  const effectiveMicGain = settings.micMuted ? 0 : settings.micGain;
  const effectiveReverbWet = settings.reverbMix;
  const effectiveMonitorGain = settings.monitorSelf && !settings.micMuted ? 1.0 : 0;

  smoothGain(
    broadcastState.micGainNode?.gain,
    effectiveMicGain,
    now,
    MIC_GAIN_TAU_SEC,
    immediate
  );
  smoothGain(
    broadcastState.reverbWetGainNode?.gain,
    effectiveReverbWet,
    now,
    MIC_GAIN_TAU_SEC,
    immediate
  );
  smoothGain(
    broadcastState.monitorGainNode?.gain,
    effectiveMonitorGain,
    now,
    MIC_GAIN_TAU_SEC,
    immediate
  );
}

async function stopBroadcastInternal({
  stopWebRtc = true,
  errorMessage = null,
} = {}) {
  const wasActive = broadcastState.active;

  for (const { track, handler } of broadcastState.micTrackListeners) {
    try {
      track.removeEventListener('ended', handler);
    } catch {
      // Ignore
    }
  }
  broadcastState.micTrackListeners.length = 0;

  safeDisconnect(broadcastState.micSource);
  safeDisconnect(broadcastState.micGainNode);
  safeDisconnect(broadcastState.reverbConvolver);
  safeDisconnect(broadcastState.reverbWetGainNode);
  safeDisconnect(broadcastState.monitorGainNode);

  if (broadcastState.micStream) {
    for (const track of broadcastState.micStream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore
      }
    }
  }

  const standaloneContext = broadcastState.ownsAudioContext
    ? broadcastState.audioContext
    : null;

  broadcastState.active = false;
  broadcastState.roomId = null;
  broadcastState.tabId = null;
  broadcastState.ownsAudioContext = false;
  broadcastState.audioContext = null;
  broadcastState.mixDest = null;
  broadcastState.micStream = null;
  broadcastState.micSource = null;
  broadcastState.micGainNode = null;
  broadcastState.reverbConvolver = null;
  broadcastState.reverbWetGainNode = null;
  broadcastState.monitorGainNode = null;

  if (stopWebRtc && webrtcManager.getStatus().role === 'broadcaster') {
    webrtcManager.stop();
  }

  if (standaloneContext && standaloneContext.state !== 'closed') {
    try {
      await standaloneContext.close();
    } catch {
      // Ignore
    }
  }

  if (errorMessage) {
    await notifyBackground(MSG.RTC_STATUS, getRtcStatusPayload(errorMessage));
  } else if (wasActive && !stopWebRtc) {
    await notifyBackground(MSG.RTC_STATUS, getRtcStatusPayload());
  }
}

async function startBroadcast(message) {
  // Cleanly release any previous broadcast or listener session first
  await stopBroadcastInternal({ stopWebRtc: true });
  if (webrtcManager.isActive()) {
    webrtcManager.stop();
  }

  let micStream = null;
  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: false,
      },
      video: false,
    });
  } catch (err) {
    const errName = err && typeof err.name === 'string' ? err.name : '';
    if (
      errName === 'NotAllowedError' ||
      errName === 'PermissionDeniedError' ||
      errName === 'SecurityError'
    ) {
      return {
        ok: false,
        errorCode: 'MIC_PERMISSION_REQUIRED',
        error: '請先完成麥克風授權後再上麥。',
      };
    }
    if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
      return {
        ok: false,
        errorCode: 'MIC_NOT_FOUND',
        error: '找不到可用的麥克風裝置，請確認麥克風已連接。',
      };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  let standaloneContext = null;
  try {
    const requestedTabId =
      typeof message.tabId === 'number' && Number.isFinite(message.tabId)
        ? message.tabId
        : null;

    let targetPipeline = null;
    if (requestedTabId !== null) {
      const candidate = pipelines.get(requestedTabId);
      if (candidate && !candidate.disposed) {
        targetPipeline = candidate;
      }
    } else if (pipelines.size === 1) {
      const sole = Array.from(pipelines.values())[0];
      if (sole && !sole.disposed) {
        targetPipeline = sole;
      }
    }

    let audioContext = null;
    let mixDest = null;
    let ownsAudioContext = false;
    let attachedTabId = null;

    if (targetPipeline && targetPipeline.audioContext && targetPipeline.mixDest) {
      audioContext = targetPipeline.audioContext;
      mixDest = targetPipeline.mixDest;
      ownsAudioContext = false;
      attachedTabId = targetPipeline.tabId;
      if (audioContext.state === 'suspended') {
        try {
          await audioContext.resume();
        } catch {
          // Continue even if resume is deferred
        }
      }
    } else {
      standaloneContext = new AudioContext({ latencyHint: 'interactive' });
      await standaloneContext.resume();
      audioContext = standaloneContext;
      mixDest = audioContext.createMediaStreamDestination();
      ownsAudioContext = true;
      attachedTabId = null;
    }

    const initialMicSettings = sanitizeMicSettings(message, DEFAULT_MIC_SETTINGS);

    const micSource = audioContext.createMediaStreamSource(micStream);
    const micGainNode = audioContext.createGain();
    const reverbConvolver = audioContext.createConvolver();
    reverbConvolver.buffer = createKtvReverbBuffer(audioContext);
    const reverbWetGainNode = audioContext.createGain();
    const monitorGainNode = audioContext.createGain();

    // Dry vocal -> broadcast mix
    micSource.connect(micGainNode);
    micGainNode.connect(mixDest);

    // Wet KTV reverb -> broadcast mix
    micGainNode.connect(reverbConvolver);
    reverbConvolver.connect(reverbWetGainNode);
    reverbWetGainNode.connect(mixDest);

    // Optional ear-monitor (default muted: monitorGain = 0)
    micGainNode.connect(monitorGainNode);
    reverbWetGainNode.connect(monitorGainNode);
    monitorGainNode.connect(audioContext.destination);

    broadcastState.active = true;
    broadcastState.roomId = typeof message.roomId === 'string' ? message.roomId : null;
    broadcastState.tabId = attachedTabId;
    broadcastState.ownsAudioContext = ownsAudioContext;
    broadcastState.audioContext = audioContext;
    broadcastState.mixDest = mixDest;
    broadcastState.micStream = micStream;
    broadcastState.micSource = micSource;
    broadcastState.micGainNode = micGainNode;
    broadcastState.reverbConvolver = reverbConvolver;
    broadcastState.reverbWetGainNode = reverbWetGainNode;
    broadcastState.monitorGainNode = monitorGainNode;
    broadcastState.micSettings = initialMicSettings;

    applyMicSettingsToGraph(initialMicSettings, { immediate: true });

    for (const track of micStream.getAudioTracks()) {
      const handler = async () => {
        try {
          await stopBroadcastInternal({
            stopWebRtc: true,
            errorMessage: '麥克風輸入已中斷',
          });
        } catch {
          // Ignore cleanup errors
        }
      };
      track.addEventListener('ended', handler);
      broadcastState.micTrackListeners.push({ track, handler });
    }

    await webrtcManager.startBroadcast({
      roomId: message.roomId,
      sessionId: message.sessionId,
      stream: mixDest.stream,
    });

    const status = getRtcStatusPayload();
    return {
      ok: true,
      rtcActive: webrtcManager.isActive(),
      ...status,
      status,
    };
  } catch (err) {
    for (const track of micStream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore
      }
    }
    if (standaloneContext && standaloneContext.state !== 'closed') {
      try {
        await standaloneContext.close();
      } catch {
        // Ignore
      }
    }
    await stopBroadcastInternal({ stopWebRtc: true });
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ---------------------------------------------------------------------------
// AI Vocal Separation State & Worker Orchestration
// ---------------------------------------------------------------------------

const aiState = {
  webgpuAvailable: typeof navigator !== 'undefined' && Boolean(navigator.gpu),
  backend: 'none', // 'webgpu' | 'wasm' | 'none'
  state: 'idle', // 'idle' | 'downloading' | 'loading' | 'warming' | 'ready' | 'fallback' | 'error'
  activeModelId: DEFAULT_AI_MODEL_ID,
  downloadProgress: null,
  cachedModels: [],
  rtf: null,
  latencySec: null,
  fallbackReason: null,
  error: null,
  downloading: false,
  downloadingModelId: null,
  downloadAbortController: null,
  downloadPromise: null,
  lastProgressEmitAt: 0,
};

async function refreshCachedModels() {
  try {
    aiState.cachedModels = await listCachedModels();
  } catch {
    aiState.cachedModels = [];
  }
  return aiState.cachedModels;
}

function getAiStatusPayload(extra = {}) {
  return {
    ok: true,
    webgpuAvailable: aiState.webgpuAvailable,
    backend: aiState.backend,
    state: aiState.state,
    activeModelId: aiState.activeModelId,
    downloadProgress: aiState.downloadProgress ? { ...aiState.downloadProgress } : null,
    cachedModels: aiState.cachedModels.map((entry) => ({
      ...entry,
      meta: entry.meta ? { ...entry.meta } : {},
    })),
    rtf: aiState.rtf,
    latencySec: aiState.latencySec,
    fallbackReason: aiState.fallbackReason,
    error: aiState.error,
    ...extra,
  };
}

async function emitAiStatusChanged(extra = {}) {
  await notifyBackground(MSG.AI_STATUS_CHANGED, getAiStatusPayload(extra));
}

function setPipelineBranchGains(pipeline, useAi, { immediate = false } = {}) {
  if (!pipeline || pipeline.disposed || !pipeline.audioContext) {
    return;
  }
  const now = pipeline.audioContext.currentTime;
  const dspTarget = useAi ? 0 : 1;
  const aiTarget = useAi ? 1 : 0;

  if (immediate) {
    try {
      pipeline.dspGain.gain.cancelScheduledValues(now);
      pipeline.dspGain.gain.setValueAtTime(dspTarget, now);
      pipeline.aiGain.gain.cancelScheduledValues(now);
      pipeline.aiGain.gain.setValueAtTime(aiTarget, now);
    } catch {
      // Ignore if AudioContext is closing
    }
    return;
  }

  rampGain(pipeline.dspGain.gain, dspTarget, now, AI_CROSSFADE_SEC);
  rampGain(pipeline.aiGain.gain, aiTarget, now, AI_CROSSFADE_SEC);
}

function hasAnyActiveAiPipeline() {
  for (const p of pipelines.values()) {
    if (!p.disposed && p.aiWantActive) {
      return true;
    }
  }
  return false;
}

function terminatePipelineAiWorker(pipeline) {
  if (!pipeline) {
    return;
  }
  pipeline.aiLoadSeq = (pipeline.aiLoadSeq || 0) + 1;
  pipeline.aiLoadedModelId = null;
  pipeline.aiLoadingModelId = null;
  pipeline.aiReady = false;
  pipeline.aiWantActive = false;

  const worker = pipeline.aiWorker;
  pipeline.aiWorker = null;
  if (worker) {
    worker.onmessage = null;
    worker.onerror = null;
    try {
      worker.postMessage({ type: 'dispose' });
    } catch {
      // Ignore if worker already closed
    }
    try {
      worker.terminate();
    } catch {
      // Ignore terminate errors
    }
  }
}

function fallbackPipelineToDsp(
  pipeline,
  { state = 'fallback', fallbackReason = null, error = null, terminateWorker = false } = {}
) {
  if (!pipeline || pipeline.disposed) {
    return;
  }
  if (terminateWorker) {
    terminatePipelineAiWorker(pipeline);
  } else {
    pipeline.aiWantActive = false;
    pipeline.aiReady = false;
    pipeline.aiLoadingModelId = null;
  }
  if (pipeline.settings) {
    pipeline.settings = {
      ...pipeline.settings,
      removalEngine: REMOVAL_ENGINES.DSP,
    };
  }
  setPipelineBranchGains(pipeline, false, { immediate: false });
  if (pipeline.aiBridgeNode) {
    try {
      pipeline.aiBridgeNode.port.postMessage({
        type: 'config',
        enabled: false,
        active: false,
      });
      pipeline.aiBridgeNode.port.postMessage({ type: 'reset' });
    } catch {
      // Ignore if worklet port closed
    }
  }
  if (!terminateWorker && pipeline.aiWorker) {
    try {
      pipeline.aiWorker.postMessage({ type: 'reset' });
    } catch {
      // Ignore
    }
  }

  aiState.state = state;
  aiState.fallbackReason = fallbackReason;
  aiState.error = error;
  void emitAiStatusChanged({ tabId: pipeline.tabId });
}

function attachAiWorkerToPipeline(pipeline) {
  if (pipeline.aiWorker) {
    return pipeline.aiWorker;
  }

  const worker = new Worker(chrome.runtime.getURL(AI_WORKER_PATH), {
    type: 'module',
  });

  worker.onmessage = (event) => {
    const msg = event?.data;
    if (!msg || typeof msg !== 'object' || pipeline.disposed || pipeline.aiWorker !== worker) {
      return;
    }

    switch (msg.type) {
      case 'loaded': {
        const modelId = msg.modelId || pipeline.settings?.aiModelId || DEFAULT_AI_MODEL_ID;
        pipeline.aiLoadingModelId = null;
        pipeline.aiLoadedModelId = modelId;
        aiState.activeModelId = modelId;
        aiState.backend = msg.backend || 'wasm';
        aiState.latencySec =
          typeof msg.latencySec === 'number' && Number.isFinite(msg.latencySec)
            ? msg.latencySec
            : null;
        aiState.fallbackReason = null;
        aiState.error = null;

        if (!pipeline.aiWantActive || pipeline.settings?.aiModelId !== modelId) {
          return;
        }

        aiState.state = pipeline.aiReady ? 'ready' : 'warming';
        void emitAiStatusChanged({ tabId: pipeline.tabId });

        pipeline.aiBridgeNode.port.postMessage({
          type: 'config',
          enabled: true,
          vocalMix: pipeline.settings.aiVocalMix ?? 0,
          active: true,
        });
        break;
      }

      case 'output-chunk': {
        if (!pipeline.aiWantActive || !pipeline.aiBridgeNode) {
          return;
        }
        const { instL, instR, vocL, vocR } = msg;
        if (
          instL instanceof Float32Array &&
          instR instanceof Float32Array &&
          vocL instanceof Float32Array &&
          vocR instanceof Float32Array
        ) {
          pipeline.aiBridgeNode.port.postMessage(
            {
              type: 'output-chunk',
              instL,
              instR,
              vocL,
              vocR,
            },
            [instL.buffer, instR.buffer, vocL.buffer, vocR.buffer]
          );
        }
        break;
      }

      case 'stats': {
        if (!pipeline.aiWantActive) {
          return;
        }
        if (typeof msg.backend === 'string') {
          aiState.backend = msg.backend;
        }
        if (typeof msg.rtf === 'number' && Number.isFinite(msg.rtf)) {
          aiState.rtf = msg.rtf;
        }
        if (typeof msg.latencySec === 'number' && Number.isFinite(msg.latencySec)) {
          aiState.latencySec = msg.latencySec;
        }
        void emitAiStatusChanged({ tabId: pipeline.tabId });
        break;
      }

      case 'fallback': {
        if (typeof msg.rtf === 'number' && Number.isFinite(msg.rtf)) {
          aiState.rtf = msg.rtf;
        }
        fallbackPipelineToDsp(pipeline, {
          state: 'fallback',
          fallbackReason:
            typeof msg.reason === 'string' && msg.reason
              ? msg.reason
              : '算力不足（AI 推論速度低於即時需求），已自動切回極速 DSP 模式',
          error: null,
        });
        break;
      }

      case 'error': {
        const errText =
          typeof msg.error === 'string' && msg.error
            ? msg.error
            : 'AI 模型載入或推論發生錯誤。';
        pipeline.aiLoadingModelId = null;
        if (msg.code === 'MODEL_NOT_CACHED') {
          pipeline.aiReady = false;
          setPipelineBranchGains(pipeline, false, { immediate: false });
          if (pipeline.aiBridgeNode) {
            pipeline.aiBridgeNode.port.postMessage({
              type: 'config',
              enabled: false,
              active: false,
            });
          }
          if (!aiState.downloading) {
            aiState.state = 'idle';
            aiState.error = null;
            void emitAiStatusChanged({ tabId: pipeline.tabId });
          }
          return;
        }
        fallbackPipelineToDsp(pipeline, {
          state: 'error',
          fallbackReason: null,
          error: errText,
          terminateWorker: true,
        });
        break;
      }

      default:
        break;
    }
  };

  worker.onerror = (event) => {
    if (pipeline.disposed || pipeline.aiWorker !== worker) {
      return;
    }
    const errMsg = event?.message || 'AI 推論執行緒發生未預期錯誤。';
    fallbackPipelineToDsp(pipeline, {
      state: 'error',
      fallbackReason: null,
      error: errMsg,
      terminateWorker: true,
    });
  };

  pipeline.aiWorker = worker;
  return worker;
}

async function syncAiModeForPipeline(pipeline, { forceReload = false } = {}) {
  if (!pipeline || pipeline.disposed || !pipeline.aiBridgeNode) {
    return;
  }

  const settings = pipeline.settings ?? DEFAULT_SETTINGS;
  const wantAi = Boolean(
    settings.vocalRemovalEnabled && settings.removalEngine === REMOVAL_ENGINES.AI
  );
  const modelId = isKnownAiModelId(settings.aiModelId)
    ? settings.aiModelId
    : DEFAULT_AI_MODEL_ID;

  if (!wantAi) {
    const wasActive = pipeline.aiWantActive;
    pipeline.aiWantActive = false;
    pipeline.aiReady = false;
    pipeline.aiLoadingModelId = null;
    pipeline.aiLoadSeq = (pipeline.aiLoadSeq || 0) + 1;

    setPipelineBranchGains(pipeline, false, { immediate: !wasActive });
    pipeline.aiBridgeNode.port.postMessage({
      type: 'config',
      enabled: false,
      active: false,
    });
    pipeline.aiBridgeNode.port.postMessage({ type: 'reset' });

    if (pipeline.aiWorker) {
      try {
        pipeline.aiWorker.postMessage({ type: 'reset' });
      } catch {
        // Ignore
      }
    }

    if (
      wasActive &&
      !aiState.downloading &&
      aiState.state !== 'fallback' &&
      !hasAnyActiveAiPipeline()
    ) {
      aiState.state = 'idle';
      aiState.rtf = null;
      void emitAiStatusChanged({ tabId: pipeline.tabId });
    }
    return;
  }

  // AI mode requested
  const seq = (pipeline.aiLoadSeq || 0) + 1;
  pipeline.aiLoadSeq = seq;
  pipeline.aiWantActive = true;
  aiState.activeModelId = modelId;

  const cached = await hasCachedModel(modelId);
  if (pipeline.disposed || pipeline.aiLoadSeq !== seq || !pipeline.aiWantActive) {
    return;
  }

  if (!cached) {
    pipeline.aiReady = false;
    setPipelineBranchGains(pipeline, false, { immediate: false });
    pipeline.aiBridgeNode.port.postMessage({
      type: 'config',
      enabled: false,
      active: false,
    });
    if (!aiState.downloading) {
      aiState.state = 'idle';
      aiState.error = null;
      aiState.fallbackReason = null;
      void emitAiStatusChanged({ tabId: pipeline.tabId });
    }
    return;
  }

  // If the right model is already loaded in the worker, update vocalMix & resume without reloading
  if (!forceReload && pipeline.aiWorker && pipeline.aiLoadedModelId === modelId) {
    aiState.fallbackReason = null;
    aiState.error = null;
    pipeline.aiBridgeNode.port.postMessage({
      type: 'config',
      enabled: true,
      vocalMix: settings.aiVocalMix ?? 0,
      active: true,
    });
    if (pipeline.aiReady) {
      setPipelineBranchGains(pipeline, true, { immediate: false });
      if (aiState.state !== 'ready') {
        aiState.state = 'ready';
        void emitAiStatusChanged({ tabId: pipeline.tabId });
      }
    } else if (aiState.state !== 'warming') {
      aiState.state = 'warming';
      void emitAiStatusChanged({ tabId: pipeline.tabId });
    }
    return;
  }

  // If the same model is already mid-load, just update vocalMix
  if (!forceReload && pipeline.aiWorker && pipeline.aiLoadingModelId === modelId) {
    pipeline.aiBridgeNode.port.postMessage({
      type: 'config',
      enabled: false,
      vocalMix: settings.aiVocalMix ?? 0,
      active: false,
    });
    return;
  }

  // Spawn worker on demand and load the requested model
  pipeline.aiReady = false;
  pipeline.aiLoadingModelId = modelId;
  setPipelineBranchGains(pipeline, false, { immediate: false });
  pipeline.aiBridgeNode.port.postMessage({
    type: 'config',
    enabled: false,
    vocalMix: settings.aiVocalMix ?? 0,
    active: false,
  });
  pipeline.aiBridgeNode.port.postMessage({ type: 'reset' });

  aiState.state = 'loading';
  aiState.fallbackReason = null;
  aiState.error = null;
  aiState.rtf = null;
  await emitAiStatusChanged({ tabId: pipeline.tabId });

  const worker = attachAiWorkerToPipeline(pipeline);
  worker.postMessage({
    type: 'load',
    modelId,
    ortWasmPaths: chrome.runtime.getURL(ORT_WASM_DIR_PATH),
    sampleRate: pipeline.audioContext?.sampleRate || 48000,
  });
}

async function handleAiGetStatus() {
  await refreshCachedModels();
  return getAiStatusPayload();
}

async function handleAiDownloadModel(message) {
  const modelId = isKnownAiModelId(message?.modelId)
    ? message.modelId
    : aiState.activeModelId || DEFAULT_AI_MODEL_ID;

  // Deduplicate concurrent download requests for the same model
  if (aiState.downloading && aiState.downloadingModelId === modelId && aiState.downloadPromise) {
    return aiState.downloadPromise;
  }

  // Abort any in-progress download for a different model before starting a new one
  if (aiState.downloadAbortController) {
    try {
      aiState.downloadAbortController.abort(new DOMException('Switched download target.', 'AbortError'));
    } catch {
      // Ignore abort errors
    }
  }

  const abortController = new AbortController();
  aiState.downloading = true;
  aiState.downloadingModelId = modelId;
  aiState.downloadAbortController = abortController;
  aiState.activeModelId = modelId;
  aiState.state = 'downloading';
  aiState.error = null;
  aiState.fallbackReason = null;
  aiState.downloadProgress = { modelId, loaded: 0, total: 0, percent: 0 };
  aiState.lastProgressEmitAt = 0;

  await refreshCachedModels();
  await emitAiStatusChanged();

  const runDownload = (async () => {
    try {
      await downloadAndCacheModel(
        modelId,
        ({ loaded, total, percent }) => {
          aiState.downloadProgress = { modelId, loaded, total, percent };
          const now = Date.now();
          if (
            percent === 100 ||
            percent === 0 ||
            now - aiState.lastProgressEmitAt >= AI_PROGRESS_THROTTLE_MS
          ) {
            aiState.lastProgressEmitAt = now;
            void emitAiStatusChanged();
          }
        },
        { signal: abortController.signal }
      );

      if (aiState.downloadAbortController !== abortController) {
        return getAiStatusPayload();
      }

      aiState.downloading = false;
      aiState.downloadingModelId = null;
      aiState.downloadAbortController = null;
      aiState.downloadPromise = null;
      aiState.downloadProgress = null;
      aiState.error = null;
      aiState.fallbackReason = null;
      await refreshCachedModels();

      // Auto-load into any active pipeline currently waiting in AI mode for this model
      let activatedPipeline = false;
      for (const pipeline of pipelines.values()) {
        if (
          !pipeline.disposed &&
          pipeline.settings?.vocalRemovalEnabled &&
          pipeline.settings?.removalEngine === REMOVAL_ENGINES.AI &&
          pipeline.settings?.aiModelId === modelId
        ) {
          activatedPipeline = true;
          await syncAiModeForPipeline(pipeline, { forceReload: true });
        }
      }

      if (!activatedPipeline) {
        aiState.state = hasAnyActiveAiPipeline() ? aiState.state : 'idle';
        await emitAiStatusChanged();
      }

      return getAiStatusPayload();
    } catch (err) {
      if (aiState.downloadAbortController === abortController) {
        aiState.downloading = false;
        aiState.downloadingModelId = null;
        aiState.downloadAbortController = null;
        aiState.downloadPromise = null;
        aiState.downloadProgress = null;
      }

      const isAbort = err?.name === 'AbortError';
      const errText = isAbort
        ? null
        : err instanceof Error
          ? err.message
          : String(err);

      if (!isAbort) {
        aiState.state = 'error';
        aiState.error = errText;
      } else if (!aiState.downloading) {
        aiState.state = 'idle';
      }

      await refreshCachedModels();
      await emitAiStatusChanged();
      return {
        ...getAiStatusPayload(),
        ok: false,
        error: errText || '模型下載已取消。',
      };
    }
  })();

  aiState.downloadPromise = runDownload;
  return runDownload;
}

async function handleAiDeleteModel(message) {
  const modelId = typeof message?.modelId === 'string' ? message.modelId.trim() : '';

  if (!modelId || modelId === 'all') {
    const existing = await listCachedModels();
    for (const item of existing) {
      await deleteCachedModel(item.id);
    }
  } else {
    await deleteCachedModel(modelId);
  }

  await refreshCachedModels();

  // Fall back any pipeline whose active model was just deleted
  for (const pipeline of pipelines.values()) {
    if (pipeline.disposed) {
      continue;
    }
    const pipelineModel = pipeline.settings?.aiModelId;
    const affected = !modelId || modelId === 'all' || pipelineModel === modelId || pipeline.aiLoadedModelId === modelId;
    if (affected) {
      const wasWantingAi = pipeline.aiWantActive;
      terminatePipelineAiWorker(pipeline);
      setPipelineBranchGains(pipeline, false, { immediate: false });
      if (pipeline.aiBridgeNode) {
        pipeline.aiBridgeNode.port.postMessage({
          type: 'config',
          enabled: false,
          active: false,
        });
        pipeline.aiBridgeNode.port.postMessage({ type: 'reset' });
      }
      if (wasWantingAi && !aiState.downloading) {
        aiState.state = 'idle';
        aiState.backend = 'none';
        aiState.rtf = null;
        aiState.latencySec = null;
      }
    }
  }

  if (!hasAnyActiveAiPipeline() && !aiState.downloading) {
    aiState.state = 'idle';
    aiState.error = null;
    aiState.fallbackReason = null;
  }

  await emitAiStatusChanged();
  return getAiStatusPayload();
}

async function handleAiImportModel(message) {
  if (message?.buffer instanceof ArrayBuffer || ArrayBuffer.isView(message?.buffer)) {
    await saveCustomModel(message.buffer, message.name || 'custom.onnx', message.meta);
  }

  await refreshCachedModels();
  aiState.activeModelId = 'custom';
  aiState.error = null;
  aiState.fallbackReason = null;

  let reloadedPipeline = false;
  for (const pipeline of pipelines.values()) {
    if (
      !pipeline.disposed &&
      pipeline.settings?.vocalRemovalEnabled &&
      pipeline.settings?.removalEngine === REMOVAL_ENGINES.AI &&
      pipeline.settings?.aiModelId === 'custom'
    ) {
      reloadedPipeline = true;
      await syncAiModeForPipeline(pipeline, { forceReload: true });
    }
  }

  if (!reloadedPipeline && !aiState.downloading) {
    await emitAiStatusChanged();
  }

  return getAiStatusPayload();
}

async function disposePipeline(
  tabId,
  { notifyType = null, reason = 'stopped', errorMessage = null } = {}
) {
  const pipeline = pipelines.get(tabId);
  if (!pipeline || pipeline.disposed) {
    return false;
  }

  pipeline.disposed = true;
  pipelines.delete(tabId);

  // Terminate AI worker cleanly (never abort an active model download on capture stop)
  const hadAiWorker = Boolean(pipeline.aiWorker || pipeline.aiWantActive);
  terminatePipelineAiWorker(pipeline);

  // Detach active broadcast mic if it was sharing this tab's AudioContext
  if (broadcastState.active && broadcastState.tabId === tabId) {
    await stopBroadcastInternal({ stopWebRtc: true });
  }

  // Detach listeners before stopping tracks to avoid re-entrant notifications
  for (const { track, handler } of pipeline.trackListeners) {
    try {
      track.removeEventListener('ended', handler);
    } catch {
      // Ignore
    }
  }
  pipeline.trackListeners.length = 0;

  if (pipeline.vocalNode && pipeline.vocalErrorHandler) {
    try {
      pipeline.vocalNode.removeEventListener('processorerror', pipeline.vocalErrorHandler);
    } catch {
      // Ignore
    }
  }
  if (pipeline.aiBridgeNode) {
    try {
      pipeline.aiBridgeNode.port.onmessage = null;
      if (pipeline.aiBridgeErrorHandler) {
        pipeline.aiBridgeNode.removeEventListener(
          'processorerror',
          pipeline.aiBridgeErrorHandler
        );
      }
    } catch {
      // Ignore
    }
  }
  if (pipeline.stretchNode && pipeline.stretchErrorHandler) {
    try {
      pipeline.stretchNode.removeEventListener(
        'processorerror',
        pipeline.stretchErrorHandler
      );
    } catch {
      // Ignore
    }
  }

  if (pipeline.stretchNode && typeof pipeline.stretchNode.stop === 'function') {
    try {
      await pipeline.stretchNode.stop();
    } catch {
      // Ignore shutdown errors from worklet
    }
  }

  safeDisconnect(pipeline.sourceNode);
  safeDisconnect(pipeline.dryDelay);
  safeDisconnect(pipeline.dryGain);
  safeDisconnect(pipeline.stretchNode);
  safeDisconnect(pipeline.wetGain);
  safeDisconnect(pipeline.pitchMix);
  safeDisconnect(pipeline.vocalNode);
  safeDisconnect(pipeline.dspGain);
  safeDisconnect(pipeline.aiBridgeNode);
  safeDisconnect(pipeline.aiGain);
  safeDisconnect(pipeline.masterGain);
  safeDisconnect(pipeline.broadcastMixGain);
  safeDisconnect(pipeline.mixDest);

  if (pipeline.stream) {
    for (const track of pipeline.stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore
      }
    }
  }

  if (pipeline.audioContext && pipeline.audioContext.state !== 'closed') {
    try {
      await pipeline.audioContext.close();
    } catch {
      // Ignore
    }
  }

  if (hadAiWorker && !hasAnyActiveAiPipeline() && !aiState.downloading) {
    aiState.state = 'idle';
    aiState.rtf = null;
    aiState.latencySec = null;
    await emitAiStatusChanged();
  }

  if (notifyType === MSG.CAPTURE_ENDED) {
    await notifyBackground(MSG.CAPTURE_ENDED, { tabId, reason });
  } else if (notifyType === MSG.CAPTURE_ERROR) {
    await notifyBackground(MSG.CAPTURE_ERROR, {
      tabId,
      error: errorMessage || 'Audio pipeline error',
    });
  }

  return true;
}

async function applySettingsToPipeline(pipeline, rawSettings) {
  const settings = sanitizeSettings(rawSettings, pipeline.settings ?? DEFAULT_SETTINGS);
  pipeline.settings = settings;

  if (pipeline.audioContext.state === 'suspended') {
    try {
      await pipeline.audioContext.resume();
    } catch {
      // Continue applying parameters even if resume is deferred
    }
  }

  pipeline.vocalNode.port.postMessage({
    enabled: settings.vocalRemovalEnabled,
    strength: settings.vocalStrength,
    bassPreserve: settings.bassPreserve,
    bassCutoffHz: settings.bassCutoffHz,
  });

  const now = pipeline.audioContext.currentTime;
  const pitchActive = Math.abs(settings.pitchSemitones) >= PITCH_EPSILON;

  if (!pitchActive) {
    rampGain(pipeline.dryGain.gain, 1, now, CROSSFADE_SEC);
    rampGain(pipeline.wetGain.gain, 0, now, CROSSFADE_SEC);
    await pipeline.stretchNode.schedule({
      active: true,
      semitones: 0,
      formantCompensation: settings.formantCompensation,
      formantSemitones: 0,
      tonalityHz: TONALITY_HZ,
    });
  } else {
    rampGain(pipeline.dryGain.gain, 0, now, CROSSFADE_SEC);
    rampGain(pipeline.wetGain.gain, 1, now, CROSSFADE_SEC);
    await pipeline.stretchNode.schedule({
      active: true,
      semitones: settings.pitchSemitones,
      formantCompensation: settings.formantCompensation,
      formantSemitones: 0,
      tonalityHz: TONALITY_HZ,
    });
  }

  try {
    pipeline.masterGain.gain.setTargetAtTime(
      settings.outputGain,
      now,
      MASTER_GAIN_TAU_SEC
    );
  } catch {
    pipeline.masterGain.gain.value = settings.outputGain;
  }

  await syncAiModeForPipeline(pipeline);

  return pipeline.settings;
}

async function startCapture(tabId, streamId, rawSettings) {
  if (typeof tabId !== 'number' || !Number.isFinite(tabId)) {
    return { ok: false, error: 'Invalid tabId for capture.' };
  }
  if (typeof streamId !== 'string' || streamId.length === 0) {
    return { ok: false, error: 'Missing tabCapture streamId.' };
  }

  if (pipelines.has(tabId)) {
    await disposePipeline(tabId);
  }

  let stream = null;
  let audioContext = null;

  try {
    const initialSettings = sanitizeSettings(rawSettings, DEFAULT_SETTINGS);

    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId,
        },
      },
      video: false,
    });

    // Use 'playback' latencyHint to prevent Windows audio buffer underruns/crackles with dual STFT/WASM worklets
    audioContext = new AudioContext({ latencyHint: 'playback' });
    await audioContext.resume();

    await audioContext.audioWorklet.addModule(
      chrome.runtime.getURL(VOCAL_WORKLET_PATH)
    );
    await audioContext.audioWorklet.addModule(
      chrome.runtime.getURL(AI_WORKLET_PATH)
    );

    const sourceNode = audioContext.createMediaStreamSource(stream);
    const vocalNode = new AudioWorkletNode(
      audioContext,
      'vocal-remover-processor',
      {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 2,
        channelCountMode: 'explicit',
        outputChannelCount: [2],
        processorOptions: {
          enabled: initialSettings.vocalRemovalEnabled,
          strength: initialSettings.vocalStrength,
          bassPreserve: initialSettings.bassPreserve,
          bassCutoffHz: initialSettings.bassCutoffHz,
        },
      }
    );

    const aiBridgeNode = new AudioWorkletNode(
      audioContext,
      'ai-ring-bridge-processor',
      {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 2,
        channelCountMode: 'explicit',
        outputChannelCount: [2],
        processorOptions: {
          enabled: false,
          active: false,
          vocalMix: initialSettings.aiVocalMix ?? 0,
        },
      }
    );

    SignalsmithStretch.moduleUrl = chrome.runtime.getURL(STRETCH_VENDOR_PATH);
    const stretchNode = await SignalsmithStretch(audioContext, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 2,
      channelCountMode: 'explicit',
      outputChannelCount: [2],
    });

    // Explicit blockMs/intervalMs activates splitComputation (spreading FFT work across quanta)
    // and upgrades overlap from 4x to 5x for cleaner polyphonic pitch shifting.
    await stretchNode.configure({
      blockMs: STRETCH_BLOCK_MS,
      intervalMs: STRETCH_INTERVAL_MS,
      splitComputation: true,
    });
    await stretchNode.start();

    const rawLatency = Number(await stretchNode.latency());
    const stretchLatency = Math.max(
      0,
      Math.min(1, Number.isFinite(rawLatency) && rawLatency > 0 ? rawLatency : DEFAULT_STRETCH_LATENCY_SEC)
    );

    const now = audioContext.currentTime;
    const pitchActive = Math.abs(initialSettings.pitchSemitones) >= PITCH_EPSILON;

    const dryDelay = audioContext.createDelay(1.0);
    dryDelay.delayTime.setValueAtTime(stretchLatency, now);

    const dryGain = audioContext.createGain();
    dryGain.gain.setValueAtTime(pitchActive ? 0 : 1, now);

    const wetGain = audioContext.createGain();
    wetGain.gain.setValueAtTime(pitchActive ? 1 : 0, now);

    const pitchMix = audioContext.createGain();
    pitchMix.gain.setValueAtTime(1.0, now);

    const dspGain = audioContext.createGain();
    dspGain.gain.setValueAtTime(1.0, now);

    const aiGain = audioContext.createGain();
    aiGain.gain.setValueAtTime(0.0, now);

    const masterGain = audioContext.createGain();
    masterGain.gain.setValueAtTime(initialSettings.outputGain, now);

    // Broadcast mix bus: processed backing track -> MediaStreamAudioDestinationNode
    const broadcastMixGain = audioContext.createGain();
    broadcastMixGain.gain.setValueAtTime(1.0, now);
    const mixDest = audioContext.createMediaStreamDestination();

    // Pitch-before-vocal routing with dual-branch DSP / AI crossfade before masterGain
    // so both local speakers and WebRTC broadcastDest receive the active separation mix.
    sourceNode.connect(dryDelay);
    dryDelay.connect(dryGain);
    dryGain.connect(pitchMix);

    sourceNode.connect(stretchNode);
    stretchNode.connect(wetGain);
    wetGain.connect(pitchMix);

    pitchMix.connect(vocalNode);
    vocalNode.connect(dspGain);
    dspGain.connect(masterGain);

    pitchMix.connect(aiBridgeNode);
    aiBridgeNode.connect(aiGain);
    aiGain.connect(masterGain);

    masterGain.connect(audioContext.destination);
    masterGain.connect(broadcastMixGain);
    broadcastMixGain.connect(mixDest);

    const pipeline = {
      tabId,
      stream,
      audioContext,
      sourceNode,
      vocalNode,
      dspGain,
      aiBridgeNode,
      aiGain,
      stretchNode,
      dryDelay,
      dryGain,
      wetGain,
      pitchMix,
      masterGain,
      broadcastMixGain,
      mixDest,
      settings: initialSettings,
      trackListeners: [],
      vocalErrorHandler: null,
      aiBridgeErrorHandler: null,
      stretchErrorHandler: null,
      aiWorker: null,
      aiLoadedModelId: null,
      aiLoadingModelId: null,
      aiReady: false,
      aiWantActive: false,
      aiLoadSeq: 0,
      disposed: false,
    };

    aiBridgeNode.port.onmessage = (event) => {
      const msg = event?.data;
      if (!msg || typeof msg !== 'object' || pipeline.disposed) {
        return;
      }

      if (msg.type === 'input-chunk') {
        if (!pipeline.aiWorker || !pipeline.aiWantActive) {
          return;
        }
        const { left, right, sampleRate } = msg;
        if (left instanceof Float32Array && right instanceof Float32Array) {
          pipeline.aiWorker.postMessage(
            { type: 'input-chunk', left, right, sampleRate },
            [left.buffer, right.buffer]
          );
        }
        return;
      }

      if (msg.type === 'state') {
        const ready = Boolean(msg.aiReady);
        pipeline.aiReady = ready;
        if (!pipeline.aiWantActive) {
          return;
        }
        if (ready) {
          setPipelineBranchGains(pipeline, true, { immediate: false });
          if (aiState.state !== 'ready') {
            aiState.state = 'ready';
            aiState.fallbackReason = null;
            aiState.error = null;
            void emitAiStatusChanged({ tabId: pipeline.tabId });
          }
        } else {
          setPipelineBranchGains(pipeline, false, { immediate: false });
          if (aiState.state === 'ready') {
            aiState.state = 'warming';
            void emitAiStatusChanged({ tabId: pipeline.tabId });
          }
        }
      }
    };

    for (const track of stream.getAudioTracks()) {
      const handler = async () => {
        try {
          await disposePipeline(tabId, {
            notifyType: MSG.CAPTURE_ENDED,
            reason: 'track-ended',
          });
        } catch {
          // Ignore cleanup errors
        }
      };
      track.addEventListener('ended', handler);
      pipeline.trackListeners.push({ track, handler });
    }

    const onProcessorError = async () => {
      try {
        await disposePipeline(tabId, {
          notifyType: MSG.CAPTURE_ERROR,
          errorMessage: 'AudioWorklet processor encountered a runtime error.',
        });
      } catch {
        // Ignore
      }
    };
    const onAiBridgeError = () => {
      fallbackPipelineToDsp(pipeline, {
        state: 'error',
        fallbackReason: null,
        error: 'AI 音訊橋接處理器發生錯誤，已切回極速 DSP 模式。',
        terminateWorker: true,
      });
    };
    pipeline.vocalErrorHandler = onProcessorError;
    pipeline.aiBridgeErrorHandler = onAiBridgeError;
    pipeline.stretchErrorHandler = onProcessorError;
    vocalNode.addEventListener('processorerror', onProcessorError);
    aiBridgeNode.addEventListener('processorerror', onAiBridgeError);
    stretchNode.addEventListener('processorerror', onProcessorError);

    pipelines.set(tabId, pipeline);

    const appliedSettings = await applySettingsToPipeline(pipeline, initialSettings);

    return {
      ok: true,
      tabId,
      settings: appliedSettings,
      stretchLatency,
      activeTabIds: getActiveTabIds(),
    };
  } catch (err) {
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore
        }
      }
    }
    if (audioContext && audioContext.state !== 'closed') {
      try {
        await audioContext.close();
      } catch {
        // Ignore
      }
    }
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== TARGETS.OFFSCREEN) {
    return;
  }

  (async () => {
    try {
      switch (message.type) {
        case MSG.PING: {
          sendResponse({
            ok: true,
            activeTabIds: getActiveTabIds(),
            rtcActive: webrtcManager.isActive(),
            aiDownloading: aiState.downloading,
          });
          break;
        }
        case MSG.GET_ACTIVE_TABS: {
          sendResponse({
            ok: true,
            activeTabIds: getActiveTabIds(),
            rtcActive: webrtcManager.isActive(),
            aiDownloading: aiState.downloading,
          });
          break;
        }
        case MSG.START_CAPTURE: {
          const result = await startCapture(
            message.tabId,
            message.streamId,
            message.settings
          );
          sendResponse(result);
          break;
        }
        case MSG.APPLY_SETTINGS: {
          const pipeline = pipelines.get(message.tabId);
          if (!pipeline || pipeline.disposed) {
            sendResponse({
              ok: false,
              error: `No active capture pipeline for tab ${String(message.tabId)}.`,
            });
            break;
          }
          const applied = await applySettingsToPipeline(
            pipeline,
            message.settings
          );
          sendResponse({
            ok: true,
            tabId: message.tabId,
            settings: applied,
          });
          break;
        }
        case MSG.STOP_CAPTURE: {
          const stopped = await disposePipeline(message.tabId);
          sendResponse({
            ok: true,
            tabId: message.tabId,
            stopped,
            activeTabIds: getActiveTabIds(),
            rtcActive: webrtcManager.isActive(),
            aiDownloading: aiState.downloading,
          });
          break;
        }
        case MSG.AI_GET_STATUS: {
          const status = await handleAiGetStatus();
          sendResponse(status);
          break;
        }
        case MSG.AI_DOWNLOAD_MODEL: {
          const result = await handleAiDownloadModel(message);
          sendResponse(result);
          break;
        }
        case MSG.AI_DELETE_MODEL: {
          const result = await handleAiDeleteModel(message);
          sendResponse(result);
          break;
        }
        case MSG.AI_IMPORT_MODEL: {
          const result = await handleAiImportModel(message);
          sendResponse(result);
          break;
        }
        case MSG.RTC_START_BROADCAST: {
          const result = await startBroadcast(message);
          sendResponse(result);
          break;
        }
        case MSG.RTC_STOP_BROADCAST: {
          if (
            !message.roomId ||
            !broadcastState.roomId ||
            broadcastState.roomId === message.roomId
          ) {
            await stopBroadcastInternal({ stopWebRtc: true });
          }
          const status = getRtcStatusPayload();
          sendResponse({
            ok: true,
            rtcActive: webrtcManager.isActive(),
            ...status,
            status,
          });
          break;
        }
        case MSG.RTC_UPDATE_MIC: {
          const nextMicSettings = sanitizeMicSettings(
            message,
            broadcastState.micSettings
          );
          broadcastState.micSettings = nextMicSettings;
          applyMicSettingsToGraph(nextMicSettings, { immediate: false });
          const status = getRtcStatusPayload();
          await notifyBackground(MSG.RTC_STATUS, status);
          sendResponse({
            ok: true,
            micSettings: nextMicSettings,
            rtcActive: webrtcManager.isActive(),
            ...status,
            status,
          });
          break;
        }
        case MSG.RTC_START_LISTENER: {
          await stopBroadcastInternal({ stopWebRtc: false });
          await webrtcManager.startListener({
            roomId: message.roomId,
            sessionId: message.sessionId,
            singerUid: message.singerUid,
            remoteVolume: message.remoteVolume,
          });
          const status = getRtcStatusPayload();
          sendResponse({
            ok: true,
            rtcActive: webrtcManager.isActive(),
            ...status,
            status,
          });
          break;
        }
        case MSG.RTC_STOP_LISTENER: {
          const current = webrtcManager.getStatus();
          if (
            current.role === 'listener' &&
            (!message.roomId || !current.roomId || current.roomId === message.roomId)
          ) {
            webrtcManager.stop();
          }
          const status = getRtcStatusPayload();
          sendResponse({
            ok: true,
            rtcActive: webrtcManager.isActive(),
            ...status,
            status,
          });
          break;
        }
        case MSG.RTC_SET_REMOTE_VOLUME: {
          const volume = webrtcManager.setRemoteVolume(message.volume);
          const status = getRtcStatusPayload();
          sendResponse({
            ok: true,
            volume,
            rtcActive: webrtcManager.isActive(),
            ...status,
            status,
          });
          break;
        }
        case MSG.RTC_SIGNAL_IN: {
          const signal =
            message.signal && typeof message.signal === 'object'
              ? message.signal
              : message;
          const result = await webrtcManager.handleSignal(signal);
          sendResponse({ ok: true, ...result });
          break;
        }
        case MSG.GET_RTC_STATUS: {
          const status = getRtcStatusPayload();
          sendResponse({
            ok: true,
            rtcActive: webrtcManager.isActive(),
            ...status,
            status,
          });
          break;
        }
        default: {
          sendResponse({
            ok: false,
            error: `Unknown offscreen message type: ${String(message.type)}`,
          });
          break;
        }
      }
    } catch (err) {
      const errorText = err instanceof Error ? err.message : String(err);
      sendResponse({ ok: false, error: errorText });
    }
  })();

  return true;
});
