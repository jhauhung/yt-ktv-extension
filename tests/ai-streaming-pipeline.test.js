import { describe, it, expect } from 'vitest';
import { CausalMdxStreamer, RtfMonitor } from '../extension/offscreen/ai/mdx-stft.js';
import { AiRingBridgeCore } from '../extension/offscreen/dsp/ai-ring-bridge-worklet.js';

function computeRms(samples, start = 0, end = samples.length) {
  let sumSq = 0;
  const count = Math.max(1, end - start);
  for (let i = start; i < end; i++) {
    sumSq += samples[i] * samples[i];
  }
  return Math.sqrt(sumSq / count);
}

function runBridgeBlocks(core, inL, inR, blockSize = 128) {
  const total = inL.length;
  const outL = new Float32Array(total);
  const outR = new Float32Array(total);
  for (let offset = 0; offset < total; offset += blockSize) {
    const end = Math.min(offset + blockSize, total);
    core.processBlock(
      inL.subarray(offset, end),
      inR.subarray(offset, end),
      outL.subarray(offset, end),
      outR.subarray(offset, end)
    );
  }
  return { outL, outR };
}

describe('RtfMonitor', () => {
  it('triggers shouldFallback() after 3 consecutive overloaded runs on non-WebGPU (> 0.90)', () => {
    const mon = new RtfMonitor({ backend: 'wasm' });
    expect(mon.threshold).toBeCloseTo(0.9, 5);
    expect(mon.shouldFallback()).toBe(false);

    // 1st overload (0.95)
    mon.record(950, 1000);
    expect(mon.shouldFallback()).toBe(false);

    // 2nd overload (1.10)
    mon.record(1100, 1000);
    expect(mon.shouldFallback()).toBe(false);

    // 3rd consecutive overload (0.92) -> trigger fallback!
    mon.record(920, 1000);
    expect(mon.shouldFallback()).toBe(true);

    const stats = mon.getStats();
    expect(stats.consecutiveOverloads).toBe(3);
    expect(stats.totalRuns).toBe(3);
    expect(stats.avgRtf).toBeCloseTo((0.95 + 1.1 + 0.92) / 3, 5);
    expect(stats.maxRtf).toBeCloseTo(1.1, 5);
    expect(stats.shouldFallback).toBe(true);

    mon.reset();
    expect(mon.shouldFallback()).toBe(false);
    expect(mon.getStats().totalRuns).toBe(0);
  });

  it('does NOT trigger shouldFallback() on transient 1-frame or 2-frame spikes', () => {
    const mon = new RtfMonitor({ backend: 'wasm' });

    // Transient single spike followed by healthy frames
    mon.record(1500, 1000); // RTF 1.50
    expect(mon.shouldFallback()).toBe(false);
    mon.record(400, 1000); // RTF 0.40 -> resets streak
    expect(mon.shouldFallback()).toBe(false);

    // Two spikes followed by a normal frame
    mon.record(1200, 1000); // RTF 1.20
    mon.record(1050, 1000); // RTF 1.05
    expect(mon.shouldFallback()).toBe(false);
    mon.record(750, 1000); // RTF 0.75 -> resets streak
    expect(mon.shouldFallback()).toBe(false);

    // One more spike still should not trigger
    mon.record(1300, 1000); // RTF 1.30
    expect(mon.shouldFallback()).toBe(false);
    expect(mon.getStats().consecutiveOverloads).toBe(1);
  });

  it('uses 1.05 threshold on WebGPU backend', () => {
    const mon = new RtfMonitor({ backend: 'webgpu' });
    expect(mon.threshold).toBeCloseTo(1.05, 5);

    // 3 runs between 0.90 and 1.05 should NOT trigger fallback on WebGPU
    mon.record(950, 1000);
    mon.record(1000, 1000);
    mon.record(1040, 1000);
    expect(mon.shouldFallback()).toBe(false);

    // 3 consecutive runs above 1.05 DO trigger fallback
    mon.record(1080, 1000);
    mon.record(1120, 1000);
    mon.record(1200, 1000);
    expect(mon.shouldFallback()).toBe(true);
  });
});

describe('AiRingBridgeCore', () => {
  it('acts as pure zero-capture pass-through when disabled', () => {
    const captured = [];
    const core = new AiRingBridgeCore(48000, {
      enabled: false,
      active: false,
      onCaptureChunk: (l, r) => captured.push({ l: l.slice(), r: r.slice() }),
    });

    const len = 4096;
    const inL = new Float32Array(len);
    const inR = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      inL[i] = 0.4 * Math.sin((2 * Math.PI * 440 * i) / 48000);
      inR[i] = 0.3 * Math.cos((2 * Math.PI * 660 * i) / 48000);
    }

    const { outL, outR } = runBridgeBlocks(core, inL, inR);
    expect(captured.length).toBe(0);
    for (let i = 0; i < len; i++) {
      expect(outL[i]).toBe(inL[i]);
      expect(outR[i]).toBe(inR[i]);
    }
  });

  it('blends aiVocalMix accurately at 0.0 (pure inst), 0.25 (guide vocal), and 1.0 (full mix)', () => {
    const sampleRate = 48000;
    const len = 12000; // 250ms (well past 50ms crossfade and 15ms smoothing)

    const measureSteadyMix = (vocalMix) => {
      const core = new AiRingBridgeCore(sampleRate, {
        enabled: true,
        active: true,
        vocalMix,
      });

      const dryL = new Float32Array(len);
      const dryR = new Float32Array(len);
      const instL = new Float32Array(len);
      const instR = new Float32Array(len);
      const vocL = new Float32Array(len);
      const vocR = new Float32Array(len);

      for (let i = 0; i < len; i++) {
        const t = i / sampleRate;
        // Distinct non-clipping signals for instrumental and vocal stems
        instL[i] = 0.3 * Math.sin(2 * Math.PI * 250 * t);
        instR[i] = 0.25 * Math.cos(2 * Math.PI * 300 * t);
        vocL[i] = 0.4 * Math.sin(2 * Math.PI * 1000 * t);
        vocR[i] = 0.4 * Math.sin(2 * Math.PI * 1000 * t);
        dryL[i] = instL[i] + vocL[i];
        dryR[i] = instR[i] + vocR[i];
      }

      core.handleMessage({ type: 'output-chunk', instL, instR, vocL, vocR });
      const { outL, outR } = runBridgeBlocks(core, dryL, dryR);

      // Compare steady-state tail (after 50ms = 2400 samples crossfade)
      const start = 4000;
      let maxErrL = 0;
      let maxErrR = 0;
      for (let i = start; i < len; i++) {
        const expectedL = instL[i] + vocalMix * vocL[i];
        const expectedR = instR[i] + vocalMix * vocR[i];
        maxErrL = Math.max(maxErrL, Math.abs(outL[i] - expectedL));
        maxErrR = Math.max(maxErrR, Math.abs(outR[i] - expectedR));
      }
      return { maxErrL, maxErrR, outL, outR };
    };

    const pureInst = measureSteadyMix(0.0);
    expect(pureInst.maxErrL).toBeLessThan(1e-5);
    expect(pureInst.maxErrR).toBeLessThan(1e-5);

    const guideVocal = measureSteadyMix(0.25);
    expect(guideVocal.maxErrL).toBeLessThan(1e-5);
    expect(guideVocal.maxErrR).toBeLessThan(1e-5);

    const fullMix = measureSteadyMix(1.0);
    expect(fullMix.maxErrL).toBeLessThan(1e-5);
    expect(fullMix.maxErrR).toBeLessThan(1e-5);
  });

  it('ramps vocalMix smoothly (~15ms tau) and soft-limits peaks safely within [-1, 1]', () => {
    const sampleRate = 48000;
    const core = new AiRingBridgeCore(sampleRate, {
      enabled: true,
      active: true,
      vocalMix: 0.0,
    });

    const total = 9600; // 200ms
    const dryL = new Float32Array(total);
    const dryR = new Float32Array(total);
    const instL = new Float32Array(total).fill(0.1);
    const instR = new Float32Array(total).fill(0.1);
    const vocL = new Float32Array(total).fill(0.7);
    const vocR = new Float32Array(total).fill(0.7);

    core.handleMessage({ type: 'output-chunk', instL, instR, vocL, vocR });

    const outL = new Float32Array(total);
    const outR = new Float32Array(total);
    const blockSize = 128;
    const stepAt = 38 * blockSize; // 4864 samples (block-aligned, well after wet crossfade)

    // Step vocalMix abruptly from 0.0 -> 1.0 mid-stream
    for (let offset = 0; offset < total; offset += blockSize) {
      if (offset === stepAt) {
        core.handleMessage({ type: 'config', vocalMix: 1.0 });
      }
      const end = Math.min(offset + blockSize, total);
      core.processBlock(
        dryL.subarray(offset, end),
        dryR.subarray(offset, end),
        outL.subarray(offset, end),
        outR.subarray(offset, end)
      );
    }

    // Before step: output should be pure inst = 0.1
    expect(outL[stepAt - 1]).toBeCloseTo(0.1, 4);

    // Immediately across step: single-sample jump must be tiny (no zipper click!)
    const maxStepJump = Math.abs(outL[stepAt] - outL[stepAt - 1]);
    expect(maxStepJump).toBeLessThan(0.002);

    // After ~100ms (~4736 samples, > 6.5 tau): output should settle near 0.1 + 0.7 = 0.8
    expect(outL[total - 1]).toBeCloseTo(0.8, 2);

    // Soft limiter test: push hot signals exceeding 1.0
    const hot = new Float32Array(4096).fill(0.95);
    core.handleMessage({ type: 'output-chunk', instL: hot, instR: hot, vocL: hot, vocR: hot });
    const { outL: limL, outR: limR } = runBridgeBlocks(
      core,
      new Float32Array(4096),
      new Float32Array(4096)
    );
    for (let i = 0; i < limL.length; i++) {
      expect(Number.isFinite(limL[i])).toBe(true);
      expect(Math.abs(limL[i])).toBeLessThanOrEqual(1.0);
      expect(Math.abs(limR[i])).toBeLessThanOrEqual(1.0);
    }
  });

  it('crossfades dry -> wet -> dry smoothly over 50ms with zero clicks on prime and underrun', () => {
    const sampleRate = 48000;
    const stateEvents = [];
    const core = new AiRingBridgeCore(sampleRate, {
      enabled: true,
      active: true,
      vocalMix: 0.0,
      onStateChange: (ready, buf) => stateEvents.push({ ready, buf }),
    });

    const total = 14400; // 300ms
    const dryL = new Float32Array(total).fill(0.5);
    const dryR = new Float32Array(total).fill(-0.5);
    const outL = new Float32Array(total);
    const outR = new Float32Array(total);

    // Warm up for first 2048 samples (dry audio plays continuously -> zero silent gap)
    for (let offset = 0; offset < 2048; offset += 128) {
      core.processBlock(
        dryL.subarray(offset, offset + 128),
        dryR.subarray(offset, offset + 128),
        outL.subarray(offset, offset + 128),
        outR.subarray(offset, offset + 128)
      );
    }
    expect(outL[1024]).toBeCloseTo(0.5, 5);
    expect(core.aiReady).toBe(false);

    // Enqueue 4800 samples (100ms) of AI audio with opposite DC value (-0.4) to stress-test clicks
    const aiLen = 4800;
    core.handleMessage({
      type: 'output-chunk',
      instL: new Float32Array(aiLen).fill(-0.4),
      instR: new Float32Array(aiLen).fill(0.4),
      vocL: new Float32Array(aiLen),
      vocR: new Float32Array(aiLen),
    });
    expect(core.aiReady).toBe(true);

    // Process remaining audio: 50ms fade-in -> steady wet -> underrun -> 50ms fade-out back to dry
    for (let offset = 2048; offset < total; offset += 128) {
      const end = Math.min(offset + 128, total);
      core.processBlock(
        dryL.subarray(offset, end),
        dryR.subarray(offset, end),
        outL.subarray(offset, end),
        outR.subarray(offset, end)
      );
    }

    // Verify smooth transitions: max single-sample delta across entire 300ms must be tiny
    // (DC delta 0.9 spread over 2400 samples = 0.000375/sample, decay adds < 0.002)
    let maxDelta = 0;
    for (let i = 1; i < total; i++) {
      const d = Math.max(Math.abs(outL[i] - outL[i - 1]), Math.abs(outR[i] - outR[i - 1]));
      if (d > maxDelta) maxDelta = d;
    }
    expect(maxDelta).toBeLessThan(0.005);

    // Steady wet region around sample 2048 + 3200 = 5248 should be -0.4
    expect(outL[5248]).toBeCloseTo(-0.4, 3);
    // Final region after underrun fade-out should cleanly return to dry 0.5
    expect(outL[total - 1]).toBeCloseTo(0.5, 3);
    expect(core.underrunCount).toBe(1);
    expect(stateEvents.map((e) => e.ready)).toEqual([true, false]);
  });

  it('integrates end-to-end: AiRingBridgeCore capture -> CausalMdxStreamer -> mock model -> playback', () => {
    const sampleRate = 48000;
    const streamer = new CausalMdxStreamer({
      nFft: 4096,
      hopLength: 1024,
      dimF: 1024,
      dimT: 64,
      compensate: 1.0,
      primaryStem: 'Instrumental',
      strideSamples: 16 * 1024,
      trimRightSamples: 8 * 1024,
      fadeSamples: 4 * 1024,
    });

    // Frequency-selective mock MDX model: keeps bins < 40 (low instrumental ~234 Hz)
    // and removes bins >= 40 (vocal tone ~1406 Hz)
    const runMockModel = (tensorData) => {
      const dimF = 1024;
      const dimT = 64;
      const planeSize = dimF * dimT;
      const out = new Float32Array(tensorData.length);
      for (let ch = 0; ch < 4; ch++) {
        const chBase = ch * planeSize;
        for (let f = 0; f < 40; f++) {
          const rowStart = chBase + f * dimT;
          out.set(tensorData.subarray(rowStart, rowStart + dimT), rowStart);
        }
      }
      return out;
    };

    const runPipeline = (vocalMix) => {
      streamer.reset();
      const core = new AiRingBridgeCore(sampleRate, {
        enabled: true,
        active: true,
        vocalMix,
        onCaptureChunk: (capL, capR) => {
          if (streamer.pushInput(capL, capR)) {
            const prep = streamer.prepareInferenceChunk();
            const outTensor = runMockModel(prep.tensorData);
            const stems = streamer.commitInferenceResult(outTensor);
            core.handleMessage({ type: 'output-chunk', ...stems });
          }
        },
      });

      const total = 160000; // ~3.33s
      const inL = new Float32Array(total);
      const inR = new Float32Array(total);
      for (let i = 0; i < total; i++) {
        const t = i / sampleRate;
        const inst = 0.25 * Math.sin(2 * Math.PI * 234.375 * t); // bin 20
        const voc = 0.5 * Math.sin(2 * Math.PI * 1406.25 * t); // bin 120
        inL[i] = inst + voc;
        inR[i] = inst + voc;
      }

      const { outL } = runBridgeBlocks(core, inL, inR);
      // Measure RMS in steady-state AI playback tail (last 0.5s)
      return computeRms(outL, total - 24000, total);
    };

    const rmsPureInst = runPipeline(0.0);
    const rmsGuideVocal = runPipeline(0.25);
    const rmsFullMix = runPipeline(1.0);

    // Expected RMS values:
    // inst only: 0.25 / sqrt(2) = 0.1768
    // inst + 0.25*voc: sqrt((0.25^2 + 0.125^2) / 2) = 0.1976
    // inst + 1.0*voc: sqrt((0.25^2 + 0.5^2) / 2) = 0.3953
    expect(rmsPureInst).toBeCloseTo(0.25 / Math.SQRT2, 2);
    expect(rmsGuideVocal).toBeCloseTo(Math.sqrt((0.25 ** 2 + 0.125 ** 2) / 2), 2);
    expect(rmsFullMix).toBeCloseTo(Math.sqrt((0.25 ** 2 + 0.5 ** 2) / 2), 2);
  });
});
