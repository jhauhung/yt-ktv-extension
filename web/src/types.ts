import type { Timestamp } from 'firebase/firestore';

export type ActiveSingerSource = 'none' | 'extension' | 'web';
export type PlaybackStatus = 'idle' | 'playing' | 'paused';
export type ClientType = 'extension' | 'web';
export type QueueItemStatus = 'queued' | 'playing' | 'played';
export type SignalKind = 'offer' | 'answer' | 'ice' | 'join-request';

export interface FirebaseAppletConfig {
  configured?: boolean;
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId: string;
  measurementId?: string;
  firestoreDatabaseId?: string;
}

export interface RoomCurrentSong {
  videoId: string;
  title: string;
  requestedByUid: string;
  requestedByName: string;
  queueItemId: string;
}

export interface RoomPlayback {
  status: PlaybackStatus;
  positionSec: number;
  updatedAtMs: number;
  updatedByUid: string;
}

export interface KtvSettings {
  vocalRemovalEnabled: boolean;
  vocalStrength: number;
  bassPreserve: number;
  bassCutoffHz: number;
  pitchSemitones: number;
  formantCompensation: boolean;
  outputGain: number;
}

export interface RoomDoc {
  roomId: string;
  name: string;
  hostUid: string;
  hostName: string;
  memberIds: string[];
  activeSingerUid: string;
  activeSingerName: string;
  activeSingerSource: ActiveSingerSource;
  micQueue: string[];
  currentSong: RoomCurrentSong;
  playback: RoomPlayback;
  ktvSettings: KtvSettings;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface RoomMember {
  uid: string;
  displayName: string;
  photoURL: string;
  clientType: ClientType;
  joinedAt?: Timestamp | null;
  lastSeenAt?: Timestamp | null;
}

export interface QueueItem {
  id: string;
  videoId: string;
  title: string;
  requestedByUid: string;
  requestedByName: string;
  pitchSemitones: number;
  status: QueueItemStatus;
  createdAt?: Timestamp | null;
}

export interface ReactionItem {
  id: string;
  senderUid: string;
  senderName: string;
  emoji: string;
  text: string;
  createdAt?: Timestamp | null;
}

export interface SignalDoc {
  id: string;
  fromUid: string;
  toUid: string;
  sessionId: string;
  kind: SignalKind;
  payload: string;
  createdAt?: Timestamp | null;
}

export type WebRtcRole = 'idle' | 'listener' | 'broadcaster';
export type WebRtcConnectionState = 'idle' | 'connecting' | 'connected' | 'disconnected' | 'error';

export interface WebRtcStatus {
  role: WebRtcRole;
  state: WebRtcConnectionState;
  peerCount: number;
  singerUid: string;
  autoplayBlocked: boolean;
  micMuted: boolean;
  micActive: boolean;
  error?: string;
}

export interface DanmakuBubble {
  id: string;
  senderName: string;
  emoji: string;
  text: string;
  lane: number;
}
