const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);

const SHORT_HOSTS = new Set(['youtu.be', 'www.youtu.be']);

function safeParseUrl(url) {
  if (typeof url !== 'string' || !url.trim()) {
    return null;
  }
  try {
    return new URL(url.trim());
  } catch {
    return null;
  }
}

export function parseYouTubeVideoId(url) {
  const parsed = safeParseUrl(url);
  if (!parsed) return null;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split('/').filter(Boolean);
  let candidate = null;

  if (SHORT_HOSTS.has(host)) {
    candidate = segments[0] ?? null;
  } else if (YOUTUBE_HOSTS.has(host)) {
    if (segments[0] === 'watch') {
      candidate = parsed.searchParams.get('v');
    } else if (
      segments[0] === 'shorts' ||
      segments[0] === 'live' ||
      segments[0] === 'embed'
    ) {
      candidate = segments[1] ?? null;
    }
  }

  if (typeof candidate === 'string' && VIDEO_ID_RE.test(candidate)) {
    return candidate;
  }
  return null;
}

export function isCapturableUrl(url) {
  if (typeof url !== 'string' || !url.trim()) {
    return {
      ok: false,
      reason: '目前分頁沒有可擷取的網址。',
    };
  }

  const parsed = safeParseUrl(url);
  if (!parsed) {
    return {
      ok: false,
      reason: '無法辨識目前分頁的網址格式。',
    };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol === 'chrome:') {
    return {
      ok: false,
      reason: 'Chrome 內建系統頁面無法擷取音訊，請切換至一般網頁或 YouTube 分頁。',
    };
  }
  if (protocol === 'chrome-extension:') {
    return {
      ok: false,
      reason: '擴充功能頁面無法擷取音訊，請切換至播放音樂的網頁分頁。',
    };
  }
  if (protocol === 'edge:') {
    return {
      ok: false,
      reason: '瀏覽器系統頁面無法擷取音訊，請切換至一般網頁分頁。',
    };
  }
  if (protocol === 'about:') {
    return {
      ok: false,
      reason: '空白或系統頁面無法擷取音訊，請先開啟影片或音樂網頁。',
    };
  }

  if (protocol !== 'http:' && protocol !== 'https:' && protocol !== 'file:') {
    return {
      ok: false,
      reason: `目前頁面的協定 (${protocol}) 不支援音訊擷取。`,
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === 'chromewebstore.google.com' ||
    (host === 'chrome.google.com' &&
      (parsed.pathname === '/webstore' ||
        parsed.pathname.startsWith('/webstore/')))
  ) {
    return {
      ok: false,
      reason: 'Chrome 線上應用程式商店受瀏覽器安全限制，無法擷取音訊。',
    };
  }

  return { ok: true };
}

export function getPageKind(url) {
  const capturable = isCapturableUrl(url);
  if (!capturable.ok) {
    return 'restricted';
  }

  const parsed = safeParseUrl(url);
  if (!parsed) {
    return 'restricted';
  }

  const host = parsed.hostname.toLowerCase();
  if (host === 'music.youtube.com') {
    return 'youtube-music';
  }

  if (YOUTUBE_HOSTS.has(host) || SHORT_HOSTS.has(host)) {
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments[0] === 'shorts') {
      return 'youtube-shorts';
    }
    return 'youtube';
  }

  return 'web';
}

export function cleanYouTubeTitle(title) {
  if (typeof title !== 'string') {
    return '';
  }
  return title
    .trim()
    .replace(/^\(\d+\)\s+/, '')
    .replace(/\s+-\s+YouTube(?:\s+Music)?$/i, '')
    .trim();
}
