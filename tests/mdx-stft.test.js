import { describe, it, expect } from 'vitest';
import {
  MixedRadixFFT,
  MdxStftProcessor,
  CausalMdxStreamer,
} from '../extension/offscreen/ai/mdx-stft.js';

function computeRms(samples, start = 0, end = samples.length) {
  let sumSq = 0;
  const count = Math.max(1, end - start);
  for (let i = start; i < end; i++) {
    sumSq += samples[i] * samples[i];
  }
  return Math.sqrt(sumSq / count);
}

function dbDiff(a, b) {
  return Math.abs(20 * Math.log10(Math.max(a, 1e-12) / Math.max(b, 1e-12)));
}

describe('MixedRadixFFT', () => {
  it.each([4096, 6144, 7680, 8192])(
    'completes forward/inverse roundtrip within 1e-5 max error for n_fft = %i',
    (size) => {
      const fft = new MixedRadixFFT(size);
      const origRe = new Float32Array(size);
      const origIm = new Float32Array(size);
      const re = new Float32Array(size);
      const im = new Float32Array(size);

      for (let i = 0; i < size; i++) {
        const t = i / size;
        const vr =
          0.45 * Math.sin(2 * Math.PI * 5 * t) +
          0.3 * Math.cos(2 * Math.PI * 37 * t) -
          0.2 * Math.sin(2 * Math.PI * 211 * t) +
          0.12 * Math.cos(2 * Math.PI * 997 * t);
        const vi =
          0.25 * Math.cos(2 * Math.PI * 11 * t) -
          0.18 * Math.sin(2 * Math.PI * 149 * t);
        origRe[i] = vr;
        origIm[i] = vi;
        re[i] = vr;
        im[i] = vi;
      }

      fft.forward(re, im);
      fft.inverse(re, im);

      let maxErr = 0;
      for (let i = 0; i < size; i++) {
        const errRe = Math.abs(re[i] - origRe[i]);
        const errIm = Math.abs(im[i] - origIm[i]);
        if (errRe > maxErr) maxErr = errRe;
        if (errIm > maxErr) maxErr = errIm;
      }

      expect(maxErr).toBeLessThan(1e-5);
    }
  );

  it('matches exact naive DFT on a mixed radix-2/3/5 size (N = 120)', () => {
    const n = 120; // 2^3 * 3 * 5
    const fft = new MixedRadixFFT(n);
    const inRe = new Float64Array(n);
    const inIm = new Float64Array(n);
    const re = new Float64Array(n);
    const im = new Float64Array(n);

    for (let i = 0; i < n; i++) {
      inRe[i] = Math.sin(0.37 * i) + 0.5 * Math.cos(1.13 * i);
      inIm[i] = 0.4 * Math.cos(0.71 * i) - 0.25 * Math.sin(2.03 * i);
      re[i] = inRe[i];
      im[i] = inIm[i];
    }

    fft.forward(re, im);

    let maxErr = 0;
    for (let k = 0; k < n; k++) {
      let refRe = 0;
      let refIm = 0;
      const baseAngle = (-2 * Math.PI * k) / n;
      for (let j = 0; j < n; j++) {
        const angle = baseAngle * j;
        const c = Math.cos(angle);
        const s = Math.sin(angle);
        refRe += inRe[j] * c - inIm[j] * s;
        refIm += inRe[j] * s + inIm[j] * c;
      }
      maxErr = Math.max(maxErr, Math.abs(re[k] - refRe), Math.abs(im[k] - refIm));
    }

    expect(maxErr).toBeLessThan(1e-10);
  });

  it('conserves energy (Parseval theorem) for n_fft = 6144 and 7680', () => {
    for (const size of [6144, 7680]) {
      const fft = new MixedRadixFFT(size);
      const re = new Float64Array(size);
      const im = new Float64Array(size);

      let timeEnergy = 0;
      for (let i = 0; i < size; i++) {
        re[i] =
          0.5 * Math.sin((2 * Math.PI * 19 * i) / size) +
          0.35 * Math.cos((2 * Math.PI * 173 * i) / size);
        im[i] = 0.2 * Math.sin((2 * Math.PI * 41 * i) / size);
        timeEnergy += re[i] * re[i] + im[i] * im[i];
      }

      fft.forward(re, im);

      let freqEnergy = 0;
      for (let k = 0; k < size; k++) {
        freqEnergy += re[k] * re[k] + im[k] * im[k];
      }
      freqEnergy /= size;

      expect(Math.abs(freqEnergy - timeEnergy) / timeEnergy).toBeLessThan(1e-11);
    }
  });

  it('rejects non-5-smooth or invalid sizes', () => {
    expect(() => new MixedRadixFFT(1)).toThrow(RangeError);
    expect(() => new MixedRadixFFT(0)).toThrow(RangeError);
    expect(() => new MixedRadixFFT(7)).toThrow(RangeError);
    expect(() => new MixedRadixFFT(6146)).toThrow(RangeError);
  });
});

describe('MdxStftProcessor', () => {
  it('reconstructs multi-tone passband stereo audio within < 0.05 dB RMS diff for n_fft = 6144', () => {
    const sampleRate = 48000;
    const stft = new MdxStftProcessor({
      nFft: 6144,
      hopLength: 1024,
      dimF: 2048,
      dimT: 256,
      compensate: 1.0,
    });

    const len = stft.windowSamples; // 255 * 1024 = 261120
    const left = new Float32Array(len);
    const right = new Float32Array(len);

    // Multi-tone passband frequencies well below dimF cutoff (2048 * 48000 / 6144 = 16000 Hz)
    for (let i = 0; i < len; i++) {
      const t = i / sampleRate;
      left[i] =
        0.35 * Math.sin(2 * Math.PI * 220 * t) +
        0.25 * Math.sin(2 * Math.PI * 880 * t + 0.4) +
        0.15 * Math.cos(2 * Math.PI * 3520 * t) +
        0.1 * Math.sin(2 * Math.PI * 9600 * t);
      right[i] =
        0.3 * Math.cos(2 * Math.PI * 330 * t) +
        0.25 * Math.sin(2 * Math.PI * 1320 * t - 0.7) +
        0.18 * Math.sin(2 * Math.PI * 5200 * t) +
        0.08 * Math.cos(2 * Math.PI * 11000 * t);
    }

    const tensor = stft.stftToTensor(left, right);
    expect(tensor).toBeInstanceOf(Float32Array);
    expect(tensor.length).toBe(4 * 2048 * 256);

    const { left: outL, right: outR } = stft.tensorToStereo(tensor, len);
    expect(outL.length).toBe(len);
    expect(outR.length).toBe(len);

    const rmsDiffL = dbDiff(computeRms(outL), computeRms(left));
    const rmsDiffR = dbDiff(computeRms(outR), computeRms(right));
    expect(rmsDiffL).toBeLessThan(0.05);
    expect(rmsDiffR).toBeLessThan(0.05);

    // Check interior reconstruction precision sample-by-sample
    const margin = stft.nFft;
    let maxErr = 0;
    for (let i = margin; i < len - margin; i++) {
      maxErr = Math.max(maxErr, Math.abs(outL[i] - left[i]), Math.abs(outR[i] - right[i]));
    }
    expect(maxErr).toBeLessThan(1e-3);
  });

  it('supports power-of-2 n_fft = 8192 and applies default compensate = 1.035 accurately', () => {
    const sampleRate = 48000;
    const stft = new MdxStftProcessor({
      nFft: 8192,
      hopLength: 1024,
      dimF: 2048,
      dimT: 64,
      compensate: 1.035,
    });

    const len = stft.windowSamples;
    const left = new Float32Array(len);
    const right = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const t = i / sampleRate;
      left[i] = 0.4 * Math.sin(2 * Math.PI * 440 * t);
      right[i] = 0.4 * Math.cos(2 * Math.PI * 660 * t);
    }

    const tensor = stft.stftToTensor(left, right);
    const { left: outL, right: outR } = stft.tensorToStereo(tensor, len);

    const margin = stft.nFft;
    const expectedGain = 1.035;
    const gainL = computeRms(outL, margin, len - margin) / computeRms(left, margin, len - margin);
    const gainR = computeRms(outR, margin, len - margin) / computeRms(right, margin, len - margin);

    expect(Math.abs(gainL - expectedGain)).toBeLessThan(0.002);
    expect(Math.abs(gainR - expectedGain)).toBeLessThan(0.002);
  });

  it('zero-fills frequency bins above dimF during iSTFT', () => {
    const sampleRate = 48000;
    const stft = new MdxStftProcessor({
      nFft: 6144,
      hopLength: 1024,
      dimF: 2048, // cutoff = 16000 Hz
      dimT: 32,
      compensate: 1.0,
    });

    const len = stft.windowSamples;
    const left = new Float32Array(len);
    const right = new Float32Array(len);
    // 20 kHz tone sits strictly above bin 2048 (16 kHz)
    for (let i = 0; i < len; i++) {
      const t = i / sampleRate;
      left[i] = 0.5 * Math.sin(2 * Math.PI * 20000 * t);
      right[i] = 0.5 * Math.sin(2 * Math.PI * 20000 * t);
    }

    const tensor = stft.stftToTensor(left, right);
    const { left: outL } = stft.tensorToStereo(tensor, len);
    const margin = stft.nFft;
    expect(computeRms(outL, margin, len - margin)).toBeLessThan(1e-3);
  });
});

describe('CausalMdxStreamer', () => {
  it('streams 10+ seconds seamlessly with identity mock model (zero boundary clicks, < 0.05 dB RMS error)', () => {
    const sampleRate = 48000;
    const durationSec = 10.5;
    const totalSamples = Math.round(sampleRate * durationSec); // 504,000 samples

    const streamer = new CausalMdxStreamer({
      nFft: 6144,
      hopLength: 1024,
      dimF: 2048,
      dimT: 128,
      compensate: 1.0,
      primaryStem: 'Instrumental',
      strideSamples: 32 * 1024, // 32768 (~0.68s) -> 15 consecutive stride boundaries!
      trimRightSamples: 16 * 1024,
      fadeSamples: 8 * 1024,
    });

    const srcL = new Float32Array(totalSamples);
    const srcR = new Float32Array(totalSamples);
    for (let i = 0; i < totalSamples; i++) {
      const t = i / sampleRate;
      srcL[i] =
        0.4 * Math.sin(2 * Math.PI * 261.63 * t) +
        0.25 * Math.sin(2 * Math.PI * 1046.5 * t) +
        0.15 * Math.cos(2 * Math.PI * 3100 * t);
      srcR[i] =
        0.35 * Math.cos(2 * Math.PI * 329.63 * t) +
        0.25 * Math.sin(2 * Math.PI * 1567.98 * t) +
        0.12 * Math.sin(2 * Math.PI * 4200 * t);
    }

    const outInstL = [];
    const outInstR = [];
    const outVocL = [];
    const outVocR = [];

    // Push in realistic 2048-sample AudioWorklet capture chunks
    const pushSize = 2048;
    for (let offset = 0; offset < totalSamples; offset += pushSize) {
      const end = Math.min(offset + pushSize, totalSamples);
      const ready = streamer.pushInput(srcL.subarray(offset, end), srcR.subarray(offset, end));
      if (ready) {
        const chunk = streamer.prepareInferenceChunk();
        expect(chunk.dims).toEqual([1, 4, 2048, 128]);
        // Identity mock model returns input tensor untouched
        const stems = streamer.commitInferenceResult(chunk.tensorData);
        outInstL.push(stems.instL);
        outInstR.push(stems.instR);
        outVocL.push(stems.vocL);
        outVocR.push(stems.vocR);
      }
    }

    // Should have produced 15 full strides covering > 10 seconds
    expect(outInstL.length).toBeGreaterThanOrEqual(15);

    const outLen = outInstL.length * streamer.strideSamples;
    const flatInstL = new Float32Array(outLen);
    const flatInstR = new Float32Array(outLen);
    const flatVocL = new Float32Array(outLen);
    const flatVocR = new Float32Array(outLen);

    for (let c = 0; c < outInstL.length; c++) {
      const pos = c * streamer.strideSamples;
      flatInstL.set(outInstL[c], pos);
      flatInstR.set(outInstR[c], pos);
      flatVocL.set(outVocL[c], pos);
      flatVocR.set(outVocR[c], pos);
    }

    // Account for exact lookahead alignment: output[i + effectiveTrimRight] aligns with src[i]
    const shift = streamer.effectiveTrimRight;
    const checkStart = shift + 4096; // skip initial pre-roll ramp into t=0
    const checkEnd = outLen - 1024;

    let maxErrL = 0;
    let maxErrR = 0;
    let maxVocL = 0;
    let maxVocR = 0;
    for (let i = checkStart; i < checkEnd; i++) {
      const srcIdx = i - shift;
      maxErrL = Math.max(maxErrL, Math.abs(flatInstL[i] - srcL[srcIdx]));
      maxErrR = Math.max(maxErrR, Math.abs(flatInstR[i] - srcR[srcIdx]));
      maxVocL = Math.max(maxVocL, Math.abs(flatVocL[i]));
      maxVocR = Math.max(maxVocR, Math.abs(flatVocR[i]));
    }

    // Tight sample accuracy across EVERY stride boundary proves zero clicks/spikes
    expect(maxErrL).toBeLessThan(1.5e-3);
    expect(maxErrR).toBeLessThan(1.5e-3);
    expect(maxVocL).toBeLessThan(1.5e-3);
    expect(maxVocR).toBeLessThan(1.5e-3);

    const rmsDiffL = dbDiff(
      computeRms(flatInstL, checkStart, checkEnd),
      computeRms(srcL, checkStart - shift, checkEnd - shift)
    );
    const rmsDiffR = dbDiff(
      computeRms(flatInstR, checkStart, checkEnd),
      computeRms(srcR, checkStart - shift, checkEnd - shift)
    );
    expect(rmsDiffL).toBeLessThan(0.05);
    expect(rmsDiffR).toBeLessThan(0.05);

    // Check explicit stride boundaries for absence of sudden step spikes
    let maxBoundaryJump = 0;
    let maxReferenceJump = 0;
    for (let c = 2; c < outInstL.length; c++) {
      const b = c * streamer.strideSamples;
      for (let d = -4; d <= 4; d++) {
        const idx = b + d;
        const jumpOut = Math.abs(flatInstL[idx] - flatInstL[idx - 1]);
        const jumpRef = Math.abs(srcL[idx - shift] - srcL[idx - shift - 1]);
        if (jumpOut > maxBoundaryJump) maxBoundaryJump = jumpOut;
        if (jumpRef > maxReferenceJump) maxReferenceJump = jumpRef;
      }
    }
    expect(maxBoundaryJump).toBeLessThan(maxReferenceJump + 1e-3);
  });

  it('computes exact stem math for both primaryStem = Instrumental and primaryStem = Vocals', () => {
    const sampleRate = 48000;
    const totalSamples = 200000;
    const srcL = new Float32Array(totalSamples);
    const srcR = new Float32Array(totalSamples);
    for (let i = 0; i < totalSamples; i++) {
      const t = i / sampleRate;
      srcL[i] = 0.5 * Math.sin(2 * Math.PI * 440 * t);
      srcR[i] = 0.4 * Math.cos(2 * Math.PI * 660 * t);
    }

    const runWithStem = (primaryStem, scaleFactor) => {
      const streamer = new CausalMdxStreamer({
        nFft: 4096,
        hopLength: 1024,
        dimF: 1024,
        dimT: 64,
        compensate: 1.0,
        primaryStem,
        strideSamples: 16 * 1024,
        trimRightSamples: 8 * 1024,
        fadeSamples: 4 * 1024,
      });

      const chunks = [];
      for (let offset = 0; offset < totalSamples; offset += 2048) {
        const end = Math.min(offset + 2048, totalSamples);
        if (streamer.pushInput(srcL.subarray(offset, end), srcR.subarray(offset, end))) {
          const prep = streamer.prepareInferenceChunk();
          // Attenuation mock model: multiplies predicted primary stem by scaleFactor
          const outTensor = new Float32Array(prep.tensorData.length);
          for (let k = 0; k < outTensor.length; k++) {
            outTensor[k] = prep.tensorData[k] * scaleFactor;
          }
          const stems = streamer.commitInferenceResult(outTensor);
          chunks.push({ stems, alignedL: prep.alignedMixSliceL, alignedR: prep.alignedMixSliceR });
        }
      }
      return chunks;
    };

    // Case 1: primaryStem = 'Instrumental', mock predicts 0.35 * mix -> voc must be 0.65 * mix
    const instChunks = runWithStem('Instrumental', 0.35);
    expect(instChunks.length).toBeGreaterThanOrEqual(8);
    const steadyInst = instChunks[5];
    const mixRmsL = computeRms(steadyInst.alignedL);
    expect(computeRms(steadyInst.stems.instL) / mixRmsL).toBeCloseTo(0.35, 2);
    expect(computeRms(steadyInst.stems.vocL) / mixRmsL).toBeCloseTo(0.65, 2);

    // Exact stem conservation: inst + voc === alignedMix sample-for-sample
    let maxConservationErr = 0;
    for (let i = 0; i < steadyInst.alignedL.length; i++) {
      maxConservationErr = Math.max(
        maxConservationErr,
        Math.abs(steadyInst.stems.instL[i] + steadyInst.stems.vocL[i] - steadyInst.alignedL[i]),
        Math.abs(steadyInst.stems.instR[i] + steadyInst.stems.vocR[i] - steadyInst.alignedR[i])
      );
    }
    expect(maxConservationErr).toBeLessThan(1e-6);

    // Case 2: primaryStem = 'Vocals', mock predicts 0.35 * mix -> inst must be 0.65 * mix
    const vocChunks = runWithStem('Vocals', 0.35);
    const steadyVoc = vocChunks[5];
    const vocMixRmsR = computeRms(steadyVoc.alignedR);
    expect(computeRms(steadyVoc.stems.vocR) / vocMixRmsR).toBeCloseTo(0.35, 2);
    expect(computeRms(steadyVoc.stems.instR) / vocMixRmsR).toBeCloseTo(0.65, 2);

    maxConservationErr = 0;
    for (let i = 0; i < steadyVoc.alignedR.length; i++) {
      maxConservationErr = Math.max(
        maxConservationErr,
        Math.abs(steadyVoc.stems.instL[i] + steadyVoc.stems.vocL[i] - steadyVoc.alignedL[i]),
        Math.abs(steadyVoc.stems.instR[i] + steadyVoc.stems.vocR[i] - steadyVoc.alignedR[i])
      );
    }
    expect(maxConservationErr).toBeLessThan(1e-6);
  });

  it('reset() clears all rolling buffers and yields identical output on re-run', () => {
    const streamer = new CausalMdxStreamer({
      nFft: 4096,
      hopLength: 1024,
      dimF: 1024,
      dimT: 32,
      compensate: 1.0,
      strideSamples: 8 * 1024,
      trimRightSamples: 4 * 1024,
      fadeSamples: 2 * 1024,
    });

    const sig = new Float32Array(16384);
    for (let i = 0; i < sig.length; i++) {
      sig[i] = 0.3 * Math.sin((2 * Math.PI * 500 * i) / 48000);
    }

    const runOnce = () => {
      streamer.pushInput(sig, sig);
      const c1 = streamer.prepareInferenceChunk();
      const s1 = streamer.commitInferenceResult(c1.tensorData);
      const c2 = streamer.prepareInferenceChunk();
      const s2 = streamer.commitInferenceResult(c2.tensorData);
      return { s1, s2 };
    };

    const first = runOnce();
    streamer.reset();
    expect(streamer.pendingSamples).toBe(0);
    expect(streamer.hasReadyChunk()).toBe(false);

    const second = runOnce();
    for (let i = 0; i < first.s2.instL.length; i++) {
      expect(second.s2.instL[i]).toBe(first.s2.instL[i]);
    }
  });
});
