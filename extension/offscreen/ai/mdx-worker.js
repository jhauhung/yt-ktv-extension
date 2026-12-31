/**
 * Dedicated ES-module Web Worker for real-time UVR5 MDX-Net vocal separation
 * using ONNX Runtime Web (WebGPU with clean WASM fallback).
 *
 * NOTE: Plain Web Workers do NOT have access to `chrome.runtime`. The offscreen
 * host passes `ortWasmPaths` (from `chrome.runtime.getURL('offscreen/vendor/ort/')`)
 * inside the `{ type: 'load', modelId, ortWasmPaths }` message.
 */

import * as ort from '../vendor/ort/ort.webgpu.min.mjs';
import { CausalMdxStreamer, RtfMonitor } from './mdx-stft.js';
import { getAiModelSpec, inferMdxSpecFromInputShape } from './model-catalog.js';
import { getCachedModel } from './model-cache.js';

const DEFAULT_SAMPLE_RATE = 48000;
const MAX_PENDING_STRIDES = 3;
const FALLBACK_REASON_RTF =
  '算力不足（AI 推論速度低於即時需求），已自動切回極速 DSP 模式';

let session = null;
let inputName = 'input';
let outputName = 'output';
let streamer = null;
let rtfMonitor = null;
let activeModelId = null;
let activeBackend = 'none';
let sampleRate = DEFAULT_SAMPLE_RATE;
let running = false;
let fallbackEmitted = false;
let loadGeneration = 0;

function extractInputShape(inferenceSession, primaryInputName) {
  const meta = inferenceSession?.inputMetadata;
  if (!meta) {
    return null;
  }
  if (Array.isArray(meta)) {
    const first = meta[0];
    if (first && Array.isArray(first.shape)) {
      return first.shape;
    }
    return null;
  }
  if (typeof meta === 'object') {
    const entry = meta[primaryInputName] ?? Object.values(meta)[0];
    if (entry && Array.isArray(entry.shape)) {
      return entry.shape;
    }
  }
  return null;
}

function computeLatencySec() {
  if (!streamer) {
    return null;
  }
  const sr = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : DEFAULT_SAMPLE_RATE;
  return Number((streamer.latencySamples / sr).toFixed(2));
}

async function releaseSession() {
  const current = session;
  session = null;
  if (current && typeof current.release === 'function') {
    try {
      await current.release();
    } catch {
      // Ignore release errors during teardown or model switch
    }
  }
}

async function detectWebGpuAdapter() {
  if (typeof navigator === 'undefined' || !navigator.gpu) {
    return false;
  }
  try {
    const adapter = await navigator.gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

async function handleLoad(msg) {
  const gen = ++loadGeneration;
  const modelId = typeof msg.modelId === 'string' ? msg.modelId : 'mdx-kara';
  const ortWasmPaths = typeof msg.ortWasmPaths === 'string' ? msg.ortWasmPaths : '';

  if (Number.isFinite(msg.sampleRate) && msg.sampleRate > 0) {
    sampleRate = msg.sampleRate;
  }

  // Stop active processing and release any previous session first
  running = false;
  fallbackEmitted = false;
  streamer = null;
  rtfMonitor = null;
  activeModelId = null;
  activeBackend = 'none';
  await releaseSession();

  if (gen !== loadGeneration) {
    return;
  }

  if (!ortWasmPaths) {
    self.postMessage({
      type: 'error',
      modelId,
      error: 'Missing ORT wasmPaths configuration.',
    });
    return;
  }

  // Configure ORT for MV3 Offscreen Web Worker (no COOP/COEP SharedArrayBuffer -> numThreads = 1)
  ort.env.wasm.wasmPaths = ortWasmPaths;
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;

  try {
    const cached = await getCachedModel(modelId);
    if (gen !== loadGeneration) {
      return;
    }
    if (!cached || !(cached.buffer instanceof ArrayBuffer) || cached.buffer.byteLength === 0) {
      self.postMessage({
        type: 'error',
        modelId,
        code: 'MODEL_NOT_CACHED',
        error: `AI 模型 (${modelId}) 尚未下載至本機快取。`,
      });
      return;
    }

    const modelBytes = new Uint8Array(cached.buffer);
    const hasWebGpu = await detectWebGpuAdapter();
    if (gen !== loadGeneration) {
      return;
    }

    let createdSession = null;
    let chosenBackend = 'wasm';

    if (hasWebGpu) {
      try {
        createdSession = await ort.InferenceSession.create(modelBytes, {
          executionProviders: ['webgpu'],
          graphOptimizationLevel: 'all',
        });
        chosenBackend = 'webgpu';
      } catch (webgpuErr) {
        console.warn(
          '[YouTube KTV AI] WebGPU initialization failed, falling back to WASM:',
          webgpuErr,
        );
        createdSession = null;
      }
    }

    if (gen !== loadGeneration) {
      if (createdSession && typeof createdSession.release === 'function') {
        await createdSession.release().catch(() => {});
      }
      return;
    }

    if (!createdSession) {
      createdSession = await ort.InferenceSession.create(modelBytes, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      });
      chosenBackend = 'wasm';
    }

    if (gen !== loadGeneration) {
      if (typeof createdSession.release === 'function') {
        await createdSession.release().catch(() => {});
      }
      return;
    }

    const primaryInputName = createdSession.inputNames?.[0] ?? 'input';
    const primaryOutputName = createdSession.outputNames?.[0] ?? 'output';
    const inputShape = extractInputShape(createdSession, primaryInputName);
    const catalogSpec = getAiModelSpec(modelId);
    const baseSpec = {
      ...catalogSpec,
      ...(cached.meta && typeof cached.meta === 'object' ? cached.meta : {}),
    };
    const resolvedSpec = inferMdxSpecFromInputShape(inputShape, baseSpec);

    session = createdSession;
    inputName = primaryInputName;
    outputName = primaryOutputName;
    activeModelId = modelId;
    activeBackend = chosenBackend;
    fallbackEmitted = false;

    const streamerOptions = {
      nFft: resolvedSpec.nFft,
      hopLength: resolvedSpec.hopLength,
      dimF: resolvedSpec.dimF,
      dimT: resolvedSpec.dimT,
      compensate: resolvedSpec.compensate,
      primaryStem: resolvedSpec.primaryStem,
    };

    if (resolvedSpec.dimT <= 80) {
      const maxFrames = Math.max(1, resolvedSpec.dimT - 1);
      const strideFrames = Math.max(1, Math.floor(maxFrames * 0.7));
      const trimFrames = Math.max(0, Math.min(16, maxFrames - strideFrames));
      const fadeFrames = Math.max(0, Math.min(8, strideFrames, trimFrames));
      streamerOptions.strideSamples = strideFrames * resolvedSpec.hopLength;
      streamerOptions.trimRightSamples = trimFrames * resolvedSpec.hopLength;
      streamerOptions.fadeSamples = fadeFrames * resolvedSpec.hopLength;
    }

    streamer = new CausalMdxStreamer(streamerOptions);
    rtfMonitor = new RtfMonitor({ backend: chosenBackend });

    self.postMessage({
      type: 'loaded',
      modelId,
      backend: chosenBackend,
      latencySec: computeLatencySec(),
      spec: resolvedSpec,
    });
  } catch (err) {
    if (gen !== loadGeneration) {
      return;
    }
    await releaseSession();
    self.postMessage({
      type: 'error',
      modelId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function drainInferenceQueue() {
  if (running || !session || !streamer || fallbackEmitted) {
    return;
  }

  const gen = loadGeneration;
  running = true;

  try {
    while (session && streamer && !fallbackEmitted && gen === loadGeneration && streamer.hasReadyChunk()) {
      const chunk = streamer.prepareInferenceChunk();
      if (!chunk) {
        break;
      }

      let inputTensor = null;
      let outputs = null;
      let outputFloat32 = null;

      const t0 = performance.now();
      try {
        inputTensor = new ort.Tensor('float32', chunk.tensorData, chunk.dims);
        outputs = await session.run({ [inputName]: inputTensor });

        const outTensor = outputs?.[outputName] ?? Object.values(outputs || {})[0];
        if (!outTensor) {
          throw new Error('ONNX inference returned empty outputs.');
        }

        const rawData =
          typeof outTensor.getData === 'function'
            ? await outTensor.getData()
            : outTensor.data;
        outputFloat32 =
          rawData instanceof Float32Array ? rawData : new Float32Array(rawData);
      } finally {
        if (inputTensor && typeof inputTensor.dispose === 'function') {
          try {
            inputTensor.dispose();
          } catch {
            // ignore disposal errors
          }
        }
        if (outputs && typeof outputs === 'object') {
          for (const tensor of Object.values(outputs)) {
            if (tensor && typeof tensor.dispose === 'function') {
              try {
                tensor.dispose();
              } catch {
                // ignore disposal errors
              }
            }
          }
        }
      }

      const inferMs = performance.now() - t0;

      // Discard stale inference result if worker was reset or reloaded mid-run
      if (gen !== loadGeneration || !streamer || !session) {
        break;
      }

      const { instL, instR, vocL, vocR } = streamer.commitInferenceResult(outputFloat32);

      self.postMessage(
        {
          type: 'output-chunk',
          instL,
          instR,
          vocL,
          vocR,
        },
        [instL.buffer, instR.buffer, vocL.buffer, vocR.buffer],
      );

      const strideDurationMs = (streamer.strideSamples / sampleRate) * 1000;
      const rtf = rtfMonitor.record(inferMs, strideDurationMs);
      const latencySec = computeLatencySec();

      self.postMessage({
        type: 'stats',
        modelId: activeModelId,
        backend: activeBackend,
        rtf: Number(rtf.toFixed(3)),
        latencySec,
      });

      if (rtfMonitor.shouldFallback()) {
        fallbackEmitted = true;
        streamer.reset();
        self.postMessage({
          type: 'fallback',
          modelId: activeModelId,
          backend: activeBackend,
          reason: FALLBACK_REASON_RTF,
          rtf: Number(rtf.toFixed(3)),
        });
        break;
      }
    }
  } catch (err) {
    if (gen === loadGeneration) {
      fallbackEmitted = true;
      streamer?.reset();
      self.postMessage({
        type: 'error',
        modelId: activeModelId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } finally {
    running = false;
  }

  // If new chunks arrived while exiting (or after a reset), continue draining cleanly
  if (session && streamer && !fallbackEmitted && streamer.hasReadyChunk()) {
    queueMicrotask(() => {
      drainInferenceQueue();
    });
  }
}

function handleInputChunk(msg) {
  if (!session || !streamer || fallbackEmitted) {
    return;
  }
  const left = msg.left;
  const right = msg.right;
  if (!(left instanceof Float32Array) || !(right instanceof Float32Array)) {
    return;
  }
  if (Number.isFinite(msg.sampleRate) && msg.sampleRate > 0) {
    sampleRate = msg.sampleRate;
  }

  // Bound input backlog so latency cannot grow unbounded if inference lags behind real-time
  const maxPendingSamples = streamer.strideSamples * MAX_PENDING_STRIDES;
  if (streamer.pendingSamples >= maxPendingSamples) {
    return;
  }

  const ready = streamer.pushInput(left, right);
  if (ready) {
    drainInferenceQueue();
  }
}

function handleReset() {
  loadGeneration += 1;
  fallbackEmitted = false;
  streamer?.reset();
  rtfMonitor?.reset();
}

async function handleDispose() {
  loadGeneration += 1;
  running = false;
  fallbackEmitted = false;
  streamer?.reset();
  streamer = null;
  rtfMonitor = null;
  activeModelId = null;
  activeBackend = 'none';
  await releaseSession();
}

self.onmessage = (event) => {
  const msg = event?.data;
  if (!msg || typeof msg !== 'object') {
    return;
  }

  switch (msg.type) {
    case 'load':
      void handleLoad(msg);
      break;
    case 'input-chunk':
      handleInputChunk(msg);
      break;
    case 'reset':
      handleReset();
      break;
    case 'dispose':
      void handleDispose();
      break;
    default:
      break;
  }
};
