import { describe, it, expect } from 'vitest';
import {
  generateKtvImpulseResponseData,
  createKtvReverbBuffer,
} from '../extension/offscreen/dsp/ktv-reverb.js';

function computeRms(samples, start, end) {
  let sumSq = 0;
  const count = Math.max(1, end - start);
  for (let i = start; i < end; i += 1) {
    const v = samples[i];
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / count);
}

function computePeak(samples) {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const a = Math.abs(samples[i]);
    if (a > peak) {
      peak = a;
    }
  }
  return peak;
}

describe('generateKtvImpulseResponseData', () => {
  it('generates stereo Float32Arrays whose length matches sampleRate * decaySec', () => {
    const defaultIr = generateKtvImpulseResponseData(48000, { decaySec: 1.6 });
    expect(defaultIr.sampleRate).toBe(48000);
    expect(defaultIr.length).toBe(Math.round(48000 * 1.6));
    expect(defaultIr.left).toBeInstanceOf(Float32Array);
    expect(defaultIr.right).toBeInstanceOf(Float32Array);
    expect(defaultIr.left.length).toBe(defaultIr.length);
    expect(defaultIr.right.length).toBe(defaultIr.length);

    const customIr = generateKtvImpulseResponseData(44100, { decaySec: 0.75 });
    expect(customIr.sampleRate).toBe(44100);
    expect(customIr.length).toBe(Math.round(44100 * 0.75));
    expect(customIr.left.length).toBe(customIr.length);
    expect(customIr.right.length).toBe(customIr.length);
  });

  it('normalizes peak amplitude <= 0.85 with zero NaN or Infinity samples', () => {
    const ir = generateKtvImpulseResponseData(48000, {
      decaySec: 1.6,
      preDelaySec: 0.022,
      damping: 0.45,
    });

    for (let i = 0; i < ir.length; i += 1) {
      expect(Number.isFinite(ir.left[i])).toBe(true);
      expect(Number.isFinite(ir.right[i])).toBe(true);
    }

    const peakL = computePeak(ir.left);
    const peakR = computePeak(ir.right);
    const maxPeak = Math.max(peakL, peakR);

    expect(maxPeak).toBeGreaterThan(0.5);
    expect(maxPeak).toBeLessThanOrEqual(0.85);
  });

  it('keeps early pre-delay region silent / near silence', () => {
    const sampleRate = 48000;
    const preDelaySec = 0.025;
    const preDelaySamples = Math.round(sampleRate * preDelaySec);

    const ir = generateKtvImpulseResponseData(sampleRate, {
      decaySec: 1.4,
      preDelaySec,
      damping: 0.45,
    });

    const preRmsL = computeRms(ir.left, 0, preDelaySamples);
    const preRmsR = computeRms(ir.right, 0, preDelaySamples);
    expect(preRmsL).toBeLessThan(1e-6);
    expect(preRmsR).toBeLessThan(1e-6);

    // Immediately after pre-delay, energy should clearly rise
    const earlyTailRmsL = computeRms(ir.left, preDelaySamples, preDelaySamples + 4096);
    const earlyTailRmsR = computeRms(ir.right, preDelaySamples, preDelaySamples + 4096);
    expect(earlyTailRmsL).toBeGreaterThan(0.05);
    expect(earlyTailRmsR).toBeGreaterThan(0.05);
  });

  it('decays monotonically across the reverb tail', () => {
    const sampleRate = 48000;
    const preDelaySec = 0.022;
    const decaySec = 1.6;
    const ir = generateKtvImpulseResponseData(sampleRate, {
      decaySec,
      preDelaySec,
      damping: 0.45,
    });

    // Start after pre-delay + brief micro-attack (5ms)
    const tailStart = Math.round(sampleRate * (preDelaySec + 0.005));
    const tailSpan = ir.length - tailStart;
    const numSegments = 5;
    const segLen = Math.floor(tailSpan / numSegments);

    const rmsLeftSegments = [];
    const rmsRightSegments = [];
    for (let s = 0; s < numSegments; s += 1) {
      const start = tailStart + s * segLen;
      const end = start + segLen;
      rmsLeftSegments.push(computeRms(ir.left, start, end));
      rmsRightSegments.push(computeRms(ir.right, start, end));
    }

    for (let s = 1; s < numSegments; s += 1) {
      expect(rmsLeftSegments[s]).toBeLessThan(rmsLeftSegments[s - 1]);
      expect(rmsRightSegments[s]).toBeLessThan(rmsRightSegments[s - 1]);
    }

    // Final segment should be heavily attenuated relative to first segment
    expect(rmsLeftSegments[numSegments - 1]).toBeLessThan(rmsLeftSegments[0] * 0.05);
    expect(rmsRightSegments[numSegments - 1]).toBeLessThan(rmsRightSegments[0] * 0.05);
  });

  it('produces deterministic, stereo-decorrelated output', () => {
    const irA = generateKtvImpulseResponseData(48000, {
      decaySec: 1.2,
      preDelaySec: 0.02,
      damping: 0.5,
      seed: 123456,
    });
    const irB = generateKtvImpulseResponseData(48000, {
      decaySec: 1.2,
      preDelaySec: 0.02,
      damping: 0.5,
      seed: 123456,
    });
    const irDiffSeed = generateKtvImpulseResponseData(48000, {
      decaySec: 1.2,
      preDelaySec: 0.02,
      damping: 0.5,
      seed: 654321,
    });

    expect(irA.left).toEqual(irB.left);
    expect(irA.right).toEqual(irB.right);

    // Stereo L and R should not be identical
    let stereoDiffCount = 0;
    let seedDiffCount = 0;
    for (let i = 0; i < irA.length; i += 1) {
      if (irA.left[i] !== irA.right[i]) {
        stereoDiffCount += 1;
      }
      if (irA.left[i] !== irDiffSeed.left[i]) {
        seedDiffCount += 1;
      }
    }
    expect(stereoDiffCount).toBeGreaterThan(irA.length * 0.8);
    expect(seedDiffCount).toBeGreaterThan(irA.length * 0.8);
  });

  it('handles invalid or extreme parameters gracefully with finite output', () => {
    const ir = generateKtvImpulseResponseData(NaN, {
      decaySec: -10,
      preDelaySec: Infinity,
      damping: 5,
      seed: NaN,
    });

    expect(ir.sampleRate).toBe(48000);
    expect(ir.length).toBeGreaterThan(0);
    for (let i = 0; i < ir.length; i += 1) {
      expect(Number.isFinite(ir.left[i])).toBe(true);
      expect(Number.isFinite(ir.right[i])).toBe(true);
    }
    expect(Math.max(computePeak(ir.left), computePeak(ir.right))).toBeLessThanOrEqual(0.85);
  });
});

describe('createKtvReverbBuffer', () => {
  it('populates a stereo AudioBuffer via copyToChannel or getChannelData fallback', () => {
    const channelsA = [null, null];
    const mockCtxA = {
      sampleRate: 48000,
      createBuffer(numChannels, length, sr) {
        return {
          numberOfChannels: numChannels,
          length,
          sampleRate: sr,
          copyToChannel(data, idx) {
            channelsA[idx] = new Float32Array(data);
          },
        };
      },
    };

    const bufA = createKtvReverbBuffer(mockCtxA, { decaySec: 0.5 });
    expect(bufA.numberOfChannels).toBe(2);
    expect(bufA.length).toBe(24000);
    expect(channelsA[0]).toBeInstanceOf(Float32Array);
    expect(channelsA[1]).toBeInstanceOf(Float32Array);
    expect(channelsA[0].length).toBe(24000);

    const channelsB = [new Float32Array(24000), new Float32Array(24000)];
    const mockCtxB = {
      sampleRate: 48000,
      createBuffer(numChannels, length, sr) {
        return {
          numberOfChannels: numChannels,
          length,
          sampleRate: sr,
          getChannelData(idx) {
            return channelsB[idx];
          },
        };
      },
    };

    createKtvReverbBuffer(mockCtxB, { decaySec: 0.5 });
    expect(channelsB[0]).toEqual(channelsA[0]);
    expect(channelsB[1]).toEqual(channelsA[1]);
  });

  it('throws TypeError when given an invalid AudioContext', () => {
    expect(() => createKtvReverbBuffer(null)).toThrow(TypeError);
    expect(() => createKtvReverbBuffer({})).toThrow(TypeError);
  });
});
