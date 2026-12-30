import type { KtvSettings, PlaybackStatus, RoomDoc, RoomPlayback } from './types';

export const ROOM_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_ID_RE = /^[A-Z2-9]{6}$/;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);

const SHORT_HOSTS = new Set(['youtu.be', 'www.youtu.be']);

export const DEFAULT_KTV_SETTINGS: Readonly<KtvSettings> = Object.freeze({
  vocalRemovalEnabled: false,
  vocalStrength: 0.85,
  bassPreserve: 0.85,
  bassCutoffHz: 160,
  pitchSemitones: 0,
  formantCompensation: false,
  outputGain: 1.0,
});

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function readNum(raw: unknown, fallback: number): number {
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

export function normalizePitch(value: number): number {
  const clamped = clamp(value, -12, 12);
  const rounded = Math.round(clamped * 2) / 2;
  return rounded === 0 ? 0 : rounded;
}

export function sanitizeKtvSettings(
  input?: Partial<KtvSettings> | null,
  base: KtvSettings = DEFAULT_KTV_SETTINGS,
): KtvSettings {
  const raw = input && typeof input === 'object' ? input : {};
  return {
    vocalRemovalEnabled:
      raw.vocalRemovalEnabled === undefined
        ? Boolean(base.vocalRemovalEnabled)
        : Boolean(raw.vocalRemovalEnabled),
    vocalStrength: clamp(readNum(raw.vocalStrength, base.vocalStrength), 0, 1),
    bassPreserve: clamp(readNum(raw.bassPreserve, base.bassPreserve), 0, 1),
    bassCutoffHz: clamp(readNum(raw.bassCutoffHz, base.bassCutoffHz), 80, 300),
    pitchSemitones: normalizePitch(readNum(raw.pitchSemitones, base.pitchSemitones)),
    formantCompensation:
      raw.formantCompensation === undefined
        ? Boolean(base.formantCompensation)
        : Boolean(raw.formantCompensation),
    outputGain: clamp(readNum(raw.outputGain, base.outputGain), 0.5, 1.5),
  };
}

export function generateRoomId(length = 6): string {
  const bytes = new Uint8Array(length);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let result = '';
  for (let i = 0; i < length; i += 1) {
    result += ROOM_ID_ALPHABET[bytes[i] % ROOM_ID_ALPHABET.length];
  }
  return result;
}

export function normalizeRoomId(input: string): string {
  return String(input ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .trim();
}

export function isValidRoomId(roomId: string): boolean {
  return ROOM_ID_RE.test(roomId);
}

export function canControlRoom(room: RoomDoc | null | undefined, uid: string | null | undefined): boolean {
  if (!room || !uid) {
    return false;
  }
  return room.hostUid === uid || (Boolean(room.activeSingerUid) && room.activeSingerUid === uid);
}

export function computeExpectedPositionSec(playback: RoomPlayback, nowMs = Date.now()): number {
  const basePos = clamp(readNum(playback.positionSec, 0), 0, 86400);
  if (playback.status !== 'playing') {
    return basePos;
  }
  const elapsedSec = Math.max(0, (nowMs - readNum(playback.updatedAtMs, nowMs)) / 1000);
  return clamp(basePos + elapsedSec, 0, 86400);
}

export interface SyncDecision {
  shouldSeek: boolean;
  targetPositionSec: number;
  shouldPlay: boolean;
  shouldPause: boolean;
}

export function computeSyncDecision(
  localState: { status: PlaybackStatus; positionSec: number },
  remotePlayback: RoomPlayback,
  nowMs = Date.now(),
  driftThresholdSec = 0.45,
): SyncDecision {
  const targetPositionSec = computeExpectedPositionSec(remotePlayback, nowMs);
  const drift = Math.abs(localState.positionSec - targetPositionSec);
  const shouldSeek = remotePlayback.status !== 'idle' && drift >= driftThresholdSec;
  const shouldPlay = remotePlayback.status === 'playing' && localState.status !== 'playing';
  const shouldPause = remotePlayback.status !== 'playing' && localState.status === 'playing';
  return {
    shouldSeek,
    targetPositionSec,
    shouldPlay,
    shouldPause,
  };
}

export function parseYouTubeVideoId(input: string): string | null {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) {
    return null;
  }
  if (VIDEO_ID_RE.test(trimmed)) {
    return trimmed;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed.startsWith('http://') || trimmed.startsWith('https://') ? trimmed : `https://${trimmed}`);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split('/').filter(Boolean);
  let candidate: string | null = null;

  if (SHORT_HOSTS.has(host)) {
    candidate = segments[0] ?? null;
  } else if (YOUTUBE_HOSTS.has(host)) {
    if (segments[0] === 'watch') {
      candidate = parsed.searchParams.get('v');
    } else if (segments[0] === 'shorts' || segments[0] === 'live' || segments[0] === 'embed') {
      candidate = segments[1] ?? null;
    }
  }

  return candidate && VIDEO_ID_RE.test(candidate) ? candidate : null;
}

export function sanitizeRoomName(name: string): string {
  const cleaned = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return cleaned || '好友歡唱包廂';
}

export function sanitizeDisplayName(name: string | null | undefined): string {
  const cleaned = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return cleaned || 'KTV 歌友';
}

export function sanitizePhotoURL(url: string | null | undefined): string {
  const trimmed = String(url ?? '').trim();
  if (!trimmed || trimmed.length > 512) {
    return '';
  }
  return trimmed.startsWith('https://') || trimmed.startsWith('http://') ? trimmed : '';
}

export function sanitizeSongTitle(title: string | null | undefined, videoId: string): string {
  const cleaned = String(title ?? '')
    .replace(/\s+/g, ' ')
    .replace(/^\(\d+\)\s+/, '')
    .replace(/\s+-\s+YouTube(?:\s+Music)?$/i, '')
    .trim()
    .slice(0, 140);
  return cleaned || `YouTube 歌曲 (${videoId})`;
}

export function sanitizeReaction(input: { emoji?: string; text?: string }): {
  emoji: string;
  text: string;
} {
  const emoji = String(input.emoji ?? '').trim().slice(0, 8);
  const text = String(input.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  return { emoji, text };
}

export function formatPitchLabel(semitones: number): string {
  const n = normalizePitch(semitones);
  if (n === 0) {
    return '原調';
  }
  return n > 0 ? `+${n} Key` : `${n} Key`;
}

export function formatKtvBadge(settings: KtvSettings): string {
  const vocalText = settings.vocalRemovalEnabled
    ? `去人聲 ${Math.round(settings.vocalStrength * 100)}%`
    : '原唱模式';
  return `${vocalText} | ${formatPitchLabel(settings.pitchSemitones)}`;
}

export function buildRoomInviteUrl(origin: string, roomId: string): string {
  const normalized = normalizeRoomId(roomId);
  const base = origin.replace(/\/+$/, '');
  return `${base}/?room=${encodeURIComponent(normalized)}`;
}

export function buildRtcSessionId(roomId: string, singerUid: string): string {
  return `${normalizeRoomId(roomId)}-${String(singerUid)}`.slice(0, 64);
}
