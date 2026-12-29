(() => {
  'use strict';

  const TARGET_CONTENT = 'content';
  const TARGET_BACKGROUND = 'background';
  const MSG_SYNC_YT_PLAYBACK = 'SYNC_YT_PLAYBACK';
  const MSG_YT_PLAYER_EVENT = 'YT_PLAYER_EVENT';
  const DEFAULT_DRIFT_THRESHOLD_SEC = 0.45;
  const ECHO_SUPPRESS_MS = 800;
  const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

  const boundVideos = new WeakSet();
  let suppressUntil = 0;
  let pendingCheckRaf = 0;

  function findMainVideo() {
    return (
      document.querySelector('video.html5-main-video') ||
      document.querySelector('video')
    );
  }

  function parseVideoIdFromLocation() {
    try {
      const url = new URL(window.location.href);
      const segments = url.pathname.split('/').filter(Boolean);
      let candidate = null;
      if (segments[0] === 'watch') {
        candidate = url.searchParams.get('v');
      } else if (
        segments[0] === 'shorts' ||
        segments[0] === 'live' ||
        segments[0] === 'embed'
      ) {
        candidate = segments[1] || null;
      }
      if (typeof candidate === 'string' && VIDEO_ID_RE.test(candidate)) {
        return candidate;
      }
    } catch {
      // Ignore invalid location URL.
    }
    return null;
  }

  function readCleanedTitle() {
    const raw = typeof document.title === 'string' ? document.title : '';
    return raw
      .trim()
      .replace(/^\(\d+\)\s+/, '')
      .replace(/\s+-\s+YouTube(?:\s+Music)?$/i, '')
      .trim();
  }

  function getPlayerSnapshot(video) {
    const videoId = parseVideoIdFromLocation();
    const title = readCleanedTitle();
    if (!video) {
      return {
        hasVideo: false,
        videoId,
        title,
        status: 'idle',
        positionSec: 0,
        durationSec: 0,
        muted: false,
      };
    }

    const positionSec = Number.isFinite(video.currentTime)
      ? Math.max(0, video.currentTime)
      : 0;
    const durationSec =
      Number.isFinite(video.duration) && video.duration > 0
        ? video.duration
        : 0;

    return {
      hasVideo: true,
      videoId,
      title,
      status: video.ended ? 'ended' : video.paused ? 'paused' : 'playing',
      positionSec,
      durationSec,
      muted: Boolean(video.muted),
    };
  }

  function suppressEcho(ms = ECHO_SUPPRESS_MS) {
    suppressUntil = Math.max(suppressUntil, Date.now() + ms);
  }

  async function reportPlayerEvent(eventName, video) {
    if (Date.now() < suppressUntil && eventName !== 'ended') {
      return;
    }
    const snapshot = getPlayerSnapshot(video);
    const status =
      eventName === 'ended'
        ? 'ended'
        : eventName === 'play'
          ? 'playing'
          : eventName === 'pause'
            ? 'paused'
            : snapshot.status;

    try {
      await chrome.runtime.sendMessage({
        target: TARGET_BACKGROUND,
        type: MSG_YT_PLAYER_EVENT,
        event: eventName,
        videoId: snapshot.videoId,
        title: snapshot.title,
        status,
        positionSec: snapshot.positionSec,
        durationSec: snapshot.durationSec,
      });
    } catch {
      // Expected when background or side panel is inactive.
    }
  }

  function bindVideoListeners(video) {
    if (!video || boundVideos.has(video)) {
      return;
    }
    boundVideos.add(video);

    for (const eventName of ['play', 'pause', 'seeked', 'ended']) {
      video.addEventListener(eventName, () => {
        void reportPlayerEvent(eventName, video);
      });
    }
  }

  function scheduleVideoScan() {
    if (pendingCheckRaf) {
      return;
    }
    pendingCheckRaf = requestAnimationFrame(() => {
      pendingCheckRaf = 0;
      const video = findMainVideo();
      if (video) {
        bindVideoListeners(video);
      }
    });
  }

  function seekVideoSafely(video, targetPositionSec) {
    if (
      typeof targetPositionSec !== 'number' ||
      !Number.isFinite(targetPositionSec)
    ) {
      return;
    }
    let clamped = Math.max(0, targetPositionSec);
    if (Number.isFinite(video.duration) && video.duration > 0) {
      clamped = Math.min(clamped, Math.max(0, video.duration - 0.1));
    }
    try {
      video.currentTime = clamped;
    } catch {
      // Ignore if media is not yet seekable.
    }
  }

  async function handleSyncMessage(message) {
    const video = findMainVideo();
    if (video) {
      bindVideoListeners(video);
    }

    const action = message?.action || 'getStatus';
    if (action === 'getStatus') {
      return {
        ok: true,
        ...getPlayerSnapshot(video),
      };
    }

    if (!video) {
      return {
        ok: false,
        error: '目前頁面尚未載入 YouTube 影片播放器。',
        ...getPlayerSnapshot(null),
      };
    }

    const driftThreshold =
      typeof message.driftThresholdSec === 'number' &&
      Number.isFinite(message.driftThresholdSec) &&
      message.driftThresholdSec >= 0
        ? message.driftThresholdSec
        : DEFAULT_DRIFT_THRESHOLD_SEC;

    if (action === 'setMuted') {
      video.muted = Boolean(message.muted);
      return {
        ok: true,
        ...getPlayerSnapshot(video),
      };
    }

    suppressEcho(ECHO_SUPPRESS_MS);

    if (typeof message.muted === 'boolean') {
      video.muted = message.muted;
    }

    if (action === 'seek') {
      seekVideoSafely(video, message.positionSec);
      return {
        ok: true,
        ...getPlayerSnapshot(video),
      };
    }

    if (action === 'play') {
      if (
        typeof message.positionSec === 'number' &&
        Number.isFinite(message.positionSec) &&
        Math.abs((video.currentTime || 0) - message.positionSec) > driftThreshold
      ) {
        seekVideoSafely(video, message.positionSec);
      }
      if (video.paused) {
        try {
          await video.play();
        } catch {
          // Autoplay policy may block play without user gesture.
        }
      }
      return {
        ok: true,
        ...getPlayerSnapshot(video),
      };
    }

    if (action === 'pause') {
      if (
        typeof message.positionSec === 'number' &&
        Number.isFinite(message.positionSec) &&
        Math.abs((video.currentTime || 0) - message.positionSec) > driftThreshold
      ) {
        seekVideoSafely(video, message.positionSec);
      }
      if (!video.paused) {
        video.pause();
      }
      return {
        ok: true,
        ...getPlayerSnapshot(video),
      };
    }

    // Default: action === 'sync'
    if (
      typeof message.positionSec === 'number' &&
      Number.isFinite(message.positionSec) &&
      Math.abs((video.currentTime || 0) - message.positionSec) > driftThreshold
    ) {
      seekVideoSafely(video, message.positionSec);
    }

    if (message.status === 'playing' && video.paused) {
      try {
        await video.play();
      } catch {
        // Autoplay policy may require user interaction on the YouTube tab.
      }
    } else if (message.status === 'paused' && !video.paused) {
      video.pause();
    }

    return {
      ok: true,
      ...getPlayerSnapshot(video),
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (
      message?.target !== TARGET_CONTENT ||
      message?.type !== MSG_SYNC_YT_PLAYBACK
    ) {
      return;
    }

    (async () => {
      try {
        const result = await handleSyncMessage(message);
        sendResponse(result);
      } catch (err) {
        sendResponse({
          ok: false,
          error: err?.message || '同步 YouTube 播放狀態失敗。',
        });
      }
    })();

    return true;
  });

  // Initial bind + lightweight SPA navigation re-binding (playback control only).
  scheduleVideoScan();
  window.addEventListener('yt-navigate-finish', scheduleVideoScan, {
    passive: true,
  });

  const observer = new MutationObserver(() => {
    scheduleVideoScan();
  });
  if (document.documentElement) {
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });
  }
})();
