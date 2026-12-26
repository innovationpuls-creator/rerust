import { screenplayFinalizeToScriptTask } from './tauri';
import type {
  AssetBibleState,
  AssetItem,
  AssetRecord,
  ParsedScene,
  ScreenplayProject,
  ScriptTaskDetail,
  SeedanceUnit,
  ShotCardData,
} from '../types/cineforge';

const CHINESE_NUMERALS = [
  '一',
  '二',
  '三',
  '四',
  '五',
  '六',
  '七',
  '八',
  '九',
  '十',
  '十一',
  '十二',
  '十三',
  '十四',
  '十五',
  '十六',
  '十七',
  '十八',
  '十九',
  '二十',
];

export function formatChineseSceneLabel(indexOneBased: number): string {
  if (indexOneBased >= 1 && indexOneBased <= CHINESE_NUMERALS.length) {
    return `第${CHINESE_NUMERALS[indexOneBased - 1]}场`;
  }
  return `第${indexOneBased}场`;
}

function cleanExtractedScriptText(raw: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (
        parsed &&
        typeof parsed === 'object' &&
        typeof parsed.content === 'string' &&
        Object.keys(parsed).length <= 2
      ) {
        return parsed.content.trim() ? parsed.content : '';
      }
    } catch {
      // Keep raw text if not valid JSON
    }
  }
  return raw;
}

function extractBestScriptText(
  project: ScreenplayProject | null,
  task: ScriptTaskDetail | null
): { text: string; sourceStep: number | null; source: 'project' | 'task' | 'empty' } {
  if (project?.steps) {
    // Prefer full screenplay draft steps, then earlier story/structure steps
    const priority = [8, 5, 4, 3, 2, 1, 6, 7];
    for (const stepNum of priority) {
      const rec = project.steps[String(stepNum)];
      if (!rec?.versions?.length) continue;
      const active =
        rec.versions.find((v) => v.isActive) ||
        rec.versions[rec.versions.length - 1];
      const output = (active?.output || '').trim();
      if (output.length > 0) {
        return { text: active.output || '', sourceStep: stepNum, source: 'project' };
      }
      if (active?.structured) {
        // A step that was cleared has no script
        const { content } = active.structured as { content?: unknown };
        if (typeof content === 'string' && !content.trim()) continue;
        const serialized =
          typeof active.structured === 'string'
            ? active.structured
            : JSON.stringify(active.structured, null, 2);
        if (serialized.trim().length > 2) {
          return { text: serialized, sourceStep: stepNum, source: 'project' };
        }
      }
    }
  }

  if (task) {
    const candidates = [task.body, task.scriptBody, task.content];
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim().length > 0) {
        return { text: c, sourceStep: null, source: 'task' };
      }
    }
    if (Array.isArray(task.sections) && task.sections.length > 0) {
      const joined = task.sections
        .map((s) => {
          const title = (s.title || '').trim();
          const content = (s.content || '').trim();
          return title ? `${title}\n${content}` : content;
        })
        .filter(Boolean)
        .join('\n\n');
      if (joined.trim().length > 0) {
        return { text: joined, sourceStep: null, source: 'task' };
      }
    }
  }

  return { text: '', sourceStep: null, source: 'empty' };
}

/** The latest usable screenplay text of a project, else of its task. */
export function readScript(
  project: ScreenplayProject | null,
  task: ScriptTaskDetail | null
): { text: string; sourceStep: number } {
  const { text, sourceStep } = extractBestScriptText(project, task);
  return { text: cleanExtractedScriptText(text), sourceStep: sourceStep ?? 5 };
}

/** Estimate playback duration in seconds for a Chinese screenplay excerpt. */
export function estimateSceneDurationSec(text: string): number {
  const clean = text.replace(/\s+/g, '');
  if (!clean) return 0;
  // ~4.5 chars/sec for dialogue + stage directions in short cinema scripts
  return Math.max(10, Math.round(clean.length / 4.5));
}

export function formatDurationLabel(sec: number): string {
  if (sec <= 0) return '0s';
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s === 0 ? `${m}m` : `${m}m${s}s`;
}

const SCENE_HEADING_RE =
  /^(?:#{1,3}\s*)?(?:\*{1,2})?((?:第[一二三四五六七八九十百千万0-9]+[场幕](?:[\s·・|｜\-—:：].+)?|场次\s*[0-9]+(?:[\s·・|｜\-—:：].+)?|Scene\s*[0-9]+(?:[\s·・|｜\-—:：].+)?|(?:INT|EXT|INT\/EXT|I\/E)\.?\s+.+|内景\s*[·・\-\s]?.+|外景\s*[·・\-\s]?.+))(?:\*{1,2})?\s*$/i;

export function parseHeadingMeta(rawHeading: string, fallbackIndex: number): {
  label: string;
  heading: string;
  intExt: string;
  location: string;
  timeOfDay: string;
} {
  const heading = rawHeading
    .replace(/^#{1,3}\s*/, '')
    .replace(/^\*{1,2}|\*{1,2}$/g, '')
    .trim();

  let label = formatChineseSceneLabel(fallbackIndex + 1);
  const labelMatch = heading.match(/^(第[一二三四五六七八九十百千万0-9]+[场幕]|场次\s*[0-9]+|Scene\s*[0-9]+)/i);
  if (labelMatch) {
    label = labelMatch[1].replace(/\s+/g, '');
  }

  let intExt = '';
  if (/(?:^|[\s·・\-|/])(?:内景|内|INT\.?)(?:$|[\s·・\-|/])/i.test(heading)) {
    intExt = '内';
  } else if (/(?:^|[\s·・\-|/])(?:外景|外|EXT\.?)(?:$|[\s·・\-|/])/i.test(heading)) {
    intExt = '外';
  }

  let timeOfDay = '';
  const todMatch = heading.match(/(凌晨|黎明|清晨|早晨|上午|中午|正午|下午|黄昏|傍晚|日暮|入夜|深夜|午夜|夜|日|DAY|NIGHT|DUSK|DAWN)/i);
  if (todMatch) {
    timeOfDay = todMatch[1];
  }

  const parts = heading
    .split(/[·・|｜\-—/]+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const locationPart = parts.find((p) => {
    if (p === label) return false;
    if (/^(内|外|内景|外景|INT\.?|EXT\.?|日|夜|黄昏|傍晚|清晨|深夜|午夜|黎明|DAY|NIGHT)$/i.test(p)) {
      return false;
    }
    if (/^第[一二三四五六七八九十百千万0-9]+[场幕]$/.test(p)) return false;
    return p.length >= 2;
  });

  const location = locationPart || heading.replace(label, '').replace(/^[·・\-\s:：]+/, '').trim() || '未命名场景';

  return { label, heading, intExt, location, timeOfDay };
}

/**
 * Parse a Chinese or Fountain screenplay draft into discrete scenes.
 * Falls back gracefully to a single draft scene when no explicit scene headers exist.
 */
export function parseScreenplayScenes(scriptText: string): ParsedScene[] {
  const normalized = (scriptText || '').replace(/\r\n/g, '\n');
  if (!normalized.trim()) {
    return [
      {
        id: 'scene-0',
        index: 0,
        label: '第一场',
        heading: '第一场 · 未命名场景 · 夜 · 内',
        intExt: '内',
        location: '未命名场景',
        timeOfDay: '夜',
        body: '',
        rawStart: 0,
        rawEnd: 0,
        estimatedSec: 0,
      },
    ];
  }

  const lines = normalized.split('\n');
  const markers: Array<{ lineIdx: number; offset: number; heading: string }> = [];
  let cursor = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.length > 0 && trimmed.length <= 72 && SCENE_HEADING_RE.test(trimmed)) {
      // Avoid splitting on generic markdown section headers like "## 故事核"
      if (!/^#{1,3}\s*(故事核|主题|人物|角色|三幕|节拍|大纲|总结|备注)/.test(trimmed)) {
        markers.push({ lineIdx: i, offset: cursor, heading: trimmed });
      }
    }
    cursor += line.length + 1;
  }

  if (markers.length === 0) {
    return [
      {
        id: 'scene-0',
        index: 0,
        label: '第一场',
        heading: '第一场 · 剧本正文草稿',
        intExt: '',
        location: '剧本正文草稿',
        timeOfDay: '',
        body: normalized.trim(),
        rawStart: 0,
        rawEnd: normalized.length,
        estimatedSec: estimateSceneDurationSec(normalized),
      },
    ];
  }

  const scenes: ParsedScene[] = [];

  // Preserve leading preamble before the first explicit header inside scene 0 if substantial
  const preamble = normalized.slice(0, markers[0].offset).trim();

  markers.forEach((m, idx) => {
    const startOffset = m.offset;
    const endOffset = idx + 1 < markers.length ? markers[idx + 1].offset : normalized.length;
    const headingLineEnd = normalized.indexOf('\n', startOffset);
    const bodyStart = headingLineEnd === -1 ? endOffset : Math.min(headingLineEnd + 1, endOffset);
    let body = normalized.slice(bodyStart, endOffset).trim();
    if (idx === 0 && preamble.length > 0) {
      body = `${preamble}\n\n${body}`.trim();
    }
    const meta = parseHeadingMeta(m.heading, idx);
    scenes.push({
      id: `scene-${idx}`,
      index: idx,
      label: meta.label,
      heading: meta.heading,
      intExt: meta.intExt,
      location: meta.location,
      timeOfDay: meta.timeOfDay,
      body,
      rawStart: startOffset,
      rawEnd: endOffset,
      estimatedSec: estimateSceneDurationSec(body),
    });
  });

  return scenes;
}

/** Rebuild full script text after editing one scene's heading or body. */
export function rebuildScriptFromScenes(scenes: ParsedScene[]): string {
  return scenes
    .map((s) => {
      const head = (s.heading || s.label).trim();
      const body = (s.body || '').trim();
      return body ? `${head}\n\n${body}` : head;
    })
    .join('\n\n\n');
}

export function replaceSceneContent(
  scenes: ParsedScene[],
  sceneIndex: number,
  nextHeading: string,
  nextBody: string
): string {
  const updated = scenes.map((scene, idx) =>
    idx === sceneIndex
      ? {
          ...scene,
          heading: nextHeading,
          body: nextBody,
        }
      : scene
  );
  return rebuildScriptFromScenes(updated);
}

export function createNextSceneTemplate(existingCount: number): ParsedScene {
  const label = formatChineseSceneLabel(existingCount + 1);
  return {
    id: `scene-${existingCount}-${Date.now()}`,
    index: existingCount,
    label,
    heading: `${label} · 新场景 · 夜 · 内`,
    intExt: '内',
    location: '新场景',
    timeOfDay: '夜',
    body: '',
    rawStart: 0,
    rawEnd: 0,
    estimatedSec: 0,
  };
}

function coreToken(name: string): string {
  return name
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[【\[][^\]】]*[\]】]/g, '')
    .trim();
}

/** Match characters, scenes, and props that appear in the active scene text. */
export function matchAssetsToScene(
  scene: ParsedScene | null,
  bible: AssetBibleState
): {
  matchedCharacters: AssetItem[];
  matchedScenes: AssetItem[];
  matchedProps: AssetItem[];
  matchedIds: Set<string>;
} {
  const matchedIds = new Set<string>();
  if (!scene) {
    return { matchedCharacters: [], matchedScenes: [], matchedProps: [], matchedIds };
  }
  const haystack = `${scene.heading}\n${scene.location}\n${scene.body}`.toLowerCase();

  const matches = (item: AssetItem): boolean => {
    const raw = (item.name || '').trim();
    if (!raw) return false;
    const base = coreToken(raw).toLowerCase();
    if (base.length >= 2 && haystack.includes(base)) return true;
    if (raw.length >= 2 && haystack.includes(raw.toLowerCase())) return true;
    // Also support 2-char surname/nickname match for 3+ char Chinese names (e.g., "陈叔")
    if (base.length >= 3 && /[\u4e00-\u9fa5]{3,}/.test(base)) {
      const tail = base.slice(-2);
      if (haystack.includes(tail)) return true;
    }
    return false;
  };

  const matchedCharacters = bible.characters.filter((c) => {
    const hit = matches(c);
    if (hit) matchedIds.add(c.id);
    return hit;
  });
  const matchedScenes = bible.scenes.filter((s) => {
    const hit = matches(s);
    if (hit) matchedIds.add(s.id);
    return hit;
  });
  const matchedProps = bible.props.filter((p) => {
    const hit = matches(p);
    if (hit) matchedIds.add(p.id);
    return hit;
  });

  return { matchedCharacters, matchedScenes, matchedProps, matchedIds };
}

/** Match Seedance storyboard units to the currently focused scene. */
export function matchShotsToScene(
  scene: ParsedScene | null,
  sceneCount: number,
  shots: ShotCardData[]
): ShotCardData[] {
  if (!scene || shots.length === 0) return [];
  if (sceneCount <= 1) return shots;

  const loc = coreToken(scene.location || '').toLowerCase();
  // A hint past the last scene is stale, so that shot is matched by text instead
  const isLinked = (shot: ShotCardData) =>
    typeof shot.sceneIndexHint === 'number' && shot.sceneIndexHint < sceneCount;
  const explicit = shots.filter((shot) => {
    if (isLinked(shot)) return shot.sceneIndexHint === scene.index;
    const text = `${shot.title}\n${shot.summary}\n${shot.copyArea}`.toLowerCase();
    if (scene.label && text.includes(scene.label.toLowerCase())) return true;
    if (loc.length >= 2 && loc !== '未命名场景' && loc !== '剧本正文草稿' && text.includes(loc)) {
      return true;
    }
    return false;
  });

  if (explicit.length > 0) return explicit;

  // Fallback proportional slice of the unlinked shots so every scene sees relevant shots
  const unlinked = shots.filter((shot) => !isLinked(shot));
  const perScene = Math.max(1, Math.ceil(unlinked.length / sceneCount));
  const start = scene.index * perScene;
  return unlinked.slice(start, start + perScene);
}

/** Robust parser for DB AssetRecord[] (handles both JSON arrays and single objects). */
function uid(prefix = 'asset'): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function normalizeAssetList(raw: unknown): AssetItem[] {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : [raw];
  const out: AssetItem[] = [];
  arr.forEach((entry, idx) => {
    if (typeof entry === 'string') {
      const clean = entry.trim();
      if (clean) {
        out.push({ id: uid(`a${idx}`), name: clean, subtitle: '', description: '', visualPrompt: '' });
      }
      return;
    }
    if (!entry || typeof entry !== 'object') return;
    const obj = entry as Record<string, unknown>;
    const name = String(obj.name || obj.title || '').trim();
    if (!name && !obj.description && !obj.desc) return;
    out.push({
      id: String(obj.id || uid(`a${idx}`)),
      name: name || `未命名项 ${idx + 1}`,
      subtitle: obj.role
        ? String(obj.role)
        : obj.subtitle
          ? String(obj.subtitle)
          : obj.category
            ? String(obj.category)
            : '',
      description: String(obj.description || obj.desc || obj.appearance || obj.summary || ''),
      visualPrompt: String(obj.visualPrompt || obj.prompt || obj.imagePrompt || ''),
    });
  });
  return out;
}

export function parseAssetRecordsToBible(records: AssetRecord[]): AssetBibleState {
  const bible: AssetBibleState = { characters: [], scenes: [], props: [] };
  for (const rec of records || []) {
    let parsed: unknown = rec.assetData;
    if (!parsed && rec.assetDataJson) {
      try {
        parsed = JSON.parse(rec.assetDataJson);
      } catch {
        parsed = null;
      }
    }
    const items = normalizeAssetList(parsed);
    const t = String(rec.assetType || '').toLowerCase();
    if (t.includes('char') || t.includes('角色')) {
      bible.characters.push(...items);
    } else if (t.includes('scene') || t.includes('场景')) {
      bible.scenes.push(...items);
    } else if (t.includes('prop') || t.includes('道具')) {
      bible.props.push(...items);
    }
  }
  return bible;
}

export function mapSeedanceDbUnits(units: SeedanceUnit[]): ShotCardData[] {
  return (units || []).map((u, idx) => {
    let noteArea = '';
    let title = `镜头 ${idx + 1}`;
    let summary = '';
    let sceneIndexHint: number | null = null;
    if (u.noteAreaJson) {
      try {
        const parsed = JSON.parse(u.noteAreaJson) as Record<string, unknown>;
        noteArea = String(parsed.note ?? parsed.notes ?? parsed.summary ?? '');
        if (parsed.title) title = String(parsed.title);
        if (parsed.summary) summary = String(parsed.summary);
        if (typeof parsed.sceneIndex === 'number') sceneIndexHint = parsed.sceneIndex;
      } catch {
        noteArea = u.noteAreaJson;
      }
    }
    const rawStatus = String(u.status || 'done').toLowerCase();
    const status: ShotCardData['status'] =
      rawStatus === 'failed' || rawStatus === 'error'
        ? 'failed'
        : rawStatus === 'running'
          ? 'running'
          : rawStatus === 'pending'
            ? 'pending'
            : 'done';
    return {
      unitIndex: typeof u.unitIndex === 'number' ? u.unitIndex : idx,
      title,
      durationSec: typeof u.durationSec === 'number' ? u.durationSec : 15,
      subShotCount: typeof u.subShotCount === 'number' ? u.subShotCount : 3,
      sceneType: String(u.sceneType || '叙事'),
      summary,
      copyArea: String(u.copyArea || ''),
      noteArea,
      status,
      errorMessage: u.errorMessage || undefined,
      sceneIndexHint,
    };
  });
}

/** Serialize shots for SQLite and exports; mapSeedanceDbUnits reads them back. */
export function toSeedanceUnits(shots: ShotCardData[], taskId: string | null): SeedanceUnit[] {
  return shots.map((s) => ({
    taskId,
    unitIndex: s.unitIndex,
    durationSec: Math.round(s.durationSec),
    sceneType: s.sceneType,
    subShotCount: Math.round(s.subShotCount),
    copyArea: s.copyArea,
    noteAreaJson: JSON.stringify({
      title: s.title,
      summary: s.summary,
      note: s.noteArea,
      sceneIndex: s.sceneIndexHint ?? undefined,
    }),
    // `running` only means a rewrite is in flight in this window
    status: s.status === 'pending' || s.status === 'failed' ? s.status : 'completed',
    errorMessage: s.errorMessage ?? null,
  }));
}

export function extractJsonFromAiText(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    const first = candidate.indexOf('{');
    const last = candidate.lastIndexOf('}');
    if (first >= 0 && last > first) {
      try {
        const parsed = JSON.parse(candidate.slice(first, last + 1));
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Silently ensure a ScreenplayProject has a linked ScriptTask ID in SQLite,
 * eliminating the manual "定稿搬运" friction before extracting assets or storyboarding.
 */
export async function ensureLinkedTaskId(
  projectId: string | null,
  existingTaskId: string | null
): Promise<string | null> {
  if (existingTaskId) return existingTaskId;
  if (!projectId) return null;
  try {
    const res = await screenplayFinalizeToScriptTask({ projectId });
    return res?.scriptTaskId || null;
  } catch {
    return null;
  }
}
