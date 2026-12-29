/**
 * Deterministic stereo KTV vocal hall impulse response generator.
 * Pure ES module with no browser globals so it can be unit-tested in Node.
 */

const DEFAULT_SAMPLE_RATE = 48000;
const DEFAULT_DECAY_SEC = 1.6;
const DEFAULT_PRE_DELAY_SEC = 0.022;
const DEFAULT_DAMPING = 0.45;
const DEFAULT_SEED = 0x59544b54; // "YTKT"
const TARGET_PEAK = 0.8;
const RT60_LN = Math.log(1000); // ~6.907755278982137 (-60 dB decay)

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function readFiniteNumber(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  return fallback;
}

/**
 * Deterministic 32-bit PRNG (Mulberry32) yielding values in [0, 1).
 * @param {number} seed
 * @returns {() => number}
 */
function createMulberry32(seed) {
  let state = seed >>> 0;
  return function nextRandom() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generate a deterministic stereo KTV vocal hall impulse response.
 *
 * @param {number} [sampleRate=48000]
 * @param {object} [options]
 * @param {number} [options.decaySec=1.6]
 * @param {number} [options.preDelaySec=0.022]
 * @param {number} [options.damping=0.45]
 * @param {number} [options.seed=0x59544b54]
 * @returns {{ left: Float32Array, right: Float32Array, length: number, sampleRate: number }}
 */
export function generateKtvImpulseResponseData(
  sampleRate = DEFAULT_SAMPLE_RATE,
  {
    decaySec = DEFAULT_DECAY_SEC,
    preDelaySec = DEFAULT_PRE_DELAY_SEC,
    damping = DEFAULT_DAMPING,
    seed = DEFAULT_SEED,
  } = {}
) {
  const safeSampleRate = Math.round(
    clamp(readFiniteNumber(sampleRate, DEFAULT_SAMPLE_RATE), 8000, 192000)
  );
  const safeDecaySec = clamp(
    readFiniteNumber(decaySec, DEFAULT_DECAY_SEC),
    0.05,
    10.0
  );
  const safePreDelaySec = clamp(
    readFiniteNumber(preDelaySec, DEFAULT_PRE_DELAY_SEC),
    0,
    Math.min(0.25, safeDecaySec * 0.5)
  );
  const safeDamping = clamp(
    readFiniteNumber(damping, DEFAULT_DAMPING),
    0,
    0.98
  );
  const safeSeed = readFiniteNumber(seed, DEFAULT_SEED) >>> 0;

  const length = Math.max(1, Math.round(safeSampleRate * safeDecaySec));
  const left = new Float32Array(length);
  const right = new Float32Array(length);

  const preDelaySamples = Math.min(
    Math.max(0, length - 1),
    Math.max(0, Math.round(safeSampleRate * safePreDelaySec))
  );
  const tailLength = Math.max(1, length - preDelaySamples);
  const attackSamples = Math.min(
    Math.max(1, Math.round(safeSampleRate * 0.002)),
    Math.max(1, Math.floor(tailLength / 8))
  );

  // Separate deterministic streams for stereo decorrelation
  const randLeft = createMulberry32(safeSeed);
  const randRight = createMulberry32((safeSeed ^ 0x9e3779b9) >>> 0);

  const alpha = 1 - safeDamping;
  let lpLeft = 0;
  let lpRight = 0;
  let peak = 0;

  for (let i = preDelaySamples; i < length; i += 1) {
    const tailIndex = i - preDelaySamples;
    const progress = tailIndex / tailLength;

    // Smooth micro-attack after pre-delay + RT60 exponential tail decay
    const attackGain =
      tailIndex < attackSamples ? (tailIndex + 1) / attackSamples : 1;
    const decayEnv = Math.exp(-RT60_LN * progress) * attackGain;

    // Subtle stereo diffusion: mostly decorrelated noise with gentle center coherence
    const nL = randLeft() * 2 - 1;
    const nR = randRight() * 2 - 1;
    const rawLeft = (nL * 0.88 + nR * 0.12) * decayEnv;
    const rawRight = (nR * 0.88 + nL * 0.12) * decayEnv;

    // One-pole lowpass damping for warm vocal hall tone
    lpLeft = alpha * rawLeft + safeDamping * lpLeft;
    lpRight = alpha * rawRight + safeDamping * lpRight;

    const outLeft = Number.isFinite(lpLeft) ? lpLeft : 0;
    const outRight = Number.isFinite(lpRight) ? lpRight : 0;

    left[i] = outLeft;
    right[i] = outRight;

    const absL = Math.abs(outLeft);
    const absR = Math.abs(outRight);
    if (absL > peak) {
      peak = absL;
    }
    if (absR > peak) {
      peak = absR;
    }
  }

  if (peak > 0 && Number.isFinite(peak)) {
    const normScale = TARGET_PEAK / peak;
    for (let i = preDelaySamples; i < length; i += 1) {
      left[i] *= normScale;
      right[i] *= normScale;
    }
  }

  return {
    left,
    right,
    length,
    sampleRate: safeSampleRate,
  };
}

/**
 * Create a stereo Web Audio API AudioBuffer populated with the KTV reverb IR.
 *
 * @param {BaseAudioContext} audioContext
 * @param {object} [options]
 * @returns {AudioBuffer}
 */
export function createKtvReverbBuffer(audioContext, options = {}) {
  if (!audioContext || typeof audioContext.createBuffer !== 'function') {
    throw new TypeError('createKtvReverbBuffer requires a valid AudioContext.');
  }
  const sampleRate = readFiniteNumber(
    audioContext.sampleRate,
    DEFAULT_SAMPLE_RATE
  );
  const irData = generateKtvImpulseResponseData(sampleRate, options);
  const buffer = audioContext.createBuffer(2, irData.length, irData.sampleRate);

  if (typeof buffer.copyToChannel === 'function') {
    buffer.copyToChannel(irData.left, 0);
    buffer.copyToChannel(irData.right, 1);
  } else {
    buffer.getChannelData(0).set(irData.left);
    buffer.getChannelData(1).set(irData.right);
  }

  return buffer;
}
