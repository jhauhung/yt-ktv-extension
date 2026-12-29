import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithCredential,
  signOut,
  onAuthStateChanged,
} from 'firebase/auth/web-extension';
import {
  getFirestore,
  doc,
  collection,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  query,
  orderBy,
  limit,
  where,
  serverTimestamp,
  runTransaction,
} from 'firebase/firestore';
import { CLOUD_CONFIG } from '../../shared/cloud-config.js';

export const OperationType = Object.freeze({
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write',
});

const AUTH_POPUP_NAME = 'yt-ktv-auth';
const AUTH_POPUP_FEATURES = 'width=480,height=620,resizable=yes,scrollbars=yes';
const AUTH_TIMEOUT_MS = 180_000;
const AUTH_CLOSE_POLL_MS = 500;

let cachedInstances = null;

export function getWebAppUrl() {
  const raw = CLOUD_CONFIG && typeof CLOUD_CONFIG.webAppUrl === 'string'
    ? CLOUD_CONFIG.webAppUrl.trim()
    : '';
  return raw.replace(/\/+$/, '');
}

export function isFirebaseConfigured() {
  const fb = CLOUD_CONFIG?.firebase;
  return Boolean(
    fb &&
      typeof fb === 'object' &&
      typeof fb.apiKey === 'string' &&
      fb.apiKey.trim() !== '' &&
      typeof fb.projectId === 'string' &&
      fb.projectId.trim() !== '',
  );
}

export function initFirebase() {
  if (cachedInstances) {
    return cachedInstances;
  }
  if (!isFirebaseConfigured()) {
    return null;
  }

  const fbConfig = CLOUD_CONFIG.firebase;
  const app = getApps().length > 0 ? getApp() : initializeApp(fbConfig);
  const auth = getAuth(app);
  const databaseId =
    typeof fbConfig.firestoreDatabaseId === 'string' &&
    fbConfig.firestoreDatabaseId.trim() !== ''
      ? fbConfig.firestoreDatabaseId.trim()
      : undefined;
  const db = databaseId ? getFirestore(app, databaseId) : getFirestore(app);

  cachedInstances = { app, auth, db };
  return cachedInstances;
}

export function getAuthInstance() {
  return initFirebase()?.auth ?? null;
}

export function getDbInstance() {
  return initFirebase()?.db ?? null;
}

export function getCurrentUser() {
  return getAuthInstance()?.currentUser ?? null;
}

export function createFirestoreErrorInfo(error, operationType, path) {
  const auth = getAuthInstance();
  const user = auth?.currentUser ?? null;
  const providerInfo = Array.isArray(user?.providerData)
    ? user.providerData.map((provider) => ({
        providerId: provider.providerId ?? '',
        displayName: provider.displayName ?? '',
        email: provider.email ?? '',
        photoUrl: provider.photoURL ?? '',
      }))
    : [];

  return {
    error: error instanceof Error ? error.message : String(error ?? 'Unknown error'),
    code: typeof error?.code === 'string' ? error.code : '',
    operationType: operationType || OperationType.WRITE,
    path: typeof path === 'string' ? path : '',
    authInfo: {
      userId: user?.uid ?? '',
      email: user?.email ?? '',
      emailVerified: Boolean(user?.emailVerified),
      isAnonymous: Boolean(user?.isAnonymous),
      tenantId: user?.tenantId ?? null,
      providerInfo,
    },
  };
}

export function mapFirestoreErrorToMessage(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (code === 'permission-denied') {
    return '權限不足，請確認您已登入且仍在包廂內。';
  }
  if (code === 'not-found') {
    return '找不到指定的 K 歌包廂，請確認房間 ID 是否正確。';
  }
  if (code === 'unavailable') {
    return '目前連線不穩定，請稍後再試。';
  }
  if (code === 'failed-precondition') {
    return '包廂狀態已變更，請再試一次。';
  }
  if (code === 'resource-exhausted') {
    return '目前請求過於頻繁，請稍候片刻再試。';
  }
  return error instanceof Error && error.message
    ? error.message
    : '操作失敗，請稍後再試。';
}

export function handleFirestoreError(
  error,
  operationType,
  path,
  { rethrow = false } = {},
) {
  const errInfo = createFirestoreErrorInfo(error, operationType, path);
  console.error('Firestore Error:', JSON.stringify(errInfo));
  const friendlyMessage = mapFirestoreErrorToMessage(error);
  if (rethrow) {
    const wrapped = new Error(friendlyMessage);
    wrapped.code = errInfo.code;
    wrapped.firestoreErrorInfo = errInfo;
    throw wrapped;
  }
  return friendlyMessage;
}

export function subscribeAuthState(callback) {
  const instances = initFirebase();
  if (!instances) {
    queueMicrotask(() => {
      callback(null);
    });
    return () => {};
  }
  return onAuthStateChanged(instances.auth, (user) => {
    callback(user || null);
  });
}

export async function signInWithGoogleExtension() {
  const instances = initFirebase();
  if (!instances) {
    throw new Error('多人包廂服務尚未完成設定，請稍後再試。');
  }

  const webAppUrl = getWebAppUrl();
  if (!webAppUrl) {
    throw new Error('尚未設定登入頁面網址，請確認雲端服務已就緒。');
  }

  const authNonce =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;

  let authUrl = '';
  let expectedOrigin = '';
  try {
    const parsed = new URL(`${webAppUrl}/ext-auth`);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('invalid protocol');
    }
    parsed.searchParams.set('nonce', authNonce);
    if (typeof window !== 'undefined' && window.location?.origin?.startsWith('chrome-extension://')) {
      parsed.searchParams.set('extOrigin', window.location.origin);
    }
    authUrl = parsed.toString();
    expectedOrigin = parsed.origin;
  } catch {
    throw new Error('登入網址格式無效，無法啟動 Google 登入。');
  }

  const popup = window.open(authUrl, AUTH_POPUP_NAME, AUTH_POPUP_FEATURES);
  if (!popup) {
    throw new Error('無法開啟登入視窗，請確認瀏覽器未封鎖彈出式視窗。');
  }

  const authPayload = await new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      window.removeEventListener('message', onWindowMessage);
      if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
        chrome.runtime.onMessage.removeListener(onRuntimeMessage);
      }
      clearInterval(closePollTimer);
      clearTimeout(timeoutTimer);
    };

    const finishResolve = (payload) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(payload);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const handleAuthData = (data, requireNonceMatch) => {
      if (!data || typeof data !== 'object' || data.type !== 'YT_KTV_EXT_AUTH') {
        return false;
      }
      if (requireNonceMatch && data.nonce !== authNonce) {
        return false;
      }
      if (data.nonce && data.nonce !== authNonce) {
        return false;
      }
      if (data.error) {
        finishReject(new Error(String(data.error)));
        return true;
      }
      finishResolve({
        idToken: typeof data.idToken === 'string' && data.idToken ? data.idToken : null,
        accessToken:
          typeof data.accessToken === 'string' && data.accessToken
            ? data.accessToken
            : null,
      });
      return true;
    };

    const onWindowMessage = (event) => {
      if (event.origin !== expectedOrigin) {
        return;
      }
      handleAuthData(event.data, false);
    };

    const onRuntimeMessage = (message, _sender, sendResponse) => {
      if (!message || message.type !== 'YT_KTV_EXT_AUTH') {
        return;
      }
      if (handleAuthData(message, true)) {
        try {
          sendResponse({ ok: true });
        } catch {
          // Ignore response errors.
        }
      }
    };

    window.addEventListener('message', onWindowMessage);
    if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
      chrome.runtime.onMessage.addListener(onRuntimeMessage);
    }

    const closePollTimer = setInterval(() => {
      try {
        if (popup.closed) {
          finishReject(new Error('已取消 Google 登入。'));
        }
      } catch {
        // Ignore cross-origin window access error while popup is open.
      }
    }, AUTH_CLOSE_POLL_MS);

    const timeoutTimer = setTimeout(() => {
      try {
        if (!popup.closed) {
          popup.close();
        }
      } catch {
        // Ignore close failure.
      }
      finishReject(new Error('Google 登入逾時，請重新點擊登入。'));
    }, AUTH_TIMEOUT_MS);
  });

  if (!authPayload.idToken && !authPayload.accessToken) {
    throw new Error('登入憑證不完整，請重新嘗試 Google 登入。');
  }

  const credential = GoogleAuthProvider.credential(
    authPayload.idToken,
    authPayload.accessToken,
  );
  const result = await signInWithCredential(instances.auth, credential);
  return result.user;
}

export async function signOutUser() {
  const auth = getAuthInstance();
  if (!auth) return;
  await signOut(auth);
}

export {
  doc,
  collection,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  query,
  orderBy,
  limit,
  where,
  serverTimestamp,
  runTransaction,
};
