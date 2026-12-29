import { useState, type FormEvent } from 'react';
import type { User } from 'firebase/auth';
import {
  Mic2,
  PlusCircle,
  DoorOpen,
  LogIn,
  LogOut,
  ExternalLink,
  Sparkles,
  AlertTriangle,
  Radio,
  Users,
} from 'lucide-react';
import { normalizeRoomId, isValidRoomId } from '../roomProtocol';

interface LobbyViewProps {
  user: User | null;
  configured: boolean;
  configLoading: boolean;
  initialRoomCode: string;
  busy: boolean;
  errorMessage: string | null;
  popupBlocked: boolean;
  onSignIn: () => Promise<void>;
  onSignOut: () => Promise<void>;
  onCreateRoom: (roomName: string) => Promise<void>;
  onJoinRoom: (roomCode: string) => Promise<void>;
}

export function LobbyView({
  user,
  configured,
  configLoading,
  initialRoomCode,
  busy,
  errorMessage,
  popupBlocked,
  onSignIn,
  onSignOut,
  onCreateRoom,
  onJoinRoom,
}: LobbyViewProps) {
  const [roomName, setRoomName] = useState('週末歡唱 K 歌房');
  const [roomCode, setRoomCode] = useState(() => normalizeRoomId(initialRoomCode).slice(0, 6));
  const [joinTouched, setJoinTouched] = useState(false);

  const normalizedCode = normalizeRoomId(roomCode).slice(0, 6);
  const codeValid = isValidRoomId(normalizedCode);

  const handleCreateSubmit = async (event: FormEvent) => {
    event.preventDefault();
    await onCreateRoom(roomName);
  };

  const handleJoinSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setJoinTouched(true);
    if (!codeValid) {
      return;
    }
    await onJoinRoom(normalizedCode);
  };

  return (
    <div className="lobby-shell">
      <header className="top-nav">
        <div className="brand-cluster">
          <div className="brand-mark" aria-hidden="true">
            <Mic2 size={20} />
          </div>
          <div>
            <span className="brand-name">YouTube KTV</span>
            <span className="brand-tag">多人線上包廂</span>
          </div>
        </div>

        <div className="nav-user">
          {user ? (
            <>
              <div className="user-chip">
                {user.photoURL ? (
                  <img
                    src={user.photoURL}
                    alt={user.displayName ?? '使用者頭像'}
                    className="avatar-xs"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <span className="avatar-fallback avatar-xs" aria-hidden="true">
                    {(user.displayName ?? 'K').slice(0, 1).toUpperCase()}
                  </span>
                )}
                <span className="user-chip-name">{user.displayName || 'KTV 歌友'}</span>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={onSignOut}
                disabled={busy}
              >
                <LogOut size={15} aria-hidden="true" />
                <span>登出</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={onSignIn}
              disabled={busy || configLoading || !configured}
            >
              <LogIn size={15} aria-hidden="true" />
              <span>Google 登入</span>
            </button>
          )}
        </div>
      </header>

      <main className="lobby-main">
        <section className="hero-section">
          <div className="hero-badge">
            <Sparkles size={14} aria-hidden="true" />
            <span>免安裝瀏覽器直連・與好友同步開唱</span>
          </div>
          <h1 className="hero-title">隨時開啟專屬 K 歌包廂，一起點歌、去人聲、輪流上麥</h1>
          <p className="hero-lead">
            朋友用瀏覽器點開邀請連結就能加入包廂，即時同步 YouTube 畫面、聆聽主唱去人聲伴奏與現場歌聲，還能發送彈幕打氣。
          </p>
        </section>

        {initialRoomCode && isValidRoomId(normalizeRoomId(initialRoomCode)) && (
          <div className="invite-banner" role="status">
            <Radio size={18} aria-hidden="true" />
            <div>
              <strong>已收到包廂邀請：{normalizeRoomId(initialRoomCode)}</strong>
              <p>點選下方「立即加入包廂」即可進入好友房間{user ? '。' : '（將先引導您完成 Google 登入）。'}</p>
            </div>
          </div>
        )}

        {!configLoading && !configured && (
          <div className="warning-banner" role="alert">
            <AlertTriangle size={18} aria-hidden="true" />
            <div>
              <strong>包廂連線服務準備中</strong>
              <p>系統尚未載入包廂服務設定檔，請稍後重新整理頁面。</p>
            </div>
          </div>
        )}

        {errorMessage && (
          <div className="alert-banner" role="alert">
            <AlertTriangle size={18} aria-hidden="true" />
            <div className="alert-body">
              <span>{errorMessage}</span>
              {popupBlocked && (
                <a
                  href={typeof window !== 'undefined' ? window.location.href : '/'}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-secondary btn-sm inline-open-btn"
                >
                  <ExternalLink size={14} aria-hidden="true" />
                  <span>在新分頁開啟以登入 (Open in Browser to Sign In)</span>
                </a>
              )}
            </div>
          </div>
        )}

        <div className="lobby-grid">
          <form className="lobby-card lobby-card-join" onSubmit={handleJoinSubmit} noValidate>
            <div className="card-icon card-icon-pitch" aria-hidden="true">
              <DoorOpen size={22} />
            </div>
            <h2>加入好友包廂</h2>
            <p className="card-desc">輸入好友分享的 6 碼包廂代碼，立刻同步畫面與現場歌聲。</p>

            <div className="field-group">
              <label htmlFor="join-room-code" className="field-label">
                6 碼包廂代碼
              </label>
              <input
                id="join-room-code"
                type="text"
                inputMode="text"
                autoComplete="off"
                spellCheck={false}
                maxLength={6}
                placeholder="例如：KTV89A"
                className="input input-code"
                value={roomCode}
                aria-invalid={joinTouched && !codeValid}
                onChange={(e) => {
                  setRoomCode(normalizeRoomId(e.target.value).slice(0, 6));
                }}
                onBlur={() => setJoinTouched(true)}
              />
              {joinTouched && !codeValid && (
                <p className="field-error" role="alert">
                  請輸入 6 碼英數字代碼（不含 0、1、I、O）。
                </p>
              )}
            </div>

            <button
              type="submit"
              className="btn btn-primary btn-lg btn-full"
              disabled={busy || configLoading || !configured}
            >
              <DoorOpen size={18} aria-hidden="true" />
              <span>{busy ? '正在進入包廂...' : user ? '立即加入包廂' : '使用 Google 登入並加入'}</span>
            </button>
          </form>

          <form className="lobby-card lobby-card-create" onSubmit={handleCreateSubmit} noValidate>
            <div className="card-icon card-icon-vocal" aria-hidden="true">
              <PlusCircle size={22} />
            </div>
            <h2>建立新 K 歌包廂</h2>
            <p className="card-desc">產生專屬 6 碼包廂 ID 與邀請連結，揪好友一起排麥合唱。</p>

            <div className="field-group">
              <label htmlFor="create-room-name" className="field-label">
                包廂名稱
              </label>
              <input
                id="create-room-name"
                type="text"
                maxLength={60}
                placeholder="輸入包廂名稱"
                className="input"
                value={roomName}
                onChange={(e) => setRoomName(e.target.value)}
              />
            </div>

            <button
              type="submit"
              className="btn btn-accent btn-lg btn-full"
              disabled={busy || configLoading || !configured}
            >
              <PlusCircle size={18} aria-hidden="true" />
              <span>{busy ? '正在建立包廂...' : user ? '建立包廂並取得代碼' : '使用 Google 登入並建立'}</span>
            </button>
          </form>
        </div>

        <section className="feature-strip" aria-label="包廂特色">
          <div className="feature-item">
            <Radio size={18} aria-hidden="true" />
            <div>
              <h3>同步播放不延遲</h3>
              <p>全包廂自動校準 YouTube 播放進度，換歌、暫停、拖拉即時跟上。</p>
            </div>
          </div>
          <div className="feature-item">
            <Mic2 size={18} aria-hidden="true" />
            <div>
              <h3>即時收聽去人聲與歌聲</h3>
              <p>主唱開麥時自動切換現場混音，網頁端也可一鍵搶麥開唱。</p>
            </div>
          </div>
          <div className="feature-item">
            <Users size={18} aria-hidden="true" />
            <div>
              <h3>點歌排麥＋互動彈幕</h3>
              <p>貼上 YouTube 連結就能點歌，發送表情與留言飛過舞台畫面。</p>
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}
