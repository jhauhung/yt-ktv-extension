export const TARGETS = Object.freeze({
  BACKGROUND: 'background',
  OFFSCREEN: 'offscreen',
  POPUP: 'popup',
  SIDEPANEL: 'sidepanel',
  CONTENT: 'content',
});

export const MSG = Object.freeze({
  PING: 'PING',
  GET_TAB_STATE: 'GET_TAB_STATE',
  GET_CAPTURE_STATE: 'GET_CAPTURE_STATE',
  ENABLE_CAPTURE: 'ENABLE_CAPTURE',
  DISABLE_CAPTURE: 'DISABLE_CAPTURE',
  UPDATE_SETTINGS: 'UPDATE_SETTINGS',
  RESET_SETTINGS: 'RESET_SETTINGS',
  CLEAR_SONG_MEMORY: 'CLEAR_SONG_MEMORY',
  START_CAPTURE: 'START_CAPTURE',
  STOP_CAPTURE: 'STOP_CAPTURE',
  APPLY_SETTINGS: 'APPLY_SETTINGS',
  GET_ACTIVE_TABS: 'GET_ACTIVE_TABS',
  CAPTURE_ENDED: 'CAPTURE_ENDED',
  CAPTURE_ERROR: 'CAPTURE_ERROR',
  STATE_CHANGED: 'STATE_CHANGED',

  // Side Panel & YouTube Sync
  OPEN_SIDEPANEL: 'OPEN_SIDEPANEL',
  GET_ACTIVE_TAB_INFO: 'GET_ACTIVE_TAB_INFO',
  SYNC_YT_PLAYBACK: 'SYNC_YT_PLAYBACK',
  NAVIGATE_YT_VIDEO: 'NAVIGATE_YT_VIDEO',
  YT_PLAYER_EVENT: 'YT_PLAYER_EVENT',

  // Microphone Permission Setup
  OPEN_MIC_SETUP: 'OPEN_MIC_SETUP',
  MIC_PERMISSION_GRANTED: 'MIC_PERMISSION_GRANTED',

  // WebRTC P2P KTV Room Streaming
  RTC_START_BROADCAST: 'RTC_START_BROADCAST',
  RTC_STOP_BROADCAST: 'RTC_STOP_BROADCAST',
  RTC_UPDATE_MIC: 'RTC_UPDATE_MIC',
  RTC_START_LISTENER: 'RTC_START_LISTENER',
  RTC_STOP_LISTENER: 'RTC_STOP_LISTENER',
  RTC_SET_REMOTE_VOLUME: 'RTC_SET_REMOTE_VOLUME',
  RTC_SIGNAL_IN: 'RTC_SIGNAL_IN',
  RTC_SIGNAL_OUT: 'RTC_SIGNAL_OUT',
  RTC_STATUS: 'RTC_STATUS',
  GET_RTC_STATUS: 'GET_RTC_STATUS',
});

export const CAPTURE_STATES = Object.freeze({
  IDLE: 'idle',
  STARTING: 'starting',
  ACTIVE: 'active',
  STOPPING: 'stopping',
});

export const DEFAULT_SETTINGS = Object.freeze({
  vocalRemovalEnabled: false,
  vocalStrength: 0.85,
  bassPreserve: 0.85,
  bassCutoffHz: 160,
  pitchSemitones: 0,
  formantCompensation: false,
  outputGain: 1.0,
});

export const MAX_SAVED_SONGS = 500;
export const OFFSCREEN_PATH = 'offscreen/offscreen.html';

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function readNumber(raw, fallback) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

function readBoolean(raw, fallback) {
  return raw === undefined ? Boolean(fallback) : Boolean(raw);
}

function normalizePitch(value) {
  const clamped = clamp(value, -12, 12);
  const rounded = Math.round(clamped * 2) / 2;
  return rounded === 0 ? 0 : rounded;
}

export function sanitizeSettings(input, base = DEFAULT_SETTINGS) {
  const safeBase =
    base && typeof base === 'object'
      ? {
          vocalRemovalEnabled: readBoolean(
            base.vocalRemovalEnabled,
            DEFAULT_SETTINGS.vocalRemovalEnabled,
          ),
          vocalStrength: clamp(
            readNumber(base.vocalStrength, DEFAULT_SETTINGS.vocalStrength),
            0,
            1,
          ),
          bassPreserve: clamp(
            readNumber(base.bassPreserve, DEFAULT_SETTINGS.bassPreserve),
            0,
            1,
          ),
          bassCutoffHz: clamp(
            readNumber(base.bassCutoffHz, DEFAULT_SETTINGS.bassCutoffHz),
            80,
            300,
          ),
          pitchSemitones: normalizePitch(
            readNumber(base.pitchSemitones, DEFAULT_SETTINGS.pitchSemitones),
          ),
          formantCompensation: readBoolean(
            base.formantCompensation,
            DEFAULT_SETTINGS.formantCompensation,
          ),
          outputGain: clamp(
            readNumber(base.outputGain, DEFAULT_SETTINGS.outputGain),
            0.5,
            1.5,
          ),
        }
      : { ...DEFAULT_SETTINGS };

  const raw = input && typeof input === 'object' ? input : {};

  return {
    vocalRemovalEnabled: readBoolean(
      raw.vocalRemovalEnabled,
      safeBase.vocalRemovalEnabled,
    ),
    vocalStrength: clamp(
      readNumber(raw.vocalStrength, safeBase.vocalStrength),
      0,
      1,
    ),
    bassPreserve: clamp(
      readNumber(raw.bassPreserve, safeBase.bassPreserve),
      0,
      1,
    ),
    bassCutoffHz: clamp(
      readNumber(raw.bassCutoffHz, safeBase.bassCutoffHz),
      80,
      300,
    ),
    pitchSemitones: normalizePitch(
      readNumber(raw.pitchSemitones, safeBase.pitchSemitones),
    ),
    formantCompensation: readBoolean(
      raw.formantCompensation,
      safeBase.formantCompensation,
    ),
    outputGain: clamp(
      readNumber(raw.outputGain, safeBase.outputGain),
      0.5,
      1.5,
    ),
  };
}

export function isDefaultSettings(settings) {
  const s = sanitizeSettings(settings);
  return (
    s.vocalRemovalEnabled === DEFAULT_SETTINGS.vocalRemovalEnabled &&
    Math.abs(s.vocalStrength - DEFAULT_SETTINGS.vocalStrength) < 1e-9 &&
    Math.abs(s.bassPreserve - DEFAULT_SETTINGS.bassPreserve) < 1e-9 &&
    Math.abs(s.bassCutoffHz - DEFAULT_SETTINGS.bassCutoffHz) < 1e-9 &&
    s.pitchSemitones === DEFAULT_SETTINGS.pitchSemitones &&
    s.formantCompensation === DEFAULT_SETTINGS.formantCompensation &&
    Math.abs(s.outputGain - DEFAULT_SETTINGS.outputGain) < 1e-9
  );
}

export function hasActiveEffect(settings) {
  const s = sanitizeSettings(settings);
  return (
    s.vocalRemovalEnabled ||
    s.pitchSemitones !== 0 ||
    Math.abs(s.outputGain - DEFAULT_SETTINGS.outputGain) > 1e-6
  );
}
