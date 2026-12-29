import { useState } from 'react';
import { CheckCircle2, AlertTriangle, LogIn, ExternalLink, Mic2 } from 'lucide-react';
import { signInWithGoogle, type FirebaseRuntime } from '../firebase';

interface ExtAuthBridgeProps {
  runtime: FirebaseRuntime | null;
  loading: boolean;
}

export function ExtAuthBridge({ runtime, loading }: ExtAuthBridgeProps) {
  const [signingIn, setSigningIn] = useState(false);
  const [successName, setSuccessName] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const searchParams =
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  const authNonce = searchParams?.get('nonce')?.trim() || '';
  const rawExtOrigin = searchParams?.get('extOrigin')?.trim() || '';
  const safeExtOrigin = /^chrome-extension:\/\/[a-p]{32}$/.test(rawExtOrigin)
    ? rawExtOrigin
    : '*';

  const hasOpener =
    typeof window !== 'undefined' && Boolean(window.opener && !window.opener.closed);
  const hasBridge = hasOpener || authNonce.length >= 8;

  const handleExtensionSignIn = async () => {
    if (!runtime?.auth) {
      setErrorMessage('登入服務尚未就緒，請稍後再試。');
      return;
    }
    if (!hasBridge) {
      setErrorMessage('找不到對應的擴充功能視窗，請從 Chrome 擴充功能側邊欄重新點選登入。');
      return;
    }

    setSigningIn(true);
    setErrorMessage(null);

    const result = await signInWithGoogle(runtime.auth);
    setSigningIn(false);

    if (!result.ok || !result.user) {
      setErrorMessage(result.errorMessage ?? 'Google 登入失敗，請再試一次。');
      return;
    }

    const payload = {
      type: 'YT_KTV_EXT_AUTH',
      nonce: authNonce || null,
      idToken: result.credential?.idToken ?? null,
      accessToken: result.credential?.accessToken ?? null,
      user: {
        uid: result.user.uid,
        displayName: result.user.displayName,
        photoURL: result.user.photoURL,
      },
    };

    let delivered = false;
    try {
      if (window.opener && !window.opener.closed) {
        window.opener.postMessage(payload, safeExtOrigin);
        delivered = true;
      }
    } catch {
      // Fall through to same-origin content-script bridge below.
    }

    try {
      if (authNonce) {
        window.postMessage(payload, window.location.origin);
        delivered = true;
      }
    } catch {
      // Ignore same-origin postMessage errors if opener already succeeded.
    }

    if (delivered) {
      setSuccessName(result.user.displayName || '歌友');
      window.setTimeout(() => {
        window.close();
      }, 600);
    } else {
      setErrorMessage('無法將登入結果傳回擴充功能，請關閉此視窗後從側邊欄再試一次。');
    }
  };

  return (
    <main className="bridge-shell">
      <section className="bridge-card" aria-labelledby="ext-auth-heading">
        <div className="brand-mark-lg" aria-hidden="true">
          <Mic2 size={28} />
        </div>
        <h1 id="ext-auth-heading" className="bridge-title">
          YouTube KTV 擴充功能 Google 登入
        </h1>
        <p className="bridge-subtitle">
          登入 Google 帳號後即可同步加入或建立好友多人 K 歌包廂，完成後將自動返回擴充功能側邊欄。
        </p>

        {loading && (
          <div className="status-notice" role="status">
            正在準備登入服務...
          </div>
        )}

        {!loading && !runtime?.configured && (
          <div className="alert-banner" role="alert">
            <AlertTriangle size={18} aria-hidden="true" />
            <span>雲端包廂設定尚未完成，請稍後再試或聯絡包廂管理員。</span>
          </div>
        )}

        {!loading && !hasBridge && (
          <div className="warning-banner" role="status">
            <AlertTriangle size={18} aria-hidden="true" />
            <div>
              <strong>請從 Chrome 擴充功能側邊欄開啟登入</strong>
              <p>
                此頁面僅供 YouTube KTV 擴充功能進行帳號驗證。請先開啟擴充功能的多人 K 歌包廂側邊欄，再點選「使用 Google 登入」。
              </p>
            </div>
          </div>
        )}

        {errorMessage && (
          <div className="alert-banner" role="alert">
            <AlertTriangle size={18} aria-hidden="true" />
            <span>{errorMessage}</span>
          </div>
        )}

        {successName ? (
          <div className="success-banner" role="status">
            <CheckCircle2 size={20} aria-hidden="true" />
            <div>
              <strong>歡迎回來，{successName}！</strong>
              <p>已完成驗證，視窗即將自動關閉並返回擴充功能...</p>
            </div>
          </div>
        ) : (
          <button
            type="button"
            className="btn btn-primary btn-lg btn-full"
            disabled={loading || signingIn || !runtime?.configured || !hasBridge}
            onClick={handleExtensionSignIn}
          >
            <LogIn size={18} aria-hidden="true" />
            <span>{signingIn ? '正在開啟 Google 登入...' : '使用 Google 帳號登入並返回擴充功能'}</span>
          </button>
        )}

        <div className="bridge-footer">
          <a href="/" className="text-link">
            <ExternalLink size={14} aria-hidden="true" />
            <span>前往網頁版 K 歌包廂大廳</span>
          </a>
        </div>
      </section>
    </main>
  );
}
