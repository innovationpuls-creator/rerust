import { mapSeedanceDbUnits, toSeedanceUnits } from './scenes';
import { seedanceListUnits, seedanceSaveUnits } from './tauri';
import type { SeedanceUnit, ShotCardData } from '../types/cineforge';

// Storyboard shots live in SQLite. localStorage only holds shots saved by earlier app versions:
// they are moved into SQLite once, and the original text is kept under the backup key.
const LOCAL_PREFIX = 'cineforge:seedance:';
const BACKUP_PREFIX = 'cineforge:seedance-backup:';

/** Parse shots saved in localStorage by any earlier version. Null means there is nothing usable. */
export function parseLocalShots(
  raw: string | null
): { shots: ShotCardData[]; updatedAt: string | null } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw ?? '');
  } catch {
    return null;
  }
  const payload = (Array.isArray(parsed) ? { units: parsed } : parsed) as {
    units?: unknown;
    updatedAt?: unknown;
  } | null;
  const units = payload?.units;
  if (!Array.isArray(units) || units.length === 0) return null;
  if (!units.every((u) => u && typeof u === 'object')) return null;

  // Versions 3.0 and 3.1 stored the model's own numbering, which can repeat
  const shots = units as ShotCardData[];
  const hasUniqueIndexes =
    new Set(shots.map((s) => s.unitIndex)).size === shots.length &&
    shots.every((s) => Number.isInteger(s.unitIndex) && s.unitIndex >= 0);
  return {
    shots: hasUniqueIndexes ? shots : shots.map((s, idx) => ({ ...s, unitIndex: idx })),
    updatedAt: typeof payload?.updatedAt === 'string' ? payload.updatedAt : null,
  };
}

/** Shots of a task that could not be moved into SQLite yet. */
export function readLocalShots(taskId: string): ShotCardData[] {
  return parseLocalShots(window.localStorage.getItem(LOCAL_PREFIX + taskId))?.shots ?? [];
}

interface PendingWrite {
  replaceAll: boolean;
  units: Map<number, SeedanceUnit>;
}

// Unsaved units per task. They stay here when a save fails, so the next save of that task includes them.
const pendingWrites = new Map<string, PendingWrite>();

// Storyboard reads, writes and migrations run one at a time
let queue: Promise<unknown> = Promise.resolve();

function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job);
  queue = run.catch(() => undefined);
  return run;
}

/**
 * Runs inside the queue. The backend decides, in its write transaction, whether the local shots win.
 * Returns false when usable local shots have to stay where they are because their task is gone.
 */
async function migrateLocalShots(taskId: string): Promise<boolean> {
  const raw = window.localStorage.getItem(LOCAL_PREFIX + taskId);
  const local = parseLocalShots(raw);
  if (!raw || !local) return true;

  const outcome = await seedanceSaveUnits({
    taskId,
    mode: 'migrate',
    units: toSeedanceUnits(local.shots, taskId),
    localUpdatedAt: local.updatedAt,
  });
  if (outcome === 'taskMissing') return false;
  try {
    window.localStorage.setItem(BACKUP_PREFIX + taskId, raw);
  } catch {
    return true; // No room for the backup: keep the original. SQLite is newer now, so it wins next time.
  }
  window.localStorage.removeItem(LOCAL_PREFIX + taskId);
  return true;
}

/** Move every task's local shots into SQLite. Returns how many tasks failed; their local copy is untouched. */
export async function migrateAllLocalShots(): Promise<number> {
  const taskIds = Object.keys(window.localStorage)
    .filter((key) => key.startsWith(LOCAL_PREFIX))
    .map((key) => key.slice(LOCAL_PREFIX.length));
  const results = await Promise.allSettled(
    taskIds.map((taskId) => enqueue(() => migrateLocalShots(taskId)))
  );
  return results.filter((r) => r.status === 'rejected').length;
}

/** Runs inside the queue. Includes edits that are not saved yet. */
async function readShots(taskId: string): Promise<ShotCardData[]> {
  if (!(await migrateLocalShots(taskId))) throw new Error('项目关联的剧本任务已不存在');
  const stored = await seedanceListUnits(taskId);
  const pending = pendingWrites.get(taskId);
  if (!pending) return mapSeedanceDbUnits(stored);

  const units = new Map<number, SeedanceUnit>();
  if (!pending.replaceAll) stored.forEach((unit) => units.set(unit.unitIndex ?? 0, unit));
  pending.units.forEach((unit, index) => units.set(index, unit));
  return mapSeedanceDbUnits(
    [...units.entries()].sort(([a], [b]) => a - b).map(([, unit]) => unit)
  );
}

export function loadShots(taskId: string): Promise<ShotCardData[]> {
  return enqueue(() => readShots(taskId));
}

function addPending(taskId: string, shots: ShotCardData[], replaceAll: boolean): void {
  const earlier = replaceAll ? undefined : pendingWrites.get(taskId);
  const units = new Map(earlier?.units);
  toSeedanceUnits(shots, taskId).forEach((unit, idx) => units.set(shots[idx].unitIndex, unit));
  pendingWrites.set(taskId, { replaceAll: replaceAll || Boolean(earlier?.replaceAll), units });
}

// Flushes that have not started yet, so typing during a slow or failing write queues only one more
const queuedFlushes = new Map<string, Promise<void>>();

/** Write a task's unsaved units now. Rejects, and keeps them for the next save, when the write fails. */
export function flushShots(taskId: string): Promise<void> {
  const queued = queuedFlushes.get(taskId);
  if (queued) return queued;
  const flush = enqueue(async () => {
    queuedFlushes.delete(taskId);
    if (!pendingWrites.has(taskId)) return;
    // Until the old local shots are in, writing a single unit would make the partial set look newest
    await migrateLocalShots(taskId);
    const write = pendingWrites.get(taskId);
    if (!write) return;
    await seedanceSaveUnits({
      taskId,
      mode: write.replaceAll ? 'replace' : 'upsert',
      units: [...write.units.values()],
    });
    if (pendingWrites.get(taskId) === write) pendingWrites.delete(taskId);
  });
  queuedFlushes.set(taskId, flush);
  return flush;
}

/** Save a freshly generated storyboard, removing shots that are no longer in it. */
export function saveAllShots(taskId: string, shots: ShotCardData[]): Promise<void> {
  addPending(taskId, shots, true);
  return flushShots(taskId);
}

/**
 * Rebuild the storyboard from its latest shots, unsaved edits included, and stage the result.
 * Nothing can slip in between reading and staging. Call flushShots to write it.
 */
export function stageShots(
  taskId: string,
  update: (current: ShotCardData[]) => ShotCardData[]
): Promise<ShotCardData[]> {
  return enqueue(async () => {
    const next = update(await readShots(taskId));
    addPending(taskId, next, true);
    return next;
  });
}

/**
 * Save one shot. Text edits call this on every change, without a delay: macOS gives the page no chance
 * to save on Cmd+Q. Changes made during a write are written together by the next one.
 */
export function saveShot(taskId: string, shot: ShotCardData): Promise<void> {
  addPending(taskId, [shot], false);
  return flushShots(taskId);
}

// Running shot jobs per project: the number of rewrites, or -1 while shots are being generated
const shotJobs = new Map<string, number>();

/**
 * Shots are matched by position, so a generation must not overlap a rewrite in the same project.
 * Returns the function that ends the job, or null when it may not start now.
 */
export function beginShotJob(
  projectId: string | null,
  kind: 'generate' | 'rewrite'
): (() => void) | null {
  const key = projectId ?? '';
  const running = shotJobs.get(key) ?? 0;
  if (running < 0 || (kind === 'generate' && running > 0)) return null;
  shotJobs.set(key, kind === 'generate' ? -1 : running + 1);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    shotJobs.set(key, kind === 'generate' ? 0 : (shotJobs.get(key) ?? 1) - 1);
  };
}
