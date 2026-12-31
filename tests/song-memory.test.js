import { describe, it, expect } from 'vitest';
import {
  createSongMemoryStore,
  STORAGE_KEY,
} from '../extension/shared/song-memory.js';
import {
  DEFAULT_SETTINGS,
  MAX_SAVED_SONGS,
} from '../extension/shared/constants.js';

function createMockStorageArea(initialData = {}) {
  const data = structuredClone(initialData);
  return {
    _data: data,
    async get(keys) {
      if (keys == null) {
        return structuredClone(data);
      }
      if (typeof keys === 'string') {
        return keys in data ? { [keys]: structuredClone(data[keys]) } : {};
      }
      if (Array.isArray(keys)) {
        const result = {};
        for (const k of keys) {
          if (k in data) result[k] = structuredClone(data[k]);
        }
        return result;
      }
      if (typeof keys === 'object') {
        const result = {};
        for (const [k, def] of Object.entries(keys)) {
          result[k] = k in data ? structuredClone(data[k]) : structuredClone(def);
        }
        return result;
      }
      return {};
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        data[k] = structuredClone(v);
      }
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        delete data[k];
      }
    },
  };
}

describe('createSongMemoryStore', () => {
  it('saves, retrieves, updates, and removes song settings', async () => {
    const storage = createMockStorageArea();
    const store = createSongMemoryStore(storage);

    expect(await store.get('dQw4w9WgXcQ')).toBeNull();

    await store.save(
      'dQw4w9WgXcQ',
      'Never Gonna Give You Up',
      { vocalRemovalEnabled: true, pitchSemitones: -2 },
      1000
    );

    const saved = await store.get('dQw4w9WgXcQ');
    expect(saved).not.toBeNull();
    expect(saved.title).toBe('Never Gonna Give You Up');
    expect(saved.updatedAt).toBe(1000);
    expect(saved.settings.vocalRemovalEnabled).toBe(true);
    expect(saved.settings.pitchSemitones).toBe(-2);
    expect(saved.settings.vocalStrength).toBe(DEFAULT_SETTINGS.vocalStrength);

    // Update existing song
    await store.save(
      'dQw4w9WgXcQ',
      'Never Gonna Give You Up (Remastered)',
      { vocalRemovalEnabled: false, pitchSemitones: 3.5 },
      2500
    );

    const updated = await store.get('dQw4w9WgXcQ');
    expect(updated.title).toBe('Never Gonna Give You Up (Remastered)');
    expect(updated.updatedAt).toBe(2500);
    expect(updated.settings.vocalRemovalEnabled).toBe(false);
    expect(updated.settings.pitchSemitones).toBe(3.5);

    // Remove song
    await store.remove('dQw4w9WgXcQ');
    expect(await store.get('dQw4w9WgXcQ')).toBeNull();

    // Removing a missing song should not throw
    await expect(store.remove('nonexistent')).resolves.toBeUndefined();
  });

  it('lists recent songs in descending updatedAt order and respects limit', async () => {
    const storage = createMockStorageArea();
    const store = createSongMemoryStore(storage);

    await store.save('song_000001', 'Song A', { pitchSemitones: 1 }, 100);
    await store.save('song_000002', 'Song B', { pitchSemitones: 2 }, 300);
    await store.save('song_000003', 'Song C', { pitchSemitones: -1 }, 200);

    const all = await store.listRecent();
    expect(all.map((entry) => entry.videoId)).toEqual([
      'song_000002',
      'song_000003',
      'song_000001',
    ]);

    const top2 = await store.listRecent(2);
    expect(top2).toHaveLength(2);
    expect(top2.map((entry) => entry.videoId)).toEqual([
      'song_000002',
      'song_000003',
    ]);
  });

  it('sanitizes settings on write and read', async () => {
    const storage = createMockStorageArea();
    const store = createSongMemoryStore(storage);

    await store.save(
      'song_clamp1',
      'Out of Range',
      {
        vocalRemovalEnabled: 1,
        vocalStrength: 99,
        bassPreserve: -5,
        bassCutoffHz: 999,
        pitchSemitones: -25,
        formantCompensation: 0,
        outputGain: 5,
        removalEngine: 'ai',
        aiModelId: 'mdx-inst-hq3',
        aiVocalMix: 2.5,
      },
      1000
    );

    const entry = await store.get('song_clamp1');
    expect(entry.settings).toEqual({
      vocalRemovalEnabled: true,
      vocalStrength: 1,
      bassPreserve: 0,
      bassCutoffHz: 300,
      pitchSemitones: -12,
      formantCompensation: false,
      outputGain: 1.5,
      removalEngine: 'ai',
      aiModelId: 'mdx-inst-hq3',
      aiVocalMix: 1,
    });

    // Simulate corrupted values already sitting in storage
    storage._data[STORAGE_KEY]['song_corrup'] = {
      title: 'Corrupted',
      updatedAt: 2000,
      settings: {
        vocalRemovalEnabled: 'yes',
        vocalStrength: NaN,
        bassPreserve: 2,
        bassCutoffHz: 10,
        pitchSemitones: 1.3,
        formantCompensation: true,
        outputGain: 0.1,
        removalEngine: 'invalid-engine',
        aiModelId: 'nonexistent-model',
        aiVocalMix: -0.4,
      },
    };

    const sanitizedRead = await store.get('song_corrup');
    expect(sanitizedRead.settings.vocalStrength).toBe(DEFAULT_SETTINGS.vocalStrength);
    expect(sanitizedRead.settings.bassPreserve).toBe(1);
    expect(sanitizedRead.settings.bassCutoffHz).toBe(80);
    expect(sanitizedRead.settings.pitchSemitones).toBe(1.5);
    expect(sanitizedRead.settings.outputGain).toBe(0.5);
    expect(sanitizedRead.settings.removalEngine).toBe(DEFAULT_SETTINGS.removalEngine);
    expect(sanitizedRead.settings.aiModelId).toBe(DEFAULT_SETTINGS.aiModelId);
    expect(sanitizedRead.settings.aiVocalMix).toBe(0);
  });

  it('enforces LRU eviction at MAX_SAVED_SONGS (500) and evicts the oldest entries', async () => {
    const storage = createMockStorageArea();
    const store = createSongMemoryStore(storage);

    expect(MAX_SAVED_SONGS).toBe(500);

    // Save 500 songs with timestamps 1..500
    for (let i = 1; i <= 500; i++) {
      const id = `vid_${String(i).padStart(7, '0')}`;
      await store.save(id, `Title ${i}`, { pitchSemitones: (i % 5) - 2 }, i);
    }

    // Touch song #1 so it becomes the most recent
    await store.save('vid_0000001', 'Title 1 Touched', { pitchSemitones: 4 }, 1000);

    // Add 20 more songs -> should evict #2..#21 (the 20 oldest), NOT #1
    for (let i = 501; i <= 520; i++) {
      const id = `vid_${String(i).padStart(7, '0')}`;
      await store.save(id, `Title ${i}`, { pitchSemitones: 1 }, 1000 + i);
    }

    const storedMap = storage._data[STORAGE_KEY];
    expect(Object.keys(storedMap)).toHaveLength(500);

    // Touched song #1 survives
    const touched = await store.get('vid_0000001');
    expect(touched).not.toBeNull();
    expect(touched.settings.pitchSemitones).toBe(4);

    // Oldest untouched songs #2..#21 were evicted
    for (let i = 2; i <= 21; i++) {
      const id = `vid_${String(i).padStart(7, '0')}`;
      expect(await store.get(id)).toBeNull();
    }

    // Song #22 and newest song #520 survive
    expect(await store.get('vid_0000022')).not.toBeNull();
    expect(await store.get('vid_0000520')).not.toBeNull();
  });
});
