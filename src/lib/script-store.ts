import { readScript } from './scenes';
import { flushShots } from './storyboard-store';
import {
  exportProjectArchive,
  screenplayDeleteProject,
  screenplayGetProject,
  screenplayUpdateStepStructured,
  updateScriptBody,
} from './tauri';
import type { ScreenplayProject } from '../types/cineforge';

// The project file holds the script and the other steps: an edit is saved once it is written there. The linked
// task in SQLite keeps a copy of the script, which refreshing and exporting bring up to date again when it fails.

export interface ScriptEdit {
  projectId: string;
  /** The task that gets a copy, when this step is the script. */
  taskId: string | null;
  stepNumber: number;
  text: string;
  /** Save as a new version with this label, instead of changing the active one. */
  versionLabel?: string;
}

// Unsaved edits per project and step. They stay here when a save fails, until they are saved or replaced by a
// newer edit of the same step, whichever view it comes from.
const pendingEdits = new Map<string, Map<number, ScriptEdit>>();

// Reads and writes of project files run one at a time
let queue: Promise<unknown> = Promise.resolve();

function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job);
  queue = run.catch(() => undefined);
  return run;
}

/** The linked task of a project no longer exists, so nothing can be copied to it. */
class MissingTaskError extends Error {
  constructor() {
    super('项目关联的剧本任务已不存在');
  }
}

async function writeTaskCopy(taskId: string, text: string): Promise<void> {
  if (!(await updateScriptBody(taskId, text))) throw new MissingTaskError();
}

/** Keep an edit for the next flush. */
export function stageScript(edit: ScriptEdit): void {
  const edits = pendingEdits.get(edit.projectId) ?? new Map<number, ScriptEdit>();
  const versionLabel = edit.versionLabel ?? edits.get(edit.stepNumber)?.versionLabel;
  pendingEdits.set(edit.projectId, edits.set(edit.stepNumber, { ...edit, versionLabel }));
}

export function hasUnsavedScript(projectId: string): boolean {
  return pendingEdits.has(projectId);
}

/** The project as the user last saw it: unsaved edits replace the active text of their steps. */
export function withUnsavedEdits(project: ScreenplayProject): ScreenplayProject {
  const steps = { ...project.steps };
  pendingEdits.get(project.projectId)?.forEach(({ stepNumber, text }) => {
    const versions = steps[stepNumber]?.versions ?? [];
    const active = versions.find((v) => v.isActive) ?? versions[versions.length - 1];
    const edited = {
      ...(active ?? { id: 'unsaved', stepNumber, versionNumber: 1, createdAt: '', isActive: true }),
      output: text,
      structured: { content: text },
    };
    steps[stepNumber] = {
      versions: active ? versions.map((v) => (v === active ? edited : v)) : [edited],
    };
  });
  return { ...project, steps };
}

/** Runs inside the queue. Tries every edit, then rejects when any of them failed. See flushScript. */
async function writeEdits(projectId: string): Promise<unknown> {
  let copyError: unknown = null;
  const failures: unknown[] = [];
  for (const edit of [...(pendingEdits.get(projectId)?.values() ?? [])]) {
    const { stepNumber, taskId, text, versionLabel } = edit;
    const latest = () => pendingEdits.get(projectId)?.get(stepNumber);
    if (latest() !== edit) continue; // Replaced, or the project is being deleted
    try {
      const { success } = await screenplayUpdateStepStructured({
        projectId,
        stepNumber,
        structured: { content: text },
        createVersion: versionLabel !== undefined,
        label: versionLabel,
      });
      if (!success) throw new Error('剧本文件写入失败');
    } catch (err) {
      failures.push(err);
      continue;
    }
    const newer = latest();
    if (newer === edit) {
      const edits = pendingEdits.get(projectId);
      edits?.delete(stepNumber);
      if (edits?.size === 0) pendingEdits.delete(projectId);
    } else if (newer?.versionLabel === versionLabel) {
      // That version exists now; the newer text belongs in it
      delete newer?.versionLabel;
    }
    if (taskId) {
      copyError = await writeTaskCopy(taskId, text).then(
        () => null,
        (err: unknown) => err
      );
    }
  }
  if (failures.length > 0 && pendingEdits.has(projectId)) throw failures[0];
  return copyError;
}

// Flushes that have not started yet, so typing during a slow or failing write queues only one more
const queuedFlushes = new Map<string, Promise<unknown>>();

/**
 * Write a project's unsaved edits now. Rejects, and keeps what failed for the next flush, when a write fails.
 * Resolves to the error when the script is saved but could not be copied to the linked task, else to null.
 */
export function flushScript(projectId: string): Promise<unknown> {
  const queued = queuedFlushes.get(projectId);
  if (queued) return queued;
  const flush = enqueue(() => {
    queuedFlushes.delete(projectId);
    return writeEdits(projectId);
  });
  queuedFlushes.set(projectId, flush);
  return flush;
}

/** Read a project after the writes before it, with the edits that are still unsaved. */
export async function readProject(projectId: string): Promise<ScreenplayProject | null> {
  const project = await enqueue(() => screenplayGetProject(projectId));
  return project && withUnsavedEdits(project);
}

/** Change a project file in another way, after saving its edits. Rejects without running the job when that fails. */
export function saveThen<T>(projectId: string, job: () => Promise<T>): Promise<T> {
  return enqueue(async () => {
    await writeEdits(projectId);
    return job();
  });
}

/** Copy a project's script into its linked task. An edit made meanwhile wins. Rejects when it fails. */
export function copyScriptToTask(
  projectId: string,
  taskId: string,
  stepNumber: number,
  text: string
): Promise<void> {
  return enqueue(() =>
    writeTaskCopy(taskId, pendingEdits.get(projectId)?.get(stepNumber)?.text ?? text)
  );
}

/**
 * Save everything and read the archive in one step. It holds every edit made before it was read; when one of
 * them cannot be saved, this rejects. Without its task, a project still exports what its file holds.
 */
export function exportProject(
  projectId: string | null,
  taskId: string | null
): Promise<{ archive: Record<string, unknown>; isTaskMissing: boolean }> {
  return enqueue(async () => {
    let isTaskMissing = false;
    do {
      if (projectId) {
        await writeEdits(projectId);
        const project = await screenplayGetProject(projectId);
        if (!project) throw new Error('未找到该项目数据');
        const { text } = readScript(project, null);
        if (taskId && text.trim()) {
          await writeTaskCopy(taskId, text).catch((err) => {
            if (!(err instanceof MissingTaskError)) throw err;
            isTaskMissing = true;
          });
        }
      }
      if (taskId && !isTaskMissing) await flushShots(taskId);
    } while (projectId && hasUnsavedScript(projectId));
    const archive = await exportProjectArchive(projectId ?? undefined, taskId ?? undefined);
    return { archive, isTaskMissing };
  });
}

/** Delete a project after the writes before it. Its unsaved edits go with it, or come back when it fails. */
export async function deleteProject(projectId: string): Promise<void> {
  const discarded = pendingEdits.get(projectId);
  pendingEdits.delete(projectId);
  try {
    await enqueue(async () => {
      const { success } = await screenplayDeleteProject(projectId);
      if (!success) throw new Error('项目文件没有删掉');
      pendingEdits.delete(projectId);
    });
  } catch (err) {
    discarded?.forEach((edit) => {
      if (!pendingEdits.get(projectId)?.has(edit.stepNumber)) stageScript(edit);
    });
    throw err;
  }
}
