import { describe, it, expect } from 'vitest';
import {
  CAPTURE_STATES,
  DEFAULT_SETTINGS,
  sanitizeSettings,
  isDefaultSettings,
  hasActiveEffect,
} from '../extension/shared/constants.js';
import {
  canTransition,
  formatBadgeText,
  getBadgeColor,
  computeNextSongSettings,
  formatPitchLabel,
} from '../extension/shared/state-helpers.js';

describe('canTransition', () => {
  it('allows valid capture lifecycle transitions', () => {
    expect(canTransition(CAPTURE_STATES.IDLE, CAPTURE_STATES.STARTING)).toBe(true);
    expect(canTransition(CAPTURE_STATES.STARTING, CAPTURE_STATES.ACTIVE)).toBe(true);
    expect(canTransition(CAPTURE_STATES.STARTING, CAPTURE_STATES.IDLE)).toBe(true);
    expect(canTransition(CAPTURE_STATES.ACTIVE, CAPTURE_STATES.STOPPING)).toBe(true);
    expect(canTransition(CAPTURE_STATES.ACTIVE, CAPTURE_STATES.IDLE)).toBe(true);
    expect(canTransition(CAPTURE_STATES.STOPPING, CAPTURE_STATES.IDLE)).toBe(true);
  });

  it('rejects invalid or concurrent capture transitions', () => {
    expect(canTransition(CAPTURE_STATES.IDLE, CAPTURE_STATES.ACTIVE)).toBe(false);
    expect(canTransition(CAPTURE_STATES.IDLE, CAPTURE_STATES.STOPPING)).toBe(false);
    expect(canTransition(CAPTURE_STATES.STARTING, CAPTURE_STATES.STARTING)).toBe(false);
    expect(canTransition(CAPTURE_STATES.STARTING, CAPTURE_STATES.STOPPING)).toBe(false);
    expect(canTransition(CAPTURE_STATES.ACTIVE, CAPTURE_STATES.STARTING)).toBe(false);
    expect(canTransition(CAPTURE_STATES.STOPPING, CAPTURE_STATES.ACTIVE)).toBe(false);
    expect(canTransition(CAPTURE_STATES.STOPPING, CAPTURE_STATES.STARTING)).toBe(false);
    expect(canTransition('unknown', CAPTURE_STATES.IDLE)).toBe(false);
  });
});

describe('formatBadgeText & getBadgeColor', () => {
  it('returns empty string when inactive', () => {
    expect(formatBadgeText(false, DEFAULT_SETTINGS)).toBe('');
    expect(
      formatBadgeText(false, {
        ...DEFAULT_SETTINGS,
        vocalRemovalEnabled: true,
        pitchSemitones: 3,
      })
    ).toBe('');
  });

  it('formats all active combinations within 4 characters', () => {
    // Active, neutral
    expect(formatBadgeText(true, DEFAULT_SETTINGS)).toBe('ON');

    // Active, vocal removal only
    expect(
      formatBadgeText(true, { ...DEFAULT_SETTINGS, vocalRemovalEnabled: true, pitchSemitones: 0 })
    ).toBe('KTV');

    // Active, pitch only
    expect(
      formatBadgeText(true, { ...DEFAULT_SETTINGS, vocalRemovalEnabled: false, pitchSemitones: 2 })
    ).toBe('+2');
    expect(
      formatBadgeText(true, { ...DEFAULT_SETTINGS, vocalRemovalEnabled: false, pitchSemitones: -3 })
    ).toBe('-3');
    expect(
      formatBadgeText(true, { ...DEFAULT_SETTINGS, vocalRemovalEnabled: false, pitchSemitones: 1.5 })
    ).toBe('+1.5');
    expect(
      formatBadgeText(true, { ...DEFAULT_SETTINGS, vocalRemovalEnabled: false, pitchSemitones: -12 })
    ).toBe('-12');

    // Active, both vocal removal and pitch
    expect(
      formatBadgeText(true, { ...DEFAULT_SETTINGS, vocalRemovalEnabled: true, pitchSemitones: 2 })
    ).toBe('+2K');
    expect(
      formatBadgeText(true, { ...DEFAULT_SETTINGS, vocalRemovalEnabled: true, pitchSemitones: -12 })
    ).toBe('-12K');
    expect(
      formatBadgeText(true, { ...DEFAULT_SETTINGS, vocalRemovalEnabled: true, pitchSemitones: 1.5 })
    ).toBe('+1.5');

    // Exhaustive sweep across every valid 0.5 semitone step and vocal toggle
    for (const vocalRemovalEnabled of [false, true]) {
      for (let p = -12; p <= 12; p += 0.5) {
        const text = formatBadgeText(true, {
          ...DEFAULT_SETTINGS,
          vocalRemovalEnabled,
          pitchSemitones: p,
        });
        expect(text.length).toBeGreaterThan(0);
        expect(text.length).toBeLessThanOrEqual(4);
      }
    }
  });

  it('returns valid badge colors for active and inactive states', () => {
    const cNeutral = getBadgeColor(true, DEFAULT_SETTINGS);
    const cVocal = getBadgeColor(true, { ...DEFAULT_SETTINGS, vocalRemovalEnabled: true });
    const cPitch = getBadgeColor(true, { ...DEFAULT_SETTINGS, pitchSemitones: 2 });
    const cBoth = getBadgeColor(true, {
      ...DEFAULT_SETTINGS,
      vocalRemovalEnabled: true,
      pitchSemitones: -2,
    });
    const cInactive = getBadgeColor(false, DEFAULT_SETTINGS);

    for (const color of [cNeutral, cVocal, cPitch, cBoth, cInactive]) {
      expect(typeof color).toBe('string');
      expect(color.length).toBeGreaterThan(0);
    }
    // Active vocal / pitch colors should stand out from neutral
    expect(cVocal).not.toBe(cNeutral);
    expect(cPitch).not.toBe(cNeutral);
  });
});

describe('computeNextSongSettings', () => {
  it('restores saved settings when navigating to a saved song', () => {
    const current = sanitizeSettings({
      vocalRemovalEnabled: true,
      vocalStrength: 0.9,
      pitchSemitones: 3,
    });
    const savedEntry = {
      title: 'Saved Song',
      updatedAt: Date.now(),
      settings: {
        vocalRemovalEnabled: false,
        vocalStrength: 0.7,
        bassPreserve: 0.6,
        bassCutoffHz: 200,
        pitchSemitones: -4,
        formantCompensation: false,
        outputGain: 1.1,
      },
    };

    const next = computeNextSongSettings(current, savedEntry);
    expect(next).toEqual(sanitizeSettings(savedEntry.settings));
  });

  it('resets pitch to 0 while keeping vocal removal settings on an unsaved song', () => {
    const current = sanitizeSettings({
      vocalRemovalEnabled: true,
      vocalStrength: 0.92,
      bassPreserve: 0.75,
      bassCutoffHz: 210,
      pitchSemitones: -3.5,
      formantCompensation: false,
      outputGain: 1.2,
    });

    const next = computeNextSongSettings(current, null);
    expect(next.pitchSemitones).toBe(0);
    expect(next.vocalRemovalEnabled).toBe(true);
    expect(next.vocalStrength).toBe(0.92);
    expect(next.bassPreserve).toBe(0.75);
    expect(next.bassCutoffHz).toBe(210);
    expect(next.formantCompensation).toBe(false);
    expect(next.outputGain).toBe(1.2);
  });
});

describe('formatPitchLabel', () => {
  it('formats zero, positive, negative, and half-step semitones cleanly', () => {
    expect(formatPitchLabel(0)).toBe('原調');
    expect(formatPitchLabel(-0)).toBe('原調');
    expect(formatPitchLabel(1)).toBe('+1 Key');
    expect(formatPitchLabel(2.5)).toBe('+2.5 Key');
    expect(formatPitchLabel(12)).toBe('+12 Key');
    expect(formatPitchLabel(-1)).toBe('-1 Key');
    expect(formatPitchLabel(-3.5)).toBe('-3.5 Key');
    expect(formatPitchLabel(-12)).toBe('-12 Key');
  });
});

describe('sanitizeSettings, isDefaultSettings, hasActiveEffect', () => {
  it('clamps ranges, rounds pitch to 0.5 steps, avoids -0, and coerces booleans', () => {
    const result = sanitizeSettings({
      vocalRemovalEnabled: 'truthy',
      vocalStrength: 1.7,
      bassPreserve: -0.3,
      bassCutoffHz: 45,
      pitchSemitones: -0.1,
      formantCompensation: null,
      outputGain: 2.5,
    });

    expect(result.vocalRemovalEnabled).toBe(true);
    expect(result.vocalStrength).toBe(1);
    expect(result.bassPreserve).toBe(0);
    expect(result.bassCutoffHz).toBe(80);
    expect(Object.is(result.pitchSemitones, 0)).toBe(true);
    expect(result.formantCompensation).toBe(false);
    expect(result.outputGain).toBe(1.5);

    expect(sanitizeSettings({ pitchSemitones: 2.74 }).pitchSemitones).toBe(2.5);
    expect(sanitizeSettings({ pitchSemitones: 2.76 }).pitchSemitones).toBe(3);
    expect(sanitizeSettings({ pitchSemitones: 15 }).pitchSemitones).toBe(12);
    expect(sanitizeSettings({ pitchSemitones: -15 }).pitchSemitones).toBe(-12);
  });

  it('falls back to base/DEFAULT_SETTINGS for invalid numeric values', () => {
    const customBase = sanitizeSettings({
      vocalRemovalEnabled: true,
      vocalStrength: 0.7,
      pitchSemitones: -2,
    });
    const result = sanitizeSettings(
      {
        vocalStrength: NaN,
        bassCutoffHz: Infinity,
        pitchSemitones: 'not-a-number',
      },
      customBase
    );

    expect(result.vocalRemovalEnabled).toBe(true);
    expect(result.vocalStrength).toBe(0.7);
    expect(result.bassCutoffHz).toBe(customBase.bassCutoffHz);
    expect(result.pitchSemitones).toBe(-2);
  });

  it('detects default settings and active effects accurately', () => {
    expect(isDefaultSettings(DEFAULT_SETTINGS)).toBe(true);
    expect(hasActiveEffect(DEFAULT_SETTINGS)).toBe(false);

    const vocalOn = sanitizeSettings({ vocalRemovalEnabled: true });
    expect(isDefaultSettings(vocalOn)).toBe(false);
    expect(hasActiveEffect(vocalOn)).toBe(true);

    const pitchOn = sanitizeSettings({ pitchSemitones: 1 });
    expect(isDefaultSettings(pitchOn)).toBe(false);
    expect(hasActiveEffect(pitchOn)).toBe(true);

    const gainOnly = sanitizeSettings({ outputGain: 1.2 });
    expect(isDefaultSettings(gainOnly)).toBe(false);

    const aiModeSelected = sanitizeSettings({
      removalEngine: 'ai',
      aiModelId: 'mdx-inst-hq3',
      aiVocalMix: 0.25,
    });
    expect(aiModeSelected.removalEngine).toBe('ai');
    expect(aiModeSelected.aiModelId).toBe('mdx-inst-hq3');
    expect(aiModeSelected.aiVocalMix).toBe(0.25);
    expect(isDefaultSettings(aiModeSelected)).toBe(false);
    expect(hasActiveEffect(aiModeSelected)).toBe(false);

    const aiActive = sanitizeSettings({
      vocalRemovalEnabled: true,
      removalEngine: 'ai',
      aiVocalMix: -0.5,
    });
    expect(Object.is(aiActive.aiVocalMix, 0)).toBe(true);
    expect(hasActiveEffect(aiActive)).toBe(true);

    const invalidAi = sanitizeSettings(
      {
        removalEngine: 'gpu-magic',
        aiModelId: 'unknown',
        aiVocalMix: 4.2,
      },
      aiModeSelected,
    );
    expect(invalidAi.removalEngine).toBe('ai');
    expect(invalidAi.aiModelId).toBe('mdx-inst-hq3');
    expect(invalidAi.aiVocalMix).toBe(1);
  });
});
