import { describe, expect, it } from 'vitest';
import type { AgentRunArtifacts, AssetRecord, SeedanceUnit } from '../types/cineforge';
import { buildArchiveFromAgentArtifacts, formatStageOutput } from './agent-artifacts';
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

describe('formatStageOutput', () => {
  const script = {
    title: '末班地铁',
    logline: '站务员捡到倒走的怀表',
    synopsis: '他顺着怀表找到失主。',
    scenes: [
      {
        sceneNumber: 1,
        heading: '第1场 内景 地铁站台 - 深夜',
        location: '地铁站台',
        timeOfDay: '深夜',
        action: '△ 陈暮拾起怀表。',
        dialogue: '陈暮：谁落下的？',
      },
      { sceneNumber: 2, heading: '外景 街口 夜', location: '街口', timeOfDay: '夜', action: '△ 雨停。' },
    ],
  };

  it('shows the summary and scene list of a script, then the body as it is imported', () => {
    const body = importArtifacts({ script }).script;
    expect(body).toContain('第一场 · 地铁站台 · 深夜 · 内\n\n△ 陈暮拾起怀表。\n\n陈暮：谁落下的？');
    expect(formatStageOutput('script', script)).toBe(
      '片名：末班地铁\n一句话梗概：站务员捡到倒走的怀表\n故事梗概：他顺着怀表找到失主。\n\n\n' +
        '【场次】\n1 · 第1场 内景 地铁站台 - 深夜\n2 · 外景 街口 夜\n\n\n' +
        body
    );
  });

  it('lists the fields that the script body cannot show', () => {
    const longPlace = '很长的地点'.repeat(16);
    const shown = formatStageOutput('script', {
      scenes: [
        { sceneNumber: 4, heading: '---', location: '站台', timeOfDay: '夜', action: '等车。' },
        { heading: 'INT. CAR', timeOfDay: '清晨', dialogue: ['甲：早。', '乙：早。'], 情绪: '平静' },
        { sceneNumber: 6, location: longPlace, timeOfDay: '正午', action: '离开。' },
      ],
    });
    expect(shown).toContain(
      '【场次】\n4 · ---\nINT. CAR · 清晨\n台词：\n甲：早。\n乙：早。\n情绪：平静\n' +
        `6 · ${longPlace} · 正午\n\n\n第一场 · 站台 · 夜`
    );
  });

  it('shows the text of a script without scene text as it is imported', () => {
    for (const key of ['content', 'script']) {
      const plain = {
        title: '末班地铁',
        scenes: [{ heading: '内景', location: '站台', timeOfDay: '夜' }],
        [key]: '等车。\n\n落座。',
        备注: '初稿',
      };
      const body = importArtifacts({ script: plain }).script;
      expect(body).toBe('等车。\n\n落座。');
      expect(formatStageOutput('script', plain)).toBe(
        `片名：末班地铁\n\n\n【场次】\n内景 · 站台 · 夜\n\n\n${body}\n\n\n备注：初稿`
      );
    }
  });

  it('shows every field of the other stages', () => {
    expect(
      formatStageOutput('review', {
        score: 91,
        summary: '节奏紧凑',
        issues: ['结尾偏慢', '对白重复'],
        suggestions: ['收紧结尾'],
      })
    ).toBe(
      '评分：91\n总评：节奏紧凑\n\n【问题】\n1. 结尾偏慢\n2. 对白重复\n\n【修改建议】\n1. 收紧结尾'
    );
    expect(
      formatStageOutput('assets', {
        characters: [
          { name: '陈暮', role: '主角', appearance: '深蓝制服', personality: '寡言' },
          { name: '周宁', role: '同事' },
        ],
        scenes: [{ name: '站台', atmosphere: '冷青灰', visualDetails: '瓷砖剥落' }],
        props: [{ name: '怀表', significance: '线索', description: '黄铜' }],
      })
    ).toBe(
      '【角色】\n名称：陈暮\n身份：主角\n外貌：深蓝制服\n性格：寡言\n\n名称：周宁\n身份：同事\n\n\n' +
        '【场景】\n名称：站台\n氛围：冷青灰\n画面细节：瓷砖剥落\n\n\n' +
        '【道具】\n名称：怀表\n作用：线索\n外观：黄铜'
    );
    expect(
      formatStageOutput('storyboard', {
        shots: [
          {
            shotNumber: 1,
            sceneNumber: 2,
            durationSec: 12,
            camera: '中景推近',
            visual: '拾起怀表',
            dialogue: '谁落下的？',
            sound: '风声',
          },
          { shotNumber: 2, visual: '灯灭', dialogue: '' },
        ],
      })
    ).toBe(
      '镜头 1 · 第 2 场 · 12 秒\n镜头语言：中景推近\n画面：拾起怀表\n台词：谁落下的？\n声音：风声\n\n' +
        '镜头 2\n画面：灯灭'
    );
    expect(
      formatStageOutput('media_prompts', {
        prompts: [
          {
            shotNumber: 1,
            imagePrompt: '站台特写',
            videoPrompt: '缓慢推近',
            negativePrompt: '文字',
            aspectRatio: '16:9',
          },
        ],
      })
    ).toBe('镜头 1\n画面提示词：站台特写\n视频提示词：缓慢推近\n负面提示词：文字\n画幅：16:9');
  });

  it('leaves out empty groups and keeps fields it does not know', () => {
    expect(
      formatStageOutput('assets', { characters: [], props: [{ name: '怀表', 材质: ['黄铜', '玻璃'] }] })
    ).toBe('【道具】\n名称：怀表\n材质：\n黄铜\n玻璃');
    expect(formatStageOutput('storyboard', { shots: ['站台全景', { visual: '灯灭' }], 备注: 3 })).toBe(
      '站台全景\n\n画面：灯灭\n\n备注：3'
    );
  });

  it('keeps plain text, and falls back to JSON when there is nothing to show as text', () => {
    expect(formatStageOutput('script', '第一场\n\n等车。\n')).toBe('第一场\n\n等车。\n');
    const stages = ['script', 'review', 'assets', 'storyboard', 'media_prompts'] as const;
    for (const stage of stages) {
      const list = [{ visual: '站台' }];
      expect(formatStageOutput(stage, list)).toBe(JSON.stringify(list, null, 2));
      expect(formatStageOutput(stage, { draft: '正文' })).toContain('正文');
      for (const output of [null, undefined, '', {}, []]) {
        expect(formatStageOutput(stage, output)).toBe('这个阶段没有产出内容。');
      }
    }
    const headingOnly = { scenes: [{ heading: '站台' }] };
    expect(formatStageOutput('script', headingOnly)).toBe(JSON.stringify(headingOnly, null, 2));
    expect(formatStageOutput('unknown' as 'script', { a: 1 })).toBe('{\n  "a": 1\n}');
  });
});
