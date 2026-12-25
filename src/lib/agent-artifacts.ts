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

function toSeedanceUnits(artifacts: AgentRunArtifacts): SeedanceUnit[] {
  const { script, storyboard } = artifacts;
  if (typeof storyboard === 'string') {
    return storyboard.trim()
      ? [{ unitIndex: 0, durationSec: 10, copyArea: storyboard, status: 'completed' }]
      : [];
  }
  // Missing numbers parse to NaN, which indexOf never matches
  const toNumber = (value: unknown) => parseInt(String(value), 10);
  const sceneNumbers = asRecords(asRecord(script).scenes).map((s) => toNumber(s.sceneNumber));

  return asRecords(asRecord(storyboard).shots).map((shot, idx) => {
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
    promptOutput: artifacts.mediaPrompts
      ? {
          outputJson:
            typeof artifacts.mediaPrompts === 'string'
              ? artifacts.mediaPrompts
              : JSON.stringify(artifacts.mediaPrompts),
        }
      : null,
    mediaGenerations: [],
  };
}
