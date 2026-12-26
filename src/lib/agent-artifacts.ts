import { formatChineseSceneLabel, parseHeadingMeta } from './scenes';
import type { AgentRunArtifacts, AgentStageId, SeedanceUnit } from '../types/cineforge';

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function asRecords(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.map(asRecord) : [];
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function joinText(parts: unknown[], separator: string): string {
  return parts.map(text).filter(Boolean).join(separator);
}

// Any stage artifact can also be a raw string: the pipeline keeps the model's text when it is not valid JSON.

/** Build a single-line heading short enough for parseScreenplayScenes to recognize. */
function toSceneHeading(scene: JsonRecord, idx: number): string {
  const oneLine = (value: unknown) => text(value).replace(/\s+/g, ' ');
  const meta = parseHeadingMeta(oneLine(scene.heading), idx);
  const location = oneLine(scene.location);
  // Without a location, the heading text itself carries place, time and INT/EXT
  const parts = location
    ? [location, oneLine(scene.timeOfDay) || meta.timeOfDay, meta.intExt]
    : [meta.heading.replace(meta.label, '').replace(/^[\s·・\-:：]+/, '')];
  return joinText([formatChineseSceneLabel(idx + 1), ...parts], ' · ').slice(0, 72);
}

function hasSceneText(script: JsonRecord): boolean {
  return asRecords(script.scenes).some((s) => text(s.action) || text(s.dialogue));
}

/** Render the script stage as screenplay text that parseScreenplayScenes splits back into scenes. */
function toScriptBody(script: AgentRunArtifacts['script']): string {
  if (!script) return '';
  if (typeof script === 'string') return script;
  if (!hasSceneText(script)) {
    return text(script.content) || text(script.script) || JSON.stringify(script, null, 2);
  }
  return asRecords(script.scenes)
    .map((scene, idx) =>
      joinText([toSceneHeading(scene, idx), scene.action, scene.dialogue], '\n\n')
    )
    .join('\n\n\n');
}

function toAssetRecords(
  artifact: AgentRunArtifacts['assets']
): Array<{ assetType: string; assetDataJson: string }> {
  if (typeof artifact === 'string') {
    return [{ assetType: 'character', assetDataJson: JSON.stringify(artifact) }];
  }
  const assets = asRecord(artifact);
  const groups = {
    character: asRecords(assets.characters).map((c) => ({
      name: c.name,
      role: c.role,
      description: c.personality,
      visualPrompt: c.appearance,
    })),
    scene: asRecords(assets.scenes).map((s) => ({
      name: s.name,
      description: s.atmosphere,
      visualPrompt: joinText([s.atmosphere, s.visualDetails], '\n'),
    })),
    prop: asRecords(assets.props).map((p) => ({
      name: p.name,
      description: p.significance,
      visualPrompt: p.description,
    })),
  };
  return Object.entries(groups)
    .filter(([, items]) => items.length > 0)
    .map(([assetType, items]) => ({ assetType, assetDataJson: JSON.stringify(items) }));
}

// Missing numbers parse to NaN, which indexOf never matches
function toNumber(value: unknown): number {
  return parseInt(String(value), 10);
}

const PROMPT_LABELS = {
  imagePrompt: '画面提示词',
  videoPrompt: '视频提示词',
  negativePrompt: '负面提示词',
  aspectRatio: '画幅',
};

function toPromptNote(prompt: JsonRecord): string {
  return joinText(
    Object.entries(PROMPT_LABELS).map(
      ([key, label]) => text(prompt[key]) && `${label}：${text(prompt[key])}`
    ),
    '\n'
  );
}

/** The media prompts of each shot, as text for its note. */
function toShotNotes(shots: JsonRecord[], artifact: AgentRunArtifacts['mediaPrompts']): string[] {
  if (typeof artifact === 'string') return [text(artifact)];
  const prompts = asRecords(asRecord(artifact).prompts);
  const shotNumbers = shots.map((s) => toNumber(s.shotNumber));
  // Numbers that repeat, for example because they restart in every scene, cannot tell shots apart
  const isNumbered = new Set(shotNumbers).size === shots.length;
  return shots.map((_, idx) => {
    const byNumber = prompts.find((p) => toNumber(p.shotNumber) === shotNumbers[idx]);
    if (isNumbered && byNumber) return toPromptNote(byNumber);
    const byOrder = asRecord(prompts[idx]);
    const isOtherShots = isNumbered && shotNumbers.indexOf(toNumber(byOrder.shotNumber)) >= 0;
    return isOtherShots ? '' : toPromptNote(byOrder);
  });
}

function toSeedanceUnits(artifacts: AgentRunArtifacts): SeedanceUnit[] {
  const { script, storyboard, mediaPrompts } = artifacts;
  if (typeof storyboard === 'string') {
    if (!storyboard.trim()) return [];
    const note =
      typeof mediaPrompts === 'string'
        ? text(mediaPrompts)
        : asRecords(asRecord(mediaPrompts).prompts).map(toPromptNote).join('\n\n');
    return [
      {
        unitIndex: 0,
        durationSec: 10,
        copyArea: storyboard,
        noteAreaJson: note ? JSON.stringify({ note }) : undefined,
        status: 'completed',
      },
    ];
  }
  const sceneNumbers = asRecords(asRecord(script).scenes).map((s) => toNumber(s.sceneNumber));
  const shots = asRecords(asRecord(storyboard).shots);
  const notes = toShotNotes(shots, mediaPrompts);

  return shots.map((shot, idx) => {
    const visual = text(shot.visual);
    const dialogue = text(shot.dialogue);
    const sound = text(shot.sound);
    const sceneNumber = toNumber(shot.sceneNumber);
    const sceneIndex =
      sceneNumbers.length > 0 ? sceneNumbers.indexOf(sceneNumber) : sceneNumber - 1;
    return {
      unitIndex: idx,
      durationSec: Number(shot.durationSec) || 10,
      sceneType: '叙事',
      // Sub-shots are written as "0-3秒：…；3-11秒：…" inside `visual`
      subShotCount: visual.match(/\d+\s*[-–—~]\s*\d+\s*秒/g)?.length ?? 1,
      copyArea: joinText(
        [shot.camera, visual, dialogue && `台词：${dialogue}`, sound && `声音：${sound}`],
        '\n'
      ),
      noteAreaJson: JSON.stringify({
        title: `镜头 ${idx + 1}`,
        summary: visual,
        note: notes[idx] || undefined,
        sceneIndex: sceneIndex >= 0 ? sceneIndex : undefined,
      }),
      status: 'completed',
    };
  });
}

/** Convert a run_done payload into the archive accepted by import_project_archive. */
export function buildArchiveFromAgentArtifacts(params: {
  title: string;
  concept: string;
  duration: string;
  genres: string[];
  artifacts: AgentRunArtifacts;
}): JsonRecord {
  const { artifacts } = params;
  const title = params.title.trim() || '制片 Agent 项目';
  const review = artifacts.review ?? null;
  const seedanceUnits = toSeedanceUnits(artifacts);

  return {
    version: '3.4.0',
    exportedAt: new Date().toISOString(),
    project: {
      name: title,
      moduleType: 'script',
      status: 'active',
    },
    scriptTask: {
      mode: 'agentic',
      inputSummary: params.concept || title,
      genre: params.genres.join('、'),
      duration: params.duration || '8分钟',
      stage: 'finalized',
      reviewScore: typeof review?.score === 'number' ? review.score : null,
      reviewStatus: review ? 'reviewed' : null,
    },
    scriptOutputs: [
      {
        stage: 'final',
        scriptBody: toScriptBody(artifacts.script),
        reviewJson: review ? JSON.stringify(review) : null,
      },
    ],
    assets: toAssetRecords(artifacts.assets),
    seedanceAnalysis:
      seedanceUnits.length > 0
        ? {
            structureType: 'Agent 自动拆解',
            totalSec: seedanceUnits.reduce((sum, u) => sum + (u.durationSec ?? 0), 0),
            totalUnits: seedanceUnits.length,
            unitsPlanJson: JSON.stringify(seedanceUnits),
          }
        : null,
    seedanceUnits,
    mediaGenerations: [],
  };
}

// Text for the approval window. Outputs are not checked against the schema, so a field with an unknown name or type
// is listed as it is: nothing may be approved unseen.

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function toList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [value];
}

/** Any value as readable text; nested values stay JSON. */
function showValue(value: unknown): string {
  if (value == null) return '';
  if (typeof value !== 'object') return String(value).trim();
  if (Object.keys(value).length === 0) return '';
  const isTextList = Array.isArray(value) && value.every((v) => typeof v === 'string');
  return isTextList ? value.join('\n').trim() : JSON.stringify(value, null, 2);
}

/** Each filled field with its label, the labelled ones first. */
function showFields(item: unknown, labels: Record<string, string> = {}): string {
  if (!isRecord(item)) return showValue(item);
  return Object.keys({ ...labels, ...item })
    .map((key) => {
      const value = showValue(item[key]);
      return value && `${labels[key] ?? key}：${value.includes('\n') ? '\n' : ''}${value}`;
    })
    .filter(Boolean)
    .join('\n');
}

function showSection(
  title: string,
  items: unknown,
  showItem: (item: unknown, idx: number) => string,
  separator = '\n\n'
): string {
  const body = joinText(toList(items).map(showItem), separator);
  return body && `【${title}】\n${body}`;
}

/** The number and heading of a scene as the model wrote them, and what the script body does not show. */
function showSceneLine(scene: unknown, idx: number, isInBody: boolean): string {
  if (!isRecord(scene)) return showValue(scene);
  const { sceneNumber, heading, location, timeOfDay } = scene;
  // The heading in the body needs a location to show the time, and is cut at 72 characters
  const isPlaceInBody =
    isInBody && text(location) && toSceneHeading(scene, idx).length < 72;
  const line = [showValue(sceneNumber), showValue(heading)];
  if (!isPlaceInBody) line.push(text(location), text(timeOfDay));
  const labels = { location: '地点', timeOfDay: '时间', action: '动作', dialogue: '台词' };
  const rest = Object.entries(scene).filter(
    ([key, value]) =>
      !['sceneNumber', 'heading'].includes(key) && !(key in labels && typeof value === 'string')
  );
  return joinText([joinText(line, ' · '), showFields(Object.fromEntries(rest), labels)], '\n');
}

function showScript(script: JsonRecord): string {
  const { title, logline, synopsis, scenes, ...rest } = script;
  const hasScenesInBody = hasSceneText(script);
  if (!hasScenesInBody) {
    const bodyKey = ['content', 'script'].find((key) => text(script[key]));
    if (!bodyKey) return '';
    delete rest[bodyKey]; // Shown as the body
  }
  return joinText(
    [
      showFields(
        { title, logline, synopsis },
        { title: '片名', logline: '一句话梗概', synopsis: '故事梗概' }
      ),
      showSection('场次', scenes, (s, idx) => showSceneLine(s, idx, hasScenesInBody), '\n'),
      toScriptBody(script),
      showFields(rest),
    ],
    '\n\n\n'
  );
}

function showReview({ score, summary, issues, suggestions, ...rest }: JsonRecord): string {
  const showPoint = (point: unknown, idx: number) => showValue(point) && `${idx + 1}. ${showValue(point)}`;
  return joinText(
    [
      showFields({ score, summary }, { score: '评分', summary: '总评' }),
      showSection('问题', issues, showPoint, '\n'),
      showSection('修改建议', suggestions, showPoint, '\n'),
      showFields(rest),
    ],
    '\n\n'
  );
}

function showAssets({ characters, scenes, props, ...rest }: JsonRecord): string {
  const show = (labels: Record<string, string>) => (item: unknown) =>
    showFields(item, { name: '名称', ...labels });
  return joinText(
    [
      showSection('角色', characters, show({ role: '身份', appearance: '外貌', personality: '性格' })),
      showSection('场景', scenes, show({ atmosphere: '氛围', visualDetails: '画面细节' })),
      showSection('道具', props, show({ significance: '作用', description: '外观' })),
      showFields(rest),
    ],
    '\n\n\n'
  );
}

/** A line such as "镜头 1 · 第 2 场 · 12 秒", then the other fields. */
function showShot(item: unknown, labels: Record<string, string>): string {
  if (!isRecord(item)) return showValue(item);
  const { shotNumber, sceneNumber, durationSec, ...fields } = item;
  const showCount = (before: string, value: unknown, after: string) => {
    const count = showValue(value);
    return count && `${before}${count}${after}`;
  };
  const counts = [
    showCount('镜头 ', shotNumber, ''),
    showCount('第 ', sceneNumber, ' 场'),
    showCount('', durationSec, ' 秒'),
  ];
  return joinText([joinText(counts, ' · '), showFields(fields, labels)], '\n');
}

function showShots(shots: unknown, labels: Record<string, string>, rest: JsonRecord): string {
  const blocks = toList(shots).map((shot) => showShot(shot, labels));
  return joinText([...blocks, showFields(rest)], '\n\n');
}

const SHOT_LABELS = { camera: '镜头语言', visual: '画面', dialogue: '台词', sound: '声音' };

function showStage(stage: AgentStageId, output: JsonRecord): string {
  switch (stage) {
    case 'script':
      return showScript(output);
    case 'review':
      return showReview(output);
    case 'assets':
      return showAssets(output);
    case 'storyboard': {
      const { shots, ...rest } = output;
      return showShots(shots, SHOT_LABELS, rest);
    }
    case 'media_prompts': {
      const { prompts, ...rest } = output;
      return showShots(prompts, PROMPT_LABELS, rest);
    }
    default:
      return '';
  }
}

/** The output of a stage as text for a person: every filled field, or the JSON when it cannot be shown as text. */
export function formatStageOutput(stage: AgentStageId, output: unknown): string {
  if (!showValue(output)) return '这个阶段没有产出内容。';
  if (typeof output === 'string') return output;
  return showStage(stage, asRecord(output)) || JSON.stringify(output, null, 2);
}
