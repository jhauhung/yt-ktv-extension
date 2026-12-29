/**
 * Zero-allocation iterative radix-2 Cooley-Tukey FFT.
 * Precomputes bit-reversal indices and double-precision twiddle tables.
 */
export class FFT {
  /**
   * @param {number} [size=2048] Power-of-2 transform size (>= 2).
   */
  constructor(size = 2048) {
    if (!Number.isInteger(size) || size < 2 || (size & (size - 1)) !== 0) {
      throw new RangeError(`FFT size must be a power of 2 >= 2, got ${size}`);
    }

    this.size = size;
    this.halfSize = size >> 1;
    this.invSize = 1 / size;

    const bits = Math.round(Math.log2(size));
    this.bitRev = new Uint32Array(size);
    for (let i = 0; i < size; i++) {
      let x = i;
      let rev = 0;
      for (let b = 0; b < bits; b++) {
        rev = (rev << 1) | (x & 1);
        x >>>= 1;
      }
      this.bitRev[i] = rev;
    }

    this.cosTable = new Float64Array(this.halfSize);
    this.sinTable = new Float64Array(this.halfSize);
    const twoPiOverN = (2 * Math.PI) / size;
    for (let k = 0; k < this.halfSize; k++) {
      const angle = twoPiOverN * k;
      this.cosTable[k] = Math.cos(angle);
      this.sinTable[k] = Math.sin(angle);
    }
  }

  /**
   * In-place forward DFT: X[k] = sum_{n=0}^{N-1} x[n] * exp(-i * 2pi * k * n / N).
   * Performs zero heap allocations.
   *
   * @param {Float32Array | Float64Array | number[]} re Real part (length >= size).
   * @param {Float32Array | Float64Array | number[]} im Imaginary part (length >= size).
   */
  forward(re, im) {
    this._transform(re, im, -1);
  }

  /**
   * In-place inverse DFT scaled by 1 / size:
   * x[n] = (1 / N) * sum_{k=0}^{N-1} X[k] * exp(+i * 2pi * k * n / N).
   * Performs zero heap allocations.
   *
   * @param {Float32Array | Float64Array | number[]} re Real part (length >= size).
   * @param {Float32Array | Float64Array | number[]} im Imaginary part (length >= size).
   */
  inverse(re, im) {
    this._transform(re, im, 1);
    const n = this.size;
    const inv = this.invSize;
    for (let i = 0; i < n; i++) {
      re[i] *= inv;
      im[i] *= inv;
    }
  }

  /**
   * @param {Float32Array | Float64Array | number[]} re
   * @param {Float32Array | Float64Array | number[]} im
   * @param {number} sign -1 for forward, +1 for inverse.
   */
  _transform(re, im, sign) {
    const n = this.size;
    const halfN = this.halfSize;
    const bitRev = this.bitRev;
    const cosTable = this.cosTable;
    const sinTable = this.sinTable;

    for (let i = 0; i < n; i++) {
      const j = bitRev[i];
      if (j > i) {
        const tr = re[i];
        re[i] = re[j];
        re[j] = tr;
        const ti = im[i];
        im[i] = im[j];
        im[j] = ti;
      }
    }

    for (let half = 1; half < n; half <<= 1) {
      const step = half << 1;
      const tableStep = halfN / half;
      for (let j = 0, tw = 0; j < half; j++, tw += tableStep) {
        const wr = cosTable[tw];
        const wi = sign * sinTable[tw];
        for (let i = j; i < n; i += step) {
          const m = i + half;
          const tr = wr * re[m] - wi * im[m];
          const ti = wr * im[m] + wi * re[m];
          re[m] = re[i] - tr;
          im[m] = im[i] - ti;
          re[i] += tr;
          im[i] += ti;
        }
      }
    }
  }
}
