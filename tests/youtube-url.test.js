import { describe, it, expect } from 'vitest';
import {
  parseYouTubeVideoId,
  getPageKind,
  isCapturableUrl,
  cleanYouTubeTitle,
} from '../extension/shared/youtube.js';

describe('parseYouTubeVideoId', () => {
  it('parses standard youtube.com/watch URLs', () => {
    expect(parseYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(
      'dQw4w9WgXcQ'
    );
    expect(
      parseYouTubeVideoId('https://youtube.com/watch?v=aB3_dE5-gH9&t=42s&list=PL12345')
    ).toBe('aB3_dE5-gH9');
    expect(parseYouTubeVideoId('https://m.youtube.com/watch?v=1234567890_')).toBe(
      '1234567890_'
    );
  });

  it('parses YouTube Music, Shorts, Live, Embed, and youtu.be URLs', () => {
    expect(
      parseYouTubeVideoId('https://music.youtube.com/watch?v=dQw4w9WgXcQ&feature=share')
    ).toBe('dQw4w9WgXcQ');
    expect(parseYouTubeVideoId('https://www.youtube.com/shorts/abcdefghijk')).toBe(
      'abcdefghijk'
    );
    expect(
      parseYouTubeVideoId('https://www.youtube.com/live/AbCdEfGhIjK?si=token123')
    ).toBe('AbCdEfGhIjK');
    expect(parseYouTubeVideoId('https://www.youtube.com/embed/ZyXwVuTsRqP')).toBe(
      'ZyXwVuTsRqP'
    );
    expect(parseYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ?t=15')).toBe(
      'dQw4w9WgXcQ'
    );
  });

  it('returns null for invalid video IDs, non-video YouTube pages, and other sites', () => {
    expect(parseYouTubeVideoId('https://www.youtube.com/watch?v=short')).toBeNull();
    expect(parseYouTubeVideoId('https://www.youtube.com/watch?v=123456789012')).toBeNull();
    expect(parseYouTubeVideoId('https://www.youtube.com/watch?v=abc$efg*ijk')).toBeNull();
    expect(parseYouTubeVideoId('https://www.youtube.com/watch')).toBeNull();
    expect(parseYouTubeVideoId('https://www.youtube.com/')).toBeNull();
    expect(parseYouTubeVideoId('https://www.youtube.com/shorts/too_short')).toBeNull();
    expect(parseYouTubeVideoId('https://youtu.be/bad')).toBeNull();
    expect(parseYouTubeVideoId('https://example.com/watch?v=dQw4w9WgXcQ')).toBeNull();
    expect(parseYouTubeVideoId('chrome://extensions')).toBeNull();
    expect(parseYouTubeVideoId('')).toBeNull();
    expect(parseYouTubeVideoId(null)).toBeNull();
    expect(parseYouTubeVideoId(undefined)).toBeNull();
    expect(parseYouTubeVideoId('not-a-valid-url')).toBeNull();
  });
});

describe('getPageKind', () => {
  it('classifies YouTube variants correctly', () => {
    expect(getPageKind('https://music.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(
      'youtube-music'
    );
    expect(getPageKind('https://www.youtube.com/shorts/abcdefghijk')).toBe(
      'youtube-shorts'
    );
    expect(getPageKind('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('youtube');
    expect(getPageKind('https://www.youtube.com/live/AbCdEfGhIjK')).toBe('youtube');
    expect(getPageKind('https://youtu.be/dQw4w9WgXcQ')).toBe('youtube');
    expect(getPageKind('https://m.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('youtube');
  });

  it('classifies general websites and restricted browser pages correctly', () => {
    expect(getPageKind('https://open.spotify.com/track/123')).toBe('web');
    expect(getPageKind('https://vimeo.com/123456')).toBe('web');
    expect(getPageKind('http://localhost:8080/audio.html')).toBe('web');

    expect(getPageKind('chrome://extensions')).toBe('restricted');
    expect(getPageKind('chrome-extension://abcdefghijklmnop/popup.html')).toBe(
      'restricted'
    );
    expect(getPageKind('edge://settings')).toBe('restricted');
    expect(getPageKind('about:blank')).toBe('restricted');
    expect(getPageKind('https://chromewebstore.google.com/detail/test/abc')).toBe(
      'restricted'
    );
    expect(getPageKind('https://chrome.google.com/webstore/detail/test/abc')).toBe(
      'restricted'
    );
  });
});

describe('isCapturableUrl', () => {
  it('allows http, https, and file URLs on normal sites', () => {
    expect(isCapturableUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toEqual({
      ok: true,
    });
    expect(isCapturableUrl('https://music.youtube.com/watch?v=dQw4w9WgXcQ')).toEqual({
      ok: true,
    });
    expect(isCapturableUrl('http://example.com/music')).toEqual({ ok: true });
    expect(isCapturableUrl('file:///home/user/song.mp3')).toEqual({ ok: true });
  });

  it('rejects browser-internal pages, extension pages, and Chrome Web Store with a reason', () => {
    const blockedUrls = [
      'chrome://settings',
      'chrome://extensions',
      'chrome-extension://abcdefghijklmnop/popup.html',
      'edge://settings',
      'about:blank',
      'https://chromewebstore.google.com/detail/foo/bar',
      'https://chrome.google.com/webstore/detail/foo/bar',
      '',
      null,
    ];

    for (const url of blockedUrls) {
      const result = isCapturableUrl(url);
      expect(result.ok).toBe(false);
      expect(typeof result.reason).toBe('string');
      expect(result.reason.length).toBeGreaterThan(0);
    }
  });
});

describe('cleanYouTubeTitle', () => {
  it('strips notification count prefix and YouTube/YouTube Music suffix', () => {
    expect(cleanYouTubeTitle('(3) 周杰倫 - 晴天 - YouTube')).toBe('周杰倫 - 晴天');
    expect(cleanYouTubeTitle('(12) 告白氣球 - YouTube Music')).toBe('告白氣球');
    expect(cleanYouTubeTitle('Rick Astley - Never Gonna Give You Up - YouTube')).toBe(
      'Rick Astley - Never Gonna Give You Up'
    );
    expect(cleanYouTubeTitle('My Track - YouTube Music')).toBe('My Track');
    expect(cleanYouTubeTitle('General Web Page Title')).toBe('General Web Page Title');
  });

  it('handles empty or nullish titles gracefully', () => {
    expect(cleanYouTubeTitle('')).toBe('');
    expect(cleanYouTubeTitle('   ')).toBe('');
    expect(cleanYouTubeTitle(null)).toBe('');
    expect(cleanYouTubeTitle(undefined)).toBe('');
  });
});
