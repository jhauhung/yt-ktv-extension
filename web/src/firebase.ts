import { initializeApp, getApps, type FirebaseApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  type Auth,
  type OAuthCredential,
  type User,
} from 'firebase/auth';
import { getFirestore, type Firestore } from 'firebase/firestore';
import type { FirebaseAppletConfig } from './types';

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
    emailVerified: boolean | undefined;
    isAnonymous: boolean | undefined;
    providerInfo: Array<{
      providerId: string;
      displayName: string | null;
      email: string | null;
      photoUrl: string | null;
    }>;
  };
}

export interface FirebaseRuntime {
  configured: boolean;
  app: FirebaseApp | null;
  auth: Auth | null;
  db: Firestore | null;
  config: FirebaseAppletConfig | null;
  error?: string;
}

export interface GoogleSignInResult {
  ok: boolean;
  user?: User;
  credential?: OAuthCredential | null;
  popupBlocked?: boolean;
  errorCode?: string;
  errorMessage?: string;
}

let cachedRuntime: FirebaseRuntime | null = null;
let initPromise: Promise<FirebaseRuntime> | null = null;

/**
 * Guard 127.0.0.1 -> localhost so Firebase Auth authorized domains match reliably.
 */
export function ensureLocalhostOrigin(): boolean {
  if (typeof window !== 'undefined' && window.location.hostname === '127.0.0.1') {
    const nextUrl = new URL(window.location.href);
    nextUrl.hostname = 'localhost';
    window.location.replace(nextUrl.toString());
    return true;
  }
  return false;
}

export function isEmbeddedIframe(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

export function getCachedAuth(): Auth | null {
  return cachedRuntime?.auth ?? null;
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): FirestoreErrorInfo {
  const auth = getCachedAuth();
  const user = auth?.currentUser;
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {
      userId: user?.uid,
      email: user?.email,
      emailVerified: user?.emailVerified,
      isAnonymous: user?.isAnonymous,
      providerInfo:
        user?.providerData.map((provider) => ({
          providerId: provider.providerId,
          displayName: provider.displayName,
          email: provider.email,
          photoUrl: provider.photoURL,
        })) ?? [],
    },
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  return errInfo;
}

export async function initFirebase(forceReload = false): Promise<FirebaseRuntime> {
  if (cachedRuntime && !forceReload) {
    return cachedRuntime;
  }
  if (initPromise && !forceReload) {
    return initPromise;
  }

  initPromise = (async (): Promise<FirebaseRuntime> => {
    try {
      const response = await fetch('/api/config', { cache: 'no-store' });
      if (!response.ok) {
        throw new Error(`無法載入系統設定 (HTTP ${response.status})`);
      }
      const data = (await response.json()) as Partial<FirebaseAppletConfig>;
      if (!data || data.configured === false || !data.apiKey || !data.projectId || !data.appId) {
        cachedRuntime = {
          configured: false,
          app: null,
          auth: null,
          db: null,
          config: null,
        };
        return cachedRuntime;
      }

      const config = data as FirebaseAppletConfig;
      const existing = getApps()[0];
      const app =
        existing ??
        initializeApp({
          apiKey: config.apiKey,
          authDomain: config.authDomain,
          projectId: config.projectId,
          storageBucket: config.storageBucket,
          messagingSenderId: config.messagingSenderId,
          appId: config.appId,
          measurementId: config.measurementId,
        });

      const auth = getAuth(app);
      const db = config.firestoreDatabaseId
        ? getFirestore(app, config.firestoreDatabaseId)
        : getFirestore(app);

      cachedRuntime = {
        configured: true,
        app,
        auth,
        db,
        config,
      };
      return cachedRuntime;
    } catch (error) {
      const message = error instanceof Error ? error.message : '初始化連線服務失敗';
      cachedRuntime = {
        configured: false,
        app: null,
        auth: null,
        db: null,
        config: null,
        error: message,
      };
      return cachedRuntime;
    } finally {
      initPromise = null;
    }
  })();

  return initPromise;
}

export async function signInWithGoogle(auth: Auth): Promise<GoogleSignInResult> {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });

  try {
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    return {
      ok: true,
      user: result.user,
      credential,
    };
  } catch (error: unknown) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code?: unknown }).code ?? '')
        : '';
    const embedded = isEmbeddedIframe();
    const popupBlocked =
      embedded ||
      code === 'auth/popup-blocked' ||
      code === 'auth/cancelled-popup-request' ||
      code === 'auth/operation-not-supported-in-this-environment';

    let errorMessage = 'Google 登入失敗，請稍後再試。';
    if (code === 'auth/popup-closed-by-user') {
      errorMessage = '已取消登入視窗，若要建立或加入包廂請重新登入。';
    } else if (popupBlocked) {
      errorMessage = '瀏覽器封鎖了登入視窗，或在內嵌預覽中無法彈出視窗，請在新分頁開啟後登入。';
    } else if (code === 'auth/unauthorized-domain') {
      errorMessage = '目前網域尚未完成登入授權，請稍後再試或改用正式包廂網址。';
    } else if (error instanceof Error && error.message) {
      errorMessage = error.message;
    }

    return {
      ok: false,
      popupBlocked,
      errorCode: code,
      errorMessage,
    };
  }
}

export async function signOutUser(auth: Auth): Promise<void> {
  await signOut(auth);
}
