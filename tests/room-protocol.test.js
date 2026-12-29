import { describe, it, expect } from 'vitest';
import {
  ROOM_ID_ALPHABET,
  generateRoomId,
  normalizeRoomId,
  isValidRoomId,
  canControlRoom,
  computeExpectedPositionSec,
  computeSyncDecision,
  sanitizeRoomName,
  sanitizeDisplayName,
  sanitizeReaction,
  buildRoomInviteUrl,
} from '../extension/shared/room-protocol.js';

describe('Room ID helpers', () => {
  it('generateRoomId produces 6-char IDs from the unambiguous alphabet with uniqueness across 100 calls', () => {
    const allowed = new Set(ROOM_ID_ALPHABET.split(''));
    expect(allowed.has('0')).toBe(false);
    expect(allowed.has('1')).toBe(false);
    expect(allowed.has('I')).toBe(false);
    expect(allowed.has('O')).toBe(false);

    const seen = new Set();
    for (let i = 0; i < 100; i += 1) {
      const id = generateRoomId();
      expect(id).toHaveLength(6);
      expect(isValidRoomId(id)).toBe(true);
      for (const ch of id) {
        expect(allowed.has(ch)).toBe(true);
      }
      seen.add(id);
    }

    // With 32^6 > 1e9 possibilities, 100 generated IDs should all be unique
    expect(seen.size).toBe(100);
  });

  it('generateRoomId supports custom positive lengths and falls back to 6 on invalid length', () => {
    expect(generateRoomId(8)).toHaveLength(8);
    expect(generateRoomId(0)).toHaveLength(6);
    expect(generateRoomId(-3)).toHaveLength(6);
    expect(generateRoomId(2.5)).toHaveLength(6);
  });

  it('normalizeRoomId uppercases and strips whitespace and non-alphanumeric characters', () => {
    expect(normalizeRoomId('ab-cd 23')).toBe('ABCD23');
    expect(normalizeRoomId('  k7m_p9q!  ')).toBe('K7MP9Q');
    expect(normalizeRoomId('xyz789')).toBe('XYZ789');
    expect(normalizeRoomId('')).toBe('');
    expect(normalizeRoomId(null)).toBe('');
    expect(normalizeRoomId(undefined)).toBe('');
    expect(normalizeRoomId(123456)).toBe('');
  });

  it('isValidRoomId validates 6-character [A-Z2-9] room IDs strictly', () => {
    expect(isValidRoomId('ABCDEF')).toBe(true);
    expect(isValidRoomId('K7M2P9')).toBe(true);
    expect(isValidRoomId('234567')).toBe(true);

    // Invalid lengths
    expect(isValidRoomId('')).toBe(false);
    expect(isValidRoomId('ABCDE')).toBe(false);
    expect(isValidRoomId('ABCDEFG')).toBe(false);

    // Disallowed characters (lowercase, 0, 1, symbols)
    expect(isValidRoomId('abcdef')).toBe(false);
    expect(isValidRoomId('ABCDE0')).toBe(false);
    expect(isValidRoomId('ABCDE1')).toBe(false);
    expect(isValidRoomId('ABC-DE')).toBe(false);
    expect(isValidRoomId('ABC DE')).toBe(false);

    // Non-strings
    expect(isValidRoomId(null)).toBe(false);
    expect(isValidRoomId(undefined)).toBe(false);
    expect(isValidRoomId(234567)).toBe(false);
  });
});

describe('canControlRoom', () => {
  const room = {
    roomId: 'K7M2P9',
    hostUid: 'host-uid',
    activeSingerUid: 'singer-uid',
    memberIds: ['host-uid', 'singer-uid', 'member-uid'],
  };

  it('allows the room host and active singer to control the room', () => {
    expect(canControlRoom(room, 'host-uid')).toBe(true);
    expect(canControlRoom(room, 'singer-uid')).toBe(true);
  });

  it('denies regular members, null/empty uids, and null rooms', () => {
    expect(canControlRoom(room, 'member-uid')).toBe(false);
    expect(canControlRoom(room, 'outsider-uid')).toBe(false);
    expect(canControlRoom(room, '')).toBe(false);
    expect(canControlRoom(room, null)).toBe(false);
    expect(canControlRoom(room, undefined)).toBe(false);
    expect(canControlRoom(null, 'host-uid')).toBe(false);
    expect(canControlRoom(undefined, 'host-uid')).toBe(false);

    // When activeSingerUid is empty, empty uid must still be denied
    const openStageRoom = { ...room, activeSingerUid: '' };
    expect(canControlRoom(openStageRoom, '')).toBe(false);
    expect(canControlRoom(openStageRoom, 'host-uid')).toBe(true);
    expect(canControlRoom(openStageRoom, 'member-uid')).toBe(false);
  });
});

describe('computeExpectedPositionSec', () => {
  it('advances playback position by elapsed wall-clock time when playing', () => {
    const playback = {
      status: 'playing',
      positionSec: 42.5,
      updatedAtMs: 1_000_000,
    };
    expect(computeExpectedPositionSec(playback, 1_002_500)).toBeCloseTo(45.0, 6);
    // Clamps clock skew (nowMs < updatedAtMs) to 0 elapsed
    expect(computeExpectedPositionSec(playback, 999_000)).toBeCloseTo(42.5, 6);
  });

  it('returns static positionSec when paused or idle', () => {
    expect(
      computeExpectedPositionSec(
        { status: 'paused', positionSec: 30.2, updatedAtMs: 1_000_000 },
        1_010_000
      )
    ).toBeCloseTo(30.2, 6);

    expect(
      computeExpectedPositionSec(
        { status: 'idle', positionSec: 12, updatedAtMs: 1_000_000 },
        1_010_000
      )
    ).toBeCloseTo(12, 6);
  });

  it('handles null, missing, or negative inputs safely', () => {
    expect(computeExpectedPositionSec(null, 1000)).toBe(0);
    expect(computeExpectedPositionSec(undefined, 1000)).toBe(0);
    expect(
      computeExpectedPositionSec({ status: 'playing', positionSec: -5, updatedAtMs: 1000 }, 2000)
    ).toBeCloseTo(1.0, 6);
    expect(
      computeExpectedPositionSec({ status: 'paused', positionSec: NaN, updatedAtMs: 1000 }, 2000)
    ).toBe(0);
  });
});

describe('computeSyncDecision', () => {
  it('does not seek when drift is strictly below 0.45s', () => {
    const nowMs = 10_000;
    const remote = { status: 'playing', positionSec: 60.0, updatedAtMs: 9_000 }; // expected 61.0
    const decision = computeSyncDecision(
      { status: 'playing', positionSec: 60.6 }, // drift 0.4s < 0.45s
      remote,
      nowMs
    );

    expect(decision.targetPositionSec).toBeCloseTo(61.0, 6);
    expect(decision.shouldSeek).toBe(false);
    expect(decision.shouldPlay).toBe(false);
    expect(decision.shouldPause).toBe(false);
  });

  it('seeks when drift is >= 0.45s', () => {
    const nowMs = 10_000;
    const remote = { status: 'playing', positionSec: 60.0, updatedAtMs: 9_000 }; // expected 61.0

    const exactBoundary = computeSyncDecision(
      { status: 'playing', positionSec: 60.55 }, // drift = 0.45s
      remote,
      nowMs
    );
    expect(exactBoundary.shouldSeek).toBe(true);
    expect(exactBoundary.targetPositionSec).toBeCloseTo(61.0, 6);

    const largeDrift = computeSyncDecision(
      { status: 'playing', positionSec: 63.2 }, // drift = 2.2s
      remote,
      nowMs
    );
    expect(largeDrift.shouldSeek).toBe(true);
    expect(largeDrift.targetPositionSec).toBeCloseTo(61.0, 6);
    expect(largeDrift.shouldPlay).toBe(false);
    expect(largeDrift.shouldPause).toBe(false);
  });

  it('handles play, pause, and idle transitions accurately', () => {
    const nowMs = 20_000;

    // Local paused -> remote playing
    const shouldStart = computeSyncDecision(
      { status: 'paused', positionSec: 15.0 },
      { status: 'playing', positionSec: 15.0, updatedAtMs: nowMs },
      nowMs
    );
    expect(shouldStart.shouldPlay).toBe(true);
    expect(shouldStart.shouldPause).toBe(false);
    expect(shouldStart.shouldSeek).toBe(false);

    // Local playing -> remote paused (with drift)
    const shouldPauseAndSeek = computeSyncDecision(
      { paused: false, positionSec: 25.0 },
      { status: 'paused', positionSec: 20.0, updatedAtMs: nowMs - 5000 },
      nowMs
    );
    expect(shouldPauseAndSeek.shouldPlay).toBe(false);
    expect(shouldPauseAndSeek.shouldPause).toBe(true);
    expect(shouldPauseAndSeek.shouldSeek).toBe(true);
    expect(shouldPauseAndSeek.targetPositionSec).toBeCloseTo(20.0, 6);

    // Local paused -> remote paused (already paused, minimal drift)
    const alreadyPaused = computeSyncDecision(
      { paused: true, positionSec: 20.1 },
      { status: 'paused', positionSec: 20.0, updatedAtMs: nowMs },
      nowMs
    );
    expect(alreadyPaused.shouldPlay).toBe(false);
    expect(alreadyPaused.shouldPause).toBe(false);
    expect(alreadyPaused.shouldSeek).toBe(false);

    // Local playing -> remote idle
    const remoteIdle = computeSyncDecision(
      { status: 'playing', positionSec: 10.0 },
      { status: 'idle', positionSec: 0, updatedAtMs: nowMs },
      nowMs
    );
    expect(remoteIdle.shouldSeek).toBe(false);
    expect(remoteIdle.shouldPlay).toBe(false);
    expect(remoteIdle.shouldPause).toBe(true);
  });
});

describe('Sanitizers & invite URL builder', () => {
  it('sanitizeRoomName cleans control chars, enforces 60-char limit, and falls back when empty', () => {
    expect(sanitizeRoomName('  週末   KTV\n包廂\t1  ')).toBe('週末 KTV 包廂 1');
    expect(sanitizeRoomName('   ')).toBe('K 歌包廂');
    expect(sanitizeRoomName(null)).toBe('K 歌包廂');
    expect(sanitizeRoomName('A'.repeat(80))).toHaveLength(60);
  });

  it('sanitizeDisplayName cleans control chars, enforces 60-char limit, and falls back when empty', () => {
    expect(sanitizeDisplayName('  小\u0007明   唱將 ')).toBe('小 明 唱將');
    expect(sanitizeDisplayName('')).toBe('歌友');
    expect(sanitizeDisplayName(undefined)).toBe('歌友');
    expect(sanitizeDisplayName('歌'.repeat(75))).toHaveLength(60);
  });

  it('sanitizeReaction trims emoji (<= 8) and text (<= 120) safely', () => {
    expect(sanitizeReaction({ emoji: '  🔥  ', text: '  唱得\n超棒！  ' })).toEqual({
      emoji: '🔥',
      text: '唱得 超棒！',
    });

    const longReaction = sanitizeReaction({
      emoji: '1234567890',
      text: 'x'.repeat(200),
    });
    expect(longReaction.emoji.length).toBeLessThanOrEqual(8);
    expect(longReaction.text.length).toBeLessThanOrEqual(120);

    expect(sanitizeReaction(null)).toEqual({ emoji: '', text: '' });
    expect(sanitizeReaction()).toEqual({ emoji: '', text: '' });
  });

  it('buildRoomInviteUrl formats valid http/https invite URLs and rejects invalid inputs', () => {
    expect(buildRoomInviteUrl('https://ktv.example.com/', 'ab-cd23')).toBe(
      'https://ktv.example.com/room/ABCD23'
    );
    expect(buildRoomInviteUrl('http://localhost:8080///', 'k7m2p9')).toBe(
      'http://localhost:8080/room/K7M2P9'
    );

    expect(buildRoomInviteUrl('', 'K7M2P9')).toBe('');
    expect(buildRoomInviteUrl('https://ktv.example.com', '')).toBe('');
    expect(buildRoomInviteUrl('javascript:alert(1)', 'K7M2P9')).toBe('');
    expect(buildRoomInviteUrl('not a url', 'K7M2P9')).toBe('');
    expect(buildRoomInviteUrl(null, 'K7M2P9')).toBe('');
  });
});
