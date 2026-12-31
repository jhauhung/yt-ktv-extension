/**
 * Pure ES module MDX-Net STFT/iSTFT, mixed-radix FFT (2^a * 3^b * 5^c),
 * causal sliding-window overlap-add streamer, and RTF overload monitor.
 *
 * Zero browser globals: runs identically in Web Workers and Node.js Vitest.
 */

const C3_I = Math.sqrt(3) * 0.5;
const C5_1 = Math.cos((2 * Math.PI) / 5);
const S5_1 = Math.sin((2 * Math.PI) / 5);
const C5_2 = Math.cos((4 * Math.PI) / 5);
const S5_2 = Math.sin((4 * Math.PI) / 5);

/**
 * Reflect an index into [0, length - 1] matching PyTorch/NumPy 'reflect' padding
 * (boundary samples are not repeated).
 *
 * @param {number} idx
 * @param {number} length
 * @returns {number}
 */
function reflectIndex(idx, length) {
  if (length <= 1) {
    return 0;
  }
  const maxIdx = length - 1;
  let i = idx;
  while (i < 0 || i > maxIdx) {
    if (i < 0) {
      i = -i;
    }
    if (i > maxIdx) {
      i = 2 * maxIdx - i;
    }
  }
  return i;
}

/**
 * Fast auto-sorting Stockham mixed-radix Cooley-Tukey FFT supporting any
 * 5-smooth size N = 2^a * 3^b * 5^c >= 2 (including power-of-2 sizes 4096/8192
 * and UVR5 MDX-Net sizes 6144 = 3 * 2048 and 7680 = 15 * 512).
 *
 * Uses double-precision precomputed twiddle tables and preallocated ping-pong
 * scratch buffers for zero heap allocations during forward/inverse calls.
 */
export class MixedRadixFFT {
  /**
   * @param {number} size Transform length (must be 2^a * 3^b * 5^c >= 2).
   */
  constructor(size) {
    if (!Number.isInteger(size) || size < 2) {
      throw new RangeError(`MixedRadixFFT size must be an integer >= 2, got ${size}`);
    }

    const radices = [];
    let rem = size;
    // Place odd radices (5, 3) first so early stages (q = 1) avoid twiddle multiplies.
    while (rem % 5 === 0) {
      radices.push(5);
      rem /= 5;
    }
    while (rem % 3 === 0) {
      radices.push(3);
      rem /= 3;
    }
    while (rem % 4 === 0) {
      radices.push(4);
      rem /= 4;
    }
    while (rem % 2 === 0) {
      radices.push(2);
      rem /= 2;
    }
    if (rem !== 1) {
      throw new RangeError(
        `MixedRadixFFT size must factor into 2^a * 3^b * 5^c, got ${size} (unfactored remainder ${rem})`
      );
    }

    this.size = size;
    this.invSize = 1 / size;
    this.radices = radices;

    // Precompute full-circle double-precision twiddle tables
    this.cosTable = new Float64Array(size);
    this.sinTable = new Float64Array(size);
    const twoPiOverN = (2 * Math.PI) / size;
    for (let k = 0; k < size; k++) {
      const angle = twoPiOverN * k;
      this.cosTable[k] = Math.cos(angle);
      this.sinTable[k] = Math.sin(angle);
    }

    // Preallocated double-precision ping-pong work buffers
    this._bufARe = new Float64Array(size);
    this._bufAIm = new Float64Array(size);
    this._bufBRe = new Float64Array(size);
    this._bufBIm = new Float64Array(size);
  }

  /**
   * In-place forward DFT: X[k] = sum_{n=0}^{N-1} x[n] * exp(-i * 2pi * k * n / N).
   *
   * @param {Float32Array | Float64Array | number[]} re
   * @param {Float32Array | Float64Array | number[]} im
   */
  forward(re, im) {
    this._transform(re, im, -1, 1);
  }

  /**
   * In-place inverse DFT scaled by 1 / N:
   * x[n] = (1 / N) * sum_{k=0}^{N-1} X[k] * exp(+i * 2pi * k * n / N).
   *
   * @param {Float32Array | Float64Array | number[]} re
   * @param {Float32Array | Float64Array | number[]} im
   */
  inverse(re, im) {
    this._transform(re, im, 1, this.invSize);
  }

  /**
   * @param {Float32Array | Float64Array | number[]} re
   * @param {Float32Array | Float64Array | number[]} im
   * @param {number} sign -1 for forward, +1 for inverse.
   * @param {number} scale Output scale factor (1 for forward, 1/N for inverse).
   */
  _transform(re, im, sign, scale) {
    const n = this.size;
    const cosTable = this.cosTable;
    const sinTable = this.sinTable;
    const radices = this.radices;

    let srcRe = this._bufARe;
    let srcIm = this._bufAIm;
    let dstRe = this._bufBRe;
    let dstIm = this._bufBIm;

    for (let i = 0; i < n; i++) {
      srcRe[i] = re[i];
      srcIm[i] = im[i];
    }

    let q = 1;
    for (let stage = 0; stage < radices.length; stage++) {
      const r = radices[stage];
      const m = n / (r * q);
      const inStride = r * m;
      const outBand = q * m;

      if (r === 2) {
        for (let k = 0; k < q; k++) {
          const inBase = k * inStride;
          const outBase = k * m;
          const tw1 = k * m;
          const w1r = cosTable[tw1];
          const w1i = sign * sinTable[tw1];

          for (let j = 0; j < m; j++) {
            const idx0 = inBase + j;
            const idx1 = idx0 + m;
            const t0r = srcRe[idx0];
            const t0i = srcIm[idx0];
            const x1r = srcRe[idx1];
            const x1i = srcIm[idx1];
            const t1r = w1r * x1r - w1i * x1i;
            const t1i = w1r * x1i + w1i * x1r;

            const o0 = outBase + j;
            const o1 = o0 + outBand;
            dstRe[o0] = t0r + t1r;
            dstIm[o0] = t0i + t1i;
            dstRe[o1] = t0r - t1r;
            dstIm[o1] = t0i - t1i;
          }
        }
      } else if (r === 4) {
        const m2 = m * 2;
        const m3 = m * 3;
        const outBand2 = outBand * 2;
        const outBand3 = outBand * 3;

        for (let k = 0; k < q; k++) {
          const inBase = k * inStride;
          const outBase = k * m;
          const tw1 = k * m;
          const tw2 = tw1 * 2;
          const tw3 = tw1 * 3;
          const w1r = cosTable[tw1];
          const w1i = sign * sinTable[tw1];
          const w2r = cosTable[tw2];
          const w2i = sign * sinTable[tw2];
          const w3r = cosTable[tw3];
          const w3i = sign * sinTable[tw3];

          for (let j = 0; j < m; j++) {
            const idx0 = inBase + j;
            const idx1 = idx0 + m;
            const idx2 = idx0 + m2;
            const idx3 = idx0 + m3;

            const t0r = srcRe[idx0];
            const t0i = srcIm[idx0];

            const x1r = srcRe[idx1];
            const x1i = srcIm[idx1];
            const t1r = w1r * x1r - w1i * x1i;
            const t1i = w1r * x1i + w1i * x1r;

            const x2r = srcRe[idx2];
            const x2i = srcIm[idx2];
            const t2r = w2r * x2r - w2i * x2i;
            const t2i = w2r * x2i + w2i * x2r;

            const x3r = srcRe[idx3];
            const x3i = srcIm[idx3];
            const t3r = w3r * x3r - w3i * x3i;
            const t3i = w3r * x3i + w3i * x3r;

            const u0r = t0r + t2r;
            const u0i = t0i + t2i;
            const u1r = t0r - t2r;
            const u1i = t0i - t2i;

            const v0r = t1r + t3r;
            const v0i = t1i + t3i;
            const v1r = sign * (t1r - t3r);
            const v1i = sign * (t1i - t3i);

            const o0 = outBase + j;
            dstRe[o0] = u0r + v0r;
            dstIm[o0] = u0i + v0i;
            dstRe[o0 + outBand] = u1r - v1i;
            dstIm[o0 + outBand] = u1i + v1r;
            dstRe[o0 + outBand2] = u0r - v0r;
            dstIm[o0 + outBand2] = u0i - v0i;
            dstRe[o0 + outBand3] = u1r + v1i;
            dstIm[o0 + outBand3] = u1i - v1r;
          }
        }
      } else if (r === 3) {
        const m2 = m * 2;
        const outBand2 = outBand * 2;
        const sc = sign * C3_I;

        for (let k = 0; k < q; k++) {
          const inBase = k * inStride;
          const outBase = k * m;
          const tw1 = k * m;
          const tw2 = tw1 * 2;
          const w1r = cosTable[tw1];
          const w1i = sign * sinTable[tw1];
          const w2r = cosTable[tw2];
          const w2i = sign * sinTable[tw2];

          for (let j = 0; j < m; j++) {
            const idx0 = inBase + j;
            const idx1 = idx0 + m;
            const idx2 = idx0 + m2;

            const t0r = srcRe[idx0];
            const t0i = srcIm[idx0];

            const x1r = srcRe[idx1];
            const x1i = srcIm[idx1];
            const t1r = w1r * x1r - w1i * x1i;
            const t1i = w1r * x1i + w1i * x1r;

            const x2r = srcRe[idx2];
            const x2i = srcIm[idx2];
            const t2r = w2r * x2r - w2i * x2i;
            const t2i = w2r * x2i + w2i * x2r;

            const s1r = t1r + t2r;
            const s1i = t1i + t2i;
            const d1r = sc * (t1r - t2r);
            const d1i = sc * (t1i - t2i);

            const mr = t0r - 0.5 * s1r;
            const mi = t0i - 0.5 * s1i;

            const o0 = outBase + j;
            dstRe[o0] = t0r + s1r;
            dstIm[o0] = t0i + s1i;
            dstRe[o0 + outBand] = mr - d1i;
            dstIm[o0 + outBand] = mi + d1r;
            dstRe[o0 + outBand2] = mr + d1i;
            dstIm[o0 + outBand2] = mi - d1r;
          }
        }
      } else {
        // Radix-5
        const m2 = m * 2;
        const m3 = m * 3;
        const m4 = m * 4;
        const outBand2 = outBand * 2;
        const outBand3 = outBand * 3;
        const outBand4 = outBand * 4;

        for (let k = 0; k < q; k++) {
          const inBase = k * inStride;
          const outBase = k * m;
          const tw1 = k * m;
          const tw2 = tw1 * 2;
          const tw3 = tw1 * 3;
          const tw4 = tw1 * 4;

          const w1r = cosTable[tw1];
          const w1i = sign * sinTable[tw1];
          const w2r = cosTable[tw2];
          const w2i = sign * sinTable[tw2];
          const w3r = cosTable[tw3];
          const w3i = sign * sinTable[tw3];
          const w4r = cosTable[tw4];
          const w4i = sign * sinTable[tw4];

          for (let j = 0; j < m; j++) {
            const idx0 = inBase + j;
            const idx1 = idx0 + m;
            const idx2 = idx0 + m2;
            const idx3 = idx0 + m3;
            const idx4 = idx0 + m4;

            const t0r = srcRe[idx0];
            const t0i = srcIm[idx0];

            const x1r = srcRe[idx1];
            const x1i = srcIm[idx1];
            const t1r = w1r * x1r - w1i * x1i;
            const t1i = w1r * x1i + w1i * x1r;

            const x2r = srcRe[idx2];
            const x2i = srcIm[idx2];
            const t2r = w2r * x2r - w2i * x2i;
            const t2i = w2r * x2i + w2i * x2r;

            const x3r = srcRe[idx3];
            const x3i = srcIm[idx3];
            const t3r = w3r * x3r - w3i * x3i;
            const t3i = w3r * x3i + w3i * x3r;

            const x4r = srcRe[idx4];
            const x4i = srcIm[idx4];
            const t4r = w4r * x4r - w4i * x4i;
            const t4i = w4r * x4i + w4i * x4r;

            const a1r = t1r + t4r;
            const a1i = t1i + t4i;
            const b1r = t1r - t4r;
            const b1i = t1i - t4i;

            const a2r = t2r + t3r;
            const a2i = t2i + t3i;
            const b2r = t2r - t3r;
            const b2i = t2i - t3i;

            const m1r = t0r + C5_1 * a1r + C5_2 * a2r;
            const m1i = t0i + C5_1 * a1i + C5_2 * a2i;
            const n1r = sign * (S5_1 * b1r + S5_2 * b2r);
            const n1i = sign * (S5_1 * b1i + S5_2 * b2i);

            const m2r = t0r + C5_2 * a1r + C5_1 * a2r;
            const m2i = t0i + C5_2 * a1i + C5_1 * a2i;
            const n2r = sign * (S5_2 * b1r - S5_1 * b2r);
            const n2i = sign * (S5_2 * b1i - S5_1 * b2i);

            const o0 = outBase + j;
            dstRe[o0] = t0r + a1r + a2r;
            dstIm[o0] = t0i + a1i + a2i;
            dstRe[o0 + outBand] = m1r - n1i;
            dstIm[o0 + outBand] = m1i + n1r;
            dstRe[o0 + outBand2] = m2r - n2i;
            dstIm[o0 + outBand2] = m2i + n2r;
            dstRe[o0 + outBand3] = m2r + n2i;
            dstIm[o0 + outBand3] = m2i - n2r;
            dstRe[o0 + outBand4] = m1r + n1i;
            dstIm[o0 + outBand4] = m1i - n1r;
          }
        }
      }

      // Swap ping-pong buffers
      const tmpRe = srcRe;
      const tmpIm = srcIm;
      srcRe = dstRe;
      srcIm = dstIm;
      dstRe = tmpRe;
      dstIm = tmpIm;

      q *= r;
    }

    if (scale === 1) {
      for (let i = 0; i < n; i++) {
        re[i] = srcRe[i];
        im[i] = srcIm[i];
      }
    } else {
      for (let i = 0; i < n; i++) {
        re[i] = srcRe[i] * scale;
        im[i] = srcIm[i] * scale;
      }
    }
  }
}

/**
 * MDX-Net complex STFT / iSTFT processor matching PyTorch / UVR5 MDX-Net
 * framing (centered reflect padding, periodic Hann window, NCHW [1, 4, dimF, dimT]).
 *
 * Packs stereo (L, R) into a single complex FFT/iFFT per time frame for 2x throughput.
 */
export class MdxStftProcessor {
  /**
   * @param {{
   *   nFft?: number,
   *   hopLength?: number,
   *   dimF?: number,
   *   dimT?: number,
   *   compensate?: number,
   *   primaryStem?: 'Instrumental' | 'Vocals'
   * }} [options={}]
   */
  constructor({
    nFft = 6144,
    hopLength = 1024,
    dimF = 2048,
    dimT = 256,
    compensate = 1.035,
    primaryStem = 'Instrumental',
  } = {}) {
    if (!Number.isInteger(hopLength) || hopLength < 1) {
      throw new RangeError(`hopLength must be a positive integer, got ${hopLength}`);
    }
    if (!Number.isInteger(dimT) || dimT < 2) {
      throw new RangeError(`dimT must be an integer >= 2, got ${dimT}`);
    }
    const maxBins = Math.floor(nFft / 2) + 1;
    if (!Number.isInteger(dimF) || dimF < 1 || dimF > maxBins) {
      throw new RangeError(`dimF must be an integer in [1, ${maxBins}], got ${dimF}`);
    }
    if (!Number.isFinite(compensate) || compensate <= 0) {
      throw new RangeError(`compensate must be a positive finite number, got ${compensate}`);
    }

    this.nFft = nFft;
    this.hopLength = hopLength;
    this.dimF = dimF;
    this.dimT = dimT;
    this.compensate = compensate;
    this.primaryStem = primaryStem;

    this.halfFft = nFft >> 1;
    this.pad = this.halfFft;
    this.windowSamples = (dimT - 1) * hopLength;
    this.paddedLength = this.windowSamples + nFft;
    this.tensorLength = 4 * dimF * dimT;

    this.fft = new MixedRadixFFT(nFft);

    // Periodic Hann window matching torch.hann_window(n_fft, periodic=True)
    this.window = new Float64Array(nFft);
    const twoPiOverN = (2 * Math.PI) / nFft;
    for (let n = 0; n < nFft; n++) {
      this.window[n] = 0.5 * (1 - Math.cos(twoPiOverN * n));
    }

    // Precompute COLA inverse window-squared envelope across all dimT frames
    const winSqSum = new Float64Array(this.paddedLength);
    for (let t = 0; t < dimT; t++) {
      const base = t * hopLength;
      for (let n = 0; n < nFft; n++) {
        const w = this.window[n];
        winSqSum[base + n] += w * w;
      }
    }
    this.invWinSqSum = new Float64Array(this.paddedLength);
    for (let i = 0; i < this.paddedLength; i++) {
      this.invWinSqSum[i] = winSqSum[i] > 1e-8 ? 1 / winSqSum[i] : 0;
    }

    // Preallocated scratch buffers (reused across calls)
    this._fftRe = new Float64Array(nFft);
    this._fftIm = new Float64Array(nFft);
    this._padL = new Float32Array(this.paddedLength);
    this._padR = new Float32Array(this.paddedLength);
    this._olaL = new Float64Array(this.paddedLength);
    this._olaR = new Float64Array(this.paddedLength);
  }

  /**
   * Compute centered, reflect-padded stereo STFT in NCHW layout [1, 4, dimF, dimT]:
   *   ch 0: L_re, ch 1: L_im, ch 2: R_re, ch 3: R_im.
   *
   * @param {Float32Array | Float64Array | number[]} leftSamples
   * @param {Float32Array | Float64Array | number[]} rightSamples
   * @param {Float32Array} [outTensor] Optional preallocated Float32Array(4 * dimF * dimT).
   * @returns {Float32Array}
   */
  stftToTensor(leftSamples, rightSamples, outTensor = null) {
    const nFft = this.nFft;
    const hop = this.hopLength;
    const dimF = this.dimF;
    const dimT = this.dimT;
    const pad = this.pad;
    const windowSamples = this.windowSamples;
    const paddedLength = this.paddedLength;
    const win = this.window;
    const padL = this._padL;
    const padR = this._padR;
    const fftRe = this._fftRe;
    const fftIm = this._fftIm;

    const srcLen = Math.min(leftSamples.length, rightSamples.length);

    // Fill centered buffer: [0..pad-1] left reflect, [pad..pad+windowSamples-1] body,
    // [pad+windowSamples..paddedLength-1] right reflect.
    // If input is shorter than windowSamples, zero-pad the body to windowSamples first
    // so reflect padding stays consistent with tensorToStereo(..., srcLen).
    const bodyLen = Math.max(srcLen, windowSamples);
    const copyLen = Math.min(srcLen, windowSamples);

    for (let i = 0; i < copyLen; i++) {
      padL[pad + i] = leftSamples[i];
      padR[pad + i] = rightSamples[i];
    }
    if (copyLen < windowSamples) {
      padL.fill(0, pad + copyLen, pad + windowSamples);
      padR.fill(0, pad + copyLen, pad + windowSamples);
    }

    // Left reflect padding
    for (let i = 0; i < pad; i++) {
      const idx = reflectIndex(i - pad, bodyLen);
      padL[i] = idx < srcLen ? leftSamples[idx] : 0;
      padR[i] = idx < srcLen ? rightSamples[idx] : 0;
    }

    // Right reflect padding (or real samples if srcLen > windowSamples)
    const rightStart = pad + windowSamples;
    for (let i = rightStart; i < paddedLength; i++) {
      const unpaddedIdx = i - pad;
      if (unpaddedIdx < srcLen) {
        padL[i] = leftSamples[unpaddedIdx];
        padR[i] = rightSamples[unpaddedIdx];
      } else {
        const idx = reflectIndex(unpaddedIdx, bodyLen);
        padL[i] = idx < srcLen ? leftSamples[idx] : 0;
        padR[i] = idx < srcLen ? rightSamples[idx] : 0;
      }
    }

    const tensor =
      outTensor && outTensor.length >= this.tensorLength
        ? outTensor
        : new Float32Array(this.tensorLength);

    const planeSize = dimF * dimT;
    const ch0 = 0;
    const ch1 = planeSize;
    const ch2 = planeSize * 2;
    const ch3 = planeSize * 3;

    for (let t = 0; t < dimT; t++) {
      const base = t * hop;
      // Pack two real signals L + i*R into a single complex FFT
      for (let n = 0; n < nFft; n++) {
        const w = win[n];
        fftRe[n] = padL[base + n] * w;
        fftIm[n] = padR[base + n] * w;
      }

      this.fft.forward(fftRe, fftIm);

      // Bin 0 (DC)
      tensor[ch0 + t] = fftRe[0];
      tensor[ch1 + t] = 0;
      tensor[ch2 + t] = fftIm[0];
      tensor[ch3 + t] = 0;

      // Bins 1 .. dimF - 1
      for (let f = 1; f < dimF; f++) {
        const mirror = nFft - f;
        const zr = fftRe[f];
        const zi = fftIm[f];
        const zmr = fftRe[mirror];
        const zmi = fftIm[mirror];

        const offset = f * dimT + t;
        tensor[ch0 + offset] = 0.5 * (zr + zmr);
        tensor[ch1 + offset] = 0.5 * (zi - zmi);
        tensor[ch2 + offset] = 0.5 * (zi + zmi);
        tensor[ch3 + offset] = 0.5 * (zmr - zr);
      }
    }

    return tensor;
  }

  /**
   * Reconstruct stereo PCM from NCHW tensor [1, 4, dimF, dimT] via iSTFT:
   * zero-fills bins [dimF .. nFft/2], enforces Hermitian symmetry, applies COLA
   * Hann overlap-add normalized by window-squared sum, and scales by compensate.
   *
   * @param {Float32Array | Float64Array | number[]} outputTensor
   * @param {number} [targetLength=this.windowSamples]
   * @returns {{ left: Float32Array, right: Float32Array }}
   */
  tensorToStereo(outputTensor, targetLength = this.windowSamples) {
    const nFft = this.nFft;
    const halfFft = this.halfFft;
    const hop = this.hopLength;
    const dimF = this.dimF;
    const dimT = this.dimT;
    const pad = this.pad;
    const win = this.window;
    const invWinSqSum = this.invWinSqSum;
    const fftRe = this._fftRe;
    const fftIm = this._fftIm;
    const olaL = this._olaL;
    const olaR = this._olaR;

    olaL.fill(0);
    olaR.fill(0);

    const planeSize = dimF * dimT;
    const ch0 = 0;
    const ch1 = planeSize;
    const ch2 = planeSize * 2;
    const ch3 = planeSize * 3;
    const maxNonNyquistBin = Math.min(dimF, halfFft);
    const hasNyquist = dimF > halfFft;

    for (let t = 0; t < dimT; t++) {
      fftRe.fill(0);
      fftIm.fill(0);

      // DC bin (purely real for real stereo signals)
      fftRe[0] = outputTensor[ch0 + t];
      fftIm[0] = outputTensor[ch2 + t];

      // Construct Z[k] = L[k] + i*R[k] and Z[N-k] = L*[k] + i*R*[k]
      for (let f = 1; f < maxNonNyquistBin; f++) {
        const offset = f * dimT + t;
        const lRe = outputTensor[ch0 + offset];
        const lIm = outputTensor[ch1 + offset];
        const rRe = outputTensor[ch2 + offset];
        const rIm = outputTensor[ch3 + offset];

        fftRe[f] = lRe - rIm;
        fftIm[f] = lIm + rRe;

        const mirror = nFft - f;
        fftRe[mirror] = lRe + rIm;
        fftIm[mirror] = rRe - lIm;
      }

      if (hasNyquist) {
        const offset = halfFft * dimT + t;
        fftRe[halfFft] = outputTensor[ch0 + offset];
        fftIm[halfFft] = outputTensor[ch2 + offset];
      }

      this.fft.inverse(fftRe, fftIm);

      const base = t * hop;
      for (let n = 0; n < nFft; n++) {
        const w = win[n];
        olaL[base + n] += fftRe[n] * w;
        olaR[base + n] += fftIm[n] * w;
      }
    }

    const outLen = Math.max(0, Math.floor(targetLength));
    const left = new Float32Array(outLen);
    const right = new Float32Array(outLen);
    const validLen = Math.min(outLen, this.paddedLength - pad);
    const comp = this.compensate;

    for (let i = 0; i < validLen; i++) {
      const idx = pad + i;
      const scale = invWinSqSum[idx] * comp;
      left[i] = olaL[idx] * scale;
      right[i] = olaR[idx] * scale;
    }

    return { left, right };
  }
}

/**
 * Causal sliding-window stereo streamer for real-time MDX-Net inference.
 *
 * Maintains a rolling stereo input buffer of `windowSamples = (dimT - 1) * hopLength`,
 * triggers inference every `strideSamples` of newly pushed audio, discards
 * `trimRightSamples` of right-edge lookahead context, crossfades consecutive
 * strides with a raised-cosine window (`fadeSamples`), and computes both
 * `Instrumental` and `Vocals` stems with exact sample alignment.
 */
export class CausalMdxStreamer {
  /**
   * @param {{
   *   nFft?: number,
   *   hopLength?: number,
   *   dimF?: number,
   *   dimT?: number,
   *   compensate?: number,
   *   primaryStem?: 'Instrumental' | 'Vocals',
   *   strideSamples?: number,
   *   trimRightSamples?: number,
   *   fadeSamples?: number
   * }} [options={}]
   */
  constructor(options = {}) {
    const hopLength = options.hopLength ?? 1024;
    this.stft = new MdxStftProcessor({
      nFft: options.nFft ?? 6144,
      hopLength,
      dimF: options.dimF ?? 2048,
      dimT: options.dimT ?? 256,
      compensate: options.compensate ?? 1.035,
      primaryStem: options.primaryStem ?? 'Instrumental',
    });

    this.primaryStem = this.stft.primaryStem;
    this.isPrimaryVocals =
      typeof this.primaryStem === 'string' &&
      this.primaryStem.toLowerCase() === 'vocals';

    this.windowSamples = this.stft.windowSamples;
    this.strideSamples = options.strideSamples ?? 64 * hopLength;
    this.trimRightSamples = options.trimRightSamples ?? 16 * hopLength;
    this.fadeSamples = options.fadeSamples ?? 8 * hopLength;

    if (!Number.isInteger(this.strideSamples) || this.strideSamples < 1) {
      throw new RangeError(`strideSamples must be a positive integer, got ${this.strideSamples}`);
    }
    if (!Number.isInteger(this.trimRightSamples) || this.trimRightSamples < 0) {
      throw new RangeError(
        `trimRightSamples must be a non-negative integer, got ${this.trimRightSamples}`
      );
    }
    if (!Number.isInteger(this.fadeSamples) || this.fadeSamples < 0) {
      throw new RangeError(`fadeSamples must be a non-negative integer, got ${this.fadeSamples}`);
    }

    // Ensure the saved crossfade tail [sliceEnd, sliceEnd + fadeSamples) fits inside windowSamples
    this.effectiveTrimRight = Math.max(this.trimRightSamples, this.fadeSamples);
    if (this.strideSamples + this.effectiveTrimRight > this.windowSamples) {
      throw new RangeError(
        `strideSamples (${this.strideSamples}) + max(trimRightSamples, fadeSamples) (${this.effectiveTrimRight}) exceeds windowSamples (${this.windowSamples})`
      );
    }
    if (this.fadeSamples > this.strideSamples) {
      throw new RangeError(
        `fadeSamples (${this.fadeSamples}) cannot exceed strideSamples (${this.strideSamples})`
      );
    }

    this.sliceEnd = this.windowSamples - this.effectiveTrimRight;
    this.sliceStart = this.sliceEnd - this.strideSamples;
    this.latencySamples = this.strideSamples + this.effectiveTrimRight;

    // Precompute raised-cosine crossfade weights (0 -> 1 over fadeSamples)
    this._fadeIn = new Float32Array(this.fadeSamples);
    this._fadeOut = new Float32Array(this.fadeSamples);
    for (let i = 0; i < this.fadeSamples; i++) {
      const alpha = 0.5 * (1 - Math.cos((Math.PI * (i + 0.5)) / this.fadeSamples));
      this._fadeIn[i] = alpha;
      this._fadeOut[i] = 1 - alpha;
    }

    // Rolling stereo window ring buffer
    this._ringL = new Float32Array(this.windowSamples);
    this._ringR = new Float32Array(this.windowSamples);
    this._ringWritePos = 0;

    // Incoming staging FIFO (supports arbitrary pushInput chunk sizes with zero slip)
    this._pendingL = [];
    this._pendingR = [];
    this._pendingHeadOffset = 0;
    this._pendingCount = 0;

    // Crossfade tail from previous inference
    this._prevTailL = new Float32Array(this.fadeSamples);
    this._prevTailR = new Float32Array(this.fadeSamples);
    this._hasPrevTail = false;

    // FIFO of in-flight aligned dry slices for safe async commitInferenceResult
    this._inFlightMix = [];

    this._totalInputSamples = 0;
    this._chunkCount = 0;
  }

  /**
   * Number of newly pushed samples waiting for the next inference stride.
   * @returns {number}
   */
  get pendingSamples() {
    return this._pendingCount;
  }

  /**
   * True when at least one full stride is queued and ready for prepareInferenceChunk().
   * @returns {boolean}
   */
  hasReadyChunk() {
    return this._pendingCount >= this.strideSamples;
  }

  /**
   * Append stereo PCM samples to the causal input stream.
   *
   * @param {Float32Array | Float64Array | number[]} inL
   * @param {Float32Array | Float64Array | number[]} inR
   * @returns {boolean} True when at least `strideSamples` new samples have accumulated.
   */
  pushInput(inL, inR) {
    const len = Math.min(inL.length, inR.length);
    if (len > 0) {
      this._pendingL.push(new Float32Array(inL.subarray ? inL.subarray(0, len) : inL.slice(0, len)));
      this._pendingR.push(new Float32Array(inR.subarray ? inR.subarray(0, len) : inR.slice(0, len)));
      this._pendingCount += len;
      this._totalInputSamples += len;
    }
    return this._pendingCount >= this.strideSamples;
  }

  /**
   * Consume exactly one stride (zero-padding if called before a full stride is queued),
   * update the rolling window, and build the ONNX input tensor plus aligned mix slice.
   *
   * @returns {{
   *   mixL: Float32Array,
   *   mixR: Float32Array,
   *   tensorData: Float32Array,
   *   dims: [number, number, number, number],
   *   alignedMixSliceL: Float32Array,
   *   alignedMixSliceR: Float32Array
   * }}
   */
  prepareInferenceChunk() {
    const stride = this.strideSamples;
    const winLen = this.windowSamples;
    const ringL = this._ringL;
    const ringR = this._ringR;

    // Drain exactly `stride` samples from the staging FIFO into the rolling ring buffer
    let remaining = stride;
    while (remaining > 0 && this._pendingL.length > 0) {
      const headL = this._pendingL[0];
      const headR = this._pendingR[0];
      const avail = headL.length - this._pendingHeadOffset;
      const take = Math.min(remaining, avail);

      let srcPos = this._pendingHeadOffset;
      let toCopy = take;
      while (toCopy > 0) {
        const spaceToEnd = winLen - this._ringWritePos;
        const n = Math.min(toCopy, spaceToEnd);
        ringL.set(headL.subarray(srcPos, srcPos + n), this._ringWritePos);
        ringR.set(headR.subarray(srcPos, srcPos + n), this._ringWritePos);
        this._ringWritePos += n;
        if (this._ringWritePos === winLen) {
          this._ringWritePos = 0;
        }
        srcPos += n;
        toCopy -= n;
      }

      this._pendingHeadOffset += take;
      this._pendingCount -= take;
      remaining -= take;

      if (this._pendingHeadOffset >= headL.length) {
        this._pendingL.shift();
        this._pendingR.shift();
        this._pendingHeadOffset = 0;
      }
    }

    // Zero-pad if called early (e.g., end-of-stream flush)
    while (remaining > 0) {
      const spaceToEnd = winLen - this._ringWritePos;
      const n = Math.min(remaining, spaceToEnd);
      ringL.fill(0, this._ringWritePos, this._ringWritePos + n);
      ringR.fill(0, this._ringWritePos, this._ringWritePos + n);
      this._ringWritePos += n;
      if (this._ringWritePos === winLen) {
        this._ringWritePos = 0;
      }
      remaining -= n;
    }

    // Linearize the rolling stereo window oldest -> newest
    const mixL = new Float32Array(winLen);
    const mixR = new Float32Array(winLen);
    const tailLen = winLen - this._ringWritePos;
    mixL.set(ringL.subarray(this._ringWritePos, winLen), 0);
    mixR.set(ringR.subarray(this._ringWritePos, winLen), 0);
    if (this._ringWritePos > 0) {
      mixL.set(ringL.subarray(0, this._ringWritePos), tailLen);
      mixR.set(ringR.subarray(0, this._ringWritePos), tailLen);
    }

    const tensorData = this.stft.stftToTensor(mixL, mixR);
    const alignedMixSliceL = mixL.slice(this.sliceStart, this.sliceEnd);
    const alignedMixSliceR = mixR.slice(this.sliceStart, this.sliceEnd);

    this._inFlightMix.push({ alignedMixSliceL, alignedMixSliceR });

    return {
      mixL,
      mixR,
      tensorData,
      dims: [1, 4, this.stft.dimF, this.stft.dimT],
      alignedMixSliceL,
      alignedMixSliceR,
    };
  }

  /**
   * Convert ONNX output tensor back to stereo PCM, apply right-edge trim and
   * raised-cosine crossfade with the previous tail, and return both separated stems.
   *
   * @param {Float32Array | Float64Array | number[]} outputTensor
   * @param {{ alignedMixSliceL: Float32Array, alignedMixSliceR: Float32Array }} [explicitAlignedMix]
   * @returns {{ instL: Float32Array, instR: Float32Array, vocL: Float32Array, vocR: Float32Array }}
   */
  commitInferenceResult(outputTensor, explicitAlignedMix = null) {
    const aligned = explicitAlignedMix ?? this._inFlightMix.shift();
    if (!aligned) {
      throw new Error('commitInferenceResult called without a matching prepareInferenceChunk call');
    }

    const { left: reconL, right: reconR } = this.stft.tensorToStereo(
      outputTensor,
      this.windowSamples
    );

    const stride = this.strideSamples;
    const sliceStart = this.sliceStart;
    const sliceEnd = this.sliceEnd;
    const fadeLen = this.fadeSamples;

    const primaryL = new Float32Array(stride);
    const primaryR = new Float32Array(stride);

    if (this._hasPrevTail && fadeLen > 0) {
      const fadeIn = this._fadeIn;
      const fadeOut = this._fadeOut;
      const prevL = this._prevTailL;
      const prevR = this._prevTailR;
      for (let i = 0; i < fadeLen; i++) {
        primaryL[i] = prevL[i] * fadeOut[i] + reconL[sliceStart + i] * fadeIn[i];
        primaryR[i] = prevR[i] * fadeOut[i] + reconR[sliceStart + i] * fadeIn[i];
      }
      primaryL.set(reconL.subarray(sliceStart + fadeLen, sliceEnd), fadeLen);
      primaryR.set(reconR.subarray(sliceStart + fadeLen, sliceEnd), fadeLen);
    } else {
      primaryL.set(reconL.subarray(sliceStart, sliceEnd), 0);
      primaryR.set(reconR.subarray(sliceStart, sliceEnd), 0);
    }

    // Save tail immediately following sliceEnd for next stride's raised-cosine crossfade
    if (fadeLen > 0) {
      this._prevTailL.set(reconL.subarray(sliceEnd, sliceEnd + fadeLen), 0);
      this._prevTailR.set(reconR.subarray(sliceEnd, sliceEnd + fadeLen), 0);
      this._hasPrevTail = true;
    }

    const mixL = aligned.alignedMixSliceL;
    const mixR = aligned.alignedMixSliceR;
    const complementL = new Float32Array(stride);
    const complementR = new Float32Array(stride);

    for (let i = 0; i < stride; i++) {
      complementL[i] = mixL[i] - primaryL[i];
      complementR[i] = mixR[i] - primaryR[i];
    }

    this._chunkCount++;

    if (this.isPrimaryVocals) {
      return {
        instL: complementL,
        instR: complementR,
        vocL: primaryL,
        vocR: primaryR,
      };
    }

    return {
      instL: primaryL,
      instR: primaryR,
      vocL: complementL,
      vocR: complementR,
    };
  }

  /**
   * Clear all rolling buffers, queued input, crossfade tails, and in-flight state.
   */
  reset() {
    this._ringL.fill(0);
    this._ringR.fill(0);
    this._ringWritePos = 0;
    this._pendingL.length = 0;
    this._pendingR.length = 0;
    this._pendingHeadOffset = 0;
    this._pendingCount = 0;
    this._prevTailL.fill(0);
    this._prevTailR.fill(0);
    this._hasPrevTail = false;
    this._inFlightMix.length = 0;
    this._totalInputSamples = 0;
    this._chunkCount = 0;
  }
}

/**
 * Sliding-window Real-Time Factor (RTF = inferMs / strideDurationMs) guard.
 *
 * Flags fallback only after `consecutiveLimit` (default 3) consecutive overloaded
 * inference runs exceed the backend threshold (0.90 for non-WebGPU / WASM,
 * 1.05 for WebGPU), ignoring isolated transient spikes.
 */
export class RtfMonitor {
  /**
   * @param {{
   *   backend?: string,
   *   windowSize?: number,
   *   consecutiveLimit?: number,
   *   threshold?: number,
   *   wasmThreshold?: number,
   *   webgpuThreshold?: number
   * }} [options={}]
   */
  constructor({
    backend = 'wasm',
    windowSize = 8,
    consecutiveLimit = 3,
    threshold = undefined,
    wasmThreshold = 0.9,
    webgpuThreshold = 1.05,
  } = {}) {
    this.backend = backend;
    this.windowSize = Math.max(1, Math.floor(windowSize));
    this.consecutiveLimit = Math.max(1, Math.floor(consecutiveLimit));
    this.wasmThreshold = wasmThreshold;
    this.webgpuThreshold = webgpuThreshold;
    this._explicitThreshold = typeof threshold === 'number' && Number.isFinite(threshold)
      ? threshold
      : null;

    this._window = [];
    this._consecutiveOverloads = 0;
    this._totalRuns = 0;
    this._lastRtf = 0;
    this._maxRtf = 0;
    this._lastInferMs = 0;
    this._lastStrideDurationMs = 0;
  }

  /**
   * Active overload threshold based on backend (unless overridden in constructor).
   * @returns {number}
   */
  get threshold() {
    if (this._explicitThreshold !== null) {
      return this._explicitThreshold;
    }
    return this.backend === 'webgpu' ? this.webgpuThreshold : this.wasmThreshold;
  }

  /**
   * Update the active execution backend ('webgpu' | 'wasm' | etc.).
   * @param {string} backend
   */
  setBackend(backend) {
    if (typeof backend === 'string' && backend.length > 0) {
      this.backend = backend;
    }
  }

  /**
   * Record one completed inference run.
   *
   * @param {number} inferMs Wall-clock inference time in milliseconds.
   * @param {number} strideDurationMs Audio duration of one stride in milliseconds.
   * @returns {number} Computed RTF for this run.
   */
  record(inferMs, strideDurationMs) {
    const safeInferMs = Number.isFinite(inferMs) && inferMs >= 0 ? inferMs : 0;
    const safeStrideMs =
      Number.isFinite(strideDurationMs) && strideDurationMs > 0 ? strideDurationMs : 0;
    const rtf = safeStrideMs > 0 ? safeInferMs / safeStrideMs : Infinity;

    this._lastInferMs = safeInferMs;
    this._lastStrideDurationMs = safeStrideMs;
    this._lastRtf = rtf;
    if (Number.isFinite(rtf) && rtf > this._maxRtf) {
      this._maxRtf = rtf;
    }
    this._totalRuns++;

    this._window.push(rtf);
    if (this._window.length > this.windowSize) {
      this._window.shift();
    }

    if (rtf > this.threshold) {
      this._consecutiveOverloads++;
    } else {
      this._consecutiveOverloads = 0;
    }

    return rtf;
  }

  /**
   * Returns true when `consecutiveLimit` (default 3) consecutive runs exceeded threshold.
   * @returns {boolean}
   */
  shouldFallback() {
    return this._consecutiveOverloads >= this.consecutiveLimit;
  }

  /**
   * Snapshot of current RTF metrics.
   */
  getStats() {
    let sum = 0;
    let finiteCount = 0;
    for (let i = 0; i < this._window.length; i++) {
      if (Number.isFinite(this._window[i])) {
        sum += this._window[i];
        finiteCount++;
      }
    }
    const avgRtf = finiteCount > 0 ? sum / finiteCount : 0;

    return {
      backend: this.backend,
      threshold: this.threshold,
      lastRtf: this._lastRtf,
      avgRtf,
      maxRtf: this._maxRtf,
      lastInferMs: this._lastInferMs,
      lastStrideDurationMs: this._lastStrideDurationMs,
      consecutiveOverloads: this._consecutiveOverloads,
      consecutiveLimit: this.consecutiveLimit,
      sampleCount: this._window.length,
      totalRuns: this._totalRuns,
      shouldFallback: this.shouldFallback(),
    };
  }

  /**
   * Clear recorded RTF history and overload counters.
   */
  reset() {
    this._window.length = 0;
    this._consecutiveOverloads = 0;
    this._totalRuns = 0;
    this._lastRtf = 0;
    this._maxRtf = 0;
    this._lastInferMs = 0;
    this._lastStrideDurationMs = 0;
  }
}
