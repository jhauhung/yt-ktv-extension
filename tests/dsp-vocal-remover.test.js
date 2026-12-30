import { describe, it, expect } from 'vitest';
import { FFT } from '../extension/offscreen/dsp/fft.js';
import { VocalRemoverCore } from '../extension/offscreen/dsp/vocal-remover-core.js';

function measureGoertzelEnergy(samples, sampleRate, targetHz) {
  const n = samples.length;
  const omega = (2 * Math.PI * targetHz) / sampleRate;
  const coeff = 2 * Math.cos(omega);
  let sPrev = 0;
  let sPrev2 = 0;

  for (let i = 0; i < n; i++) {
    // Periodic Hann window to minimize spectral leakage
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / n));
    const s = samples[i] * w + coeff * sPrev - sPrev2;
    sPrev2 = sPrev;
    sPrev = s;
  }

  const power = sPrev2 * sPrev2 + sPrev * sPrev - coeff * sPrev * sPrev2;
  return Math.max(power, 1e-24);
}

function computeRms(samples, start = 0, end = samples.length) {
  let sumSq = 0;
  const count = Math.max(1, end - start);
  for (let i = start; i < end; i++) {
    sumSq += samples[i] * samples[i];
  }
  return Math.sqrt(sumSq / count);
}

function runCoreInBlocks(core, inL, inR, blockSize = 128) {
  const total = inL.length;
  const outL = new Float32Array(total);
  const outR = new Float32Array(total);

  for (let offset = 0; offset < total; offset += blockSize) {
    const len = Math.min(blockSize, total - offset);
    const bInL = inL.subarray(offset, offset + len);
    const bInR = inR.subarray(offset, offset + len);
    const bOutL = outL.subarray(offset, offset + len);
    const bOutR = outR.subarray(offset, offset + len);
    core.processBlock(bInL, bInR, bOutL, bOutR);
  }

  return { outL, outR };
}

describe('FFT', () => {
  it('completes forward/inverse roundtrip within 1e-5 max error on a multi-tone signal', () => {
    const size = 2048;
    const fft = new FFT(size);
    const origRe = new Float32Array(size);
    const origIm = new Float32Array(size);
    const re = new Float32Array(size);
    const im = new Float32Array(size);

    for (let i = 0; i < size; i++) {
      const t = i / size;
      const valRe =
        0.5 * Math.sin(2 * Math.PI * 3 * t) +
        0.3 * Math.cos(2 * Math.PI * 17 * t) -
        0.2 * Math.sin(2 * Math.PI * 131 * t) +
        0.1 * Math.cos(2 * Math.PI * 511 * t);
      const valIm =
        0.25 * Math.cos(2 * Math.PI * 7 * t) -
        0.15 * Math.sin(2 * Math.PI * 64 * t);
      origRe[i] = valRe;
      origIm[i] = valIm;
      re[i] = valRe;
      im[i] = valIm;
    }

    fft.forward(re, im);
    fft.inverse(re, im);

    let maxErr = 0;
    for (let i = 0; i < size; i++) {
      maxErr = Math.max(
        maxErr,
        Math.abs(re[i] - origRe[i]),
        Math.abs(im[i] - origIm[i])
      );
    }

    expect(maxErr).toBeLessThan(1e-5);
  });

  it('conserves energy according to Parseval theorem', () => {
    const size = 1024;
    const fft = new FFT(size);
    const re = new Float32Array(size);
    const im = new Float32Array(size);

    let timeEnergy = 0;
    for (let i = 0; i < size; i++) {
      re[i] =
        0.6 * Math.sin((2 * Math.PI * 11 * i) / size) +
        0.4 * Math.cos((2 * Math.PI * 73 * i) / size) +
        0.15 * Math.sin((2 * Math.PI * 250 * i) / size);
      im[i] = 0.2 * Math.cos((2 * Math.PI * 29 * i) / size);
      timeEnergy += re[i] * re[i] + im[i] * im[i];
    }

    fft.forward(re, im);

    let freqEnergy = 0;
    for (let k = 0; k < size; k++) {
      freqEnergy += re[k] * re[k] + im[k] * im[k];
    }
    freqEnergy /= size;

    const relErr = Math.abs(timeEnergy - freqEnergy) / timeEnergy;
    expect(relErr).toBeLessThan(1e-5);
  });
});

describe('VocalRemoverCore', () => {
  const sampleRate = 48000;

  it('passes audio cleanly with RMS within 0.2 dB when disabled or strength is 0', () => {
    const totalSamples = 48000; // 1 second
    const inL = new Float32Array(totalSamples);
    const inR = new Float32Array(totalSamples);

    for (let i = 0; i < totalSamples; i++) {
      const t = i / sampleRate;
      inL[i] =
        0.25 * Math.sin(2 * Math.PI * 1000 * t) +
        0.2 * Math.sin(2 * Math.PI * 440 * t);
      inR[i] =
        0.25 * Math.sin(2 * Math.PI * 1000 * t) +
        0.15 * Math.cos(2 * Math.PI * 330 * t);
    }

    for (const params of [
      { enabled: false, strength: 1.0, bassPreserve: 0.85, bassCutoffHz: 180 },
      { enabled: true, strength: 0.0, bassPreserve: 0.85, bassCutoffHz: 180 },
    ]) {
      const core = new VocalRemoverCore(sampleRate);
      expect(core.latencySamples).toBeGreaterThan(0);
      core.setParams(params);

      const { outL, outR } = runCoreInBlocks(core, inL, inR, 128);

      for (let i = 0; i < totalSamples; i++) {
        expect(Number.isFinite(outL[i])).toBe(true);
        expect(Number.isFinite(outR[i])).toBe(true);
      }

      const steadyStart = Math.max(core.latencySamples + 4096, 8192);
      const steadyEnd = totalSamples - 1024;

      const inRmsL = computeRms(inL, steadyStart, steadyEnd);
      const outRmsL = computeRms(outL, steadyStart, steadyEnd);
      const inRmsR = computeRms(inR, steadyStart, steadyEnd);
      const outRmsR = computeRms(outR, steadyStart, steadyEnd);

      const diffDbL = Math.abs(20 * Math.log10(outRmsL / inRmsL));
      const diffDbR = Math.abs(20 * Math.log10(outRmsR / inRmsR));

      expect(diffDbL).toBeLessThan(0.2);
      expect(diffDbR).toBeLessThan(0.2);
    }
  });

  it('strongly attenuates 1000 Hz centered vocal while preserving 440 Hz stereo accompaniment and 80 Hz centered bass', () => {
    const totalSamples = 96000; // 2 seconds at 48 kHz
    const inL = new Float32Array(totalSamples);
    const inR = new Float32Array(totalSamples);

    const vocalAmp = 0.25;
    const accompAmp = 0.25;
    const bassAmp = 0.25;

    for (let i = 0; i < totalSamples; i++) {
      const t = i / sampleRate;
      const vocal = vocalAmp * Math.sin(2 * Math.PI * 1000 * t); // centered (L = R)
      const accomp = accompAmp * Math.sin(2 * Math.PI * 440 * t); // hard-left (L only)
      const bass = bassAmp * Math.sin(2 * Math.PI * 80 * t); // centered kick/bass (L = R)

      inL[i] = vocal + accomp + bass;
      inR[i] = vocal + bass;
    }

    const core = new VocalRemoverCore(sampleRate);
    core.setParams({
      enabled: true,
      strength: 1.0,
      bassPreserve: 0.85,
      bassCutoffHz: 180,
    });

    const { outL, outR } = runCoreInBlocks(core, inL, inR, 128);

    // Steady-state analysis window (last 32768 samples, well after smoothing & COLA warmup)
    const winLen = 32768;
    const start = totalSamples - winLen;

    const inLWin = inL.subarray(start, totalSamples);
    const inRWin = inR.subarray(start, totalSamples);
    const outLWin = outL.subarray(start, totalSamples);
    const outRWin = outR.subarray(start, totalSamples);

    // 1) 1000 Hz centered vocal attenuation >= 20 dB
    const inVocalEnergy =
      measureGoertzelEnergy(inLWin, sampleRate, 1000) +
      measureGoertzelEnergy(inRWin, sampleRate, 1000);
    const outVocalEnergy =
      measureGoertzelEnergy(outLWin, sampleRate, 1000) +
      measureGoertzelEnergy(outRWin, sampleRate, 1000);
    const vocalAttenuationDb = 10 * Math.log10(inVocalEnergy / outVocalEnergy);

    expect(vocalAttenuationDb).toBeGreaterThanOrEqual(20);

    // 2) 440 Hz hard-left accompaniment preserved within ~6 dB of original side energy
    const inSideWin = new Float32Array(winLen);
    const outSideWin = new Float32Array(winLen);
    for (let i = 0; i < winLen; i++) {
      inSideWin[i] = 0.5 * (inLWin[i] - inRWin[i]);
      outSideWin[i] = 0.5 * (outLWin[i] - outRWin[i]);
    }
    const inAccompSideEnergy = measureGoertzelEnergy(inSideWin, sampleRate, 440);
    const outAccompSideEnergy = measureGoertzelEnergy(outSideWin, sampleRate, 440);
    const accompSideDiffDb = Math.abs(
      10 * Math.log10(outAccompSideEnergy / inAccompSideEnergy)
    );
    expect(accompSideDiffDb).toBeLessThanOrEqual(6);

    const inAccompTotal =
      measureGoertzelEnergy(inLWin, sampleRate, 440) +
      measureGoertzelEnergy(inRWin, sampleRate, 440);
    const outAccompTotal =
      measureGoertzelEnergy(outLWin, sampleRate, 440) +
      measureGoertzelEnergy(outRWin, sampleRate, 440);
    const accompTotalDiffDb = Math.abs(
      10 * Math.log10(outAccompTotal / inAccompTotal)
    );
    expect(accompTotalDiffDb).toBeLessThanOrEqual(6);

    // 3) 80 Hz centered bass energy preserved (>= 65% of original RMS and vastly above 1000 Hz)
    const inBassEnergy =
      measureGoertzelEnergy(inLWin, sampleRate, 80) +
      measureGoertzelEnergy(inRWin, sampleRate, 80);
    const outBassEnergy =
      measureGoertzelEnergy(outLWin, sampleRate, 80) +
      measureGoertzelEnergy(outRWin, sampleRate, 80);
    const bassRmsRatio = Math.sqrt(outBassEnergy / inBassEnergy);
    const bassAttenuationDb = 10 * Math.log10(inBassEnergy / outBassEnergy);

    expect(bassRmsRatio).toBeGreaterThanOrEqual(0.65);
    expect(vocalAttenuationDb - bassAttenuationDb).toBeGreaterThanOrEqual(15);
  });

  it('stays finite and strictly within [-1.0, 1.0] across parameter toggling and full-scale impulses', () => {
    const core = new VocalRemoverCore(sampleRate);
    const blockSize = 128;
    const numBlocks = 300;
    const inL = new Float32Array(blockSize);
    const inR = new Float32Array(blockSize);
    const outL = new Float32Array(blockSize);
    const outR = new Float32Array(blockSize);

    let maxAbs = 0;

    for (let b = 0; b < numBlocks; b++) {
      // Toggle off -> on -> off
      if (b === 0) {
        core.setParams({ enabled: false, strength: 0.85, bassPreserve: 0.85, bassCutoffHz: 180 });
      } else if (b === 80) {
        core.setParams({ enabled: true, strength: 1.0, bassPreserve: 0.85, bassCutoffHz: 180 });
      } else if (b === 200) {
        core.setParams({ enabled: false, strength: 1.0, bassPreserve: 0.85, bassCutoffHz: 180 });
      }

      for (let i = 0; i < blockSize; i++) {
        const n = b * blockSize + i;
        const t = n / sampleRate;
        if (b === 100 && i === 0) {
          // Full-scale impulse
          inL[i] = 1.0;
          inR[i] = 1.0;
        } else if (b === 120 && i === 16) {
          // Anti-phase full-scale impulse
          inL[i] = 1.0;
          inR[i] = -1.0;
        } else {
          // Loud stereo test signal near full scale
          inL[i] = 0.95 * Math.sin(2 * Math.PI * 440 * t);
          inR[i] = 0.95 * Math.cos(2 * Math.PI * 1000 * t);
        }
      }

      core.processBlock(inL, inR, outL, outR);

      for (let i = 0; i < blockSize; i++) {
        expect(Number.isFinite(outL[i])).toBe(true);
        expect(Number.isFinite(outR[i])).toBe(true);
        expect(outL[i]).toBeGreaterThanOrEqual(-1.0);
        expect(outL[i]).toBeLessThanOrEqual(1.0);
        expect(outR[i]).toBeGreaterThanOrEqual(-1.0);
        expect(outR[i]).toBeLessThanOrEqual(1.0);
        maxAbs = Math.max(maxAbs, Math.abs(outL[i]), Math.abs(outR[i]));
      }
    }

    expect(maxAbs).toBeGreaterThan(0.1);
  });

  it('handles non-standard block sizes cleanly', () => {
    const core = new VocalRemoverCore(sampleRate);
    core.setParams({ enabled: true, strength: 0.85, bassPreserve: 0.85, bassCutoffHz: 180 });

    const total = 10000;
    const inL = new Float32Array(total);
    const inR = new Float32Array(total);
    for (let i = 0; i < total; i++) {
      inL[i] = 0.4 * Math.sin((2 * Math.PI * 500 * i) / sampleRate);
      inR[i] = 0.4 * Math.sin((2 * Math.PI * 800 * i) / sampleRate);
    }

    const { outL, outR } = runCoreInBlocks(core, inL, inR, 333);
    for (let i = 0; i < total; i++) {
      expect(Number.isFinite(outL[i])).toBe(true);
      expect(Number.isFinite(outR[i])).toBe(true);
      expect(Math.abs(outL[i])).toBeLessThanOrEqual(1.0);
      expect(Math.abs(outR[i])).toBeLessThanOrEqual(1.0);
    }
  });

  it('achieves >= 25 dB centered vocal attenuation at default 85% strength while keeping hard-left accompaniment mono-compatible and in-phase', () => {
    const totalSamples = 96000;
    const inL = new Float32Array(totalSamples);
    const inR = new Float32Array(totalSamples);

    for (let i = 0; i < totalSamples; i++) {
      const t = i / sampleRate;
      const vocal = 0.3 * Math.sin(2 * Math.PI * 1000 * t);
      const guitarL = 0.3 * Math.sin(2 * Math.PI * 440 * t);
      inL[i] = vocal + guitarL;
      inR[i] = vocal;
    }

    const core = new VocalRemoverCore(sampleRate);
    core.setParams({
      enabled: true,
      strength: 0.85,
      bassPreserve: 0.85,
      bassCutoffHz: 160,
    });

    const { outL, outR } = runCoreInBlocks(core, inL, inR, 128);
    const winLen = 32768;
    const start = totalSamples - winLen;
    const inLWin = inL.subarray(start, totalSamples);
    const inRWin = inR.subarray(start, totalSamples);
    const outLWin = outL.subarray(start, totalSamples);
    const outRWin = outR.subarray(start, totalSamples);

    // 1) Centered 1000 Hz vocal attenuated >= 25 dB at default 85% strength
    const inVoc =
      measureGoertzelEnergy(inLWin, sampleRate, 1000) +
      measureGoertzelEnergy(inRWin, sampleRate, 1000);
    const outVoc =
      measureGoertzelEnergy(outLWin, sampleRate, 1000) +
      measureGoertzelEnergy(outRWin, sampleRate, 1000);
    const vocalCutDb = 10 * Math.log10(inVoc / outVoc);
    expect(vocalCutDb).toBeGreaterThanOrEqual(25);

    // 2) Mono sum (L + R) preserves 440 Hz guitar within 3 dB (zero anti-phase cancellation!)
    const inMono = new Float32Array(winLen);
    const outMono = new Float32Array(winLen);
    for (let i = 0; i < winLen; i++) {
      inMono[i] = 0.5 * (inLWin[i] + inRWin[i]);
      outMono[i] = 0.5 * (outLWin[i] + outRWin[i]);
    }
    const monoDiffDb = Math.abs(
      10 *
        Math.log10(
          measureGoertzelEnergy(outMono, sampleRate, 440) /
            measureGoertzelEnergy(inMono, sampleRate, 440),
        ),
    );
    expect(monoDiffDb).toBeLessThanOrEqual(3);

    // 3) Hard-left guitar stays on Left channel without leaking inverted signal into Right
    const outGuitarL = measureGoertzelEnergy(outLWin, sampleRate, 440);
    const outGuitarR = measureGoertzelEnergy(outRWin, sampleRate, 440);
    const stereoSeparationDb = 10 * Math.log10(outGuitarL / outGuitarR);
    expect(stereoSeparationDb).toBeGreaterThanOrEqual(15);
  });

  it('preserves uncorrelated wide stereo instruments without hollowing them out', () => {
    const totalSamples = 96000;
    const inL = new Float32Array(totalSamples);
    const inR = new Float32Array(totalSamples);

    for (let i = 0; i < totalSamples; i++) {
      const t = i / sampleRate;
      inL[i] = 0.3 * Math.sin(2 * Math.PI * 520 * t);
      inR[i] = 0.3 * Math.sin(2 * Math.PI * 660 * t);
    }

    const core = new VocalRemoverCore(sampleRate);
    core.setParams({
      enabled: true,
      strength: 1.0,
      bassPreserve: 0.85,
      bassCutoffHz: 160,
    });

    const { outL, outR } = runCoreInBlocks(core, inL, inR, 128);
    const winLen = 32768;
    const start = totalSamples - winLen;

    const diffLDb = Math.abs(
      10 *
        Math.log10(
          measureGoertzelEnergy(outL.subarray(start), sampleRate, 520) /
            measureGoertzelEnergy(inL.subarray(start), sampleRate, 520),
        ),
    );
    const diffRDb = Math.abs(
      10 *
        Math.log10(
          measureGoertzelEnergy(outR.subarray(start), sampleRate, 660) /
            measureGoertzelEnergy(inR.subarray(start), sampleRate, 660),
        ),
    );
    expect(diffLDb).toBeLessThanOrEqual(2);
    expect(diffRDb).toBeLessThanOrEqual(2);
  });
});
