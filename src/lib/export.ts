import type { ExportFileResult, SeedanceUnit } from '../types/cineforge';
import { isTauri, saveExportFile } from './tauri';

export interface ScreenplayExportInput {
  title: string;
  concept?: string | null;
  duration?: string | null;
  body: string;
}

export interface ExportTextWithDialogOptions {
  defaultName: string;
  filterName: string;
  extensions: string[];
  content: string;
}

const SCENE_HEADING_RE =
  /^(?:(?:INT|EXT|INT\.\/EXT|I\/E)[\s.\-]|场\s*\d+\s*[·:：.\-—\s]|第[一二三四五六七八九十百千万\d]+场|【场景[^】]*】|###?\s*(?:场|SCENE)\s*)/i;

const TRANSITION_RE =
  /^(?:(?:CUT TO|FADE IN|FADE OUT|FADE TO BLACK|DISSOLVE TO|SMASH CUT TO)[:.]?|切至[:：]?|淡入[:：]?|淡出[:：]?|黑场过渡[:：]?|叠化至[:：]?)\s*$/i;

const DIALOGUE_INLINE_RE =
  /^([^\s:：（）()【】#>-]{1,18})(?:[（(]([^）)]{1,40})[）)])?\s*[:：]\s*(.+)$/;

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeSceneHeading(line: string): string {
  const cleaned = line
    .trim()
    .replace(/^#{1,4}\s*/, '')
    .replace(/^【\s*场景\s*[:：]?\s*/, '场景 · ')
    .replace(/】$/, '')
    .trim();

  if (/^(?:INT|EXT|INT\.\/EXT|I\/E)[\s.\-]/i.test(cleaned)) {
    return cleaned.toUpperCase();
  }
  return `.${cleaned}`;
}

function isLikelyCharacterLine(text: string): boolean {
  if (text.length === 0 || text.length > 18) return false;
  if (/[。！？!?；;，,、]/.test(text)) return false;
  if (/^(?:场景|时间|地点|人物|角色|备注|提示|画面|镜头|音效|音乐|字幕|旁白说明|注|第|场\d)/.test(text)) {
    return false;
  }
  return true;
}

/**
 * Convert CineForge Chinese/English screenplay text into standard Fountain (.fountain) markup.
 */
export function buildFountainScript(input: ScreenplayExportInput): string {
  const title = (input.title || '未命名剧本').trim();
  const concept = input.concept?.trim() || '';
  const duration = input.duration?.trim() || '';
  const dateStr = new Date().toISOString().slice(0, 10);

  const headerLines: string[] = [
    `Title: ${title}`,
    'Credit: 创剧 CineForge 创作',
    `Draft date: ${dateStr}`,
  ];
  if (duration) headerLines.push(`Duration: ${duration}`);
  if (concept) headerLines.push(`Notes: ${concept.replace(/\r?\n/g, ' ')}`);

  const rawLines = (input.body || '').replace(/\r\n/g, '\n').split('\n');
  const outLines: string[] = [];

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (outLines.length > 0 && outLines[outLines.length - 1] !== '') {
        outLines.push('');
      }
      continue;
    }

    if (SCENE_HEADING_RE.test(trimmed)) {
      if (outLines.length > 0 && outLines[outLines.length - 1] !== '') {
        outLines.push('');
      }
      outLines.push(normalizeSceneHeading(trimmed));
      outLines.push('');
      continue;
    }

    if (TRANSITION_RE.test(trimmed)) {
      if (outLines.length > 0 && outLines[outLines.length - 1] !== '') {
        outLines.push('');
      }
      outLines.push(`> ${trimmed}`);
      outLines.push('');
      continue;
    }

    const dialogueMatch = trimmed.match(DIALOGUE_INLINE_RE);
    if (dialogueMatch) {
      const speaker = dialogueMatch[1].trim();
      const parenthetical = dialogueMatch[2]?.trim();
      const speech = dialogueMatch[3].trim();
      if (isLikelyCharacterLine(speaker) && speech) {
        if (outLines.length > 0 && outLines[outLines.length - 1] !== '') {
          outLines.push('');
        }
        // Prefix with @ so Fountain parsers always recognize CJK character cues.
        outLines.push(/^[A-Z0-9\s.'-]+$/.test(speaker) ? speaker : `@${speaker}`);
        if (parenthetical) {
          outLines.push(`(${parenthetical})`);
        }
        outLines.push(speech);
        outLines.push('');
        continue;
      }
    }

    outLines.push(trimmed);
  }

  return `${headerLines.join('\n')}\n\n${outLines.join('\n').trim()}\n`;
}

/**
 * Build a clean, self-contained archival HTML document ready for print-to-PDF.
 */
export function buildPrintableScreenplayHtml(input: ScreenplayExportInput): string {
  const title = (input.title || '未命名剧本').trim();
  const concept = input.concept?.trim() || '';
  const duration = input.duration?.trim() || '';
  const dateStr = new Date().toISOString().slice(0, 10);

  const rawLines = (input.body || '').replace(/\r\n/g, '\n').split('\n');
  const blocks: string[] = [];

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (SCENE_HEADING_RE.test(trimmed)) {
      const heading = trimmed
        .replace(/^#{1,4}\s*/, '')
        .replace(/^【\s*场景\s*[:：]?\s*/, '场景 · ')
        .replace(/】$/, '')
        .trim();
      blocks.push(`<h2 class="scene-heading">${escapeHtml(heading)}</h2>`);
      continue;
    }

    if (TRANSITION_RE.test(trimmed)) {
      blocks.push(`<p class="transition">${escapeHtml(trimmed)}</p>`);
      continue;
    }

    const dialogueMatch = trimmed.match(DIALOGUE_INLINE_RE);
    if (dialogueMatch) {
      const speaker = dialogueMatch[1].trim();
      const parenthetical = dialogueMatch[2]?.trim();
      const speech = dialogueMatch[3].trim();
      if (isLikelyCharacterLine(speaker) && speech) {
        blocks.push(
          [
            '<div class="dialogue">',
            `  <div class="character">${escapeHtml(speaker)}</div>`,
            parenthetical
              ? `  <div class="parenthetical">（${escapeHtml(parenthetical)}）</div>`
              : '',
            `  <div class="speech">${escapeHtml(speech)}</div>`,
            '</div>',
          ]
            .filter(Boolean)
            .join('\n')
        );
        continue;
      }
    }

    blocks.push(`<p class="action">${escapeHtml(trimmed)}</p>`);
  }

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)} — 创剧 CineForge</title>
  <style>
    @page { size: A4; margin: 20mm 22mm; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 36px 24px 64px;
      background: #FFFFFF;
      color: #111111;
      font-family: "Noto Serif SC", "Songti SC", "STSong", Georgia, serif;
      font-size: 11.5pt;
      line-height: 1.85;
    }
    .page {
      max-width: 720px;
      margin: 0 auto;
    }
    .title-block {
      border-bottom: 1px solid #D4D4D4;
      padding-bottom: 18px;
      margin-bottom: 28px;
    }
    .eyebrow {
      font-family: "Noto Sans SC", "PingFang SC", sans-serif;
      font-size: 9pt;
      letter-spacing: 0.08em;
      color: #666666;
      margin-bottom: 8px;
    }
    h1 {
      margin: 0;
      font-size: 22pt;
      line-height: 1.3;
      font-weight: 600;
      color: #000000;
    }
    .meta {
      margin-top: 10px;
      font-family: "Noto Sans SC", "PingFang SC", sans-serif;
      font-size: 9.5pt;
      color: #444444;
    }
    .concept {
      margin-top: 12px;
      padding: 10px 14px;
      border-left: 2px solid #999999;
      background: #FAFAFA;
      font-size: 10pt;
      color: #333333;
    }
    .scene-heading {
      margin: 26px 0 10px;
      padding-bottom: 4px;
      border-bottom: 0.5pt solid #DDDDDD;
      font-size: 12pt;
      font-weight: 600;
      letter-spacing: 0.02em;
      break-after: avoid;
      page-break-after: avoid;
    }
    .action {
      margin: 8px 0;
      text-align: justify;
    }
    .dialogue {
      margin: 12px 0 12px 40px;
      max-width: 520px;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .character {
      font-weight: 600;
      font-size: 11pt;
      letter-spacing: 0.04em;
    }
    .parenthetical {
      font-size: 10pt;
      color: #555555;
      margin: 2px 0;
    }
    .speech {
      margin-top: 2px;
    }
    .transition {
      margin: 16px 0;
      text-align: right;
      font-size: 10pt;
      letter-spacing: 0.06em;
      color: #444444;
      break-after: avoid;
      page-break-after: avoid;
    }
    @media print {
      body { padding: 0; }
      .page { max-width: none; }
      .concept { background: #FFFFFF; }
    }
  </style>
</head>
<body>
  <article class="page">
    <header class="title-block">
      <div class="eyebrow">创剧 CINEFORGE · 电影剧本打印稿</div>
      <h1>${escapeHtml(title)}</h1>
      <div class="meta">日期：${escapeHtml(dateStr)}${duration ? `　·　目标时长：${escapeHtml(duration)}` : ''}</div>
      ${concept ? `<div class="concept">${escapeHtml(concept)}</div>` : ''}
    </header>
    <main>
      ${blocks.join('\n      ') || '<p class="action">（暂无剧本正文）</p>'}
    </main>
  </article>
</body>
</html>
`;
}

function escapeCsvCell(value: unknown): string {
  const str = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatNoteArea(noteAreaJson?: string | null): string {
  if (!noteAreaJson) return '';
  try {
    const parsed = JSON.parse(noteAreaJson) as unknown;
    if (typeof parsed === 'string') return parsed;
    if (parsed && typeof parsed === 'object') {
      return Object.entries(parsed as Record<string, unknown>)
        .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
        .join(' | ');
    }
  } catch {
    return noteAreaJson;
  }
  return noteAreaJson;
}

/**
 * Build RFC 4180 escaped CSV with UTF-8 BOM so Excel and Numbers render Chinese cleanly.
 */
export function buildStoryboardCsv(units: SeedanceUnit[]): string {
  const headers = [
    '镜头序号',
    '时长(秒)',
    '场景类型',
    '子镜头数',
    '提示词文案',
    '备注信息',
    '状态',
    '重试次数',
    '错误信息',
  ];

  const rows = units.map((unit, idx) => [
    unit.unitIndex ?? idx + 1,
    unit.durationSec ?? '',
    unit.sceneType ?? '',
    unit.subShotCount ?? '',
    unit.copyArea ?? '',
    formatNoteArea(unit.noteAreaJson),
    unit.status ?? '',
    unit.retryCount ?? 0,
    unit.errorMessage ?? '',
  ]);

  const lines = [headers, ...rows].map((row) => row.map(escapeCsvCell).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/**
 * Invoke browser/WebView print dialog using @media print screenplay stylesheet.
 */
export function triggerScreenplayPrint(): void {
  if (typeof window !== 'undefined' && typeof window.print === 'function') {
    window.print();
  }
}

/**
 * Export text through native Tauri Save dialog, falling back to Blob download in browser preview.
 */
export async function exportTextWithDialog(
  options: ExportTextWithDialogOptions
): Promise<ExportFileResult> {
  if (isTauri()) {
    return saveExportFile(
      options.defaultName,
      options.filterName,
      options.extensions,
      options.content
    );
  }

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return { cancelled: true };
  }

  const blob = new Blob([options.content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = options.defaultName;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);

  return { cancelled: false, filePath: options.defaultName };
}
