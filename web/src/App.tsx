import { useCallback, useEffect, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  ensureLocalhostOrigin,
  initFirebase,
  signInWithGoogle,
  signOutUser,
  type FirebaseRuntime,
} from './firebase';
import { isValidRoomId, normalizeRoomId } from './roomProtocol';
import { createRoom, joinRoom } from './roomService';
import { ExtAuthBridge } from './components/ExtAuthBridge';
import { LobbyView } from './components/LobbyView';
import { RoomView } from './components/RoomView';

function readRoomFromUrl(): string {
  if (typeof window === 'undefined') {
    return '';
  }
  const pathMatch = /^\/room\/([A-Za-z0-9]+)/i.exec(window.location.pathname);
  if (pathMatch) {
    const fromPath = normalizeRoomId(pathMatch[1]).slice(0, 6);
    if (isValidRoomId(fromPath)) {
      return fromPath;
    }
  }
  const params = new URLSearchParams(window.location.search);
  const raw = params.get('room') ?? '';
  const normalized = normalizeRoomId(raw).slice(0, 6);
  return isValidRoomId(normalized) ? normalized : '';
}

function syncRoomQueryUrl(roomId: string | null): void {
  if (typeof window === 'undefined') {
    return;
  }
  const url = new URL(window.location.href);
  if (url.pathname.startsWith('/room/')) {
    url.pathname = '/';
  }
  if (roomId) {
    url.searchParams.set('room', roomId);
  } else {
    url.searchParams.delete('room');
  }
  window.history.replaceState({}, '', url.toString());
}

export function App() {
  const [runtime, setRuntime] = useState<FirebaseRuntime | null>(null);
  const [configLoading, setConfigLoading] = useState(true);
  const [user, setUser] = useState<User | null>(null);
  const [activeRoomId, setActiveRoomId] = useState<string | null>(null);
  const [initialRoomCode] = useState<string>(() => readRoomFromUrl());

  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [popupBlocked, setPopupBlocked] = useState(false);

  const isExtAuthRoute =
    typeof window !== 'undefined' && window.location.pathname === '/ext-auth';

  useEffect(() => {
    if (ensureLocalhostOrigin()) {
      return;
    }
    let cancelled = false;
    void initFirebase().then((rt) => {
      if (cancelled) return;
      setRuntime(rt);
      setConfigLoading(false);
      if (rt.error) {
        setErrorMessage(rt.error);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Gate all authenticated room access strictly behind onAuthStateChanged
  useEffect(() => {
    const auth = runtime?.auth;
    if (!auth) {
      setUser(null);
      return undefined;
    }
    const unsubscribe = onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      if (!nextUser) {
        setActiveRoomId(null);
      }
    });
    return () => unsubscribe();
  }, [runtime?.auth]);

  const ensureSignedIn = useCallback(async (): Promise<User | null> => {
    if (!runtime?.auth) {
      setErrorMessage('包廂登入服務尚未就緒，請稍後再試。');
      return null;
    }
    if (user) {
      return user;
    }
    setPopupBlocked(false);
    setErrorMessage(null);
    const result = await signInWithGoogle(runtime.auth);
    if (!result.ok || !result.user) {
      setPopupBlocked(Boolean(result.popupBlocked));
      setErrorMessage(result.errorMessage ?? 'Google 登入失敗，請稍後再試。');
      return null;
    }
    return result.user;
  }, [runtime?.auth, user]);

  const handleSignIn = async () => {
    setBusy(true);
    try {
      await ensureSignedIn();
    } finally {
      setBusy(false);
    }
  };

  const handleSignOut = async () => {
    if (!runtime?.auth) return;
    setBusy(true);
    try {
      await signOutUser(runtime.auth);
      setActiveRoomId(null);
      syncRoomQueryUrl(null);
    } finally {
      setBusy(false);
    }
  };

  const handleCreateRoom = async (roomName: string) => {
    if (!runtime?.db) {
      setErrorMessage('包廂服務尚未就緒，請稍後再試。');
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    setPopupBlocked(false);
    try {
      const signedInUser = await ensureSignedIn();
      if (!signedInUser) return;
      const roomId = await createRoom(runtime.db, signedInUser, roomName);
      setActiveRoomId(roomId);
      syncRoomQueryUrl(roomId);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : '建立包廂失敗，請稍後再試。');
    } finally {
      setBusy(false);
    }
  };

  const handleJoinRoom = async (rawCode: string) => {
    if (!runtime?.db) {
      setErrorMessage('包廂服務尚未就緒，請稍後再試。');
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    setPopupBlocked(false);
    try {
      const signedInUser = await ensureSignedIn();
      if (!signedInUser) return;
      const roomId = await joinRoom(runtime.db, signedInUser, rawCode);
      setActiveRoomId(roomId);
      syncRoomQueryUrl(roomId);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : '加入包廂失敗，請確認代碼是否正確。');
    } finally {
      setBusy(false);
    }
  };

  const handleExitedRoom = useCallback((notice?: string) => {
    setActiveRoomId(null);
    syncRoomQueryUrl(null);
    if (notice) {
      setErrorMessage(notice);
    }
  }, []);

  if (isExtAuthRoute) {
    return <ExtAuthBridge runtime={runtime} loading={configLoading} />;
  }

  if (activeRoomId && user && runtime?.db) {
    return (
      <RoomView
        db={runtime.db}
        user={user}
        roomId={activeRoomId}
        onExited={handleExitedRoom}
      />
    );
  }

  return (
    <LobbyView
      user={user}
      configured={Boolean(runtime?.configured)}
      configLoading={configLoading}
      initialRoomCode={initialRoomCode}
      busy={busy}
      errorMessage={errorMessage}
      popupBlocked={popupBlocked}
      onSignIn={handleSignIn}
      onSignOut={handleSignOut}
      onCreateRoom={handleCreateRoom}
      onJoinRoom={handleJoinRoom}
    />
  );
}

export default App;
