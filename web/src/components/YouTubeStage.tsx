import { useEffect, useRef, useState } from 'react';
import { Music2, VolumeX, Volume2 } from 'lucide-react';
import { computeSyncDecision } from '../roomProtocol';
import type { DanmakuBubble, PlaybackStatus, RoomDoc } from '../types';

declare global {
  interface Window {
    YT?: {
      Player: new (
        element: HTMLElement | string,
        options: {
          videoId?: string;
          playerVars?: Record<string, string | number>;
          events?: {
            onReady?: (event: { target: YTPlayerInstance }) => void;
            onStateChange?: (event: { data: number; target: YTPlayerInstance }) => void;
          };
        },
      ) => YTPlayerInstance;
      PlayerState: {
        UNSTARTED: number;
        ENDED: number;
        PLAYING: number;
        PAUSED: number;
        BUFFERING: number;
        CUED: number;
      };
    };
    onYouTubeIframeAPIReady?: () => void;
  }
}

export interface YTPlayerInstance {
  loadVideoById(videoId: string, startSeconds?: number): void;
  cueVideoById(videoId: string, startSeconds?: number): void;
  playVideo(): void;
  pauseVideo(): void;
  seekTo(seconds: number, allowSeekAhead?: boolean): void;
  mute(): void;
  unMute(): void;
  isMuted(): boolean;
  setVolume(volume: number): void;
  getCurrentTime(): number;
  getPlayerState(): number;
  getVideoData?: () => { video_id?: string; title?: string };
  destroy(): void;
}

let ytApiPromise: Promise<void> | null = null;

function loadYouTubeIframeApi(): Promise<void> {
  if (typeof window === 'undefined') {
    return Promise.resolve();
  }
  if (window.YT && typeof window.YT.Player === 'function') {
    return Promise.resolve();
  }
  if (ytApiPromise) {
    return ytApiPromise;
  }

  ytApiPromise = new Promise<void>((resolve) => {
    const prevCallback = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof prevCallback === 'function') {
        prevCallback();
      }
      resolve();
    };

    const existing = document.querySelector<HTMLScriptElement>(
      'script[src="https://www.youtube.com/iframe_api"]',
    );
    if (!existing) {
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      document.head.appendChild(script);
    }
  });

  return ytApiPromise;
}

interface YouTubeStageProps {
  room: RoomDoc;
  canControl: boolean;
  autoMuteForLiveSinger: boolean;
  manualUnmuteOverride: boolean;
  onToggleManualUnmute: () => void;
  danmaku: DanmakuBubble[];
  onLocalPlaybackChange: (status: PlaybackStatus, positionSec: number) => void;
  onSongEnded: () => void;
  playerRefOut: React.MutableRefObject<YTPlayerInstance | null>;
}

export function YouTubeStage({
  room,
  canControl,
  autoMuteForLiveSinger,
  manualUnmuteOverride,
  onToggleManualUnmute,
  danmaku,
  onLocalPlaybackChange,
  onSongEnded,
  playerRefOut,
}: YouTubeStageProps) {
  const hostElRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<YTPlayerInstance | null>(null);
  const loadedVideoIdRef = useRef<string>('');
  const suppressUntilRef = useRef<number>(0);
  const [playerReady, setPlayerReady] = useState(false);

  const canControlRef = useRef(canControl);
  canControlRef.current = canControl;
  const onLocalPlaybackChangeRef = useRef(onLocalPlaybackChange);
  onLocalPlaybackChangeRef.current = onLocalPlaybackChange;
  const onSongEndedRef = useRef(onSongEnded);
  onSongEndedRef.current = onSongEnded;

  const videoId = room.currentSong?.videoId ?? '';
  const effectiveMuted = autoMuteForLiveSinger && !manualUnmuteOverride;

  // Initialize YT.Player once when a videoId is available
  useEffect(() => {
    let cancelled = false;
    if (!videoId || !hostElRef.current) {
      return undefined;
    }

    if (playerRef.current) {
      return undefined;
    }

    void loadYouTubeIframeApi().then(() => {
      if (cancelled || !hostElRef.current || !window.YT?.Player) {
        return;
      }
      const mountNode = document.createElement('div');
      mountNode.className = 'yt-player-mount';
      hostElRef.current.innerHTML = '';
      hostElRef.current.appendChild(mountNode);

      const player = new window.YT.Player(mountNode, {
        videoId,
        playerVars: {
          autoplay: room.playback.status === 'playing' ? 1 : 0,
          rel: 0,
          modestbranding: 1,
          playsinline: 1,
          origin: window.location.origin,
        },
        events: {
          onReady: (event) => {
            if (cancelled) return;
            playerRef.current = event.target;
            playerRefOut.current = event.target;
            loadedVideoIdRef.current = videoId;
            setPlayerReady(true);
            if (effectiveMuted) {
              event.target.mute();
            }
          },
          onStateChange: (event) => {
            if (!window.YT) return;
            const state = event.data;
            if (state === window.YT.PlayerState.ENDED) {
              if (canControlRef.current) {
                onSongEndedRef.current();
              }
              return;
            }
            if (!canControlRef.current || Date.now() < suppressUntilRef.current) {
              return;
            }
            const pos = typeof event.target.getCurrentTime === 'function' ? event.target.getCurrentTime() : 0;
            if (state === window.YT.PlayerState.PLAYING) {
              onLocalPlaybackChangeRef.current('playing', pos);
            } else if (state === window.YT.PlayerState.PAUSED) {
              onLocalPlaybackChangeRef.current('paused', pos);
            }
          },
        },
      });
      playerRef.current = player;
      playerRefOut.current = player;
    });

    return () => {
      cancelled = true;
    };
  }, [videoId]);

  // Destroy player when leaving room / unmounting
  useEffect(() => {
    return () => {
      if (playerRef.current) {
        try {
          playerRef.current.destroy();
        } catch {
          // Ignore destroy error
        }
        playerRef.current = null;
        playerRefOut.current = null;
        loadedVideoIdRef.current = '';
      }
    };
  }, [playerRefOut]);

  // Sync mute state whenever live singer WebRTC state changes
  useEffect(() => {
    const player = playerRef.current;
    if (!player || !playerReady) {
      return;
    }
    try {
      if (effectiveMuted) {
        player.mute();
      } else {
        player.unMute();
      }
    } catch {
      // Ignore YT API timing issues
    }
  }, [effectiveMuted, playerReady]);

  // Load new video & sync playback/seek on room changes
  useEffect(() => {
    const player = playerRef.current;
    if (!player || !playerReady || !videoId) {
      return;
    }

    const syncNow = () => {
      try {
        const ytState = typeof player.getPlayerState === 'function' ? player.getPlayerState() : -1;
        const localStatus: PlaybackStatus =
          ytState === 1 ? 'playing' : ytState === 2 ? 'paused' : 'idle';
        const localPos = typeof player.getCurrentTime === 'function' ? player.getCurrentTime() : 0;

        const decision = computeSyncDecision(
          { status: localStatus, positionSec: localPos },
          room.playback,
          Date.now(),
          0.45,
        );

        if (loadedVideoIdRef.current !== videoId) {
          suppressUntilRef.current = Date.now() + 1200;
          loadedVideoIdRef.current = videoId;
          if (room.playback.status === 'playing') {
            player.loadVideoById(videoId, decision.targetPositionSec);
          } else {
            player.cueVideoById(videoId, decision.targetPositionSec);
          }
          if (effectiveMuted) {
            player.mute();
          }
          return;
        }

        if (decision.shouldSeek) {
          suppressUntilRef.current = Date.now() + 900;
          player.seekTo(decision.targetPositionSec, true);
        }
        if (decision.shouldPlay) {
          suppressUntilRef.current = Date.now() + 900;
          player.playVideo();
        } else if (decision.shouldPause) {
          suppressUntilRef.current = Date.now() + 900;
          player.pauseVideo();
        }
      } catch {
        // Ignore transient player state error
      }
    };

    syncNow();
    const interval = window.setInterval(syncNow, 3000);
    return () => window.clearInterval(interval);
  }, [
    videoId,
    room.playback.status,
    room.playback.positionSec,
    room.playback.updatedAtMs,
    playerReady,
    effectiveMuted,
  ]);

  return (
    <div className="stage-video-frame">
      {videoId ? (
        <div ref={hostElRef} className="yt-player-host" />
      ) : (
        <div className="stage-empty-state">
          <div className="stage-empty-icon" aria-hidden="true">
            <Music2 size={36} />
          </div>
          <h2>包廂舞台已準備就緒</h2>
          <p>在右側「點歌單」貼上 YouTube 連結點歌，全包廂就會同步播放影片！</p>
        </div>
      )}

      {autoMuteForLiveSinger && videoId && (
        <div className="stage-mute-pill" role="status">
          {effectiveMuted ? <VolumeX size={14} aria-hidden="true" /> : <Volume2 size={14} aria-hidden="true" />}
          <span>
            {effectiveMuted
              ? '已靜音影片原聲，改播放主唱即時伴奏與歌聲'
              : '已暫時開啟影片原聲（可能與主唱伴奏重疊）'}
          </span>
          <button type="button" className="pill-action-btn" onClick={onToggleManualUnmute}>
            {effectiveMuted ? '改聽原片' : '切回靜音'}
          </button>
        </div>
      )}

      <div className="danmaku-layer" aria-hidden="true">
        {danmaku.map((item) => (
          <div
            key={item.id}
            className="danmaku-bubble"
            style={{ top: `${12 + (item.lane % 5) * 16}%` }}
          >
            {item.emoji && <span className="danmaku-emoji">{item.emoji}</span>}
            <span className="danmaku-author">{item.senderName}</span>
            {item.text && <span className="danmaku-text">{item.text}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}
