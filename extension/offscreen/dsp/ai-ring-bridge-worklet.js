/**
 * Zero-allocation AudioWorklet ring-buffer bridge for YouTube KTV AI Mode.
 *
 * Exports `AiRingBridgeCore` (pure JS, zero browser globals) for unit testing,
 * and registers `'ai-ring-bridge-processor'` when running inside AudioWorkletGlobalScope.
 */

const RING_DURATION_SEC = 8;
const CAPTURE_CHUNK_SIZE = 2048;
const VOCAL_MIX_SMOOTH_TAU_SEC = 0.015;
const CROSSFADE_DURATION_SEC = 0.05;
const DEFAULT_PRIME_THRESHOLD = 256;
const LIMITER_KNEE = 0.96;
const UNDERRUN_DECAY = 0.995;

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

/**
 * Pure ES module ring-buffer & real-time stem mixer backing AiRingBridgeProcessor.
 * All buffers are preallocated in the constructor so processBlock() performs zero heap allocations.
 */
export class AiRingBridgeCore {
  /**
   * @param {number} [sampleRate=48000]
   * @param {{
   *   ringDurationSec?: number,
   *   captureChunkSize?: number,
   *   primeThreshold?: number,
   *   crossfadeDurationSec?: number,
   *   vocalMixSmoothTauSec?: number,
   *   enabled?: boolean,
   *   active?: boolean,
   *   vocalMix?: number,
   *   onCaptureChunk?: (left: Float32Array, right: Float32Array) => void,
   *   onStateChange?: (aiReady: boolean, bufferedSamples: number) => void
   * }} [options={}]
   */
  constructor(sampleRate = 48000, options = {}) {
    this.sampleRate =
      Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48000;

    const ringDurationSec =
      Number.isFinite(options.ringDurationSec) && options.ringDurationSec > 0
        ? options.ringDurationSec
        : RING_DURATION_SEC;

    this.ringCapacity = Math.max(
      CAPTURE_CHUNK_SIZE * 2,
      Math.ceil(this.sampleRate * ringDurationSec)
    );
    this.captureChunkSize =
      Number.isInteger(options.captureChunkSize) && options.captureChunkSize > 0
        ? options.captureChunkSize
        : CAPTURE_CHUNK_SIZE;

    this.primeThreshold =
      Number.isInteger(options.primeThreshold) && options.primeThreshold >= 1
        ? Math.min(options.primeThreshold, this.ringCapacity)
        : Math.min(DEFAULT_PRIME_THRESHOLD, this.ringCapacity);

    const crossfadeSec =
      Number.isFinite(options.crossfadeDurationSec) && options.crossfadeDurationSec > 0
        ? options.crossfadeDurationSec
        : CROSSFADE_DURATION_SEC;
    this.crossfadeSamples = Math.max(1, Math.round(this.sampleRate * crossfadeSec));
    this.crossfadeStep = 1 / this.crossfadeSamples;

    const vocalTauSec =
      Number.isFinite(options.vocalMixSmoothTauSec) && options.vocalMixSmoothTauSec > 0
        ? options.vocalMixSmoothTauSec
        : VOCAL_MIX_SMOOTH_TAU_SEC;
    this.vocalMixAlpha = 1 - Math.exp(-1 / (this.sampleRate * vocalTauSec));

    this.onCaptureChunk =
      typeof options.onCaptureChunk === 'function' ? options.onCaptureChunk : null;
    this.onStateChange =
      typeof options.onStateChange === 'function' ? options.onStateChange : null;

    // Preallocated separated-stem output ring buffers (8 seconds @ sampleRate by default)
    this.outInstL = new Float32Array(this.ringCapacity);
    this.outInstR = new Float32Array(this.ringCapacity);
    this.outVocL = new Float32Array(this.ringCapacity);
    this.outVocR = new Float32Array(this.ringCapacity);
    this.outReadPos = 0;
    this.outWritePos = 0;
    this.outBuffered = 0;

    // Preallocated fixed capture chunk buffers
    this.captureL = new Float32Array(this.captureChunkSize);
    this.captureR = new Float32Array(this.captureChunkSize);
    this.capturePos = 0;

    // Runtime configuration & smooth state
    this.enabled = Boolean(options.enabled);
    this.active = Boolean(options.active);
    const initialVocalMix =
      typeof options.vocalMix === 'number' && Number.isFinite(options.vocalMix)
        ? clamp(options.vocalMix, 0, 1)
        : 0;
    this.targetVocalMix = initialVocalMix;
    this.smoothVocalMix = initialVocalMix;

    this.aiReady = false;
    this.wetMix = 0;
    this.lastAiL = 0;
    this.lastAiR = 0;
    this.overflowCount = 0;
    this.underrunCount = 0;
  }

  /**
   * Apply a config update message: `{ type: 'config', enabled, vocalMix, active }`.
   *
   * @param {{ enabled?: boolean, vocalMix?: number, active?: boolean }} config
   */
  setConfig(config) {
    if (!config || typeof config !== 'object') {
      return;
    }

    if (typeof config.enabled === 'boolean') {
      const wasEnabled = this.enabled;
      this.enabled = config.enabled;
      if (wasEnabled && !this.enabled) {
        this.capturePos = 0;
        if (typeof config.active !== 'boolean') {
          this.active = false;
        }
      }
    }

    if (typeof config.active === 'boolean') {
      this.active = config.active;
    }

    if (typeof config.vocalMix === 'number' && Number.isFinite(config.vocalMix)) {
      this.targetVocalMix = clamp(config.vocalMix, 0, 1);
    }
  }

  /**
   * Enqueue a separated stereo output chunk from the MDX AI worker into the ring buffer.
   *
   * @param {Float32Array} instL
   * @param {Float32Array} instR
   * @param {Float32Array} vocL
   * @param {Float32Array} vocR
   */
  enqueueOutputChunk(instL, instR, vocL, vocR) {
    if (!instL || !instR || !vocL || !vocR) {
      return;
    }
    const rawLen = Math.min(instL.length, instR.length, vocL.length, vocR.length);
    if (rawLen <= 0) {
      return;
    }

    const cap = this.ringCapacity;
    let srcOffset = 0;
    let len = rawLen;

    // If a single incoming chunk exceeds full ring capacity, keep only its newest tail
    if (len > cap) {
      srcOffset = len - cap;
      len = cap;
      this.overflowCount++;
    }

    const freeSpace = cap - this.outBuffered;
    if (len > freeSpace) {
      const drop = len - freeSpace;
      this.outReadPos += drop;
      if (this.outReadPos >= cap) {
        this.outReadPos -= cap;
      }
      this.outBuffered -= drop;
      this.overflowCount++;
    }

    const firstPart = Math.min(len, cap - this.outWritePos);
    const secondPart = len - firstPart;

    this.outInstL.set(instL.subarray(srcOffset, srcOffset + firstPart), this.outWritePos);
    this.outInstR.set(instR.subarray(srcOffset, srcOffset + firstPart), this.outWritePos);
    this.outVocL.set(vocL.subarray(srcOffset, srcOffset + firstPart), this.outWritePos);
    this.outVocR.set(vocR.subarray(srcOffset, srcOffset + firstPart), this.outWritePos);

    if (secondPart > 0) {
      const s2 = srcOffset + firstPart;
      this.outInstL.set(instL.subarray(s2, s2 + secondPart), 0);
      this.outInstR.set(instR.subarray(s2, s2 + secondPart), 0);
      this.outVocL.set(vocL.subarray(s2, s2 + secondPart), 0);
      this.outVocR.set(vocR.subarray(s2, s2 + secondPart), 0);
      this.outWritePos = secondPart;
    } else {
      this.outWritePos += firstPart;
      if (this.outWritePos === cap) {
        this.outWritePos = 0;
      }
    }

    this.outBuffered += len;

    if (!this.aiReady && this.outBuffered >= this.primeThreshold) {
      this.aiReady = true;
      if (this.onStateChange) {
        this.onStateChange(true, this.outBuffered);
      }
    }
  }

  /**
   * Clear output ring buffers and capture accumulator cleanly.
   * If currently outputting wet audio, wetMix will smoothly crossfade back to dry.
   */
  reset() {
    const wasReady = this.aiReady;
    this.outReadPos = 0;
    this.outWritePos = 0;
    this.outBuffered = 0;
    this.capturePos = 0;
    this.aiReady = false;
    if (wasReady && this.onStateChange) {
      this.onStateChange(false, 0);
    }
  }

  /**
   * Handle a control/data message from the AudioWorklet port.
   *
   * @param {object} msg
   */
  handleMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return;
    }
    switch (msg.type) {
      case 'config':
        this.setConfig(msg);
        break;
      case 'output-chunk':
        this.enqueueOutputChunk(msg.instL, msg.instR, msg.vocL, msg.vocR);
        break;
      case 'reset':
        this.reset();
        break;
      default:
        break;
    }
  }

  /**
   * Process one stereo audio block with zero heap allocations.
   *
   * @param {Float32Array} inL
   * @param {Float32Array} inR
   * @param {Float32Array} outL
   * @param {Float32Array} outR
   */
  processBlock(inL, inR, outL, outR) {
    const blockLen = outL.length;

    // Zero-overhead pass-through when disabled and completely faded out
    if (!this.enabled && this.wetMix <= 0) {
      for (let i = 0; i < blockLen; i++) {
        outL[i] = inL[i];
        outR[i] = inR[i];
      }
      return;
    }

    // 1. Capture incoming PCM into fixed 2048-sample chunks only while enabled
    if (this.enabled) {
      const capL = this.captureL;
      const capR = this.captureR;
      const chunkSize = this.captureChunkSize;
      let capPos = this.capturePos;

      for (let i = 0; i < blockLen; i++) {
        capL[capPos] = inL[i];
        capR[capPos] = inR[i];
        capPos++;
        if (capPos === chunkSize) {
          capPos = 0;
          if (this.onCaptureChunk) {
            this.onCaptureChunk(capL, capR);
          }
        }
      }
      this.capturePos = capPos;
    }

    // 2. Fast dry pass-through while warming up (AI not yet primed and wetMix is 0)
    const wantWetAtStart = this.enabled && this.active && this.aiReady;
    if (!wantWetAtStart && this.wetMix <= 0) {
      // Keep smoothVocalMix tracking targetVocalMix so first wet sample starts at target
      const alpha = this.vocalMixAlpha;
      const targetV = this.targetVocalMix;
      let smoothV = this.smoothVocalMix;
      for (let i = 0; i < blockLen; i++) {
        smoothV += (targetV - smoothV) * alpha;
        outL[i] = inL[i];
        outR[i] = inR[i];
      }
      this.smoothVocalMix = smoothV;
      return;
    }

    // 3. Active mixing / 50ms dry<->wet crossfade loop
    const instLBuf = this.outInstL;
    const instRBuf = this.outInstR;
    const vocLBuf = this.outVocL;
    const vocRBuf = this.outVocR;
    const cap = this.ringCapacity;
    const alpha = this.vocalMixAlpha;
    const targetV = this.targetVocalMix;
    const fadeStep = this.crossfadeStep;

    let smoothV = this.smoothVocalMix;
    let wet = this.wetMix;
    let readPos = this.outReadPos;
    let buffered = this.outBuffered;
    let aiReady = this.aiReady;
    let lastL = this.lastAiL;
    let lastR = this.lastAiR;
    let stateFlippedOff = false;

    const canPlayWet = this.enabled && this.active;

    for (let i = 0; i < blockLen; i++) {
      smoothV += (targetV - smoothV) * alpha;

      const targetWet = canPlayWet && aiReady ? 1 : 0;
      let aiL;
      let aiR;

      if (buffered > 0 && (aiReady || wet > 0)) {
        const mixL = instLBuf[readPos] + smoothV * vocLBuf[readPos];
        const mixR = instRBuf[readPos] + smoothV * vocRBuf[readPos];
        aiL = this._softLimit(mixL);
        aiR = this._softLimit(mixR);
        lastL = aiL;
        lastR = aiR;

        readPos++;
        if (readPos === cap) {
          readPos = 0;
        }
        buffered--;

        if (buffered === 0 && aiReady) {
          aiReady = false;
          this.underrunCount++;
          stateFlippedOff = true;
        }
      } else {
        // Gentle exponential decay of last wet sample during underrun/reset fade-out
        lastL *= UNDERRUN_DECAY;
        lastR *= UNDERRUN_DECAY;
        aiL = lastL;
        aiR = lastR;
      }

      if (wet < targetWet) {
        wet += fadeStep;
        if (wet > targetWet) {
          wet = targetWet;
        }
      } else if (wet > targetWet) {
        wet -= fadeStep;
        if (wet < targetWet) {
          wet = targetWet;
        }
      }

      if (wet >= 1) {
        outL[i] = aiL;
        outR[i] = aiR;
      } else if (wet <= 0) {
        outL[i] = inL[i];
        outR[i] = inR[i];
      } else {
        const dry = 1 - wet;
        outL[i] = inL[i] * dry + aiL * wet;
        outR[i] = inR[i] * dry + aiR * wet;
      }
    }

    this.smoothVocalMix = smoothV;
    this.wetMix = wet;
    this.outReadPos = readPos;
    this.outBuffered = buffered;
    this.aiReady = aiReady;
    this.lastAiL = lastL;
    this.lastAiR = lastR;

    if (stateFlippedOff && this.onStateChange) {
      this.onStateChange(false, 0);
    }
  }

  /**
   * Soft-knee limiter keeping output cleanly within (-1, 1) without coloring normal levels.
   *
   * @param {number} x
   * @returns {number}
   */
  _softLimit(x) {
    if (!Number.isFinite(x)) {
      return 0;
    }
    const ax = Math.abs(x);
    if (ax <= LIMITER_KNEE) {
      return x;
    }
    const headroom = 1 - LIMITER_KNEE;
    const limited = LIMITER_KNEE + headroom * Math.tanh((ax - LIMITER_KNEE) / headroom);
    return x < 0 ? -limited : limited;
  }
}

if (typeof AudioWorkletProcessor !== 'undefined' && typeof registerProcessor === 'function') {
  class AiRingBridgeProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super(options);

      const procOpts =
        options && options.processorOptions && typeof options.processorOptions === 'object'
          ? options.processorOptions
          : {};

      this.zeroBuf = new Float32Array(128);
      this.scratchR = new Float32Array(128);

      // Preallocated message wrappers so process() performs zero heap allocations
      this._captureMsg = {
        type: 'input-chunk',
        left: null,
        right: null,
        sampleRate,
      };
      this._stateMsg = {
        type: 'state',
        aiReady: false,
        bufferedSamples: 0,
      };

      this.core = new AiRingBridgeCore(sampleRate, {
        ...procOpts,
        onCaptureChunk: (left, right) => {
          this._captureMsg.left = left;
          this._captureMsg.right = right;
          this.port.postMessage(this._captureMsg);
        },
        onStateChange: (aiReady, bufferedSamples) => {
          this._stateMsg.aiReady = aiReady;
          this._stateMsg.bufferedSamples = bufferedSamples;
          this.port.postMessage(this._stateMsg);
        },
      });

      this._captureMsg.left = this.core.captureL;
      this._captureMsg.right = this.core.captureR;

      this.port.onmessage = (event) => {
        this.core.handleMessage(event?.data);
      };
    }

    process(inputs, outputs) {
      const output = outputs[0];
      if (!output || output.length === 0) {
        return true;
      }

      const outL = output[0];
      const blockLen = outL.length;
      if (blockLen === 0) {
        return true;
      }

      if (this.zeroBuf.length !== blockLen) {
        this.zeroBuf = new Float32Array(blockLen);
      }
      if (this.scratchR.length !== blockLen) {
        this.scratchR = new Float32Array(blockLen);
      }

      const outR = output.length > 1 && output[1] ? output[1] : this.scratchR;
      const input = inputs[0];

      if (!input || input.length === 0 || !input[0] || input[0].length === 0) {
        this.core.processBlock(this.zeroBuf, this.zeroBuf, outL, outR);
      } else {
        const inL = input[0];
        const inR =
          input.length > 1 && input[1] && input[1].length === blockLen ? input[1] : inL;
        this.core.processBlock(inL, inR, outL, outR);
      }

      // Zero any unexpected extra output channels cleanly
      for (let ch = 2; ch < output.length; ch++) {
        output[ch].fill(0);
      }

      return true;
    }
  }

  registerProcessor('ai-ring-bridge-processor', AiRingBridgeProcessor);
}
