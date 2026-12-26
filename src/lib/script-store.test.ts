import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScreenplayProject, ScreenplayVersion } from '../types/cineforge';
import type { ScriptEdit } from './script-store';
import { deferred, makeShot, setUpDesktop, tearDownDesktop } from './test-env';

interface StepWrite {
  payload: {
    projectId: string;
    stepNumber: number;
    structured: { content: string };
    createVersion?: boolean;
    label?: string;
  };
}

let store: typeof import('./script-store');
/** Project files on disk, and the script copies of tasks in SQLite. */
let files: Record<string, ScreenplayProject>;
let taskScripts: Record<string, string>;

function makeProject(projectId: string, script: string): ScreenplayProject {
  return {
    projectId,
    init: { name: projectId },
    createdAt: '',
    updatedAt: '',
    currentStep: 5,
    doneSteps: [],
    steps: { '5': { versions: [makeVersion(5, 1, script)] } },
    selections: {},
  };
}

function makeVersion(stepNumber: number, versionNumber: number, text: string): ScreenplayVersion {
  return {
    id: `${stepNumber}-${versionNumber}`,
    stepNumber,
    versionNumber,
    output: text,
    structured: { content: text },
    createdAt: '',
    isActive: true,
  };
}

function writeToFile({ payload }: StepWrite): { success: boolean } {
  const { projectId, stepNumber, structured, createVersion } = payload;
  const versions = files[projectId].steps[stepNumber]?.versions ?? [];
  const kept = createVersion
    ? versions.map((v) => ({ ...v, isActive: false }))
    : versions.filter((v) => !v.isActive);
  const next = makeVersion(stepNumber, kept.length + 1, structured.content);
  files[projectId].steps[stepNumber] = { versions: [...kept, next] };
  return { success: true };
}

const writeStep = vi.fn(async (args: StepWrite) => writeToFile(args));
const getProject = vi.fn(async ({ projectId }: { projectId: string }) =>
  files[projectId] ? structuredClone(files[projectId]) : null
);
const removeProject = vi.fn(async ({ projectId }: { projectId: string }) => {
  delete files[projectId];
  return { success: true };
});
const copyToTask = vi.fn(async ({ taskId, newBody }: { taskId: string; newBody: string }) => {
  if (!(taskId in taskScripts)) return false;
  taskScripts[taskId] = newBody;
  return true;
});
const saveShots = vi.fn(async () => 'saved');
const readArchive = vi.fn(async ({ projectId }: { projectId: string }) => ({
  script: activeText(files[projectId]),
}));

function edit(text: string, changes: Partial<ScriptEdit> = {}): ScriptEdit {
  return { projectId: 'p1', taskId: null, stepNumber: 5, text, ...changes };
}

function activeText(project: ScreenplayProject | null, stepNumber = 5): string | null | undefined {
  return project?.steps[stepNumber]?.versions.find((v) => v.isActive)?.output;
}

const writtenTexts = () => writeStep.mock.calls.map(([args]) => args.payload.structured.content);

/** Hold the next write open until the returned function is called. */
function holdNextWrite(): () => void {
  const hold = deferred();
  writeStep.mockImplementationOnce(async (args) => {
    await hold.promise;
    return writeToFile(args);
  });
  return hold.resolve;
}

beforeEach(async () => {
  files = { p1: makeProject('p1', '旧稿'), p2: makeProject('p2', '旧稿') };
  taskScripts = { t1: '旧稿' };
  setUpDesktop({
    screenplay_update_step_structured: writeStep,
    screenplay_get_project: getProject,
    screenplay_delete_project: removeProject,
    update_script_body: copyToTask,
    seedance_save_units: saveShots,
    export_project_archive: readArchive,
  });
  store = await import('./script-store');
});

afterEach(() => {
  vi.resetAllMocks();
  tearDownDesktop();
});

describe('flushScript', () => {
  it('keeps an edit typed during a write and then writes only the newest text', async () => {
    const release = holdNextWrite();
    store.stageScript(edit('一'));
    const flushes = [store.flushScript('p1')];
    await vi.waitFor(() => expect(writeStep).toHaveBeenCalledTimes(1));
    for (const text of ['一二', '一二三']) {
      store.stageScript(edit(text));
      flushes.push(store.flushScript('p1'));
    }
    release();
    await Promise.all(flushes);

    expect(writtenTexts()).toEqual(['一', '一二三']);
    expect(activeText(files.p1)).toBe('一二三');
    expect(store.hasUnsavedScript('p1')).toBe(false);
  });

  it.each([
    ['is rejected', () => writeStep.mockRejectedValueOnce(new Error('磁盘已满'))],
    ['reports no success', () => writeStep.mockResolvedValueOnce({ success: false })],
  ])('keeps an edit whose write %s until a later flush saves it', async (_, failNextWrite) => {
    failNextWrite();
    store.stageScript(edit('新稿'));
    await expect(store.flushScript('p1')).rejects.toThrow();

    expect(store.hasUnsavedScript('p1')).toBe(true);
    expect(activeText(files.p1)).toBe('旧稿');
    expect(activeText(await store.readProject('p1'))).toBe('新稿');

    await expect(store.flushScript('p1')).resolves.toBeNull();
    expect(store.hasUnsavedScript('p1')).toBe(false);
    expect(activeText(files.p1)).toBe('新稿');
  });

  it('counts an edit as saved when only its copy to the task fails, and returns that error', async () => {
    const error = new Error('数据库被占用');
    copyToTask.mockRejectedValueOnce(error);
    store.stageScript(edit('新稿', { taskId: 't1' }));

    await expect(store.flushScript('p1')).resolves.toBe(error);
    expect(store.hasUnsavedScript('p1')).toBe(false);
    expect(activeText(files.p1)).toBe('新稿');
  });

  it('saves edits of different steps separately, so one failure leaves only that one unsaved', async () => {
    store.stageScript(edit('梗概', { stepNumber: 1 }));
    store.stageScript(edit('剧本'));
    writeStep.mockRejectedValueOnce(new Error('磁盘已满'));
    await expect(store.flushScript('p1')).rejects.toThrow('磁盘已满');

    expect(activeText(files.p1, 1)).toBeUndefined();
    expect(activeText(files.p1, 5)).toBe('剧本');

    await store.flushScript('p1');
    expect(writtenTexts()).toEqual(['梗概', '剧本', '梗概']);
    expect(store.hasUnsavedScript('p1')).toBe(false);
  });

  it('creates one version for a labelled edit that is typed on during its write', async () => {
    const release = holdNextWrite();
    store.stageScript(edit('改写', { versionLabel: 'AI 改写' }));
    const first = store.flushScript('p1');
    await vi.waitFor(() => expect(writeStep).toHaveBeenCalledTimes(1));
    store.stageScript(edit('改写后又改'));
    release();
    await Promise.all([first, store.flushScript('p1')]);

    expect(files.p1.steps[5].versions).toHaveLength(2);
    expect(activeText(files.p1)).toBe('改写后又改');
  });

  it('still creates the version of a labelled edit that is typed over before its write', async () => {
    store.stageScript(edit('改写', { versionLabel: 'AI 改写' }));
    store.stageScript(edit('改写后又改'));
    await store.flushScript('p1');

    expect(writeStep.mock.calls[0][0].payload.label).toBe('AI 改写');
    expect(files.p1.steps[5].versions.map((v) => v.output)).toEqual(['旧稿', '改写后又改']);
  });

  it('is not blocked by another project that cannot be saved', async () => {
    writeStep.mockRejectedValueOnce(new Error('磁盘已满'));
    store.stageScript(edit('甲'));
    store.stageScript(edit('乙', { projectId: 'p2' }));
    const failing = store.flushScript('p1');
    const other = store.flushScript('p2');

    await expect(failing).rejects.toThrow('磁盘已满');
    await expect(other).resolves.toBeNull();
    expect(activeText(files.p2)).toBe('乙');
  });
});

describe('exportProject', () => {
  it('includes an edit typed while the export is running', async () => {
    getProject.mockImplementationOnce(async ({ projectId }) => {
      const project = structuredClone(files[projectId]);
      store.stageScript(edit('导出时改的'));
      return project;
    });
    const { archive } = await store.exportProject('p1', 't1');

    expect(archive.script).toBe('导出时改的');
    expect(taskScripts.t1).toBe('导出时改的');
  });

  it('reads no archive when an edit cannot be saved', async () => {
    writeStep.mockRejectedValueOnce(new Error('磁盘已满'));
    store.stageScript(edit('新稿'));

    await expect(store.exportProject('p1', 't1')).rejects.toThrow('磁盘已满');
    expect(readArchive).not.toHaveBeenCalled();
  });

  it('reads no archive when the script cannot be copied to the task', async () => {
    copyToTask.mockRejectedValueOnce(new Error('数据库被占用'));

    await expect(store.exportProject('p1', 't1')).rejects.toThrow('数据库被占用');
    expect(readArchive).not.toHaveBeenCalled();
  });

  it('saves unsaved shots first, and reads no archive while that fails', async () => {
    const { saveShot } = await import('./storyboard-store');
    const error = new Error('数据库被占用');
    saveShots.mockRejectedValueOnce(error).mockRejectedValueOnce(error);
    await expect(saveShot('t1', makeShot(0))).rejects.toThrow();

    await expect(store.exportProject('p1', 't1')).rejects.toThrow('数据库被占用');
    expect(readArchive).not.toHaveBeenCalled();

    await store.exportProject('p1', 't1');
    expect(saveShots).toHaveBeenCalledTimes(3);
    expect(readArchive).toHaveBeenCalledTimes(1);
  });

  it('still exports a project whose task no longer exists, and says so', async () => {
    await expect(store.exportProject('p1', 'deleted')).resolves.toEqual({
      archive: { script: '旧稿' },
      isTaskMissing: true,
    });
  });
});

describe('saveThen', () => {
  it('runs its job after the edits are saved, and not at all when saving fails', async () => {
    const job = vi.fn(async () => activeText(files.p1));
    writeStep.mockRejectedValueOnce(new Error('磁盘已满'));
    store.stageScript(edit('新稿'));

    await expect(store.saveThen('p1', job)).rejects.toThrow('磁盘已满');
    expect(job).not.toHaveBeenCalled();

    await expect(store.saveThen('p1', job)).resolves.toBe('新稿');
  });
});

describe('deleteProject', () => {
  it('drops unsaved edits, also when their write was already queued', async () => {
    store.stageScript(edit('新稿'));
    const queued = store.flushScript('p1');
    await store.deleteProject('p1');
    await queued;

    expect(writeStep).not.toHaveBeenCalled();
    expect(store.hasUnsavedScript('p1')).toBe(false);
  });

  it('gives the edits back when it fails, without replacing newer ones', async () => {
    removeProject.mockImplementationOnce(async () => {
      store.stageScript(edit('删除时又改的'));
      return { success: false };
    });
    store.stageScript(edit('梗概', { stepNumber: 1 }));
    store.stageScript(edit('删除前的'));
    await expect(store.deleteProject('p1')).rejects.toThrow();

    const project = await store.readProject('p1');
    expect(activeText(project, 1)).toBe('梗概');
    expect(activeText(project, 5)).toBe('删除时又改的');
  });
});

describe('copyScriptToTask', () => {
  it('copies a newer unsaved edit of the same step instead of the given text', async () => {
    await store.copyScriptToTask('p1', 't1', 5, '读到的');
    expect(taskScripts.t1).toBe('读到的');

    store.stageScript(edit('更新的'));
    await store.copyScriptToTask('p1', 't1', 5, '读到的');
    expect(taskScripts.t1).toBe('更新的');
  });
});
