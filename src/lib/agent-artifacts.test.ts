import { describe, expect, it } from 'vitest';
import type { AgentRunArtifacts, AssetRecord, SeedanceUnit } from '../types/cineforge';
import { buildArchiveFromAgentArtifacts } from './agent-artifacts';
import {
  mapSeedanceDbUnits,
  matchShotsToScene,
  parseAssetRecordsToBible,
  parseScreenplayScenes,
} from './scenes';

/** What the app shows after importing the archive of these artifacts. */
function importArtifacts(artifacts: AgentRunArtifacts) {
  const archive = buildArchiveFromAgentArtifacts({
    title: '末班地铁',
    concept: '夜班站务员捡到一块倒走的怀表',
    duration: '3分钟',
    genres: ['悬疑', '温情'],
    artifacts,
  }) as {
    scriptTask: { genre: string; reviewScore: number | null; reviewStatus: string | null };
    scriptOutputs: Array<{ scriptBody: string; reviewJson: string | null }>;
    assets: AssetRecord[];
    seedanceUnits: SeedanceUnit[];
  };
  const { genre, reviewScore, reviewStatus } = archive.scriptTask;
  const { scriptBody: script, reviewJson } = archive.scriptOutputs[0];
  return {
    genre,
    review: { reviewScore, reviewStatus, reviewJson },
    script,
    scenes: parseScreenplayScenes(script),
    bible: parseAssetRecordsToBible(archive.assets),
    shots: mapSeedanceDbUnits(archive.seedanceUnits),
  };
}

function notesFor(shotNumbers: number[], promptNumbers: number[]): string[] {
  const { shots } = importArtifacts({
    storyboard: { shots: shotNumbers.map((shotNumber) => ({ shotNumber, visual: '站台' })) },
    mediaPrompts: {
      prompts: promptNumbers.map((shotNumber, idx) => ({
        shotNumber,
        imagePrompt: `第 ${idx + 1} 条提示词`,
      })),
    },
  });
  return shots.map((s) => s.noteArea);
}

describe('buildArchiveFromAgentArtifacts', () => {
  it('keeps scenes, visual prompts and shot links through an import', () => {
    const { genre, scenes, bible, shots } = importArtifacts({
      script: {
        title: '末班地铁',
        scenes: [
          {
            sceneNumber: 1,
            heading: '内景 地铁站台 - 深夜',
            location: '地铁站台',
            timeOfDay: '深夜',
            action: '△ 中景：陈暮拾起怀表，表针倒走。',
            dialogue: '陈暮：谁落下的？',
          },
          {
            sceneNumber: 2,
            heading: '外景 换乘通道 - 黎明',
            location: '换乘通道',
            timeOfDay: '黎明',
            action: '△ 全景：应急灯逐盏熄灭。',
            dialogue: '',
          },
        ],
      },
      review: { score: 91, summary: '节奏紧凑', issues: [], suggestions: [] },
      assets: {
        characters: [
          { name: '陈暮', role: '主角', appearance: '方脸，深蓝制服', personality: '寡言' },
        ],
        scenes: [{ name: '地铁站台', atmosphere: '冷青灰', visualDetails: '瓷砖剥落，空镜' }],
        props: [{ name: '怀表', significance: '线索', description: '黄铜，表壳有划痕' }],
      },
      storyboard: {
        shots: [
          {
            shotNumber: 1,
            sceneNumber: 1,
            durationSec: 12,
            camera: '中景推近',
            visual: '0-5秒：拾起怀表；5-12秒：表针倒走',
            dialogue: '谁落下的？',
            sound: '隧道风声',
          },
          { shotNumber: 2, sceneNumber: 2, durationSec: 8, camera: '全景', visual: '灯光熄灭' },
        ],
      },
      mediaPrompts: {
        prompts: [
          { shotNumber: 1, imagePrompt: '站台特写', videoPrompt: '缓慢推近' },
          { shotNumber: 2, imagePrompt: '通道全景', videoPrompt: '固定机位' },
        ],
      },
    });

    expect(genre).toBe('悬疑、温情');
    expect(scenes).toMatchObject([
      {
        location: '地铁站台',
        timeOfDay: '深夜',
        intExt: '内',
        body: '△ 中景：陈暮拾起怀表，表针倒走。\n\n陈暮：谁落下的？',
      },
      { location: '换乘通道', timeOfDay: '黎明', intExt: '外' },
    ]);
    expect(bible).toMatchObject({
      characters: [{ name: '陈暮', subtitle: '主角', visualPrompt: '方脸，深蓝制服' }],
      scenes: [{ name: '地铁站台', visualPrompt: '冷青灰\n瓷砖剥落，空镜' }],
      props: [{ name: '怀表', visualPrompt: '黄铜，表壳有划痕' }],
    });
    expect(shots).toMatchObject([
      {
        durationSec: 12,
        subShotCount: 2,
        copyArea:
          '中景推近\n0-5秒：拾起怀表；5-12秒：表针倒走\n台词：谁落下的？\n声音：隧道风声',
        noteArea: '画面提示词：站台特写\n视频提示词：缓慢推近',
      },
      { durationSec: 8, noteArea: '画面提示词：通道全景\n视频提示词：固定机位' },
    ]);
    const shotsPerScene = scenes.map((scene) =>
      matchShotsToScene(scene, scenes.length, shots).map((s) => s.unitIndex)
    );
    expect(shotsPerScene).toEqual([[0], [1]]);
  });

  it('keeps the review with its score', () => {
    const review = { score: 91, summary: '节奏紧凑', issues: [], suggestions: ['收紧结尾'] };
    expect(importArtifacts({ review }).review).toEqual({
      reviewScore: 91,
      reviewStatus: 'reviewed',
      reviewJson: JSON.stringify(review),
    });
  });

  it('reads place and time from the heading of a scene without a location', () => {
    const { scenes } = importArtifacts({
      script: { scenes: [{ heading: '第一场 · 旧书店 · 夜 · 内', action: '翻书。' }] },
    });
    expect(scenes).toMatchObject([
      {
        heading: '第一场 · 旧书店 · 夜 · 内',
        label: '第一场',
        location: '旧书店',
        timeOfDay: '夜',
        intExt: '内',
        body: '翻书。',
      },
    ]);
  });

  it('links a shot by scene number, also when it is text, and leaves it unlinked without one', () => {
    const { shots } = importArtifacts({
      script: {
        scenes: [
          { sceneNumber: 3, location: '站台', action: '等车' },
          { sceneNumber: 4, location: '车厢', action: '落座' },
          { location: '通道', action: '离开' },
        ],
      },
      storyboard: { shots: [{ sceneNumber: '4' }, { sceneNumber: 3 }, {}] },
    });
    expect(shots.map((s) => s.sceneIndexHint)).toEqual([1, 0, null]);
  });

  it('gives each shot the prompts with its number, whatever their order', () => {
    expect(notesFor([1, 2, 3], [3, 1, 2])).toEqual([
      '画面提示词：第 2 条提示词',
      '画面提示词：第 3 条提示词',
      '画面提示词：第 1 条提示词',
    ]);
  });

  it('goes by position when shot numbers repeat', () => {
    expect(notesFor([1, 2, 1], [1, 2, 1])).toEqual([
      '画面提示词：第 1 条提示词',
      '画面提示词：第 2 条提示词',
      '画面提示词：第 3 条提示词',
    ]);
  });

  it('never gives a shot the prompts of another one', () => {
    const [first, second, third] = notesFor([1, 2, 3], [1, 3]);
    expect(first).toContain('第 1 条提示词');
    expect(second).not.toContain('提示词');
    expect(third).toContain('第 2 条提示词');
  });

  it('keeps stages that came back as plain text', () => {
    const { script, bible, shots } = importArtifacts({
      script: '第一场 · 站台 · 夜 · 内\n\n等车。',
      assets: '陈暮，站务员',
      storyboard: '镜头一：站台全景',
      mediaPrompts: '站台，冷光',
    });
    expect(script).toBe('第一场 · 站台 · 夜 · 内\n\n等车。');
    expect(bible.characters).toMatchObject([{ name: '陈暮，站务员' }]);
    expect(shots).toMatchObject([{ copyArea: '镜头一：站台全景', noteArea: '站台，冷光' }]);
  });

  it('keeps the text of a script that has no usable scenes', () => {
    expect(importArtifacts({ script: { content: '正文' } }).script).toBe('正文');
    expect(importArtifacts({ script: { draft: '正文' } }).script).toContain('正文');
  });
});
