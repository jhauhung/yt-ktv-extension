import { MAX_SAVED_SONGS, sanitizeSettings } from './constants.js';

export const STORAGE_KEY = 'songMemory';

function normalizeEntry(videoId, raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  return {
    videoId,
    title: typeof raw.title === 'string' ? raw.title : '',
    settings: sanitizeSettings(raw.settings),
    updatedAt:
      typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
        ? raw.updatedAt
        : 0,
  };
}

export function createSongMemoryStore(storageArea) {
  async function readMap() {
    const result = await storageArea.get(STORAGE_KEY);
    const map = result?.[STORAGE_KEY];
    if (!map || typeof map !== 'object' || Array.isArray(map)) {
      return {};
    }
    return { ...map };
  }

  async function get(videoId) {
    if (typeof videoId !== 'string' || !videoId.trim()) {
      return null;
    }
    const map = await readMap();
    const raw = map[videoId];
    return normalizeEntry(videoId, raw);
  }

  async function save(videoId, title, settings, now = Date.now()) {
    if (typeof videoId !== 'string' || !videoId.trim()) {
      return null;
    }
    const map = await readMap();
    const timestamp =
      typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
    const entry = {
      videoId,
      title: typeof title === 'string' ? title : '',
      settings: sanitizeSettings(settings),
      updatedAt: timestamp,
    };

    map[videoId] = entry;

    const keys = Object.keys(map);
    let nextMap = map;
    if (keys.length > MAX_SAVED_SONGS) {
      const sorted = keys
        .map((id) => normalizeEntry(id, map[id]))
        .filter(Boolean)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, MAX_SAVED_SONGS);

      nextMap = {};
      for (const item of sorted) {
        nextMap[item.videoId] = item;
      }
    }

    await storageArea.set({ [STORAGE_KEY]: nextMap });
    return entry;
  }

  async function remove(videoId) {
    if (typeof videoId !== 'string' || !videoId.trim()) {
      return;
    }
    const map = await readMap();
    if (!Object.prototype.hasOwnProperty.call(map, videoId)) {
      return;
    }
    delete map[videoId];
    await storageArea.set({ [STORAGE_KEY]: map });
  }

  async function listRecent(limit = 20) {
    const map = await readMap();
    const entries = Object.keys(map)
      .map((id) => normalizeEntry(id, map[id]))
      .filter(Boolean)
      .sort((a, b) => b.updatedAt - a.updatedAt);

    if (typeof limit === 'number' && Number.isFinite(limit) && limit >= 0) {
      return entries.slice(0, limit);
    }
    return entries;
  }

  return {
    get,
    save,
    remove,
    listRecent,
  };
}

function getDefaultStore() {
  const storageArea = globalThis.chrome?.storage?.local;
  if (!storageArea) {
    throw new Error('chrome.storage.local is not available in this environment.');
  }
  return createSongMemoryStore(storageArea);
}

export function getSongMemory(videoId) {
  return getDefaultStore().get(videoId);
}

export function saveSongMemory(videoId, title, settings, now) {
  return getDefaultStore().save(videoId, title, settings, now);
}

export function deleteSongMemory(videoId) {
  return getDefaultStore().remove(videoId);
}

export function listRecentSongs(limit) {
  return getDefaultStore().listRecent(limit);
}
