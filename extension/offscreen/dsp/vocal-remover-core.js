import { FFT } from './fft.js';

const LOW_TRANSITION_HALF_HZ = 45;
const HIGH_RAMP_START_HZ = 8500;
const HIGH_RAMP_END_HZ = 11500;
const HIGH_AIR_WEIGHT = 0.65;
const EMA_ALPHA = 0.55;
const PARAM_SMOOTH_TAU_SEC = 0.02;
const MASK_ATTACK_ALPHA = 0.55;
const MASK_RELEASE_ALPHA = 0.22;
const REVERB_STRENGTH_THRESHOLD = 0.45;
const REVERB_COHERENCE_THRESHOLD = 0.78;
const REVERB_MAX_ATTENUATION = 0.45;
const PAN_FIX_AMOUNT = 0.85;
const DEPTH_EXPONENT = 2.2;
const LOUDNESS_COMP_FACTOR = 0.12;
const LIMITER_KNEE_MIN = 0.92;
const EPS = 1e-12;

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

/**
 * Pure ES module real-time STFT adaptive Wiener center-pan vocal remover DSP core.
 * Uses 4096-pt 75%-overlap COLA framing, 2D time-frequency power smoothing,
 * stereo-coherence soft masking, and pan-preserving anti-phase suppression so
 * panned/wide instruments stay full and mono-compatible while centered vocals
 * (including sibilance and vocal reverb tails) are cleanly attenuated.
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
    this.fftSize = options.fftSize ?? 4096;
    this.hopSize = options.hopSize ?? (this.fftSize >> 2);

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

    // For 75% overlap (hopSize = fftSize / 4), sum of squared Hann windows = 1.5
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
    this.bassCutoffHz = 160;
    this.currentStrength = 0;

    // ~20ms exponential smoothing coefficient per hop
    const hopSec = this.hopSize / this.sampleRate;
    this.paramAlpha = 1 - Math.exp(-hopSec / PARAM_SMOOTH_TAU_SEC);

    // Preallocated buffers (zero runtime allocations in processBlock)
    this.bandWeights = new Float64Array(this.numBins);
    this.emaMidPower = new Float64Array(this.numBins);
    this.emaSidePower = new Float64Array(this.numBins);
    this.emaLeftPower = new Float64Array(this.numBins);
    this.emaRightPower = new Float64Array(this.numBins);

    this.smMidPower = new Float64Array(this.numBins);
    this.smSidePower = new Float64Array(this.numBins);
    this.smLeftPower = new Float64Array(this.numBins);
    this.smRightPower = new Float64Array(this.numBins);
    this.smoothMidGain = new Float64Array(this.numBins);
    this.smoothMidGain.fill(1);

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
    this.emaLeftPower.fill(0);
    this.emaRightPower.fill(0);
    this.smMidPower.fill(0);
    this.smSidePower.fill(0);
    this.smLeftPower.fill(0);
    this.smRightPower.fill(0);
    this.smoothMidGain.fill(1);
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

    const emaMidPower = this.emaMidPower;
    const emaSidePower = this.emaSidePower;
    const emaLeftPower = this.emaLeftPower;
    const emaRightPower = this.emaRightPower;
    const oneMinusAlpha = 1 - EMA_ALPHA;

    // Pass 1: Update per-bin time-smoothed M, S, L, R powers
    for (let k = 0; k < numBins; k++) {
      const lRe = reL[k];
      const lIm = imL[k];
      const rRe = reR[k];
      const rIm = imR[k];

      const mRe = 0.5 * (lRe + rRe);
      const mIm = 0.5 * (lIm + rIm);
      const sRe = 0.5 * (lRe - rRe);
      const sIm = 0.5 * (lIm - rIm);

      emaMidPower[k] = EMA_ALPHA * emaMidPower[k] + oneMinusAlpha * (mRe * mRe + mIm * mIm);
      emaSidePower[k] = EMA_ALPHA * emaSidePower[k] + oneMinusAlpha * (sRe * sRe + sIm * sIm);
      emaLeftPower[k] = EMA_ALPHA * emaLeftPower[k] + oneMinusAlpha * (lRe * lRe + lIm * lIm);
      emaRightPower[k] = EMA_ALPHA * emaRightPower[k] + oneMinusAlpha * (rRe * rRe + rIm * rIm);
    }

    const smoothMidGain = this.smoothMidGain;

    if (effStrength > 0) {
      const smMidPower = this.smMidPower;
      const smSidePower = this.smSidePower;
      const smLeftPower = this.smLeftPower;
      const smRightPower = this.smRightPower;

      // Pass 2: 3-bin frequency smoothing to eliminate STFT musical noise / chirping
      const lastBin = numBins - 1;
      smMidPower[0] = 0.8 * emaMidPower[0] + 0.2 * emaMidPower[1];
      smSidePower[0] = 0.8 * emaSidePower[0] + 0.2 * emaSidePower[1];
      smLeftPower[0] = 0.8 * emaLeftPower[0] + 0.2 * emaLeftPower[1];
      smRightPower[0] = 0.8 * emaRightPower[0] + 0.2 * emaRightPower[1];

      for (let k = 1; k < lastBin; k++) {
        smMidPower[k] =
          0.2 * emaMidPower[k - 1] + 0.6 * emaMidPower[k] + 0.2 * emaMidPower[k + 1];
        smSidePower[k] =
          0.2 * emaSidePower[k - 1] + 0.6 * emaSidePower[k] + 0.2 * emaSidePower[k + 1];
        smLeftPower[k] =
          0.2 * emaLeftPower[k - 1] + 0.6 * emaLeftPower[k] + 0.2 * emaLeftPower[k + 1];
        smRightPower[k] =
          0.2 * emaRightPower[k - 1] + 0.6 * emaRightPower[k] + 0.2 * emaRightPower[k + 1];
      }

      smMidPower[lastBin] = 0.2 * emaMidPower[lastBin - 1] + 0.8 * emaMidPower[lastBin];
      smSidePower[lastBin] = 0.2 * emaSidePower[lastBin - 1] + 0.8 * emaSidePower[lastBin];
      smLeftPower[lastBin] = 0.2 * emaLeftPower[lastBin - 1] + 0.8 * emaLeftPower[lastBin];
      smRightPower[lastBin] = 0.2 * emaRightPower[lastBin - 1] + 0.8 * emaRightPower[lastBin];

      // Perceptual depth curve: 85% slider gives ~-36 dB center cut; 100% gives total cancellation
      const maxCut = effStrength >= 0.999 ? 1 : 1 - Math.pow(1 - effStrength, DEPTH_EXPONENT);

      // Soft center-pan cone: leaves hard-panned & uncorrelated wide stereo (centerRatio <= 0.50) untouched
      const lowKnee = 0.55 - 0.03 * effStrength;
      const highKnee = 0.88 - 0.10 * effStrength;
      const invKneeSpan = 1 / Math.max(highKnee - lowKnee, 1e-6);

      const activeReverbAtten = effStrength > REVERB_STRENGTH_THRESHOLD;
      const reverbStrengthFactor = activeReverbAtten
        ? (effStrength - REVERB_STRENGTH_THRESHOLD) / (1 - REVERB_STRENGTH_THRESHOLD)
        : 0;
      const invCoherenceSpan = 1 / (1 - REVERB_COHERENCE_THRESHOLD);
      const bandWeights = this.bandWeights;

      // Pass 3: Adaptive Wiener center masking + pan-preserving anti-phase-free synthesis
      for (let k = 0; k < numBins; k++) {
        const lRe = reL[k];
        const lIm = imL[k];
        const rRe = reR[k];
        const rIm = imR[k];

        const mRe = 0.5 * (lRe + rRe);
        const mIm = 0.5 * (lIm + rIm);
        const sRe = 0.5 * (lRe - rRe);
        const sIm = 0.5 * (lIm - rIm);

        const pM = smMidPower[k];
        const pS = smSidePower[k];
        const centerRatio = pM / (pM + pS + EPS);

        let vocalMask = 0;
        if (centerRatio > lowKnee) {
          if (centerRatio >= highKnee) {
            vocalMask = 1;
          } else {
            const t = (centerRatio - lowKnee) * invKneeSpan;
            vocalMask = t * t * (3 - 2 * t);
          }
        }

        const wb = bandWeights[k];
        let targetMidGain = 1 - maxCut * vocalMask * wb;
        if (targetMidGain < 0) {
          targetMidGain = 0;
        }

        const prevGain = smoothMidGain[k];
        const alpha = targetMidGain < prevGain ? MASK_ATTACK_ALPHA : MASK_RELEASE_ALPHA;
        const midGain = prevGain + alpha * (targetMidGain - prevGain);
        smoothMidGain[k] = midGain;

        let sideGain = 1;
        if (activeReverbAtten && centerRatio > REVERB_COHERENCE_THRESHOLD) {
          const cohFactor = (centerRatio - REVERB_COHERENCE_THRESHOLD) * invCoherenceSpan;
          sideGain = 1 - REVERB_MAX_ATTENUATION * reverbStrengthFactor * cohFactor * wb;
        }

        // Pan-preserving anti-phase suppression on bins where center vocal is cut:
        // keeps panned instruments on their original side instead of leaking inverted -S into the opposite channel
        const cutAmount = 1 - midGain;
        let sideScaleL = sideGain;
        let sideScaleR = sideGain;
        if (cutAmount > 1e-4) {
          const pL = smLeftPower[k];
          const pR = smRightPower[k];
          const bal = (pL - pR) / (pL + pR + EPS);
          const panFix = cutAmount * PAN_FIX_AMOUNT * bal;
          sideScaleL = sideGain * clamp(1 + panFix, 0.15, 1.85);
          sideScaleR = sideGain * clamp(1 - panFix, 0.15, 1.85);
        }

        const mReOut = mRe * midGain;
        const mImOut = mIm * midGain;

        const lReOut = mReOut + sRe * sideScaleL;
        const lImOut = mImOut + sIm * sideScaleL;
        const rReOut = mReOut - sRe * sideScaleR;
        const rImOut = mImOut - sIm * sideScaleR;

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
    } else {
      // Smoothly relax per-bin gain memory back to 1.0 when bypassed
      for (let k = 0; k < numBins; k++) {
        smoothMidGain[k] = 1;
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
