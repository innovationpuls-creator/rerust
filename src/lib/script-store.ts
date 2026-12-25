import { screenplayGetProject, screenplayUpdateStepStructured, updateScriptBody } from './tauri';
import type { ScreenplayProject } from '../types/cineforge';

// The project file holds the script; its linked task in SQLite keeps a copy that exports and backend jobs read.

export interface ScriptEdit {
  projectId: string;
  taskId: string | null;
  stepNumber: number;
  text: string;
}

// The unsaved edit of each project. It stays here when a save fails, until it is saved or replaced by a newer one.
const pendingEdits = new Map<string, ScriptEdit>();

// Script reads and writes run one at a time
let queue: Promise<unknown> = Promise.resolve();

function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job);
  queue = run.catch(() => undefined);
  return run;
}

/** Keep an edit for the next flush. */
export function stageScript(edit: ScriptEdit): void {
  pendingEdits.set(edit.projectId, edit);
}

/** Forget the unsaved edit of a deleted project. */
export function discardScript(projectId: string): void {
  pendingEdits.delete(projectId);
}

export function hasUnsavedScript(projectId: string): boolean {
  return pendingEdits.has(projectId);
}

// Flushes that have not started yet, so typing during a slow or failing write queues only one more
const queuedFlushes = new Map<string, Promise<void>>();

/** Write a project's unsaved edit now. Rejects, and keeps it for the next flush, when the write fails. */
export function flushScript(projectId: string): Promise<void> {
  const queued = queuedFlushes.get(projectId);
  if (queued) return queued;
  const flush = enqueue(async () => {
    queuedFlushes.delete(projectId);
    const edit = pendingEdits.get(projectId);
    if (!edit) return;
    try {
      const { success } = await screenplayUpdateStepStructured({
        projectId,
        stepNumber: edit.stepNumber,
        structured: { content: edit.text },
      });
      if (!success) throw new Error('剧本文件写入失败');
      if (edit.taskId) await updateScriptBody(edit.taskId, edit.text);
    } catch (err) {
      if (!pendingEdits.has(projectId)) return; // The project was deleted meanwhile
      throw err;
    }
    if (pendingEdits.get(projectId) === edit) pendingEdits.delete(projectId);
  });
  queuedFlushes.set(projectId, flush);
  return flush;
}

/** Read a project after the writes before it. `edit` is still unsaved and newer than the stored script. */
export async function readProject(
  projectId: string
): Promise<{ project: ScreenplayProject | null; edit: ScriptEdit | null }> {
  const project = await enqueue(() => screenplayGetProject(projectId));
  return { project, edit: pendingEdits.get(projectId) ?? null };
}

/** Copy a project's script into its linked task. An edit made meanwhile wins. */
export function copyScriptToTask(projectId: string, taskId: string, text: string): Promise<void> {
  return enqueue(() => updateScriptBody(taskId, pendingEdits.get(projectId)?.text ?? text));
}
