import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SeedanceUnit, ShotCardData } from '../types/cineforge';
import {
  deferred,
  fillLocalStorage,
  makeShot,
  setUpDesktop,
  tearDownDesktop,
} from './test-env';

interface SaveUnits {
  payload: {
    taskId: string;
    mode: 'replace' | 'upsert' | 'migrate';
    units: SeedanceUnit[];
    localUpdatedAt?: string | null;
  };
}

const LOCAL_KEY = 'cineforge:seedance:';
const BACKUP_KEY = 'cineforge:seedance-backup:';

let store: typeof import('./storyboard-store');
/** seedance_units in SQLite: task id to its units by index. A task that is not in here does not exist. */
let tables: Record<string, Map<number, SeedanceUnit>>;

/** Like save_units in seedance_store.rs, except that stored rows always count as newer than local shots. */
function writeToTable({ payload: { taskId, mode, units } }: SaveUnits): string {
  const table = tables[taskId];
  if (!table) {
    if (mode === 'migrate') return 'taskMissing';
    throw new Error('分镜所属的剧本任务不存在');
  }
  if (mode === 'migrate' && table.size > 0) return 'keptExisting';
  if (mode === 'replace') table.clear();
  units.forEach((unit) => table.set(unit.unitIndex ?? 0, unit));
  return 'saved';
}

function readTable(taskId: string): SeedanceUnit[] {
  const rows = [...(tables[taskId] ?? [])];
  return rows.sort(([a], [b]) => a - b).map(([, unit]) => unit);
}

const saveUnits = vi.fn(async (args: SaveUnits) => writeToTable(args));
const listUnits = vi.fn(async ({ payload }: { payload: { taskId: string } }) =>
  readTable(payload.taskId)
);

const savedModes = () => saveUnits.mock.calls.map(([{ payload }]) => payload.mode);
const prompts = (shots: ShotCardData[]) => shots.map((s) => s.copyArea);
const storedPrompts = (taskId: string) => readTable(taskId).map((u) => u.copyArea);

function putLocalShots(taskId: string, shots: ShotCardData[]): string {
  const raw = JSON.stringify({ units: shots, updatedAt: '2026-01-01T00:00:00Z' });
  window.localStorage.setItem(LOCAL_KEY + taskId, raw);
  return raw;
}

beforeEach(async () => {
  tables = { t1: new Map(), t2: new Map(), t3: new Map() };
  setUpDesktop({ seedance_save_units: saveUnits, seedance_list_units: listUnits });
  store = await import('./storyboard-store');
});

afterEach(() => {
  vi.resetAllMocks();
  tearDownDesktop();
});

describe('shots saved in localStorage by earlier versions', () => {
  it('move into SQLite before the first single shot is saved', async () => {
    putLocalShots('t1', [makeShot(0), makeShot(1)]);
    await store.saveShot('t1', makeShot(1, { copyArea: '改过' }));

    expect(savedModes()).toEqual(['migrate', 'upsert']);
    expect(storedPrompts('t1')).toEqual(['提示词 1', '改过']);
  });

  it('are sent with the time they were saved, so the backend can tell which shots are newer', async () => {
    putLocalShots('t1', [makeShot(0)]);
    await store.loadShots('t1');

    expect(saveUnits.mock.calls[0][0].payload.localUpdatedAt).toBe('2026-01-01T00:00:00Z');
  });

  it('are kept as a backup once they are in SQLite', async () => {
    const raw = putLocalShots('t1', [makeShot(0)]);
    expect(prompts(await store.loadShots('t1'))).toEqual(['提示词 1']);

    expect(window.localStorage.getItem(LOCAL_KEY + 't1')).toBeNull();
    expect(window.localStorage.getItem(BACKUP_KEY + 't1')).toBe(raw);
  });

  it('stay where they are when their task no longer exists', async () => {
    const raw = putLocalShots('deleted', [makeShot(0)]);
    await expect(store.loadShots('deleted')).rejects.toThrow();

    expect(window.localStorage.getItem(LOCAL_KEY + 'deleted')).toBe(raw);
    expect(prompts(store.readLocalShots('deleted'))).toEqual(['提示词 1']);
  });

  it('stay where they are when there is no room for the backup', async () => {
    const raw = putLocalShots('t1', [makeShot(0)]);
    fillLocalStorage();

    expect(prompts(await store.loadShots('t1'))).toEqual(['提示词 1']);
    expect(window.localStorage.getItem(LOCAL_KEY + 't1')).toBe(raw);
  });

  it('are moved for every task, counting the ones that fail', async () => {
    const raw = putLocalShots('t1', [makeShot(0)]);
    putLocalShots('t2', [makeShot(0)]);
    putLocalShots('t3', [makeShot(0)]);
    saveUnits.mockRejectedValueOnce(new Error('数据库被占用'));

    await expect(store.migrateAllLocalShots()).resolves.toBe(1);
    expect(window.localStorage.getItem(LOCAL_KEY + 't1')).toBe(raw);
    expect(storedPrompts('t2')).toEqual(['提示词 1']);
    expect(storedPrompts('t3')).toEqual(['提示词 1']);
  });
});

describe('parseLocalShots', () => {
  it('reads a bare array and an object with units', () => {
    const shots = [makeShot(0), makeShot(1)];
    expect(store.parseLocalShots(JSON.stringify(shots))).toEqual({ shots, updatedAt: null });
    expect(
      store.parseLocalShots(JSON.stringify({ units: shots, updatedAt: '2026-01-01' }))
    ).toEqual({ shots, updatedAt: '2026-01-01' });
  });

  it.each([
    ['repeat', [1, 1, 2]],
    ['are negative', [-1, 0, 1]],
    ['are missing', [undefined, undefined, 0]],
  ])('numbers the shots again when their indexes %s', (_, indexes) => {
    const units = indexes.map((unitIndex) => ({ copyArea: '提示词', unitIndex }));
    const parsed = store.parseLocalShots(JSON.stringify(units));
    expect(parsed?.shots.map((s) => s.unitIndex)).toEqual([0, 1, 2]);
  });

  it.each([null, '', '{坏', 'null', '{}', '[]', '[1]', '{"units":"x"}'])(
    'finds nothing usable in %j',
    (raw) => {
      expect(store.parseLocalShots(raw)).toBeNull();
    }
  );
});

describe('saving', () => {
  it('still replaces the whole storyboard when that failed and a single shot is saved next', async () => {
    await store.saveAllShots('t1', [makeShot(0), makeShot(1), makeShot(2)]);
    saveUnits.mockRejectedValueOnce(new Error('数据库被占用'));
    await expect(store.saveAllShots('t1', [makeShot(0), makeShot(1)])).rejects.toThrow();
    await store.saveShot('t1', makeShot(1, { copyArea: '改过' }));

    expect(savedModes()).toEqual(['replace', 'replace', 'replace']);
    expect(storedPrompts('t1')).toEqual(['提示词 1', '改过']);
  });

  it('writes an edit made during a slow save with the next one', async () => {
    const hold = deferred();
    saveUnits.mockImplementationOnce(async (args) => {
      await hold.promise;
      return writeToTable(args);
    });
    const saves = [store.saveShot('t1', makeShot(0, { copyArea: '一' }))];
    await vi.waitFor(() => expect(saveUnits).toHaveBeenCalledTimes(1));
    saves.push(store.saveShot('t1', makeShot(0, { copyArea: '一二' })));
    saves.push(store.saveShot('t1', makeShot(0, { copyArea: '一二三' })));
    hold.resolve();
    await Promise.all(saves);

    expect(saveUnits).toHaveBeenCalledTimes(2);
    expect(storedPrompts('t1')).toEqual(['一二三']);
  });
});

describe('loadShots', () => {
  beforeEach(async () => {
    await store.saveAllShots('t1', [makeShot(0), makeShot(1), makeShot(2)]);
    saveUnits.mockRejectedValueOnce(new Error('数据库被占用'));
  });

  it('shows an unsaved edit over the stored shot', async () => {
    await expect(store.saveShot('t1', makeShot(1, { copyArea: '改过' }))).rejects.toThrow();
    expect(prompts(await store.loadShots('t1'))).toEqual(['提示词 1', '改过', '提示词 3']);
  });

  it('leaves out shots whose deletion is not saved yet', async () => {
    await expect(store.saveAllShots('t1', [makeShot(0)])).rejects.toThrow();
    expect(prompts(await store.loadShots('t1'))).toEqual(['提示词 1']);
  });
});

describe('stageShots', () => {
  it('reads the shots only after an earlier change is staged, so both changes survive', async () => {
    await store.saveAllShots('t1', [makeShot(0), makeShot(1)]);
    const hold = deferred();
    listUnits.mockImplementationOnce(async ({ payload }) => {
      await hold.promise;
      return readTable(payload.taskId);
    });
    const first = store.stageShots('t1', ([, ...rest]) => [
      makeShot(0, { copyArea: '改过' }),
      ...rest,
    ]);
    const second = store.stageShots('t1', (current) => [...current, makeShot(2)]);
    await vi.waitFor(() => expect(listUnits).toHaveBeenCalledTimes(1));
    hold.resolve();
    await first;
    expect(prompts(await second)).toEqual(['改过', '提示词 2', '提示词 3']);

    await store.flushShots('t1');
    expect(storedPrompts('t1')).toEqual(['改过', '提示词 2', '提示词 3']);
  });
});

describe('beginShotJob', () => {
  it('keeps a generation apart from other jobs of the same project only', () => {
    const endGenerate = store.beginShotJob('p1', 'generate');
    expect(endGenerate).not.toBeNull();
    expect(store.beginShotJob('p1', 'generate')).toBeNull();
    expect(store.beginShotJob('p1', 'rewrite')).toBeNull();
    expect(store.beginShotJob('p2', 'generate')).not.toBeNull();

    endGenerate?.();
    expect(store.beginShotJob('p1', 'rewrite')).not.toBeNull();
    expect(store.beginShotJob('p1', 'generate')).toBeNull();
  });

  it('counts a job that is ended twice once', () => {
    const endFirst = store.beginShotJob('p1', 'rewrite');
    const endSecond = store.beginShotJob('p1', 'rewrite');
    endFirst?.();
    endFirst?.();
    expect(store.beginShotJob('p1', 'generate')).toBeNull();

    endSecond?.();
    expect(store.beginShotJob('p1', 'generate')).not.toBeNull();
  });
});
