import { formatChineseSceneLabel, parseHeadingMeta } from './scenes';
import type { AgentRunArtifacts, SeedanceUnit } from '../types/cineforge';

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

/** Render the script stage as screenplay text that parseScreenplayScenes splits back into scenes. */
function toScriptBody(script: AgentRunArtifacts['script']): string {
  if (!script) return '';
  if (typeof script === 'string') return script;
  const scenes = asRecords(script.scenes);
  if (!scenes.some((s) => text(s.action) || text(s.dialogue))) {
    return text(script.content) || text(script.script) || JSON.stringify(script, null, 2);
  }
  return scenes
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

function toPromptNote(prompt: JsonRecord): string {
  const line = (label: string, value: unknown) => text(value) && `${label}：${text(value)}`;
  return joinText(
    [
      line('画面提示词', prompt.imagePrompt),
      line('视频提示词', prompt.videoPrompt),
      line('负面提示词', prompt.negativePrompt),
      line('画幅', prompt.aspectRatio),
    ],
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
