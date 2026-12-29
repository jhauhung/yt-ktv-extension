import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { User } from 'firebase/auth';
import type { Firestore } from 'firebase/firestore';
import {
  Mic,
  MicOff,
  Play,
  Pause,
  SkipForward,
  Copy,
  Check,
  Link2,
  Users,
  ListMusic,
  MessageCircleHeart,
  LogOut,
  Volume2,
  VolumeX,
  Plus,
  Trash2,
  Crown,
  Radio,
  Sparkles,
  Send,
  Sliders,
  Hand,
  Laptop,
  Puzzle,
  AlertTriangle,
  RotateCcw,
} from 'lucide-react';
import {
  buildRoomInviteUrl,
  buildRtcSessionId,
  canControlRoom,
  formatKtvBadge,
  formatPitchLabel,
  normalizePitch,
  parseYouTubeVideoId,
  sanitizeKtvSettings,
} from '../roomProtocol';
import {
  addSongToQueue,
  claimWebStage,
  closeRoomAsHost,
  deleteSignal,
  leaveRoom,
  playNextInQueue,
  playQueueItem,
  removeQueueItem,
  sendReaction,
  sendSignal,
  stepDownStage,
  subscribeRoomBundle,
  toggleMicQueue,
  touchMemberPresence,
  updateRoomKtvSettings,
  updateRoomPlayback,
} from '../roomService';
import type {
  DanmakuBubble,
  PlaybackStatus,
  QueueItem,
  ReactionItem,
  RoomDoc,
  RoomMember,
  SignalDoc,
  WebRtcStatus,
} from '../types';
import { WebRtcGuestManager } from '../webrtcGuest';
import { YouTubeStage, type YTPlayerInstance } from './YouTubeStage';

type PanelTab = 'queue' | 'stage' | 'members' | 'reactions';

const QUICK_EMOJIS = ['👏', '🔥', '❤️', '🎤', '🎉', '🙌', '🎵'];

interface RoomViewProps {
  db: Firestore;
  user: User;
  roomId: string;
  onExited: (notice?: string) => void;
}

export function RoomView({ db, user, roomId, onExited }: RoomViewProps) {
  const [room, setRoom] = useState<RoomDoc | null>(null);
  const [members, setMembers] = useState<RoomMember[]>([]);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [reactions, setReactions] = useState<ReactionItem[]>([]);
  const [danmaku, setDanmaku] = useState<DanmakuBubble[]>([]);
  const [activeTab, setActiveTab] = useState<PanelTab>('queue');

  const [copiedType, setCopiedType] = useState<'id' | 'link' | null>(null);
  const [listenerVolume, setListenerVolume] = useState(0.9);
  const [manualUnmuteOverride, setManualUnmuteOverride] = useState(false);
  const [micGain, setMicGain] = useState(1.0);
  const [reverbMix, setReverbMix] = useState(0.25);

  const [songInput, setSongInput] = useState('');
  const [songTitleInput, setSongTitleInput] = useState('');
  const [songPitchInput, setSongPitchInput] = useState(0);
  const [songError, setSongError] = useState<string | null>(null);
  const [addingSong, setAddingSong] = useState(false);

  const [chatInput, setChatInput] = useState('');
  const [roomNotice, setRoomNotice] = useState<string | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const [stageBusy, setStageBusy] = useState(false);

  const [rtcStatus, setRtcStatus] = useState<WebRtcStatus>({
    role: 'idle',
    state: 'idle',
    peerCount: 0,
    singerUid: '',
    autoplayBlocked: false,
    micMuted: false,
    micActive: false,
  });

  const ytPlayerRef = useRef<YTPlayerInstance | null>(null);
  const rtcRef = useRef<WebRtcGuestManager | null>(null);
  const seenReactionIdsRef = useRef<Set<string>>(new Set());
  const reactionsInitializedRef = useRef(false);
  const processedSignalIdsRef = useRef<Set<string>>(new Set());
  const laneCounterRef = useRef(0);
  const roomLoadedOnceRef = useRef(false);

  const isHost = room?.hostUid === user.uid;
  const isMyStage = Boolean(room?.activeSingerUid && room.activeSingerUid === user.uid);
  const canControl = canControlRoom(room, user.uid);
  const inMicQueue = Boolean(room?.micQueue?.includes(user.uid));
  const listeningToLiveSinger = Boolean(
    room?.activeSingerUid && room.activeSingerUid !== user.uid,
  );
  const autoMuteYouTube = Boolean(
    listeningToLiveSinger && room?.activeSingerSource === 'extension',
  );

  // Create WebRTC manager instance for this room
  useEffect(() => {
    const manager = new WebRtcGuestManager({
      onSignalOut: (sig) => {
        void sendSignal(db, user, roomId, sig);
      },
      onStatusChange: (status) => {
        setRtcStatus(status);
      },
    });
    rtcRef.current = manager;

    return () => {
      manager.stop();
      rtcRef.current = null;
    };
  }, [db, user, roomId]);

  // Subscribe to room, members, queue, reactions, and incoming signals
  useEffect(() => {
    seenReactionIdsRef.current.clear();
    reactionsInitializedRef.current = false;
    processedSignalIdsRef.current.clear();
    roomLoadedOnceRef.current = false;

    const unsubscribe = subscribeRoomBundle(db, roomId, user.uid, {
      onRoom: (nextRoom) => {
        if (!nextRoom) {
          if (roomLoadedOnceRef.current) {
            onExited('包廂已由房主關閉。');
          } else {
            onExited(`找不到包廂 ${roomId}。`);
          }
          return;
        }
        roomLoadedOnceRef.current = true;
        setRoom(nextRoom);
      },
      onMembers: setMembers,
      onQueue: setQueue,
      onReactions: (items) => {
        setReactions(items);
        if (!reactionsInitializedRef.current) {
          for (const item of items) {
            seenReactionIdsRef.current.add(item.id);
          }
          reactionsInitializedRef.current = true;
          return;
        }
        const newlyAdded = items.filter((item) => !seenReactionIdsRef.current.has(item.id));
        if (newlyAdded.length > 0) {
          for (const item of newlyAdded) {
            seenReactionIdsRef.current.add(item.id);
          }
          const bubbles: DanmakuBubble[] = newlyAdded.map((item) => {
            const lane = laneCounterRef.current;
            laneCounterRef.current += 1;
            return {
              id: `${item.id}-${Date.now()}`,
              senderName: item.senderName,
              emoji: item.emoji,
              text: item.text,
              lane,
            };
          });
          setDanmaku((prev) => [...prev.slice(-16), ...bubbles]);
          window.setTimeout(() => {
            const ids = new Set(bubbles.map((b) => b.id));
            setDanmaku((prev) => prev.filter((b) => !ids.has(b.id)));
          }, 6800);
        }
      },
      onSignal: (signal: SignalDoc) => {
        if (processedSignalIdsRef.current.has(signal.id)) {
          return;
        }
        processedSignalIdsRef.current.add(signal.id);
        void rtcRef.current?.handleSignal(signal).finally(() => {
          void deleteSignal(db, roomId, signal.id);
        });
      },
      onError: (msg) => setRoomNotice(msg),
    });

    // Heartbeat presence every 30s
    const heartbeat = window.setInterval(() => {
      void touchMemberPresence(db, user, roomId);
    }, 30000);

    return () => {
      unsubscribe();
      window.clearInterval(heartbeat);
    };
  }, [db, roomId, user, onExited]);

  // Synchronize WebRTC role when activeSinger changes
  useEffect(() => {
    const manager = rtcRef.current;
    if (!manager || !room) {
      return;
    }

    const singerUid = room.activeSingerUid;
    if (!singerUid) {
      setManualUnmuteOverride(false);
      if (manager.getStatus().role !== 'idle') {
        manager.stop();
      }
      return;
    }

    if (singerUid === user.uid) {
      // Broadcaster is started explicitly inside handleClaimStage (with user gesture for mic)
      return;
    }

    // Another member is singing -> start or keep listener connected to singerUid
    const currentStatus = manager.getStatus();
    if (currentStatus.role !== 'listener' || currentStatus.singerUid !== singerUid) {
      setManualUnmuteOverride(false);
      manager.startListener({
        sessionId: buildRtcSessionId(room.roomId, singerUid),
        singerUid,
        volume: listenerVolume,
      });
    }
  }, [room?.activeSingerUid, room?.roomId, user.uid]);

  useEffect(() => {
    rtcRef.current?.setRemoteVolume(listenerVolume);
  }, [listenerVolume]);

  const memberMap = useMemo(() => {
    const map = new Map<string, RoomMember>();
    for (const m of members) {
      map.set(m.uid, m);
    }
    return map;
  }, [members]);

  const queuedSongs = useMemo(() => queue.filter((q) => q.status === 'queued'), [queue]);
  const playedSongs = useMemo(() => queue.filter((q) => q.status === 'played'), [queue]);

  const handleCopy = async (type: 'id' | 'link') => {
    const value =
      type === 'id' ? roomId : buildRoomInviteUrl(window.location.origin, roomId);
    try {
      await navigator.clipboard.writeText(value);
      setCopiedType(type);
      window.setTimeout(() => setCopiedType(null), 2000);
    } catch {
      setRoomNotice(`無法自動複製，請手動複製：${value}`);
    }
  };

  const handleLeave = async () => {
    rtcRef.current?.stop();
    await leaveRoom(db, user, roomId);
    onExited();
  };

  const handleCloseRoom = async () => {
    rtcRef.current?.stop();
    try {
      await closeRoomAsHost(db, roomId);
      onExited('已關閉 K 歌包廂。');
    } catch {
      setRoomNotice('關閉包廂失敗，請再試一次。');
    }
  };

  const handleLocalPlaybackChange = (status: PlaybackStatus, positionSec: number) => {
    if (!room || !canControl) return;
    void updateRoomPlayback(db, room.roomId, {
      status,
      positionSec,
      updatedAtMs: Date.now(),
      updatedByUid: user.uid,
    });
  };

  const handleTogglePlayPause = async () => {
    if (!room || !canControl || !room.currentSong.videoId) return;
    const player = ytPlayerRef.current;
    const currentPos =
      player && typeof player.getCurrentTime === 'function'
        ? player.getCurrentTime()
        : room.playback.positionSec;
    const nextStatus: PlaybackStatus = room.playback.status === 'playing' ? 'paused' : 'playing';
    await updateRoomPlayback(db, room.roomId, {
      status: nextStatus,
      positionSec: currentPos,
      updatedAtMs: Date.now(),
      updatedByUid: user.uid,
    });
  };

  const handleNextSong = async () => {
    if (!room || !canControl) return;
    await playNextInQueue(db, user, room, queue);
  };

  const handleUpdateKtv = async (patch: Partial<RoomDoc['ktvSettings']>) => {
    if (!room || !canControl) return;
    const next = sanitizeKtvSettings({ ...room.ktvSettings, ...patch });
    await updateRoomKtvSettings(db, room.roomId, next);
  };

  const handleAddSong = async (event: FormEvent) => {
    event.preventDefault();
    if (!room) return;
    const videoId = parseYouTubeVideoId(songInput);
    if (!videoId) {
      setSongError('請貼上有效的 YouTube 影片網址或 11 碼影片 ID。');
      return;
    }

    setSongError(null);
    setAddingSong(true);
    try {
      let resolvedTitle = songTitleInput.trim();
      if (!resolvedTitle) {
        try {
          const oembedRes = await fetch(
            `https://www.youtube.com/oembed?url=${encodeURIComponent(
              `https://www.youtube.com/watch?v=${videoId}`,
            )}&format=json`,
          );
          if (oembedRes.ok) {
            const data = (await oembedRes.json()) as { title?: string };
            if (data.title) {
              resolvedTitle = data.title;
            }
          }
        } catch {
          // Fallback to default sanitized title if oEmbed is blocked
        }
      }

      await addSongToQueue(db, user, room, {
        videoId,
        title: resolvedTitle,
        pitchSemitones: songPitchInput,
        autoPlayIfIdle: canControl,
      });
      setSongInput('');
      setSongTitleInput('');
      setSongPitchInput(0);
    } catch {
      setSongError('加入點歌單失敗，請稍後再試。');
    } finally {
      setAddingSong(false);
    }
  };

  const handleClaimStage = async () => {
    if (!room || !rtcRef.current) return;
    setStageBusy(true);
    setRoomNotice(null);
    try {
      const micResult = await rtcRef.current.startBroadcaster({
        sessionId: buildRtcSessionId(room.roomId, user.uid),
        micGain,
        reverbMix,
      });
      if (!micResult.ok) {
        setRoomNotice(micResult.error ?? '無法啟用麥克風。');
        return;
      }
      await claimWebStage(db, user, room.roomId);
    } catch (error) {
      rtcRef.current.stop();
      setRoomNotice(error instanceof Error ? error.message : '上麥失敗，請再試一次。');
    } finally {
      setStageBusy(false);
    }
  };

  const handleStepDown = async () => {
    if (!room) return;
    setStageBusy(true);
    try {
      if (isMyStage) {
        rtcRef.current?.stop();
      }
      await stepDownStage(db, user, room.roomId);
    } catch {
      setRoomNotice('下麥操作失敗，請再試一次。');
    } finally {
      setStageBusy(false);
    }
  };

  const handleToggleQueue = async () => {
    if (!room) return;
    setStageBusy(true);
    try {
      await toggleMicQueue(db, user, room.roomId);
    } catch (error) {
      setRoomNotice(error instanceof Error ? error.message : '排麥更新失敗。');
    } finally {
      setStageBusy(false);
    }
  };

  const handleSendEmoji = async (emoji: string) => {
    if (!room) return;
    await sendReaction(db, user, room.roomId, { emoji });
  };

  const handleSendChat = async (event: FormEvent) => {
    event.preventDefault();
    if (!room || !chatInput.trim()) return;
    const text = chatInput.trim();
    setChatInput('');
    await sendReaction(db, user, room.roomId, { text });
  };

  if (!room) {
    return (
      <main className="loading-shell">
        <div className="loading-card" role="status">
          <Radio size={28} className="spin-subtle" aria-hidden="true" />
          <p>正在連線至包廂 {roomId}...</p>
        </div>
      </main>
    );
  }

  const ktv = sanitizeKtvSettings(room.ktvSettings);

  return (
    <div className="room-shell">
      <header className="room-topbar">
        <div className="room-identity">
          <div className="brand-mark" aria-hidden="true">
            <Mic size={18} />
          </div>
          <div className="room-title-wrap">
            <h1 className="room-title">{room.name}</h1>
            <div className="room-code-row">
              <span className="room-code-badge" aria-label={`包廂代碼 ${room.roomId}`}>
                {room.roomId}
              </span>
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={() => handleCopy('id')}
                aria-label="複製包廂代碼"
              >
                {copiedType === 'id' ? <Check size={14} /> : <Copy size={14} />}
                <span>{copiedType === 'id' ? '已複製 ID' : '複製 ID'}</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={() => handleCopy('link')}
                aria-label="複製包廂邀請連結"
              >
                {copiedType === 'link' ? <Check size={14} /> : <Link2 size={14} />}
                <span>{copiedType === 'link' ? '已複製連結' : '複製邀請連結'}</span>
              </button>
            </div>
          </div>
        </div>

        <div className="room-topbar-actions">
          <span className="member-count-pill" aria-label={`目前 ${members.length || room.memberIds.length} 人在線`}>
            <Users size={15} aria-hidden="true" />
            <span>{Math.max(members.length, room.memberIds.length)} 人在線</span>
          </span>

          {isHost && !confirmClose && (
            <button
              type="button"
              className="btn btn-ghost btn-sm danger-text"
              onClick={() => setConfirmClose(true)}
            >
              關閉包廂
            </button>
          )}
          {isHost && confirmClose && (
            <div className="confirm-inline" role="alertdialog" aria-label="確認關閉包廂">
              <button type="button" className="btn btn-danger btn-xs" onClick={handleCloseRoom}>
                確認關閉
              </button>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmClose(false)}>
                取消
              </button>
            </div>
          )}

          <button type="button" className="btn btn-ghost btn-sm" onClick={handleLeave}>
            <LogOut size={15} aria-hidden="true" />
            <span>離開包廂</span>
          </button>
        </div>
      </header>

      {roomNotice && (
        <div className="room-notice-bar" role="alert">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>{roomNotice}</span>
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            onClick={() => setRoomNotice(null)}
          >
            關閉
          </button>
        </div>
      )}

      <div className="room-workspace">
        <section className="stage-column" aria-label="主舞台與播控">
          <YouTubeStage
            room={room}
            canControl={canControl}
            autoMuteForLiveSinger={autoMuteYouTube}
            manualUnmuteOverride={manualUnmuteOverride}
            onToggleManualUnmute={() => setManualUnmuteOverride((v) => !v)}
            danmaku={danmaku}
            onLocalPlaybackChange={handleLocalPlaybackChange}
            onSongEnded={() => void handleNextSong()}
            playerRefOut={ytPlayerRef}
          />

          {/* Stage Status Bar */}
          <div className="stage-status-bar">
            <div className="singer-status-cluster">
              <span
                className={`live-dot ${
                  room.activeSingerUid ? 'live-dot-active' : 'live-dot-idle'
                }`}
                aria-hidden="true"
              />
              <div className="singer-meta">
                <span className="singer-label">
                  {room.activeSingerUid ? (
                    <>
                      主唱：<strong>{room.activeSingerName || '演唱中'}</strong>
                      <span className="source-chip">
                        {room.activeSingerSource === 'extension' ? '擴充功能混音' : '網頁麥克風'}
                      </span>
                    </>
                  ) : (
                    '目前舞台空閒，歡迎上麥獻唱'
                  )}
                </span>
                <span className="song-subline">
                  {room.currentSong.videoId
                    ? `播放中：${room.currentSong.title}`
                    : '尚未播放歌曲'}
                </span>
              </div>
            </div>

            <div className="stage-audio-cluster">
              <span className="ktv-badge" title="目前包廂 KTV 音效狀態">
                <Sliders size={13} aria-hidden="true" />
                <span>{formatKtvBadge(ktv)}</span>
              </span>

              {listeningToLiveSinger && (
                <span className={`rtc-pill rtc-pill-${rtcStatus.state}`}>
                  <Radio size={13} aria-hidden="true" />
                  <span>
                    {rtcStatus.state === 'connected'
                      ? '現場音訊已連線'
                      : rtcStatus.state === 'connecting'
                        ? '連線主唱音訊中...'
                        : '等待主唱音訊'}
                  </span>
                </span>
              )}

              {rtcStatus.autoplayBlocked && (
                <button
                  type="button"
                  className="btn btn-accent btn-sm pulse-cta"
                  onClick={() => void rtcRef.current?.unlockAudio()}
                >
                  <Volume2 size={15} aria-hidden="true" />
                  <span>點擊開啟聲音</span>
                </button>
              )}

              {listeningToLiveSinger && (
                <label className="volume-slider-inline" aria-label="主唱音量">
                  {listenerVolume === 0 ? (
                    <VolumeX size={16} aria-hidden="true" />
                  ) : (
                    <Volume2 size={16} aria-hidden="true" />
                  )}
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.02}
                    value={listenerVolume}
                    onChange={(e) => setListenerVolume(Number(e.target.value))}
                    aria-label="收聽音量"
                  />
                  <span className="mono-pct">{Math.round(listenerVolume * 100)}%</span>
                </label>
              )}
            </div>
          </div>

          {/* Web Singer Mic Strip */}
          {isMyStage && (
            <div className="mic-broadcast-strip" role="region" aria-label="我的開麥控制">
              <div className="mic-strip-left">
                <span className="on-air-badge">ON AIR 開唱中</span>
                <span className="listener-count-text">
                  已連線聽眾：{rtcStatus.peerCount} 人
                </span>
              </div>
              <div className="mic-strip-controls">
                <button
                  type="button"
                  className={`btn btn-sm ${rtcStatus.micMuted ? 'btn-danger' : 'btn-secondary'}`}
                  onClick={() =>
                    rtcRef.current?.updateMicControls({ micMuted: !rtcStatus.micMuted })
                  }
                >
                  {rtcStatus.micMuted ? <MicOff size={15} /> : <Mic size={15} />}
                  <span>{rtcStatus.micMuted ? '已靜音' : '麥克風開啟'}</span>
                </button>
                <label className="mini-slider">
                  <span>麥克風</span>
                  <input
                    type="range"
                    min={0}
                    max={2}
                    step={0.05}
                    value={micGain}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setMicGain(val);
                      rtcRef.current?.updateMicControls({ micGain: val });
                    }}
                  />
                </label>
                <label className="mini-slider">
                  <span>殘響</span>
                  <input
                    type="range"
                    min={0}
                    max={0.75}
                    step={0.05}
                    value={reverbMix}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setReverbMix(val);
                      rtcRef.current?.updateMicControls({ reverbMix: val });
                    }}
                  />
                </label>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm danger-text"
                  onClick={handleStepDown}
                  disabled={stageBusy}
                >
                  下麥
                </button>
              </div>
            </div>
          )}

          {/* Host / Active Singer KTV Control Console */}
          <div className="stage-controls-card" aria-label="包廂播控與伴奏設定">
            <div className="playback-buttons">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!canControl || !room.currentSong.videoId}
                onClick={handleTogglePlayPause}
              >
                {room.playback.status === 'playing' ? (
                  <>
                    <Pause size={15} aria-hidden="true" />
                    <span>暫停</span>
                  </>
                ) : (
                  <>
                    <Play size={15} aria-hidden="true" />
                    <span>播放</span>
                  </>
                )}
              </button>

              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={!canControl || (queuedSongs.length === 0 && !room.currentSong.videoId)}
                onClick={handleNextSong}
              >
                <SkipForward size={15} aria-hidden="true" />
                <span>切下一首</span>
              </button>
            </div>

            <div className="ktv-sync-controls">
              <button
                type="button"
                role="switch"
                aria-checked={ktv.vocalRemovalEnabled}
                className={`switch-pill ${ktv.vocalRemovalEnabled ? 'switch-pill-on' : ''}`}
                disabled={!canControl}
                onClick={() =>
                  void handleUpdateKtv({ vocalRemovalEnabled: !ktv.vocalRemovalEnabled })
                }
              >
                <Sparkles size={14} aria-hidden="true" />
                <span>{ktv.vocalRemovalEnabled ? '去人聲：開' : '去人聲：關'}</span>
              </button>

              <div className="pitch-stepper" role="group" aria-label="升降 Key 控制">
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  disabled={!canControl || ktv.pitchSemitones <= -12}
                  onClick={() =>
                    void handleUpdateKtv({
                      pitchSemitones: normalizePitch(ktv.pitchSemitones - 1),
                    })
                  }
                  aria-label="降 1 Key"
                >
                  -1
                </button>
                <span className="pitch-readout">{formatPitchLabel(ktv.pitchSemitones)}</span>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  disabled={!canControl || ktv.pitchSemitones >= 12}
                  onClick={() =>
                    void handleUpdateKtv({
                      pitchSemitones: normalizePitch(ktv.pitchSemitones + 1),
                    })
                  }
                  aria-label="升 1 Key"
                >
                  +1
                </button>
                {ktv.pitchSemitones !== 0 && canControl && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    onClick={() => void handleUpdateKtv({ pitchSemitones: 0 })}
                    aria-label="重設為原調"
                    title="重設原調"
                  >
                    <RotateCcw size={13} />
                  </button>
                )}
              </div>

              {!canControl && (
                <span className="control-hint">僅房主或目前主唱可調整播控與升降 Key</span>
              )}
            </div>

            <p className="control-hint ktv-web-note">
              {room.activeSingerUid &&
              room.activeSingerUid !== user.uid &&
              room.activeSingerSource === 'extension'
                ? '目前正透過主唱端收聽即時去人聲／升降 Key 伴奏與歌聲。'
                : '提示：網頁版僅同步包廂設定；受瀏覽器安全限制，即時去人聲與升降 Key 需在 YouTube 分頁使用「YouTube KTV」Chrome 擴充功能（或由擴充功能主唱上麥廣播）。'}
            </p>
          </div>
        </section>

        {/* Right Interactive Panel */}
        <aside className="panel-column" aria-label="包廂互動面板">
          <div className="panel-tabs" role="tablist" aria-label="功能分頁">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'queue'}
              className={`panel-tab ${activeTab === 'queue' ? 'panel-tab-active' : ''}`}
              onClick={() => setActiveTab('queue')}
            >
              <ListMusic size={15} aria-hidden="true" />
              <span>點歌單</span>
              {queuedSongs.length > 0 && <span className="tab-count">{queuedSongs.length}</span>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'stage'}
              className={`panel-tab ${activeTab === 'stage' ? 'panel-tab-active' : ''}`}
              onClick={() => setActiveTab('stage')}
            >
              <Mic size={15} aria-hidden="true" />
              <span>排麥舞台</span>
              {room.micQueue.length > 0 && (
                <span className="tab-count">{room.micQueue.length}</span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'members'}
              className={`panel-tab ${activeTab === 'members' ? 'panel-tab-active' : ''}`}
              onClick={() => setActiveTab('members')}
            >
              <Users size={15} aria-hidden="true" />
              <span>成員</span>
              <span className="tab-count">{Math.max(members.length, room.memberIds.length)}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'reactions'}
              className={`panel-tab ${activeTab === 'reactions' ? 'panel-tab-active' : ''}`}
              onClick={() => setActiveTab('reactions')}
            >
              <MessageCircleHeart size={15} aria-hidden="true" />
              <span>互動</span>
            </button>
          </div>

          <div className="panel-body">
            {activeTab === 'queue' && (
              <div role="tabpanel" className="tab-pane">
                <form className="add-song-form" onSubmit={handleAddSong} noValidate>
                  <label htmlFor="yt-song-url" className="field-label">
                    貼上 YouTube 連結或影片 ID 點歌
                  </label>
                  <div className="input-row">
                    <input
                      id="yt-song-url"
                      type="text"
                      className="input"
                      placeholder="https://www.youtube.com/watch?v=..."
                      value={songInput}
                      onChange={(e) => {
                        setSongInput(e.target.value);
                        if (songError) setSongError(null);
                      }}
                    />
                    <button
                      type="submit"
                      className="btn btn-primary btn-sm shrink-0"
                      disabled={addingSong || !songInput.trim()}
                    >
                      <Plus size={16} aria-hidden="true" />
                      <span>{addingSong ? '加入中' : '點歌'}</span>
                    </button>
                  </div>
                  <div className="song-extra-row">
                    <input
                      type="text"
                      className="input input-sm"
                      placeholder="自訂歌名（選填，留空將自動擷取）"
                      maxLength={140}
                      value={songTitleInput}
                      onChange={(e) => setSongTitleInput(e.target.value)}
                    />
                    <label className="pitch-select-inline">
                      <span>預設 Key</span>
                      <select
                        className="select-sm"
                        value={songPitchInput}
                        onChange={(e) => setSongPitchInput(Number(e.target.value))}
                      >
                        {Array.from({ length: 13 }, (_, idx) => idx - 6).map((semi) => (
                          <option key={semi} value={semi}>
                            {formatPitchLabel(semi)}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  {songError && (
                    <p className="field-error" role="alert">
                      {songError}
                    </p>
                  )}
                </form>

                <div className="list-section">
                  <h3 className="list-heading">待播清單 ({queuedSongs.length})</h3>
                  {queuedSongs.length === 0 ? (
                    <p className="empty-hint">點歌單還是空的，快來點第一首歌！</p>
                  ) : (
                    <ul className="queue-list">
                      {queuedSongs.map((item, idx) => {
                        const canDelete =
                          canControl || item.requestedByUid === user.uid;
                        return (
                          <li key={item.id} className="queue-item">
                            <span className="queue-index">{idx + 1}</span>
                            <img
                              src={`https://i.ytimg.com/vi/${item.videoId}/default.jpg`}
                              alt=""
                              className="queue-thumb"
                              loading="lazy"
                            />
                            <div className="queue-info">
                              <span className="queue-title" title={item.title}>
                                {item.title}
                              </span>
                              <span className="queue-meta">
                                點歌：{item.requestedByName}
                                {item.pitchSemitones !== 0 && (
                                  <> · {formatPitchLabel(item.pitchSemitones)}</>
                                )}
                              </span>
                            </div>
                            <div className="queue-actions">
                              {canControl && (
                                <button
                                  type="button"
                                  className="icon-btn"
                                  title="立即播放"
                                  aria-label={`立即播放 ${item.title}`}
                                  onClick={() => void playQueueItem(db, user, room, item)}
                                >
                                  <Play size={14} />
                                </button>
                              )}
                              {canDelete && (
                                <button
                                  type="button"
                                  className="icon-btn icon-btn-danger"
                                  title="移除歌曲"
                                  aria-label={`移除 ${item.title}`}
                                  onClick={() => void removeQueueItem(db, room.roomId, item.id)}
                                >
                                  <Trash2 size={14} />
                                </button>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}

                  {playedSongs.length > 0 && (
                    <>
                      <h3 className="list-heading muted-heading">已播歌曲 ({playedSongs.length})</h3>
                      <ul className="queue-list queue-list-played">
                        {playedSongs.slice(-6).reverse().map((item) => (
                          <li key={item.id} className="queue-item queue-item-played">
                            <div className="queue-info">
                              <span className="queue-title">{item.title}</span>
                              <span className="queue-meta">點歌：{item.requestedByName}</span>
                            </div>
                            {canControl && (
                              <button
                                type="button"
                                className="icon-btn"
                                title="重新點播"
                                aria-label={`重新點播 ${item.title}`}
                                onClick={() => void playQueueItem(db, user, room, item)}
                              >
                                <Play size={14} />
                              </button>
                            )}
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </div>
              </div>
            )}

            {activeTab === 'stage' && (
              <div role="tabpanel" className="tab-pane">
                <div className="stage-spotlight-card">
                  <div className="spotlight-header">
                    <span className="spotlight-label">目前舞台主唱</span>
                    {room.activeSingerUid && (
                      <span className="live-pill">LIVE</span>
                    )}
                  </div>

                  {room.activeSingerUid ? (
                    <div className="spotlight-singer">
                      <div className="spotlight-name">
                        <strong>{room.activeSingerName || '演唱中'}</strong>
                        <span className="source-chip">
                          {room.activeSingerSource === 'extension' ? 'Chrome 擴充功能' : '網頁麥克風'}
                        </span>
                      </div>
                      {(isMyStage || isHost) && (
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          disabled={stageBusy}
                          onClick={handleStepDown}
                        >
                          <MicOff size={15} aria-hidden="true" />
                          <span>{isMyStage ? '結束演唱下麥' : '請主唱下麥'}</span>
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="spotlight-open">
                      <p>舞台目前空閒！直接使用網頁麥克風就能立即上麥開唱。</p>
                      <button
                        type="button"
                        className="btn btn-accent btn-full"
                        disabled={stageBusy}
                        onClick={handleClaimStage}
                      >
                        <Mic size={16} aria-hidden="true" />
                        <span>{stageBusy ? '正在啟用麥克風...' : '立即上麥開唱（網頁麥克風）'}</span>
                      </button>
                    </div>
                  )}
                </div>

                <div className="mic-queue-section">
                  <div className="section-head-row">
                    <h3 className="list-heading">排麥名單 ({room.micQueue.length})</h3>
                    {!isMyStage && (
                      <button
                        type="button"
                        className={`btn btn-xs ${inMicQueue ? 'btn-ghost danger-text' : 'btn-secondary'}`}
                        disabled={stageBusy}
                        onClick={handleToggleQueue}
                      >
                        <Hand size={14} aria-hidden="true" />
                        <span>{inMicQueue ? '退出排麥' : '我要排麥'}</span>
                      </button>
                    )}
                  </div>

                  {room.micQueue.length === 0 ? (
                    <p className="empty-hint">目前無人排麥，點選「我要排麥」預約下一位主唱。</p>
                  ) : (
                    <ol className="mic-queue-list">
                      {room.micQueue.map((uid, idx) => {
                        const member = memberMap.get(uid);
                        return (
                          <li key={uid} className="mic-queue-item">
                            <span className="queue-index">{idx + 1}</span>
                            <span className="mic-queue-name">
                              {member?.displayName || (uid === user.uid ? user.displayName || '我' : '包廂成員')}
                              {uid === user.uid && <span className="self-tag">你</span>}
                            </span>
                            {member && (
                              <span className="device-chip">
                                {member.clientType === 'extension' ? '擴充功能' : '網頁版'}
                              </span>
                            )}
                          </li>
                        );
                      })}
                    </ol>
                  )}
                </div>
              </div>
            )}

            {activeTab === 'members' && (
              <div role="tabpanel" className="tab-pane">
                <h3 className="list-heading">包廂成員 ({members.length})</h3>
                <ul className="member-list">
                  {members.map((member) => {
                    const memberIsHost = member.uid === room.hostUid;
                    const memberIsSinger = member.uid === room.activeSingerUid;
                    return (
                      <li key={member.uid} className="member-item">
                        {member.photoURL ? (
                          <img
                            src={member.photoURL}
                            alt={member.displayName}
                            className="avatar-sm"
                            referrerPolicy="no-referrer"
                          />
                        ) : (
                          <span className="avatar-fallback avatar-sm" aria-hidden="true">
                            {member.displayName.slice(0, 1).toUpperCase()}
                          </span>
                        )}
                        <div className="member-info">
                          <div className="member-name-row">
                            <span className="member-name">{member.displayName}</span>
                            {member.uid === user.uid && <span className="self-tag">你</span>}
                          </div>
                          <div className="member-badges">
                            <span className="device-chip">
                              {member.clientType === 'extension' ? (
                                <>
                                  <Puzzle size={11} aria-hidden="true" />
                                  <span>擴充功能</span>
                                </>
                              ) : (
                                <>
                                  <Laptop size={11} aria-hidden="true" />
                                  <span>網頁版</span>
                                </>
                              )}
                            </span>
                            {memberIsHost && (
                              <span className="role-chip role-chip-host">
                                <Crown size={11} aria-hidden="true" />
                                <span>房主</span>
                              </span>
                            )}
                            {memberIsSinger && (
                              <span className="role-chip role-chip-singer">
                                <Mic size={11} aria-hidden="true" />
                                <span>主唱</span>
                              </span>
                            )}
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            {activeTab === 'reactions' && (
              <div role="tabpanel" className="tab-pane reactions-pane">
                <div className="emoji-bar" role="group" aria-label="快速打氣表情">
                  {QUICK_EMOJIS.map((emoji) => (
                    <button
                      key={emoji}
                      type="button"
                      className="emoji-btn"
                      onClick={() => void handleSendEmoji(emoji)}
                      aria-label={`發送 ${emoji}`}
                    >
                      {emoji}
                    </button>
                  ))}
                </div>

                <div className="reaction-feed" aria-live="polite">
                  {reactions.length === 0 ? (
                    <p className="empty-hint">發送表情或短留言，會在舞台畫面上以彈幕飛過喔！</p>
                  ) : (
                    reactions.map((item) => (
                      <div key={item.id} className="reaction-row">
                        <span className="reaction-sender">{item.senderName}</span>
                        <span className="reaction-content">
                          {item.emoji && <span className="reaction-emoji">{item.emoji}</span>}
                          {item.text && <span>{item.text}</span>}
                        </span>
                      </div>
                    ))
                  )}
                </div>

                <form className="chat-form" onSubmit={handleSendChat}>
                  <input
                    type="text"
                    className="input"
                    maxLength={120}
                    placeholder="發送打氣彈幕（最多 120 字）..."
                    value={chatInput}
                    onChange={(e) => setChatInput(e.target.value)}
                  />
                  <button
                    type="submit"
                    className="btn btn-primary btn-sm shrink-0"
                    disabled={!chatInput.trim()}
                    aria-label="發送彈幕"
                  >
                    <Send size={15} aria-hidden="true" />
                    <span>發送</span>
                  </button>
                </form>
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
