export const ROOM_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const ROOM_ID_REGEX = /^[A-Z2-9]{6}$/;
const MAX_ROOM_NAME_LEN = 60;
const MAX_DISPLAY_NAME_LEN = 60;
const MAX_REACTION_EMOJI_LEN = 8;
const MAX_REACTION_TEXT_LEN = 120;

function stripControlChars(input) {
  return String(input)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function generateRoomId(length = 6) {
  const safeLength =
    Number.isInteger(length) && length > 0 ? length : 6;
  const alphabetLen = ROOM_ID_ALPHABET.length;
  let result = '';

  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.getRandomValues === 'function'
  ) {
    const bytes = new Uint8Array(safeLength);
    globalThis.crypto.getRandomValues(bytes);
    for (let i = 0; i < safeLength; i += 1) {
      result += ROOM_ID_ALPHABET[bytes[i] % alphabetLen];
    }
    return result;
  }

  for (let i = 0; i < safeLength; i += 1) {
    const idx = Math.floor(Math.random() * alphabetLen);
    result += ROOM_ID_ALPHABET[idx];
  }
  return result;
}

export function normalizeRoomId(input) {
  if (typeof input !== 'string') {
    return '';
  }
  return input
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .trim();
}

export function isValidRoomId(roomId) {
  return typeof roomId === 'string' && ROOM_ID_REGEX.test(roomId);
}

export function canControlRoom(room, uid) {
  return Boolean(
    uid &&
      room &&
      (room.hostUid === uid ||
        (room.activeSingerUid && room.activeSingerUid === uid)),
  );
}

export function computeExpectedPositionSec(playback, nowMs = Date.now()) {
  if (!playback || typeof playback !== 'object') {
    return 0;
  }
  const basePos =
    typeof playback.positionSec === 'number' &&
    Number.isFinite(playback.positionSec)
      ? Math.max(0, playback.positionSec)
      : 0;

  if (playback.status === 'playing') {
    const updatedAt =
      typeof playback.updatedAtMs === 'number' &&
      Number.isFinite(playback.updatedAtMs)
        ? playback.updatedAtMs
        : nowMs;
    const elapsedSec = Math.max(0, (nowMs - updatedAt) / 1000);
    return Math.max(0, basePos + elapsedSec);
  }

  return basePos;
}

export function computeSyncDecision(
  localState,
  remotePlayback,
  nowMs = Date.now(),
  driftThresholdSec = 0.45,
) {
  const targetPositionSec = computeExpectedPositionSec(remotePlayback, nowMs);
  const remoteStatus = remotePlayback?.status ?? 'idle';

  const localPos =
    typeof localState?.positionSec === 'number' &&
    Number.isFinite(localState.positionSec)
      ? Math.max(0, localState.positionSec)
      : 0;

  let localStatus = 'paused';
  if (typeof localState?.status === 'string') {
    localStatus = localState.status;
  } else if (typeof localState?.paused === 'boolean') {
    localStatus = localState.paused ? 'paused' : 'playing';
  }

  const threshold =
    typeof driftThresholdSec === 'number' &&
    Number.isFinite(driftThresholdSec) &&
    driftThresholdSec >= 0
      ? driftThresholdSec
      : 0.45;

  if (remoteStatus === 'idle') {
    return {
      shouldSeek: false,
      targetPositionSec,
      shouldPlay: false,
      shouldPause: localStatus === 'playing',
    };
  }

  const driftSec = Math.abs(localPos - targetPositionSec);
  const shouldSeek = driftSec > 0 && driftSec >= threshold;

  if (remoteStatus === 'playing') {
    return {
      shouldSeek,
      targetPositionSec,
      shouldPlay: localStatus !== 'playing',
      shouldPause: false,
    };
  }

  if (remoteStatus === 'paused') {
    return {
      shouldSeek,
      targetPositionSec,
      shouldPlay: false,
      shouldPause: localStatus === 'playing',
    };
  }

  return {
    shouldSeek: false,
    targetPositionSec,
    shouldPlay: false,
    shouldPause: false,
  };
}

export function sanitizeRoomName(name) {
  if (typeof name !== 'string') {
    return 'K 歌包廂';
  }
  const cleaned = stripControlChars(name).slice(0, MAX_ROOM_NAME_LEN).trim();
  return cleaned || 'K 歌包廂';
}

export function sanitizeDisplayName(name) {
  if (typeof name !== 'string') {
    return '歌友';
  }
  const cleaned = stripControlChars(name).slice(0, MAX_DISPLAY_NAME_LEN).trim();
  return cleaned || '歌友';
}

export function sanitizeReaction(input = {}) {
  const raw = input && typeof input === 'object' ? input : {};
  const emoji =
    typeof raw.emoji === 'string'
      ? raw.emoji.trim().slice(0, MAX_REACTION_EMOJI_LEN)
      : '';
  const text =
    typeof raw.text === 'string'
      ? stripControlChars(raw.text).slice(0, MAX_REACTION_TEXT_LEN).trim()
      : '';
  return { emoji, text };
}

export function buildRoomInviteUrl(webAppUrl, roomId) {
  const normalizedId = normalizeRoomId(roomId);
  if (!normalizedId || typeof webAppUrl !== 'string') {
    return '';
  }
  const trimmedBase = webAppUrl.trim().replace(/\/+$/, '');
  if (!trimmedBase) {
    return '';
  }
  try {
    const parsed = new URL(trimmedBase);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return `${trimmedBase}/room/${encodeURIComponent(normalizedId)}`;
  } catch {
    return '';
  }
}
