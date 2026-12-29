import { FFT } from './fft.js';

const LOW_TRANSITION_HALF_HZ = 45;
const HIGH_RAMP_START_HZ = 6500;
const HIGH_RAMP_END_HZ = 10000;
const HIGH_AIR_WEIGHT = 0.55;
const EMA_ALPHA = 0.65;
const PARAM_SMOOTH_TAU_SEC = 0.02;
const REVERB_STRENGTH_THRESHOLD = 0.5;
const REVERB_COHERENCE_THRESHOLD = 0.78;
const REVERB_MAX_ATTENUATION = 0.25;
const LOUDNESS_COMP_FACTOR = 0.16;
const LIMITER_KNEE_MIN = 0.92;
const EPS = 1e-12;

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

/**
 * Pure ES module real-time STFT Mid/Side vocal remover DSP core.
 * Zero browser globals so it runs identically in AudioWorklet and Node.js tests.
 */
export class VocalRemoverCore {
  /**
   * @param {number} [sampleRate=48000]
   * @param {{ fftSize?: number, hopSize?: number }} [options={}]
   */
  constructor(sampleRate = 48000, options = {}) {
    this.sampleRate =
      Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48000;
    this.fftSize = options.fftSize ?? 2048;
    this.hopSize = options.hopSize ?? 512;

    if (
      !Number.isInteger(this.fftSize) ||
      this.fftSize < 16 ||
      (this.fftSize & (this.fftSize - 1)) !== 0
    ) {
      throw new RangeError(`fftSize must be a power of 2 >= 16, got ${this.fftSize}`);
    }
    if (
      !Number.isInteger(this.hopSize) ||
      this.hopSize < 1 ||
      this.fftSize % this.hopSize !== 0
    ) {
      throw new RangeError(
        `hopSize (${this.hopSize}) must evenly divide fftSize (${this.fftSize})`
      );
    }

    this.fft = new FFT(this.fftSize);
    this.halfSize = this.fftSize >> 1;
    this.numBins = this.halfSize + 1;
    this.ringMask = this.fftSize - 1;

    // Periodic Hann analysis & COLA-normalized synthesis windows
    this.analysisWin = new Float64Array(this.fftSize);
    this.synthWin = new Float64Array(this.fftSize);
    const twoPiOverN = (2 * Math.PI) / this.fftSize;
    for (let n = 0; n < this.fftSize; n++) {
      this.analysisWin[n] = 0.5 * (1 - Math.cos(twoPiOverN * n));
    }

    // For 75% overlap (fftSize=2048, hopSize=512), sum of squared Hann windows = 1.5
    let colaSum = 0;
    for (let k = 0; k < this.fftSize; k += this.hopSize) {
      const w = this.analysisWin[k];
      colaSum += w * w;
    }
    const colaNorm = colaSum > 0 ? 1 / colaSum : 1 / 1.5;
    for (let n = 0; n < this.fftSize; n++) {
      this.synthWin[n] = this.analysisWin[n] * colaNorm;
    }

    // Parameter state
    this.enabled = false;
    this.strength = 0.85;
    this.bassPreserve = 0.85;
    this.bassCutoffHz = 180;
    this.currentStrength = 0;

    // ~20ms exponential smoothing coefficient per hop
    const hopSec = this.hopSize / this.sampleRate;
    this.paramAlpha = 1 - Math.exp(-hopSec / PARAM_SMOOTH_TAU_SEC);

    // Preallocated buffers (zero runtime allocations in processBlock)
    this.bandWeights = new Float64Array(this.numBins);
    this.emaMidPower = new Float64Array(this.numBins);
    this.emaSidePower = new Float64Array(this.numBins);

    this.inRingL = new Float64Array(this.fftSize);
    this.inRingR = new Float64Array(this.fftSize);
    this.inWritePos = 0;

    this.olaL = new Float64Array(this.fftSize);
    this.olaR = new Float64Array(this.fftSize);

    this.outReadyL = new Float64Array(this.hopSize);
    this.outReadyR = new Float64Array(this.hopSize);
    this.hopIdx = 0;

    this.reL = new Float64Array(this.fftSize);
    this.imL = new Float64Array(this.fftSize);
    this.reR = new Float64Array(this.fftSize);
    this.imR = new Float64Array(this.fftSize);

    this._updateBandWeights();
  }

  /**
   * Processing latency in samples.
   * With 75% overlap framing, steady-state bypass satisfies out[t] === in[t - fftSize].
   */
  get latencySamples() {
    return this.fftSize;
  }

  /**
   * Update DSP parameters with safe clamping.
   *
   * @param {{ enabled?: boolean, strength?: number, bassPreserve?: number, bassCutoffHz?: number }} params
   */
  setParams(params) {
    if (!params || typeof params !== 'object') {
      return;
    }

    let bandChanged = false;

    if (typeof params.enabled === 'boolean') {
      this.enabled = params.enabled;
    }
    if (typeof params.strength === 'number' && Number.isFinite(params.strength)) {
      this.strength = clamp(params.strength, 0, 1);
    }
    if (
      typeof params.bassPreserve === 'number' &&
      Number.isFinite(params.bassPreserve)
    ) {
      const nextBassPreserve = clamp(params.bassPreserve, 0, 1);
      if (nextBassPreserve !== this.bassPreserve) {
        this.bassPreserve = nextBassPreserve;
        bandChanged = true;
      }
    }
    if (
      typeof params.bassCutoffHz === 'number' &&
      Number.isFinite(params.bassCutoffHz)
    ) {
      const nextCutoff = clamp(params.bassCutoffHz, 80, 300);
      if (nextCutoff !== this.bassCutoffHz) {
        this.bassCutoffHz = nextCutoff;
        bandChanged = true;
      }
    }

    if (bandChanged) {
      this._updateBandWeights();
    }
  }

  /**
   * Reset all internal delay lines and spectral estimators.
   */
  reset() {
    this.inRingL.fill(0);
    this.inRingR.fill(0);
    this.olaL.fill(0);
    this.olaR.fill(0);
    this.outReadyL.fill(0);
    this.outReadyR.fill(0);
    this.emaMidPower.fill(0);
    this.emaSidePower.fill(0);
    this.inWritePos = 0;
    this.hopIdx = 0;
    this.currentStrength = this.enabled ? this.strength : 0;
  }

  /**
   * Process an arbitrary-length stereo block with zero heap allocations.
   *
   * @param {Float32Array | Float64Array | number[]} inL
   * @param {Float32Array | Float64Array | number[]} inR
   * @param {Float32Array | Float64Array | number[]} outL
   * @param {Float32Array | Float64Array | number[]} outR
   */
  processBlock(inL, inR, outL, outR) {
    const blockLen = outL.length;
    const inRingL = this.inRingL;
    const inRingR = this.inRingR;
    const outReadyL = this.outReadyL;
    const outReadyR = this.outReadyR;
    const ringMask = this.ringMask;
    const hopSize = this.hopSize;

    for (let i = 0; i < blockLen; i++) {
      const eff = this.currentStrength;
      const rawL = outReadyL[this.hopIdx];
      const rawR = outReadyR[this.hopIdx];

      if (eff === 0) {
        outL[i] = Number.isFinite(rawL) ? (rawL > 1 ? 1 : rawL < -1 ? -1 : rawL) : 0;
        outR[i] = Number.isFinite(rawR) ? (rawR > 1 ? 1 : rawR < -1 ? -1 : rawR) : 0;
      } else {
        outL[i] = this._softLimit(rawL, eff);
        outR[i] = this._softLimit(rawR, eff);
      }

      const xL = inL[i];
      const xR = inR[i];
      inRingL[this.inWritePos] = Number.isFinite(xL) ? xL : 0;
      inRingR[this.inWritePos] = Number.isFinite(xR) ? xR : 0;
      this.inWritePos = (this.inWritePos + 1) & ringMask;

      this.hopIdx++;
      if (this.hopIdx === hopSize) {
        this.hopIdx = 0;
        this._processFrame();
      }
    }
  }

  _updateBandWeights() {
    const weights = this.bandWeights;
    const numBins = this.numBins;
    const binHz = this.sampleRate / this.fftSize;
    const bassPreserve = this.bassPreserve;
    const lowWeight = 1 - bassPreserve;
    const lowStart = this.bassCutoffHz - LOW_TRANSITION_HALF_HZ;
    const lowEnd = this.bassCutoffHz + LOW_TRANSITION_HALF_HZ;
    const lowSpan = lowEnd - lowStart;
    const highSpan = HIGH_RAMP_END_HZ - HIGH_RAMP_START_HZ;

    for (let k = 0; k < numBins; k++) {
      const f = k * binHz;
      if (f <= lowStart) {
        weights[k] = lowWeight;
      } else if (f < lowEnd) {
        const t = (f - lowStart) / lowSpan;
        const ramp = 0.5 * (1 - Math.cos(Math.PI * t));
        weights[k] = lowWeight + bassPreserve * ramp;
      } else if (f <= HIGH_RAMP_START_HZ) {
        weights[k] = 1.0;
      } else if (f < HIGH_RAMP_END_HZ) {
        const t = (f - HIGH_RAMP_START_HZ) / highSpan;
        const ramp = 0.5 * (1 + Math.cos(Math.PI * t));
        weights[k] = HIGH_AIR_WEIGHT + (1.0 - HIGH_AIR_WEIGHT) * ramp;
      } else {
        weights[k] = HIGH_AIR_WEIGHT;
      }
    }
  }

  _processFrame() {
    const n = this.fftSize;
    const halfN = this.halfSize;
    const numBins = this.numBins;
    const hopSize = this.hopSize;
    const ringMask = this.ringMask;

    const inRingL = this.inRingL;
    const inRingR = this.inRingR;
    const analysisWin = this.analysisWin;
    const synthWin = this.synthWin;
    const reL = this.reL;
    const imL = this.imL;
    const reR = this.reR;
    const imR = this.imR;

    // Gather windowed frame starting from oldest sample at inWritePos
    let readPos = this.inWritePos;
    for (let i = 0; i < n; i++) {
      const w = analysisWin[i];
      reL[i] = inRingL[readPos] * w;
      imL[i] = 0;
      reR[i] = inRingR[readPos] * w;
      imR[i] = 0;
      readPos = (readPos + 1) & ringMask;
    }

    this.fft.forward(reL, imL);
    this.fft.forward(reR, imR);

    // Smooth effective strength (~20ms time constant) to prevent toggle clicks
    const targetStrength = this.enabled ? this.strength : 0;
    this.currentStrength += this.paramAlpha * (targetStrength - this.currentStrength);
    if (Math.abs(targetStrength - this.currentStrength) < 1e-6) {
      this.currentStrength = targetStrength;
    }
    const effStrength = this.currentStrength;

    const bandWeights = this.bandWeights;
    const emaMidPower = this.emaMidPower;
    const emaSidePower = this.emaSidePower;
    const oneMinusAlpha = 1 - EMA_ALPHA;
    const activeReverbAtten = effStrength > REVERB_STRENGTH_THRESHOLD;
    const reverbStrengthFactor = activeReverbAtten
      ? (effStrength - REVERB_STRENGTH_THRESHOLD) / (1 - REVERB_STRENGTH_THRESHOLD)
      : 0;
    const invCoherenceSpan = 1 / (1 - REVERB_COHERENCE_THRESHOLD);

    for (let k = 0; k < numBins; k++) {
      const lRe = reL[k];
      const lIm = imL[k];
      const rRe = reR[k];
      const rIm = imR[k];

      const mRe = 0.5 * (lRe + rRe);
      const mIm = 0.5 * (lIm + rIm);
      const sRe = 0.5 * (lRe - rRe);
      const sIm = 0.5 * (lIm - rIm);

      const instPM = mRe * mRe + mIm * mIm;
      const instPS = sRe * sRe + sIm * sIm;

      const pM = EMA_ALPHA * emaMidPower[k] + oneMinusAlpha * instPM;
      const pS = EMA_ALPHA * emaSidePower[k] + oneMinusAlpha * instPS;
      emaMidPower[k] = pM;
      emaSidePower[k] = pS;

      if (effStrength > 0) {
        const wb = bandWeights[k];
        let midGain = 1 - effStrength * wb;
        if (midGain < 0) {
          midGain = 0;
        }

        let sideGain = 1;
        if (activeReverbAtten) {
          const coherence = pM / (pM + pS + EPS);
          if (coherence > REVERB_COHERENCE_THRESHOLD) {
            const cohFactor = (coherence - REVERB_COHERENCE_THRESHOLD) * invCoherenceSpan;
            sideGain = 1 - REVERB_MAX_ATTENUATION * reverbStrengthFactor * cohFactor * wb;
          }
        }

        const mReOut = mRe * midGain;
        const mImOut = mIm * midGain;
        const sReOut = sRe * sideGain;
        const sImOut = sIm * sideGain;

        const lReOut = mReOut + sReOut;
        const lImOut = mImOut + sImOut;
        const rReOut = mReOut - sReOut;
        const rImOut = mImOut - sImOut;

        reL[k] = lReOut;
        imL[k] = lImOut;
        reR[k] = rReOut;
        imR[k] = rImOut;

        if (k > 0 && k < halfN) {
          const sym = n - k;
          reL[sym] = lReOut;
          imL[sym] = -lImOut;
          reR[sym] = rReOut;
          imR[sym] = -rImOut;
        }
      }
    }

    this.fft.inverse(reL, imL);
    this.fft.inverse(reR, imR);

    // Mild loudness compensation when active, applied through synthesis window for smooth transitions
    const compGain = 1 + LOUDNESS_COMP_FACTOR * effStrength;
    const olaL = this.olaL;
    const olaR = this.olaR;
    for (let i = 0; i < n; i++) {
      const sw = synthWin[i] * compGain;
      olaL[i] += reL[i] * sw;
      olaR[i] += reR[i] * sw;
    }

    // Emit finalized oldest hop and shift overlap-add accumulator
    const outReadyL = this.outReadyL;
    const outReadyR = this.outReadyR;
    for (let i = 0; i < hopSize; i++) {
      outReadyL[i] = olaL[i];
      outReadyR[i] = olaR[i];
    }

    olaL.copyWithin(0, hopSize);
    olaR.copyWithin(0, hopSize);
    olaL.fill(0, n - hopSize);
    olaR.fill(0, n - hopSize);
  }

  _softLimit(x, effStrength) {
    if (!Number.isFinite(x)) {
      return 0;
    }
    const ax = Math.abs(x);
    const kneeBlend = effStrength >= 0.1 ? 1 : effStrength * 10;
    const knee = 1 - (1 - LIMITER_KNEE_MIN) * kneeBlend;
    if (ax <= knee) {
      return x;
    }
    const headroom = 1 - knee;
    const limited = knee + headroom * Math.tanh((ax - knee) / headroom);
    return x < 0 ? -limited : limited;
  }
}
