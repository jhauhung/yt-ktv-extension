import { CAPTURE_STATES, sanitizeSettings } from './constants.js';

const ALLOWED_TRANSITIONS = Object.freeze({
  [CAPTURE_STATES.IDLE]: new Set([CAPTURE_STATES.STARTING]),
  [CAPTURE_STATES.STARTING]: new Set([
    CAPTURE_STATES.ACTIVE,
    CAPTURE_STATES.IDLE,
  ]),
  [CAPTURE_STATES.ACTIVE]: new Set([
    CAPTURE_STATES.STOPPING,
    CAPTURE_STATES.IDLE,
  ]),
  [CAPTURE_STATES.STOPPING]: new Set([CAPTURE_STATES.IDLE]),
});

export function canTransition(fromState, toState) {
  const allowed = ALLOWED_TRANSITIONS[fromState];
  return Boolean(allowed && allowed.has(toState));
}

export function formatBadgeText(active, settings) {
  if (!active) {
    return '';
  }

  const s = sanitizeSettings(settings);
  const vocal = s.vocalRemovalEnabled;
  const pitch = s.pitchSemitones;

  if (!vocal && pitch === 0) {
    return 'ON';
  }
  if (vocal && pitch === 0) {
    return 'KTV';
  }

  let pitchStr = pitch > 0 ? `+${pitch}` : `${pitch}`;
  if (pitchStr.length > 4) {
    const rounded = Math.round(pitch);
    pitchStr = rounded > 0 ? `+${rounded}` : `${rounded}`;
  }

  if (!vocal) {
    return pitchStr;
  }

  if (pitchStr.length <= 3) {
    return `${pitchStr}K`;
  }
  return pitchStr;
}

export function getBadgeColor(active, settings) {
  if (!active) {
    return '#64748B';
  }

  const s = sanitizeSettings(settings);
  if (s.vocalRemovalEnabled && s.pitchSemitones !== 0) {
    return '#E11D48';
  }
  if (s.vocalRemovalEnabled) {
    return '#EC4899';
  }
  if (s.pitchSemitones !== 0) {
    return '#6366F1';
  }
  return '#10B981';
}

export function computeNextSongSettings(currentSettings, savedEntry) {
  if (savedEntry && savedEntry.settings) {
    return sanitizeSettings(savedEntry.settings);
  }
  const base = sanitizeSettings(currentSettings);
  return sanitizeSettings({ ...base, pitchSemitones: 0 });
}

export function formatPitchLabel(semitones) {
  const { pitchSemitones } = sanitizeSettings({ pitchSemitones: semitones });
  if (pitchSemitones === 0) {
    return '原調';
  }
  return pitchSemitones > 0
    ? `+${pitchSemitones} Key`
    : `${pitchSemitones} Key`;
}
