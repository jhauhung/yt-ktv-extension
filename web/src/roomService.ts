import type { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Firestore,
  type Unsubscribe,
} from 'firebase/firestore';
import { handleFirestoreError, OperationType } from './firebase';
import {
  DEFAULT_KTV_SETTINGS,
  generateRoomId,
  isValidRoomId,
  normalizePitch,
  normalizeRoomId,
  sanitizeDisplayName,
  sanitizeKtvSettings,
  sanitizePhotoURL,
  sanitizeReaction,
  sanitizeRoomName,
  sanitizeSongTitle,
} from './roomProtocol';
import type {
  KtvSettings,
  QueueItem,
  ReactionItem,
  RoomDoc,
  RoomMember,
  RoomPlayback,
  SignalDoc,
  SignalKind,
} from './types';

const MAX_ROOM_MEMBERS = 20;

export async function createRoom(db: Firestore, user: User, rawName: string): Promise<string> {
  const name = sanitizeRoomName(rawName);
  const hostName = sanitizeDisplayName(user.displayName);
  const photoURL = sanitizePhotoURL(user.photoURL);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const roomId = generateRoomId(6);
    const roomRef = doc(db, 'rooms', roomId);
    const memberRef = doc(db, 'rooms', roomId, 'members', user.uid);

    try {
      const existing = await getDoc(roomRef);
      if (existing.exists()) {
        continue;
      }

      const roomPayload = {
        roomId,
        name,
        hostUid: user.uid,
        hostName,
        memberIds: [user.uid],
        activeSingerUid: '',
        activeSingerName: '',
        activeSingerSource: 'none' as const,
        micQueue: [] as string[],
        currentSong: {
          videoId: '',
          title: '',
          requestedByUid: '',
          requestedByName: '',
          queueItemId: '',
        },
        playback: {
          status: 'idle' as const,
          positionSec: 0,
          updatedAtMs: Date.now(),
          updatedByUid: user.uid,
        },
        ktvSettings: { ...DEFAULT_KTV_SETTINGS },
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      await setDoc(roomRef, roomPayload);
      await setDoc(memberRef, {
        uid: user.uid,
        displayName: hostName,
        photoURL,
        clientType: 'web',
        joinedAt: serverTimestamp(),
        lastSeenAt: serverTimestamp(),
      });
      return roomId;
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `rooms/${roomId}`);
      throw error;
    }
  }

  throw new Error('無法建立唯一的包廂代碼，請再試一次。');
}

export async function joinRoom(db: Firestore, user: User, rawRoomId: string): Promise<string> {
  const roomId = normalizeRoomId(rawRoomId);
  if (!isValidRoomId(roomId)) {
    throw new Error('請輸入 6 碼英數字包廂代碼（不含 0、1、I、O）。');
  }

  const roomRef = doc(db, 'rooms', roomId);
  const memberRef = doc(db, 'rooms', roomId, 'members', user.uid);

  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(roomRef);
      if (!snap.exists()) {
        throw new Error(`找不到包廂 ${roomId}，請確認代碼是否正確或包廂已關閉。`);
      }
      const data = snap.data() as RoomDoc;
      const memberIds = Array.isArray(data.memberIds) ? data.memberIds : [];
      if (!memberIds.includes(user.uid)) {
        if (memberIds.length >= MAX_ROOM_MEMBERS) {
          throw new Error('此包廂已達 20 人上限，無法加入。');
        }
        tx.update(roomRef, {
          memberIds: [...memberIds, user.uid],
          updatedAt: serverTimestamp(),
        });
      }
    });

    const displayName = sanitizeDisplayName(user.displayName);
    const photoURL = sanitizePhotoURL(user.photoURL);
    const existingMember = await getDoc(memberRef);
    if (existingMember.exists()) {
      await updateDoc(memberRef, {
        displayName,
        photoURL,
        clientType: 'web',
        lastSeenAt: serverTimestamp(),
      });
    } else {
      await setDoc(memberRef, {
        uid: user.uid,
        displayName,
        photoURL,
        clientType: 'web',
        joinedAt: serverTimestamp(),
        lastSeenAt: serverTimestamp(),
      });
    }

    return roomId;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `rooms/${roomId}`);
    throw error;
  }
}

export async function touchMemberPresence(db: Firestore, user: User, roomId: string): Promise<void> {
  const memberRef = doc(db, 'rooms', roomId, 'members', user.uid);
  try {
    await updateDoc(memberRef, {
      displayName: sanitizeDisplayName(user.displayName),
      photoURL: sanitizePhotoURL(user.photoURL),
      clientType: 'web',
      lastSeenAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `rooms/${roomId}/members/${user.uid}`);
  }
}

export async function leaveRoom(db: Firestore, user: User, roomId: string): Promise<void> {
  const roomRef = doc(db, 'rooms', roomId);
  const memberRef = doc(db, 'rooms', roomId, 'members', user.uid);

  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(roomRef);
      if (!snap.exists()) {
        return;
      }
      const data = snap.data() as RoomDoc;
      const isHost = data.hostUid === user.uid;
      const nextMicQueue = (data.micQueue ?? []).filter((id) => id !== user.uid);
      const isSinger = data.activeSingerUid === user.uid;

      if (isHost) {
        const patch: Record<string, unknown> = {
          micQueue: nextMicQueue,
          updatedAt: serverTimestamp(),
        };
        if (isSinger) {
          patch.activeSingerUid = '';
          patch.activeSingerName = '';
          patch.activeSingerSource = 'none';
        }
        tx.update(roomRef, patch);
      } else {
        const nextMembers = (data.memberIds ?? []).filter((id) => id !== user.uid);
        const patch: Record<string, unknown> = {
          memberIds: nextMembers,
          micQueue: nextMicQueue,
          updatedAt: serverTimestamp(),
        };
        if (isSinger) {
          patch.activeSingerUid = '';
          patch.activeSingerName = '';
          patch.activeSingerSource = 'none';
        }
        tx.update(roomRef, patch);
      }
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `rooms/${roomId}`);
  }

  try {
    await deleteDoc(memberRef);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `rooms/${roomId}/members/${user.uid}`);
  }
}

export async function closeRoomAsHost(db: Firestore, roomId: string): Promise<void> {
  const roomRef = doc(db, 'rooms', roomId);
  try {
    await deleteDoc(roomRef);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `rooms/${roomId}`);
    throw error;
  }
}

export async function addSongToQueue(
  db: Firestore,
  user: User,
  room: RoomDoc,
  params: { videoId: string; title?: string; pitchSemitones?: number; autoPlayIfIdle?: boolean },
): Promise<QueueItem> {
  const queueCol = collection(db, 'rooms', room.roomId, 'queue');
  const itemRef = doc(queueCol);
  const title = sanitizeSongTitle(params.title, params.videoId);
  const requestedByName = sanitizeDisplayName(user.displayName);
  const pitchSemitones = normalizePitch(params.pitchSemitones ?? 0);

  const payload = {
    id: itemRef.id,
    videoId: params.videoId,
    title,
    requestedByUid: user.uid,
    requestedByName,
    pitchSemitones,
    status: 'queued' as const,
    createdAt: serverTimestamp(),
  };

  try {
    await setDoc(itemRef, payload);
    const created: QueueItem = {
      ...payload,
      createdAt: null,
    };

    if (params.autoPlayIfIdle && !room.currentSong?.videoId) {
      await playQueueItem(db, user, room, created);
    }

    return created;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `rooms/${room.roomId}/queue/${itemRef.id}`);
    throw error;
  }
}

export async function playQueueItem(
  db: Firestore,
  user: User,
  room: RoomDoc,
  item: QueueItem,
): Promise<void> {
  const roomRef = doc(db, 'rooms', room.roomId);
  const nextItemRef = doc(db, 'rooms', room.roomId, 'queue', item.id);

  try {
    if (room.currentSong?.queueItemId && room.currentSong.queueItemId !== item.id) {
      const prevRef = doc(db, 'rooms', room.roomId, 'queue', room.currentSong.queueItemId);
      try {
        await updateDoc(prevRef, { status: 'played' });
      } catch {
        // Previous item may have been deleted
      }
    }

    await updateDoc(nextItemRef, { status: 'playing' });
    await updateDoc(roomRef, {
      currentSong: {
        videoId: item.videoId,
        title: item.title,
        requestedByUid: item.requestedByUid,
        requestedByName: item.requestedByName,
        queueItemId: item.id,
      },
      playback: {
        status: 'playing',
        positionSec: 0,
        updatedAtMs: Date.now(),
        updatedByUid: user.uid,
      },
      ktvSettings: sanitizeKtvSettings({
        ...room.ktvSettings,
        pitchSemitones: item.pitchSemitones,
      }),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `rooms/${room.roomId}`);
    throw error;
  }
}

export async function playNextInQueue(
  db: Firestore,
  user: User,
  room: RoomDoc,
  queue: QueueItem[],
): Promise<boolean> {
  const nextSong = queue.find((item) => item.status === 'queued');
  if (nextSong) {
    await playQueueItem(db, user, room, nextSong);
    return true;
  }

  const roomRef = doc(db, 'rooms', room.roomId);
  try {
    if (room.currentSong?.queueItemId) {
      try {
        await updateDoc(doc(db, 'rooms', room.roomId, 'queue', room.currentSong.queueItemId), {
          status: 'played',
        });
      } catch {
        // Ignore if already deleted
      }
    }
    await updateDoc(roomRef, {
      currentSong: {
        videoId: '',
        title: '',
        requestedByUid: '',
        requestedByName: '',
        queueItemId: '',
      },
      playback: {
        status: 'idle',
        positionSec: 0,
        updatedAtMs: Date.now(),
        updatedByUid: user.uid,
      },
      updatedAt: serverTimestamp(),
    });
    return false;
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `rooms/${room.roomId}`);
    throw error;
  }
}

export async function removeQueueItem(db: Firestore, roomId: string, itemId: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'rooms', roomId, 'queue', itemId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `rooms/${roomId}/queue/${itemId}`);
    throw error;
  }
}

export async function updateRoomPlayback(
  db: Firestore,
  roomId: string,
  playback: RoomPlayback,
): Promise<void> {
  const roomRef = doc(db, 'rooms', roomId);
  const clampedPos = Math.min(86400, Math.max(0, Number.isFinite(playback.positionSec) ? playback.positionSec : 0));
  try {
    await updateDoc(roomRef, {
      playback: {
        status: playback.status,
        positionSec: clampedPos,
        updatedAtMs: Math.max(0, Math.round(playback.updatedAtMs)),
        updatedByUid: playback.updatedByUid,
      },
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `rooms/${roomId}`);
    throw error;
  }
}

export async function updateRoomKtvSettings(
  db: Firestore,
  roomId: string,
  settings: KtvSettings,
): Promise<void> {
  const roomRef = doc(db, 'rooms', roomId);
  try {
    await updateDoc(roomRef, {
      ktvSettings: sanitizeKtvSettings(settings),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `rooms/${roomId}`);
    throw error;
  }
}

export async function toggleMicQueue(db: Firestore, user: User, roomId: string): Promise<boolean> {
  const roomRef = doc(db, 'rooms', roomId);
  let joined = false;
  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(roomRef);
      if (!snap.exists()) {
        throw new Error('包廂不存在。');
      }
      const data = snap.data() as RoomDoc;
      const current = Array.isArray(data.micQueue) ? data.micQueue : [];
      if (current.includes(user.uid)) {
        joined = false;
        tx.update(roomRef, {
          micQueue: current.filter((uid) => uid !== user.uid),
          updatedAt: serverTimestamp(),
        });
      } else {
        if (current.length >= MAX_ROOM_MEMBERS) {
          throw new Error('排麥佇列已滿。');
        }
        joined = true;
        tx.update(roomRef, {
          micQueue: [...current, user.uid],
          updatedAt: serverTimestamp(),
        });
      }
    });
    return joined;
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `rooms/${roomId}`);
    throw error;
  }
}

export async function claimWebStage(db: Firestore, user: User, roomId: string): Promise<void> {
  const roomRef = doc(db, 'rooms', roomId);
  const displayName = sanitizeDisplayName(user.displayName);

  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(roomRef);
      if (!snap.exists()) {
        throw new Error('包廂不存在。');
      }
      const data = snap.data() as RoomDoc;
      if (data.activeSingerUid && data.activeSingerUid !== user.uid) {
        throw new Error(`目前由 ${data.activeSingerName || '其他成員'} 演唱中，請先排麥等候。`);
      }
      const nextMicQueue = (data.micQueue ?? []).filter((uid) => uid !== user.uid);
      tx.update(roomRef, {
        activeSingerUid: user.uid,
        activeSingerName: displayName,
        activeSingerSource: 'web',
        micQueue: nextMicQueue,
        updatedAt: serverTimestamp(),
      });
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `rooms/${roomId}`);
    throw error;
  }
}

export async function stepDownStage(db: Firestore, user: User, roomId: string): Promise<void> {
  const roomRef = doc(db, 'rooms', roomId);
  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(roomRef);
      if (!snap.exists()) {
        return;
      }
      const data = snap.data() as RoomDoc;
      if (data.activeSingerUid !== user.uid && data.hostUid !== user.uid) {
        return;
      }
      tx.update(roomRef, {
        activeSingerUid: '',
        activeSingerName: '',
        activeSingerSource: 'none',
        updatedAt: serverTimestamp(),
      });
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `rooms/${roomId}`);
    throw error;
  }
}

export async function sendReaction(
  db: Firestore,
  user: User,
  roomId: string,
  input: { emoji?: string; text?: string },
): Promise<void> {
  const { emoji, text } = sanitizeReaction(input);
  if (!emoji && !text) {
    return;
  }
  const reactionsCol = collection(db, 'rooms', roomId, 'reactions');
  const reactionRef = doc(reactionsCol);
  try {
    await setDoc(reactionRef, {
      id: reactionRef.id,
      senderUid: user.uid,
      senderName: sanitizeDisplayName(user.displayName),
      emoji,
      text,
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `rooms/${roomId}/reactions/${reactionRef.id}`);
    throw error;
  }
}

export async function sendSignal(
  db: Firestore,
  user: User,
  roomId: string,
  params: { toUid: string; sessionId: string; kind: SignalKind; payload: string },
): Promise<void> {
  const signalsCol = collection(db, 'rooms', roomId, 'signals');
  const signalRef = doc(signalsCol);
  const safePayload = params.payload.slice(0, 24000);
  if (!safePayload || !params.toUid || !params.sessionId) {
    return;
  }
  try {
    await setDoc(signalRef, {
      id: signalRef.id,
      fromUid: user.uid,
      toUid: params.toUid.slice(0, 128),
      sessionId: params.sessionId.slice(0, 64),
      kind: params.kind,
      payload: safePayload,
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `rooms/${roomId}/signals/${signalRef.id}`);
  }
}

export async function deleteSignal(db: Firestore, roomId: string, signalId: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'rooms', roomId, 'signals', signalId));
  } catch {
    // Ignore cleanup races
  }
}

export interface RoomSubscriptionCallbacks {
  onRoom: (room: RoomDoc | null) => void;
  onMembers: (members: RoomMember[]) => void;
  onQueue: (items: QueueItem[]) => void;
  onReactions: (items: ReactionItem[]) => void;
  onSignal: (signal: SignalDoc) => void;
  onError: (message: string) => void;
}

export function subscribeRoomBundle(
  db: Firestore,
  roomId: string,
  myUid: string,
  callbacks: RoomSubscriptionCallbacks,
): Unsubscribe {
  const unsubs: Unsubscribe[] = [];

  unsubs.push(
    onSnapshot(
      doc(db, 'rooms', roomId),
      (snap) => {
        if (!snap.exists()) {
          callbacks.onRoom(null);
          return;
        }
        callbacks.onRoom(snap.data() as RoomDoc);
      },
      (error) => {
        handleFirestoreError(error, OperationType.GET, `rooms/${roomId}`);
        callbacks.onError('無法同步包廂狀態，請檢查網路或重新加入。');
      },
    ),
  );

  unsubs.push(
    onSnapshot(
      collection(db, 'rooms', roomId, 'members'),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as RoomMember);
        callbacks.onMembers(list);
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, `rooms/${roomId}/members`);
      },
    ),
  );

  unsubs.push(
    onSnapshot(
      query(collection(db, 'rooms', roomId, 'queue'), orderBy('createdAt', 'asc')),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as QueueItem);
        callbacks.onQueue(list);
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, `rooms/${roomId}/queue`);
      },
    ),
  );

  unsubs.push(
    onSnapshot(
      query(collection(db, 'rooms', roomId, 'reactions'), orderBy('createdAt', 'desc'), limit(40)),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as ReactionItem).reverse();
        callbacks.onReactions(list);
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, `rooms/${roomId}/reactions`);
      },
    ),
  );

  unsubs.push(
    onSnapshot(
      query(collection(db, 'rooms', roomId, 'signals'), where('toUid', '==', myUid)),
      (snap) => {
        for (const change of snap.docChanges()) {
          if (change.type === 'added') {
            const signal = change.doc.data() as SignalDoc;
            callbacks.onSignal(signal);
          }
        }
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, `rooms/${roomId}/signals`);
      },
    ),
  );

  return () => {
    for (const unsub of unsubs) {
      try {
        unsub();
      } catch {
        // Ignore teardown errors
      }
    }
  };
}
