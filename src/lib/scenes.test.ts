import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScreenplayProject } from '../types/cineforge';
import {
  ensureLinkedTaskId,
  mapSeedanceDbUnits,
  matchShotsToScene,
  parseScreenplayScenes,
  readScript,
  toSeedanceUnits,
} from './scenes';
import { makeShot, setUpDesktop, tearDownDesktop } from './test-env';

/** A project whose steps hold these contents as they are stored: plain output, or only structured data. */
function projectWith(
  steps: Record<number, { output?: string; structured?: Record<string, unknown> }>
): ScreenplayProject {
  return {
    projectId: 'p1',
    init: {},
    createdAt: '',
    updatedAt: '',
    currentStep: 1,
    doneSteps: [],
    selections: {},
    steps: Object.fromEntries(
      Object.entries(steps).map(([step, content]) => [
        step,
        {
          versions: [
            {
              id: step,
              stepNumber: Number(step),
              versionNumber: 1,
              createdAt: '',
              isActive: true,
              ...content,
            },
          ],
        },
      ])
    ),
  };
}

describe('readScript', () => {
  it('prefers the final draft, then the first draft, then earlier steps', () => {
    const steps = { 1: { output: '概念' }, 5: { output: '初稿' }, 8: { output: '定稿' } };
    expect(readScript(projectWith(steps), null)).toEqual({ text: '定稿', sourceStep: 8 });
    expect(readScript(projectWith({ 1: steps[1], 5: steps[5] }), null)).toEqual({
      text: '初稿',
      sourceStep: 5,
    });
    expect(readScript(projectWith({ 1: steps[1] }), null).sourceStep).toBe(1);
  });

  it('unwraps a script that is stored as { content }', () => {
    const project = projectWith({ 5: { structured: { content: '初稿' } } });
    expect(readScript(project, null)).toEqual({ text: '初稿', sourceStep: 5 });
  });

  it('skips a step that was cleared', () => {
    const project = projectWith({
      5: { output: '初稿' },
      8: { output: '', structured: { content: '' } },
    });
    expect(readScript(project, null)).toEqual({ text: '初稿', sourceStep: 5 });
  });

  it('falls back to the task', () => {
    expect(readScript(projectWith({}), { scriptBody: '任务里的剧本' }).text).toBe('任务里的剧本');
    expect(readScript(null, null).text).toBe('');
  });
});

describe('parseScreenplayScenes', () => {
  it('splits at scene headings and keeps the text before the first one', () => {
    const scenes = parseScreenplayScenes(
      [
        '片名：末班地铁',
        '第一场 · 站台 · 夜 · 内',
        '第一场雨下了整夜。',
        '## 人物',
        '陈暮',
        '外景 街口 清晨',
        '天亮了。',
      ].join('\n')
    );
    expect(scenes).toMatchObject([
      {
        location: '站台',
        body: '片名：末班地铁\n\n第一场雨下了整夜。\n## 人物\n陈暮',
      },
      { intExt: '外', body: '天亮了。' },
    ]);
  });
});

describe('matchShotsToScene', () => {
  const scenes = parseScreenplayScenes(
    ['站台', '车厢', '站台'].map((place, i) => `第${i + 1}场 · ${place}\n\n正文`).join('\n\n')
  );
  const match = (shots: ReturnType<typeof makeShot>[]) =>
    scenes.map((scene) =>
      matchShotsToScene(scene, scenes.length, shots).map((s) => s.unitIndex)
    );

  it('shows a linked shot in its own scene only, also when another has the same place', () => {
    const shots = [
      makeShot(0, { sceneIndexHint: 0, copyArea: '站台全景' }),
      makeShot(1, { sceneIndexHint: 0, copyArea: '站台特写' }),
      makeShot(2, { sceneIndexHint: 0 }),
    ];
    expect(match(shots)).toEqual([[0, 1, 2], [], []]);
  });

  it('goes by the text of a shot whose scene no longer exists', () => {
    const shots = [
      makeShot(0, { sceneIndexHint: 0 }),
      makeShot(1, { sceneIndexHint: 7, copyArea: '车厢里' }),
    ];
    expect(match(shots)[1]).toEqual([1]);
  });
});

describe('shots stored in SQLite', () => {
  it('come back as they were', () => {
    const shots = [
      makeShot(0, { sceneIndexHint: 2 }),
      makeShot(1, { status: 'failed', errorMessage: '超时', noteArea: '' }),
      makeShot(2, { status: 'pending' }),
    ];
    expect(mapSeedanceDbUnits(toSeedanceUnits(shots, 't1'))).toEqual(shots);
  });

  it('get whole seconds, and no rewrite that is still running', () => {
    const stored = toSeedanceUnits([makeShot(0, { durationSec: 7.6, status: 'running' })], 't1');
    expect(mapSeedanceDbUnits(stored)).toMatchObject([{ durationSec: 8, status: 'done' }]);
  });
});

describe('ensureLinkedTaskId', () => {
  const finalize = vi.fn(async (_: { payload: { projectId: string } }) => ({ scriptTaskId: 't1' }));

  beforeEach(() => setUpDesktop({ screenplay_finalize_to_script_task: finalize }));
  afterEach(() => {
    vi.resetAllMocks();
    tearDownDesktop();
  });

  it('returns the task the backend creates for a project', async () => {
    await expect(ensureLinkedTaskId('p1', null)).resolves.toBe('t1');
    expect(finalize).toHaveBeenCalledWith({ payload: { projectId: 'p1' } });
  });

  it('creates nothing when the task is known', async () => {
    await expect(ensureLinkedTaskId('p1', 't0')).resolves.toBe('t0');
    expect(finalize).not.toHaveBeenCalled();
  });
});
