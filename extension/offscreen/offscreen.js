import {
  TARGETS,
  MSG,
  DEFAULT_SETTINGS,
  sanitizeSettings,
} from '../shared/constants.js';
import SignalsmithStretch from './vendor/SignalsmithStretch.mjs';

const VOCAL_WORKLET_PATH = 'offscreen/dsp/vocal-remover-worklet.js';
const STRETCH_VENDOR_PATH = 'offscreen/vendor/SignalsmithStretch.mjs';
const PITCH_EPSILON = 1e-4;
const CROSSFADE_SEC = 0.025;
const MASTER_GAIN_TAU_SEC = 0.015;
const DEFAULT_STRETCH_LATENCY_SEC = 0.08;
const TONALITY_HZ = 8000;

// Set static module URL before instantiating SignalsmithStretch so MV3 CSP never sees a blob: URL
SignalsmithStretch.moduleUrl = chrome.runtime.getURL(STRETCH_VENDOR_PATH);

/** @type {Map<number, object>} */
const pipelines = new Map();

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
  safeDisconnect(pipeline.vocalNode);
  safeDisconnect(pipeline.dryDelay);
  safeDisconnect(pipeline.dryGain);
  safeDisconnect(pipeline.stretchNode);
  safeDisconnect(pipeline.wetGain);
  safeDisconnect(pipeline.masterGain);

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

  return settings;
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

    audioContext = new AudioContext({ latencyHint: 'interactive' });
    await audioContext.resume();

    await audioContext.audioWorklet.addModule(
      chrome.runtime.getURL(VOCAL_WORKLET_PATH)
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

    SignalsmithStretch.moduleUrl = chrome.runtime.getURL(STRETCH_VENDOR_PATH);
    const stretchNode = await SignalsmithStretch(audioContext, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 2,
      channelCountMode: 'explicit',
      outputChannelCount: [2],
    });

    await stretchNode.configure({
      preset: 'default',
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

    const masterGain = audioContext.createGain();
    masterGain.gain.setValueAtTime(initialSettings.outputGain, now);

    // Delay-compensated dry/wet pitch routing
    sourceNode.connect(vocalNode);
    vocalNode.connect(dryDelay);
    dryDelay.connect(dryGain);
    dryGain.connect(masterGain);

    vocalNode.connect(stretchNode);
    stretchNode.connect(wetGain);
    wetGain.connect(masterGain);

    masterGain.connect(audioContext.destination);

    const pipeline = {
      tabId,
      stream,
      audioContext,
      sourceNode,
      vocalNode,
      stretchNode,
      dryDelay,
      dryGain,
      wetGain,
      masterGain,
      settings: initialSettings,
      trackListeners: [],
      vocalErrorHandler: null,
      stretchErrorHandler: null,
      disposed: false,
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
    pipeline.vocalErrorHandler = onProcessorError;
    pipeline.stretchErrorHandler = onProcessorError;
    vocalNode.addEventListener('processorerror', onProcessorError);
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
          sendResponse({ ok: true, activeTabIds: getActiveTabIds() });
          break;
        }
        case MSG.GET_ACTIVE_TABS: {
          sendResponse({ ok: true, activeTabIds: getActiveTabIds() });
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
