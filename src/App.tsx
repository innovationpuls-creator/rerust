import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import { AlertCircle, ArrowRight, X } from 'lucide-react';
import {
  AgentFilmstripBar,
  type AgentStageStatus,
  type PendingApprovalState,
} from './components/AgentFilmstripBar';
import { CommandPalette } from './components/CommandPalette';
import { DirectorTableView } from './components/DirectorTableView';
import { FilmContactSheetView } from './components/FilmContactSheetView';
import { PiControlModal } from './components/PiControlModal';
import { ScriptArchiveDrawer } from './components/ScriptArchiveDrawer';
import { SlateOpeningView } from './components/SlateOpeningView';
import { StudioTopBar } from './components/StudioTopBar';
import { VideoPlayer } from './components/VideoPlayer';
import { VisualBibleDrawer } from './components/VisualBibleDrawer';
import { buildArchiveFromAgentArtifacts } from './lib/agent-artifacts';
import {
  buildFountainScript,
  buildPrintableScreenplayHtml,
  buildStoryboardCsv,
  exportTextWithDialog,
  triggerScreenplayPrint,
} from './lib/export';
import { isInProgress } from './lib/media';
import { DIRECTOR_EASE, MODAL_VARIANTS } from './lib/motion';
import { createRequestId, streamPiGeneration, type StreamPiHandle } from './lib/pi';
import {
  buildAssetExtractionPrompts,
  buildDirectorRefinePrompts,
  buildScreenplayDraftPrompts,
  buildSeedanceStoryboardPrompts,
  buildSingleShotRewritePrompts,
} from './lib/prompt-engine';
import {
  createNextSceneTemplate,
  ensureLinkedTaskId,
  extractJsonFromAiText,
  parseAssetRecordsToBible,
  parseScreenplayScenes,
  readScript,
  rebuildScriptFromScenes,
  replaceSceneContent,
  toSeedanceUnits,
} from './lib/scenes';
import {
  copyScriptToTask,
  deleteProject,
  exportProject,
  flushScript,
  hasUnsavedScript,
  readProject,
  stageScript,
  type ScriptEdit,
} from './lib/script-store';
import {
  beginShotJob,
  flushShots,
  loadShots,
  migrateAllLocalShots,
  readLocalShots,
  saveAllShots,
  saveShot,
  stageShots,
} from './lib/storyboard-store';
import {
  confirmAction,
  getAssetsByTask,
  getRecentScriptTasks,
  getVersion,
  importProjectArchive,
  isTauri,
  listMediaGenerations,
  listen,
  loadScriptTask,
  piAgentAbort,
  piAgentApprove,
  piAgentRun,
  piCancelMedia,
  piGenerateImage,
  piGenerateVideo,
  piGetAuthStatus,
  piGetUsageSummary,
  piListModels,
  piListProviders,
  piMediaGetConfig,
  piSaveDefaults,
  piStatus,
  piVideoStatus,
  runPromptQualityCheck,
  screenplayCreateProject,
  screenplayGetProject,
  screenplayListRecentProjects,
  selectTextFile,
  updateAssets,
} from './lib/tauri';
import { createVideoJobWatcher } from './lib/video-jobs';
import type {
  AgentEvent,
  AgentStageId,
  AssetBibleState,
  AssetCategory,
  AssetItem,
  MediaConfig,
  MediaGenerationRecord,
  MediaReviewResult,
  ParsedScene,
  PiAuthStatus,
  PiModelInfo,
  PiProviderInfo,
  PiSidecarStatus,
  PiUsageSummary,
  ScreenplayProject,
  ScreenplayProjectSummary,
  ShotCardData,
  ThemeMode,
  ThinkingLevel,
  VideoJobStatus,
  WorkspaceMode,
} from './types/cineforge';

interface ToastState {
  message: string;
  tone: 'ok' | 'warn' | 'error' | 'info';
}

interface SlateGenerateInput {
  projectId?: string;
  title: string;
  duration: string;
  genres: string[];
  concept: string;
}

const MIN_VALID_SCRIPT_CHARS = 20;

type PiModalSection = 'model' | 'auth' | 'media';
type PreviewMode = 'start' | 'script' | 'desk' | 'media' | null;

interface PrefillProjectState {
  projectId: string;
  title: string;
  concept: string;
}

const EMPTY_BIBLE: AssetBibleState = {
  characters: [],
  scenes: [],
  props: [],
};

const PREVIEW_MODEL = 'gpt-6-luna';
const PREVIEW_PROVIDER = 'openai-codex';

const PREVIEW_SAMPLE_SCRIPT = `第一场 · 末班地铁站失物招领处 · 夜 · 内

凌晨零点十七分，末班车驶离后，站台迅速沉入低沉的电流嗡鸣。荧光灯管在头顶轻轻发颤，投下一圈微黄的光晕。

周宁穿着洗得发白的深灰站务外套，坐在玻璃隔窗后的木桌前，低头核对当晚的登记簿。桌角摆着一只停在十一点五十八分的银色老式怀表，表盖内侧刻着一行极细的小字。

脚步声在空旷的通道里由远及近。陈暮停在窗前，袖口还沾着雨水，呼吸微微发促。

陈暮
（压低声音）
刚才九号线末班车上，有没有人交来一只银色怀表？

周宁抬起头，目光穿过玻璃反光，在陈暮脸上停顿两秒，缓缓将怀表推到递物口。

周宁
登记时间是三分钟前。你跑得很快。

陈暮盯着表盘，指尖刚触到冰凉的金属边缘，广播突然发出一声短促的电流爆响，整条通道的灯光暗了一瞬。

第二场 · 站台换乘通道 · 夜 · 内

冷蓝色的应急灯依次亮起，湿漉漉的地砖映出两人拉长的影子。周宁锁好招领处卷帘门，提着钥匙串走到陈暮身旁。

银色老式怀表在陈暮掌心悄然重新走动，秒针发出清脆而规律的滴答声。

周宁
表盖里面写着明天的日期。这已经不是这个星期第一次有人来找它了。

陈暮怔住，抬头望向空无一人的扶梯尽头。那里，一双湿透的帆布鞋正安静地朝下走来。`;

const PREVIEW_RECENT_PROJECTS: ScreenplayProjectSummary[] = [
  {
    projectId: 'preview-empty-1',
    name: '一个程序员发现代码库被删除了',
    concept:
      '凌晨两点，值班工程师林远收到线上告警，打开终端却发现公司核心代码库和所有备份分支在同一分钟内被彻底清空。',
    updatedAt: '2026-12-25T05:40:00.000Z',
  },
  {
    projectId: 'preview-script-1',
    name: '末班地铁的失物招领',
    concept:
      '午夜停运后的地铁站失物招领处，站务员周宁收到一只刻着明天日期的银色老式怀表。',
    updatedAt: '2026-12-24T21:15:00.000Z',
  },
];

const PREVIEW_BIBLE: AssetBibleState = {
  characters: [
    {
      id: 'preview-char-1',
      name: '周宁',
      subtitle: '夜班站务员',
      description: '三十出头，沉静克制，穿着洗得发白的深灰站务外套，对时间细节极度敏锐。',
      visualPrompt:
        '32岁中国男性夜班地铁站务员，穿着微旧深灰色制服外套，神情冷静克制，低对比度电影人像光影，暖黄顶光与冷蓝环境反光',
    },
  ],
  scenes: [
    {
      id: 'preview-scene-1',
      name: '末班地铁站失物招领处',
      subtitle: '内景 · 深夜',
      description: '空旷站台尽头的玻璃值班室，荧光灯微黄发颤，木桌整洁却透着岁月磨损。',
      visualPrompt:
        '深夜停运的中国城市地铁站失物招领处，旧玻璃隔窗，木质登记台，微颤暖黄荧光灯，湿润地砖冷蓝反光，35mm电影胶片质感',
    },
  ],
  props: [
    {
      id: 'preview-prop-1',
      name: '银色老式怀表',
      subtitle: '核心线索道具',
      description: '表盖磨出细微划痕，指针停在十一点五十八分，内盖刻着明天日期。',
      visualPrompt:
        '特写镜头下的银色老式机械怀表，拉丝金属质感与轻微划痕，表盘停在11:58，微弱暖光反射，浅景深电影摄影',
    },
  ],
};

const PREVIEW_SHOTS: ShotCardData[] = [
  {
    unitIndex: 0,
    title: '空旷站台与招领处灯光',
    durationSec: 10,
    subShotCount: 3,
    sceneType: '建立镜头',
    summary: '末班车驶离后站台陷入安静，镜头缓缓推向亮着暖光的失物招领处玻璃窗。',
    copyArea:
      '中远景缓慢推进，深夜空旷地铁站台，末班车尾灯消失在隧道深处，头顶荧光灯发出微弱暖黄光晕，冷蓝地砖倒影清晰；玻璃隔窗内周宁低头核对登记簿，35mm 胶片质感，低沉地铁电流环境音。',
    noteArea: '冷暖色温对照建立夜班孤独感，节奏克制缓慢。',
    status: 'done',
    sceneIndexHint: 0,
  },
  {
    unitIndex: 1,
    title: '桌角停摆的银色老式怀表',
    durationSec: 8,
    subShotCount: 2,
    sceneType: '特写',
    summary: '微距特写桌面上的银色老式怀表，时针与分针凝固在十一点五十八分。',
    copyArea:
      '微距浅景深特写，旧木桌角静放一只银色老式机械怀表，拉丝金属表面有细微划痕，表盘指针停在 11:58；一束暖黄灯影缓缓扫过玻璃表镜，背景虚化处传来渐近的潮湿脚步声。',
    noteArea: '为第二场怀表重新走动埋下视觉与声音伏笔。',
    status: 'done',
    sceneIndexHint: 0,
  },
  {
    unitIndex: 2,
    title: '隔窗对视与递出怀表',
    durationSec: 12,
    subShotCount: 3,
    sceneType: '叙事',
    summary: '陈暮带着雨水停在玻璃窗前低声询问，周宁沉默两秒后将怀表缓缓推过递物口。',
    copyArea:
      '过肩中近景，隔着带细微反光的招领处玻璃窗，衣袖微湿的陈暮屏息望向窗内；切周宁正面近景，目光克制停顿两秒，手指轻推银色怀表滑过递物槽，窗灯突然闪烁一下并伴随短促广播电流声。',
    noteArea: '闪烁时刻精确卡在陈暮指尖触表边缘，衔接换乘通道冷蓝应急灯。',
    status: 'done',
    sceneIndexHint: 0,
  },
];

function detectPreviewMode(): PreviewMode {
  if (isTauri() || typeof window === 'undefined') return null;
  try {
    const raw = new URLSearchParams(window.location.search).get('preview');
    if (raw === 'start' || raw === 'script' || raw === 'desk' || raw === 'media') return raw;
  } catch {
    // Ignore URL parsing errors
  }
  return null;
}

function initialAgentStageStatuses(): Record<AgentStageId, AgentStageStatus> {
  return {
    script: 'pending',
    review: 'pending',
    assets: 'pending',
    storyboard: 'pending',
    media_prompts: 'pending',
  };
}

function readInitialTheme(): ThemeMode {
  if (typeof window === 'undefined') return 'light';
  try {
    const stored = window.localStorage.getItem('cineforge_theme');
    if (stored === 'dark' || stored === 'light') return stored;
    if (document.documentElement.dataset.theme === 'dark') return 'dark';
  } catch {
    // Ignore storage errors
  }
  return 'light';
}

function detectMacTauri(): boolean {
  if (!isTauri() || typeof navigator === 'undefined') return false;
  return /mac/i.test(navigator.platform || navigator.userAgent || '');
}

function uid(prefix = 'item'): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function normalizeAssetArray(raw: unknown): AssetItem[] {
  if (!Array.isArray(raw)) return [];
  const out: AssetItem[] = [];
  raw.forEach((entry, idx) => {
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

function computeLocalQualityReview(shots: ShotCardData[]): MediaReviewResult {
  const issues: Array<{ severity: string; message: string; suggestion?: string }> = [];
  let filled = 0;
  let detailed = 0;

  for (const shot of shots) {
    const prompt = (shot.copyArea || '').trim();
    if (!prompt) {
      issues.push({
        severity: 'high',
        message: `镜 ${String(shot.unitIndex + 1).padStart(2, '0')}（${shot.title}）提示词为空`,
        suggestion: '点击右上角重写图标或生成分镜补齐提示词。',
      });
      continue;
    }
    filled += 1;
    if (prompt.length >= 36) detailed += 1;
    if (prompt.length < 25) {
      issues.push({
        severity: 'medium',
        message: `镜 ${String(shot.unitIndex + 1).padStart(2, '0')} 提示词偏短（${prompt.length} 字）`,
        suggestion: '建议补充景别、运镜、光线色温与主体动作细节。',
      });
    }
  }

  const ratio = shots.length > 0 ? filled / shots.length : 0;
  const detailRatio = shots.length > 0 ? detailed / shots.length : 0;
  const score = Math.round(45 + ratio * 35 + detailRatio * 20);

  return {
    score: Math.min(100, Math.max(0, score)),
    summary:
      issues.length === 0
        ? `全部 ${shots.length} 个分镜提示词完整度良好。`
        : `检测到 ${issues.length} 项可优化提示词细节。`,
    issues,
  };
}

// The sidecar takes requests up to 20 MB; the rest is for the prompt
const MAX_FIRST_FRAME_LENGTH = 19 * 1024 * 1024;

/** A generation request that has not returned yet. */
interface MediaRequest {
  id: string;
  projectId: string | null;
  unitIndex: number;
  kind: 'image' | 'video';
}

export function App() {
  const isMacTauri = useMemo(() => detectMacTauri(), []);
  const previewMode = useMemo(() => detectPreviewMode(), []);
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>(() => {
    if (previewMode === 'script' || previewMode === 'desk' || previewMode === 'media') {
      return 'table';
    }
    return 'slate';
  });
  const [appVersion, setAppVersion] = useState<string>('3.4.0');

  // Active project & linked data
  const [recentProjects, setRecentProjects] = useState<ScreenplayProjectSummary[]>(() =>
    previewMode ? PREVIEW_RECENT_PROJECTS : []
  );
  const [prefillProject, setPrefillProject] = useState<PrefillProjectState | null>(() => {
    if (previewMode === 'start') {
      return {
        projectId: 'preview-empty-1',
        title: '一个程序员发现代码库被删除了',
        concept:
          '凌晨两点，值班工程师林远收到线上告警，打开终端却发现公司核心代码库和所有备份分支在同一分钟内被彻底清空。监控日志显示最后一次提交来自他自己的工号……',
      };
    }
    return null;
  });
  const [activeProjectId, setActiveProjectId] = useState<string | null>(() => {
    if (previewMode === 'script') return 'preview-script-1';
    if (previewMode === 'desk' || previewMode === 'media') return 'preview-desk-1';
    return null;
  });
  const [activeProject, setActiveProject] = useState<ScreenplayProject | null>(null);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [activeProjectTitle, setActiveProjectTitle] = useState<string | null>(() => {
    if (previewMode === 'script' || previewMode === 'desk' || previewMode === 'media') {
      return '末班地铁的失物招领';
    }
    return null;
  });

  // Scene-first manuscript editing
  const [scriptText, setScriptText] = useState<string>(() => {
    if (previewMode === 'script' || previewMode === 'desk' || previewMode === 'media') {
      return PREVIEW_SAMPLE_SCRIPT;
    }
    return '';
  });
  const [sourceStep, setSourceStep] = useState<number | null>(5);
  const [activeSceneIndex, setActiveSceneIndex] = useState<number>(0);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');

  // Visual assets, shots, quality review & media generations
  const [assetBible, setAssetBible] = useState<AssetBibleState>(() =>
    previewMode === 'desk' || previewMode === 'media' ? PREVIEW_BIBLE : EMPTY_BIBLE
  );
  const [shots, setShots] = useState<ShotCardData[]>(() =>
    previewMode === 'desk' || previewMode === 'media' ? PREVIEW_SHOTS : []
  );
  const [mediaGenerations, setMediaGenerations] = useState<MediaGenerationRecord[]>([]);
  const [freshMediaIds, setFreshMediaIds] = useState<Set<string>>(() => new Set());
  const [mediaRequests, setMediaRequests] = useState<MediaRequest[]>([]);
  const [reviewResult, setReviewResult] = useState<MediaReviewResult | null>(null);
  const [isGeneratingScript, setIsGeneratingScript] = useState(false);
  const [isExtractingAssets, setIsExtractingAssets] = useState(false);
  const [isGeneratingShots, setIsGeneratingShots] = useState(false);

  // Pi SDK & media config state
  const [sidecarStatus, setSidecarStatus] = useState<PiSidecarStatus | null>(null);
  const [authStatus, setAuthStatus] = useState<PiAuthStatus | null>(null);
  const [providers, setProviders] = useState<PiProviderInfo[]>(() =>
    previewMode
      ? [
          {
            id: PREVIEW_PROVIDER,
            name: 'OpenAI Codex',
            supportsOAuth: true,
            connected: true,
            authType: 'oauth',
            defaultModel: PREVIEW_MODEL,
          },
        ]
      : []
  );
  const [models, setModels] = useState<PiModelInfo[]>([]);
  const [activeProvider, setActiveProvider] = useState<string | null>(() =>
    previewMode ? PREVIEW_PROVIDER : null
  );
  const [activeModel, setActiveModel] = useState<string | null>(() =>
    previewMode ? PREVIEW_MODEL : null
  );
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel>('medium');
  const [temperature, setTemperature] = useState<number>(0.7);
  const [usageSummary, setUsageSummary] = useState<PiUsageSummary | null>(null);
  const [mediaConfig, setMediaConfig] = useState<MediaConfig | null>(null);
  const [handoffNotice, setHandoffNotice] = useState<string | null>(null);
  const [piStateLoaded, setPiStateLoaded] = useState(false);

  // Streaming state (global + inline composer)
  const [isGlobalStreaming, setIsGlobalStreaming] = useState(false);
  const [composerStreaming, setComposerStreaming] = useState(false);
  const [composerThinking, setComposerThinking] = useState('');
  const [composerPreviewText, setComposerPreviewText] = useState('');
  const [composerLabel, setComposerLabel] = useState('');
  const [composerError, setComposerError] = useState<string | null>(null);
  const [composerErrorCanRetrySlate, setComposerErrorCanRetrySlate] = useState(false);

  // Drawers, modals, lightbox & toast
  const [archiveDrawerOpen, setArchiveDrawerOpen] = useState(false);
  const [visualBibleOpen, setVisualBibleOpen] = useState(false);
  const [visualBibleCategory, setVisualBibleCategory] = useState<AssetCategory>('characters');
  const [visualBibleHighlightId, setVisualBibleHighlightId] = useState<string | undefined>(undefined);
  const [piModalOpen, setPiModalOpen] = useState<boolean>(() => previewMode === 'media');
  const [piModalSection, setPiModalSection] = useState<PiModalSection>(() =>
    previewMode === 'media' ? 'media' : 'model'
  );
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [lightboxMedia, setLightboxMedia] = useState<MediaGenerationRecord | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);

  // Agentic pipeline filmstrip state
  const [agentVisible, setAgentVisible] = useState(false);
  const [agentRunning, setAgentRunning] = useState(false);
  const [agentRunId, setAgentRunId] = useState<string | null>(null);
  const [agentStageStatuses, setAgentStageStatuses] = useState<
    Record<AgentStageId, AgentStageStatus>
  >(initialAgentStageStatuses);
  const [agentStatusMessage, setAgentStatusMessage] = useState('');
  const [agentReworkCount, setAgentReworkCount] = useState(0);
  const [agentErrorMessage, setAgentErrorMessage] = useState<string | null>(null);
  const [agentPendingApproval, setAgentPendingApproval] =
    useState<PendingApprovalState | null>(null);

  // Refs
  const toastTimerRef = useRef<number | null>(null);
  const saveSavedTimerRef = useRef<number | null>(null);
  // Projects whose last script save, or copy to their task, failed and was reported
  const scriptSaveFailedRef = useRef(new Set<string>());
  const scriptCopyFailedRef = useRef(new Set<string>());
  // Counts requests to show a project, so that a slow one cannot replace a later one
  const openSeqRef = useRef(0);
  const piRefreshSeqRef = useRef(0);
  const activeProjectIdRef = useRef<string | null>(activeProjectId);
  const activeProjectTitleRef = useRef<string | null>(activeProjectTitle);
  const lastSlateInputRef = useRef<SlateGenerateInput | null>(null);
  const composerHandleRef = useRef<StreamPiHandle | null>(null);
  const activeAgentRunIdRef = useRef<string | null>(null);
  const agentMetaRef = useRef<{
    title: string;
    concept: string;
    duration: string;
    genres: string[];
  }>({
    title: '',
    concept: '',
    duration: '8分钟',
    genres: [],
  });
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mediaGenerationsRef = useRef(mediaGenerations);
  const cancelledRequestsRef = useRef(new Set<string>());

  useEffect(() => {
    mediaGenerationsRef.current = mediaGenerations;
  }, [mediaGenerations]);

  useEffect(() => {
    activeProjectIdRef.current = activeProjectId;
    // Report again after coming back to a project
    scriptSaveFailedRef.current.clear();
    scriptCopyFailedRef.current.clear();
  }, [activeProjectId]);

  useEffect(() => {
    activeProjectTitleRef.current = activeProjectTitle;
  }, [activeProjectTitle]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      if (saveSavedTimerRef.current) window.clearTimeout(saveSavedTimerRef.current);
      if (composerHandleRef.current) {
        void composerHandleRef.current.abort();
      }
    };
  }, []);

  // Derived parsed scenes
  const scenes = useMemo(() => parseScreenplayScenes(scriptText), [scriptText]);

  const anyConnected = useMemo(
    () =>
      providers.some((p) => p.connected) ||
      Boolean(authStatus?.providers?.some((p) => p.connected)),
    [authStatus, providers]
  );

  const visibleRequests = useMemo(
    () => mediaRequests.filter((r) => r.projectId === activeProjectId),
    [activeProjectId, mediaRequests]
  );
  const runningVideos = useMemo(
    () => mediaGenerations.filter((m) => m.kind === 'video' && m.jobId && isInProgress(m.status)),
    [mediaGenerations]
  );
  const generatingImageUnits = useMemo(
    () => new Set(visibleRequests.filter((r) => r.kind === 'image').map((r) => r.unitIndex)),
    [visibleRequests]
  );
  const generatingVideoUnits = useMemo(
    () =>
      new Set(
        [...visibleRequests.filter((r) => r.kind === 'video'), ...runningVideos].map(
          (item) => item.unitIndex ?? -1
        )
      ),
    [runningVideos, visibleRequests]
  );

  const hasImageConfig = Boolean(mediaConfig?.hasImageKey || mediaConfig?.imageEndpoint);
  const hasVideoConfig = Boolean(mediaConfig?.hasVideoKey || mediaConfig?.videoEndpoint);

  // Theme sync
  useEffect(() => {
    try {
      document.documentElement.dataset.theme = theme;
      window.localStorage.setItem('cineforge_theme', theme);
    } catch {
      // Ignore storage errors
    }
  }, [theme]);

  const showToast = useCallback(
    (message: string, tone: ToastState['tone'] = 'info') => {
      setToast({ message, tone });
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      const durationMs = tone === 'error' ? 8000 : tone === 'warn' ? 5000 : 3200;
      toastTimerRef.current = window.setTimeout(() => setToast(null), durationMs);
    },
    []
  );

  const reportShotSaveError = useCallback(
    (err: unknown) => {
      showToast(
        `分镜没有保存成功，改动暂时只在界面上：${err instanceof Error ? err.message : String(err)}`,
        'error'
      );
    },
    [showToast]
  );

  /** Run a shot save; when it fails or the project has no task, the user is told and false is returned. */
  const persistShots = useCallback(
    async (
      taskId: string | null,
      save: (taskId: string) => Promise<void>
    ): Promise<boolean> => {
      if (!isTauri()) return true;
      try {
        if (!taskId) throw new Error('未能关联剧本任务');
        await save(taskId);
        return true;
      } catch (err) {
        reportShotSaveError(err);
        return false;
      }
    },
    [reportShotSaveError]
  );

  // Retry shots that failed to save when the project changes or the app unmounts
  useEffect(() => {
    if (!activeTaskId) return;
    return () => void flushShots(activeTaskId).catch(reportShotSaveError);
  }, [activeTaskId, reportShotSaveError]);

  /** Report the result of copying a saved script to its task, once per run of failures. Null means it worked. */
  const reportScriptCopy = useCallback(
    (projectId: string, err: unknown) => {
      const failed = scriptCopyFailedRef.current;
      if (err && !failed.has(projectId)) {
        showToast(
          `剧本已保存，但没能同步到关联的剧本任务：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
      }
      if (err) failed.add(projectId);
      else failed.delete(projectId);
    },
    [showToast]
  );

  /** Save a project's edits now. False means some are kept for the next save; the user is told once per run of failures. */
  const flushEdits = useCallback(
    async (projectId: string): Promise<boolean> => {
      const isActive = () => activeProjectIdRef.current === projectId;
      if (!hasUnsavedScript(projectId)) {
        if (isActive()) setSaveStatus((prev) => (prev === 'failed' ? 'idle' : prev));
        return true;
      }
      if (isActive()) setSaveStatus('saving');
      try {
        reportScriptCopy(projectId, await flushScript(projectId));
      } catch (err) {
        if (isActive()) setSaveStatus('failed');
        if (!scriptSaveFailedRef.current.has(projectId)) {
          showToast(
            `剧本没有保存成功，改动暂时只在界面上：${err instanceof Error ? err.message : String(err)}`,
            'error'
          );
        }
        scriptSaveFailedRef.current.add(projectId);
        return false;
      }
      scriptSaveFailedRef.current.delete(projectId);
      // A newer edit reports for itself
      if (hasUnsavedScript(projectId) || !isActive()) return true;
      setSaveStatus('saved');
      if (saveSavedTimerRef.current) window.clearTimeout(saveSavedTimerRef.current);
      saveSavedTimerRef.current = window.setTimeout(
        () => setSaveStatus((prev) => (prev === 'saved' ? 'idle' : prev)),
        1800
      );
      return true;
    },
    [reportScriptCopy, showToast]
  );

  const saveScript = useCallback(
    (edit: ScriptEdit): Promise<boolean> => {
      stageScript(edit);
      return flushEdits(edit.projectId);
    },
    [flushEdits]
  );

  const handleToggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  const refreshUsage = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const summary = await piGetUsageSummary();
      setUsageSummary(summary);
    } catch {
      // Ignore if table not initialized yet
    }
  }, []);

  const refreshMediaConfig = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const cfg = await piMediaGetConfig();
      setMediaConfig(cfg);
    } catch {
      // Ignore
    }
  }, []);

  const refreshRecentProjects = useCallback(async (): Promise<ScreenplayProjectSummary[]> => {
    if (!isTauri()) return [];
    try {
      const list = await screenplayListRecentProjects(20);
      setRecentProjects(list);
      return list;
    } catch {
      setRecentProjects([]);
      return [];
    }
  }, []);

  const refreshPiState = useCallback(async () => {
    if (!isTauri()) return;
    const seq = ++piRefreshSeqRef.current;
    const [statusRes, authRes, provRes] = await Promise.all([
      piStatus().catch(() => null),
      piGetAuthStatus().catch(() => null),
      piListProviders().catch(() => []),
    ]);

    if (seq !== piRefreshSeqRef.current) return;

    setSidecarStatus(statusRes);
    const mergedProviders = provRes.length > 0 ? provRes : authRes?.providers ?? [];
    setProviders(mergedProviders);
    setAuthStatus(authRes);

    const connected = mergedProviders.filter((p) => p.connected);
    const activeCandidate = authRes?.activeProvider || null;
    const activeCandidateConnected = activeCandidate
      ? connected.some((p) => p.id === activeCandidate) ||
        Boolean(authRes?.providers?.some((p) => p.id === activeCandidate && p.connected))
      : false;
    const resolvedProvider = activeCandidateConnected
      ? activeCandidate
      : connected[0]?.id || (mergedProviders.length === 0 ? activeCandidate : null);
    setActiveProvider(resolvedProvider);

    const resolvedThinking = authRes?.thinkingLevel || 'medium';
    setThinkingLevel(resolvedThinking);
    if (typeof authRes?.temperature === 'number') {
      setTemperature(authRes.temperature);
    }

    const providerIdsToQuery = Array.from(
      new Set([
        ...connected.map((p) => p.id),
        ...(resolvedProvider ? [resolvedProvider] : []),
      ])
    );

    if (providerIdsToQuery.length > 0) {
      const lists = await Promise.all(
        providerIdsToQuery.map((pid) => piListModels(pid).catch(() => []))
      );
      if (seq !== piRefreshSeqRef.current) return;
      const flattened = lists.flat();
      setModels(flattened);
      const keepAuthModel =
        resolvedProvider &&
        resolvedProvider === authRes?.activeProvider &&
        Boolean(authRes?.activeModel);
      const candidateModel = keepAuthModel
        ? authRes?.activeModel || null
        : flattened.find((m) => m.provider === resolvedProvider)?.id ||
          connected.find((p) => p.id === resolvedProvider)?.defaultModel ||
          flattened[0]?.id ||
          null;
      setActiveModel(candidateModel);
    } else {
      setModels([]);
      setActiveModel(
        resolvedProvider && resolvedProvider === authRes?.activeProvider
          ? authRes?.activeModel || null
          : null
      );
    }

    await Promise.all([refreshUsage(), refreshMediaConfig()]);
    if (seq === piRefreshSeqRef.current) {
      setPiStateLoaded(true);
    }
  }, [refreshMediaConfig, refreshUsage]);

  const updateVideoRecord = useCallback((job: VideoJobStatus) => {
    // Only the open project's records are in the list, so a job of another project changes nothing here
    setMediaGenerations((prev) =>
      prev.map((m) =>
        m.jobId === job.jobId
          ? {
              ...m,
              status: job.status,
              videoUrl: job.videoUrl || m.videoUrl,
              filePath: job.filePath || m.filePath,
            }
          : m
      )
    );
  }, []);

  /** Tell the user how a video ended. */
  const announceVideo = useCallback(
    (job: VideoJobStatus, unitIndex: number | null | undefined) => {
      if (job.status === 'completed') {
        setFreshMediaIds((prev) => new Set(prev).add(job.jobId));
        showToast(`镜 ${String((unitIndex ?? 0) + 1).padStart(2, '0')} 动态视频已就绪`, 'ok');
      } else if (job.status === 'cancelled') {
        showToast('视频任务已取消', 'warn');
      } else {
        showToast(
          `视频生成失败：${job.error || job.errorMessage || '上游没有说明原因'}`,
          'error'
        );
      }
    },
    [showToast]
  );

  const reportMediaCancelled = useCallback(
    (remoteCancelled?: boolean) => {
      if (remoteCancelled === false) showToast('已停止等待，上游可能仍在生成并计费', 'warn');
      else showToast('已取消', 'info');
    },
    [showToast]
  );

  // Keeps watching while other projects are open; the result reaches SQLite either way
  const [videoJobs] = useState(() => {
    const shownRecord = (jobId: string) =>
      mediaGenerationsRef.current.find((m) => m.jobId === jobId);
    return createVideoJobWatcher({
      poll: piVideoStatus,
      onStatus: (job) => {
        const record = shownRecord(job.jobId);
        if (!record) return;
        updateVideoRecord(job);
        if (!isInProgress(job.status)) announceVideo(job, record.unitIndex);
      },
      onTrouble: (jobId, err) => {
        if (!shownRecord(jobId)) return;
        showToast(
          `视频进度暂时查不到，会继续重试，也可以取消：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
      },
    });
  });

  const loadTaskRelatedData = useCallback(async (projectId: string, taskId: string | null) => {
    if (!taskId || !isTauri()) {
      setAssetBible(EMPTY_BIBLE);
      setShots([]);
      setMediaGenerations([]);
      return null;
    }

    const [taskRes, assetRes, shotRes, mediaRes] = await Promise.all([
      loadScriptTask(taskId).catch(() => null),
      getAssetsByTask(taskId).catch(() => []),
      loadShots(taskId).catch((err) => {
        showToast(
          `分镜读取失败，已保存的内容没有改动：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
        return readLocalShots(taskId);
      }),
      listMediaGenerations(undefined, taskId).catch(() => []),
    ]);

    // Another project was opened meanwhile
    if (activeProjectIdRef.current !== projectId) return null;

    setAssetBible(parseAssetRecordsToBible(assetRes));
    setShots(shotRes);
    setMediaGenerations(mediaRes);
    mediaGenerationsRef.current = mediaRes; // A status can arrive before the next render
    for (const { jobId, status } of mediaRes) {
      if (jobId && isInProgress(status)) videoJobs.watch(jobId);
    }
    return taskRes;
  }, [showToast, videoJobs]);

  const openProject = useCallback(
    async (
      projectId: string,
      options?: {
        switchToTable?: boolean;
        fallbackTaskId?: string | null;
        redirectEmptyToSlate?: boolean;
      }
    ) => {
      if (!isTauri()) {
        setActiveProjectId(projectId);
        if (options?.switchToTable !== false) setWorkspaceMode('table');
        return;
      }

      const seq = ++openSeqRef.current;
      const isStale = () => openSeqRef.current !== seq;
      try {
        const outgoingId = activeProjectIdRef.current;
        if (outgoingId && outgoingId !== projectId) {
          await flushScript(outgoingId).catch((err) =>
            showToast(
              `上一个项目的剧本还没有保存成功，重新打开它时会再试：${err instanceof Error ? err.message : String(err)}`,
              'error'
            )
          );
        }
        // An edit that still cannot be saved is shown as unsaved below
        await flushScript(projectId).catch(() => {});
        const proj = await readProject(projectId);
        if (isStale()) return;
        if (!proj) {
          showToast('未找到该项目数据', 'warn');
          return;
        }
        const resolvedTitle =
          proj.init?.name || proj.init?.concept?.slice(0, 18) || '未命名剧本';
        const linkedId = proj.linkedScriptTaskId || options?.fallbackTaskId || null;
        const script = readScript(proj, null);
        let { text } = script;

        // Set the script together with the project, so typing never saves one project's text into another
        setScriptText(text);
        setSourceStep(script.sourceStep);
        setActiveProjectId(proj.projectId);
        activeProjectIdRef.current = proj.projectId;
        setActiveProject(proj);
        setActiveProjectTitle(resolvedTitle);
        activeProjectTitleRef.current = resolvedTitle;
        setReviewResult(null);
        setComposerError(null);
        setComposerErrorCanRetrySlate(false);
        setActiveSceneIndex(0);
        setSaveStatus(hasUnsavedScript(projectId) ? 'failed' : 'idle');
        setActiveTaskId(linkedId);
        setShots([]);
        setMediaGenerations([]);
        mediaGenerationsRef.current = []; // From here on, the previous project's videos end without a toast

        const taskRes = await loadTaskRelatedData(proj.projectId, linkedId);
        if (isStale()) return;
        if (!text.trim()) {
          text = readScript(null, taskRes).text;
          setScriptText(text);
        }

        const isEmpty = text.trim().length === 0;
        if (options?.redirectEmptyToSlate && isEmpty) {
          setPrefillProject({
            projectId: proj.projectId,
            title: proj.init?.name || '',
            concept: proj.init?.concept || '',
          });
          setWorkspaceMode('slate');
          return;
        }

        setPrefillProject(null);
        if (options?.switchToTable !== false) {
          setWorkspaceMode('table');
        }
      } catch (err) {
        if (isStale()) return;
        showToast(
          `加载项目失败：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
      }
    },
    [loadTaskRelatedData, showToast]
  );

  /**
   * Save, then bring the main view and the linked task up to date. Edits that cannot be saved are shown as they are.
   * False means that the project could not be read, so the view may be behind; the user is told.
   */
  const refreshActiveProject = useCallback(async (): Promise<boolean> => {
    if (!activeProjectId || !isTauri()) return true;
    let script: { text: string; sourceStep: number };
    try {
      await flushEdits(activeProjectId);
      const proj = await readProject(activeProjectId);
      if (!proj) throw new Error('未找到该项目数据');
      script = readScript(proj, null);
      if (activeProjectIdRef.current === activeProjectId) {
        setActiveProject(proj);
        setActiveProjectTitle(proj.init?.name || proj.init?.concept?.slice(0, 18) || '未命名剧本');
        if (script.text.trim()) {
          setScriptText(script.text);
          setSourceStep(script.sourceStep);
        }
      }
    } catch (err) {
      showToast(`刷新项目失败：${err instanceof Error ? err.message : String(err)}`, 'error');
      return false;
    }
    if (activeTaskId && script.text.trim()) {
      await copyScriptToTask(activeProjectId, activeTaskId, script.sourceStep, script.text).then(
        () => reportScriptCopy(activeProjectId, null),
        (err) => reportScriptCopy(activeProjectId, err)
      );
    }
    await refreshRecentProjects();
    return true;
  }, [
    activeProjectId,
    activeTaskId,
    flushEdits,
    refreshRecentProjects,
    reportScriptCopy,
    showToast,
  ]);

  // The drawer shows all steps of the project, so it has to start from the latest ones
  const openArchiveDrawer = useCallback(async () => {
    if (await refreshActiveProject()) setArchiveDrawerOpen(true);
  }, [refreshActiveProject]);

  // Initial mount bootstrap — smart startup landing
  useEffect(() => {
    if (!isTauri()) return;
    void migrateAllLocalShots().then((failed) => {
      if (failed > 0) {
        showToast(`${failed} 个项目的旧分镜没能搬进数据库，原数据已保留，下次启动会重试`, 'error');
      }
    });
    void (async () => {
      const [, spList, tasks, ver] = await Promise.all([
        refreshPiState(),
        screenplayListRecentProjects(20).catch(() => []),
        getRecentScriptTasks().catch(() => []),
        getVersion().catch(() => '3.4.0'),
      ]);

      setAppVersion(ver || '3.4.0');
      setRecentProjects(spList);

      if (spList.length > 0) {
        const firstProj = spList[0];
        await openProject(firstProj.projectId, {
          switchToTable: true,
          redirectEmptyToSlate: true,
        });
      } else {
        setPrefillProject(null);
        setWorkspaceMode('slate');
        if (tasks.length > 0) {
          setActiveTaskId(tasks[0].taskId);
        }
      }
    })();
  }, [openProject, refreshPiState, showToast]);

  // Global keyboard shortcuts: ⌘K, ⌘1, ⌘2, ⌘,, ⌘\, Esc
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        window.dispatchEvent(new CustomEvent('cineforge:escape'));
        if (lightboxMedia) {
          setLightboxMedia(null);
        } else if (commandPaletteOpen) {
          setCommandPaletteOpen(false);
        } else if (piModalOpen) {
          setPiModalOpen(false);
        } else if (visualBibleOpen) {
          setVisualBibleOpen(false);
        }
        return;
      }

      const mod = e.metaKey || e.ctrlKey;
      if (!mod || e.altKey || e.shiftKey) return;

      const key = e.key.toLowerCase();
      if (key === 'k') {
        e.preventDefault();
        setCommandPaletteOpen((prev) => !prev);
      } else if (key === ',') {
        e.preventDefault();
        setPiModalSection('model');
        setPiModalOpen(true);
      } else if (e.key === '\\') {
        e.preventDefault();
        // The drawer closes itself, after updating the main view
        if (archiveDrawerOpen) window.dispatchEvent(new CustomEvent('cineforge:escape'));
        else void openArchiveDrawer();
      } else if (e.key === '1' && activeProjectId) {
        e.preventDefault();
        setWorkspaceMode('table');
      } else if (e.key === '2' && activeProjectId) {
        e.preventDefault();
        setWorkspaceMode('contact_sheet');
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeProjectId,
    archiveDrawerOpen,
    commandPaletteOpen,
    lightboxMedia,
    openArchiveDrawer,
    piModalOpen,
    visualBibleOpen,
  ]);

  // Saved on every change, without a delay: macOS gives the page no chance to save on Cmd+Q
  const persistScript = useCallback(
    (nextText: string) => {
      if (!isTauri() || !activeProjectId) return;
      void saveScript({
        projectId: activeProjectId,
        taskId: activeTaskId,
        stepNumber: sourceStep ?? 5,
        text: nextText,
      });
    },
    [activeProjectId, activeTaskId, saveScript, sourceStep]
  );

  const handleChangeSceneContent = useCallback(
    (sceneIndex: number, nextHeading: string, nextBody: string) => {
      if (isGeneratingScript || composerStreaming) return;
      const nextText = replaceSceneContent(scenes, sceneIndex, nextHeading, nextBody);
      setScriptText(nextText);
      persistScript(nextText);
    },
    [composerStreaming, isGeneratingScript, scenes, persistScript]
  );

  const handleAddScene = useCallback(() => {
    if (isGeneratingScript || composerStreaming) return;
    const template = createNextSceneTemplate(scenes.length);
    const nextScenes = [...scenes, template];
    const nextText = rebuildScriptFromScenes(nextScenes);
    setScriptText(nextText);
    setActiveSceneIndex(nextScenes.length - 1);
    persistScript(nextText);
  }, [composerStreaming, isGeneratingScript, scenes, persistScript]);

  // Silently ensure a linked ScriptTask ID exists for downstream asset/storyboard/media commands
  const resolveTaskId = useCallback(async (): Promise<string | null> => {
    if (activeTaskId) return activeTaskId;
    if (!activeProjectId || !isTauri()) return null;
    const id = await ensureLinkedTaskId(activeProjectId, activeTaskId);
    if (id) {
      if (scriptText.trim()) {
        await copyScriptToTask(activeProjectId, id, sourceStep ?? 5, scriptText).then(
          () => reportScriptCopy(activeProjectId, null),
          (err) => reportScriptCopy(activeProjectId, err)
        );
      }
      // activeProject is only ever set to a fresh read: the drawer would show the old steps of a changed copy
      if (activeProjectIdRef.current === activeProjectId) setActiveTaskId(id);
      // Shots generated while the project had no task could not be saved until now
      if (shots.length > 0) await persistShots(id, (taskId) => saveAllShots(taskId, shots));
    }
    return id;
  }, [
    activeProjectId,
    activeTaskId,
    persistShots,
    reportScriptCopy,
    scriptText,
    shots,
    sourceStep,
  ]);

  // Change Pi defaults
  const handleChangeDefaults = useCallback(
    async (next: {
      activeProvider: string;
      activeModel: string;
      thinkingLevel: ThinkingLevel;
      temperature: number;
    }) => {
      const changed =
        activeProvider !== next.activeProvider || activeModel !== next.activeModel;
      setActiveProvider(next.activeProvider);
      setActiveModel(next.activeModel);
      setThinkingLevel(next.thinkingLevel);
      setTemperature(next.temperature);

      if (changed) {
        setHandoffNotice(
          `已切换至 ${next.activeProvider} · ${next.activeModel}，当前稿件上下文将自动交接延续。`
        );
      }

      if (!isTauri()) return;
      try {
        await piSaveDefaults(next);
      } catch (err) {
        showToast(
          `保存默认模型失败：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
      }
    },
    [activeModel, activeProvider, showToast]
  );

  // Opening slate actions
  const handleStartManualProject = useCallback(
    async (input: {
      projectId?: string;
      title: string;
      duration: string;
      genres: string[];
      concept: string;
    }) => {
      if (!isTauri()) {
        setPrefillProject(null);
        setActiveProjectId(input.projectId || `preview-${Date.now()}`);
        setActiveProjectTitle(input.title);
        setScriptText(`第一场 · ${input.title} · 夜 · 内\n\n${input.concept}`);
        setAssetBible(EMPTY_BIBLE);
        setShots([]);
        setWorkspaceMode('table');
        return;
      }
      try {
        let projectId = input.projectId;
        if (!projectId) {
          const created = await screenplayCreateProject({
            name: input.title,
            concept: input.concept,
            duration: input.duration,
            genres: input.genres,
            chinese: true,
          });
          projectId = created.projectId;
        }
        const initialDraft = `第一场 · 开场 · 夜 · 内\n\n${input.concept}`;
        const saved = await saveScript({
          projectId,
          taskId: null,
          stepNumber: 5,
          text: initialDraft,
        });
        setPrefillProject(null);
        await refreshRecentProjects();
        await openProject(projectId, { switchToTable: true });
        if (saved) showToast(`已打开《${input.title}》`, 'ok');
      } catch (err) {
        showToast(
          `创建故事失败：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
      }
    },
    [openProject, refreshRecentProjects, saveScript, showToast]
  );

  // One-click screenplay generation from Slate opening page
  const handleGenerateScriptFromSlate = useCallback(
    async (input: SlateGenerateInput) => {
      lastSlateInputRef.current = input;
      if (!isTauri()) {
        setPrefillProject(null);
        setActiveProjectId(input.projectId || `preview-${Date.now()}`);
        setActiveProjectTitle(input.title || '未命名故事');
        setScriptText(PREVIEW_SAMPLE_SCRIPT);
        setAssetBible(EMPTY_BIBLE);
        setShots([]);
        setComposerError(null);
        setWorkspaceMode('table');
        return;
      }

      if (!activeProvider || !activeModel || !anyConnected) {
        setPiModalSection('auth');
        setPiModalOpen(true);
        showToast('请先连接模型服务商后再生成剧本', 'warn');
        return;
      }

      setComposerError(null);
      setComposerErrorCanRetrySlate(false);
      setIsGeneratingScript(true);
      let targetProjectId: string | null = input.projectId || null;
      let streamedText = '';
      const seq = ++openSeqRef.current;
      const isReplaced = () => {
        if (openSeqRef.current === seq) return false;
        showToast('已切换到其他项目，没有开始生成剧本', 'info');
        return true;
      };

      try {
        let project = targetProjectId
          ? await screenplayGetProject(targetProjectId).catch(() => null)
          : null;
        if (!project) {
          project = await screenplayCreateProject({
            name: input.title,
            concept: input.concept,
            duration: input.duration,
            genres: input.genres,
            chinese: true,
          });
        }
        if (isReplaced()) return;
        targetProjectId = project.projectId;
        const targetTaskId = project.linkedScriptTaskId || null;
        setActiveProject(project);

        lastSlateInputRef.current = { ...input, projectId: targetProjectId };
        activeProjectIdRef.current = targetProjectId;
        activeProjectTitleRef.current = input.title || '未命名剧本';

        setPrefillProject(null);
        setActiveProjectId(targetProjectId);
        setActiveTaskId(targetTaskId);
        setActiveProjectTitle(input.title || '未命名剧本');
        setSourceStep(5);
        setActiveSceneIndex(0);
        setAssetBible(EMPTY_BIBLE);
        setShots([]);
        setMediaGenerations([]);
        setReviewResult(null);
        setSaveStatus('idle');
        setScriptText('');
        setWorkspaceMode('table');

        void refreshRecentProjects();
        // An existing task keeps its assets and shots; show them instead of an empty storyboard
        if (targetTaskId) await loadTaskRelatedData(targetProjectId, targetTaskId);
        if (isReplaced()) return;

        setComposerStreaming(true);
        setIsGlobalStreaming(true);
        setComposerThinking('');
        setComposerPreviewText('');
        setComposerLabel('正在起草完整中文剧本');

        const { systemPrompt, userPrompt } = buildScreenplayDraftPrompts({
          title: input.title,
          duration: input.duration,
          genres: input.genres,
          concept: input.concept,
        });
        const handle = streamPiGeneration({
          sessionKey: `slate-script:${targetProjectId}`,
          provider: activeProvider,
          modelId: activeModel,
          thinkingLevel,
          temperature,
          systemPrompt,
          messages: [
            {
              role: 'user',
              content: userPrompt,
              timestamp: Date.now(),
            },
          ],
          onThinkingDelta: (_d, acc) => {
            if (activeProjectIdRef.current !== targetProjectId) return;
            setComposerThinking(acc);
          },
          onTextDelta: (_d, acc) => {
            streamedText = acc;
            if (activeProjectIdRef.current !== targetProjectId) return;
            setScriptText(acc);
          },
        });
        composerHandleRef.current = handle;

        const res = await handle.promise;
        await refreshUsage();

        const isStillActive = activeProjectIdRef.current === targetProjectId;
        const finalScript = (res.text || streamedText || '').trim();

        if (res.status === 'done') {
          if (!finalScript) {
            const msg = '模型未返回任何剧本正文，请检查模型配置或点击重试。';
            if (isStillActive) {
              setComposerError(msg);
              setComposerErrorCanRetrySlate(true);
              setSaveStatus('idle');
            }
            showToast(msg, 'error');
            return;
          }

          if (finalScript.length < MIN_VALID_SCRIPT_CHARS) {
            const msg = `生成内容异常过短（仅 ${finalScript.length} 字：“${finalScript}”），可能被服务商中断或截断，未自动覆盖保存。请检查模型后重试。`;
            if (isStillActive) {
              setScriptText(finalScript);
              setComposerError(msg);
              setComposerErrorCanRetrySlate(true);
              setSaveStatus('idle');
            }
            showToast(msg, 'error');
            return;
          }

          if (isStillActive) {
            setScriptText(finalScript);
            setComposerError(null);
            setComposerErrorCanRetrySlate(false);
          }
          const saved = await saveScript({
            projectId: targetProjectId,
            taskId: targetTaskId,
            stepNumber: 5,
            text: finalScript,
          });
          if (saved) showToast(`《${input.title}》初稿已完成`, 'ok');
          else showToast(`《${input.title}》初稿已写好，但没有保存成功，请先不要关闭应用`, 'error');
        } else if (res.status === 'aborted') {
          if (finalScript.length >= MIN_VALID_SCRIPT_CHARS) {
            if (isStillActive) setScriptText(finalScript);
            const saved = await saveScript({
              projectId: targetProjectId,
              taskId: targetTaskId,
              stepNumber: 5,
              text: finalScript,
            });
            if (activeProjectIdRef.current === targetProjectId) {
              setComposerError(
                saved
                  ? '已停止生成，当前草稿已暂存，可点击重试重新生成。'
                  : '已停止生成，但当前草稿没有保存成功，请先不要关闭应用。'
              );
              setComposerErrorCanRetrySlate(true);
            }
            if (saved) showToast('已停止生成剧本，已保留当前草稿', 'info');
          } else {
            if (isStillActive) {
              setScriptText('');
              setComposerError('已停止生成，未保存过短的片段。可点击重试重新生成。');
              setComposerErrorCanRetrySlate(true);
              setSaveStatus('idle');
            }
            showToast('已停止生成剧本', 'info');
          }
        }
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const partial = streamedText.trim();
        const displayMsg =
          partial.length > 0 && partial.length < MIN_VALID_SCRIPT_CHARS
            ? `生成剧本在收到“${partial}”后中断：${rawMsg}（未自动保存）`
            : `生成剧本失败：${rawMsg}`;
        if (!targetProjectId || activeProjectIdRef.current === targetProjectId) {
          setComposerError(displayMsg);
          setComposerErrorCanRetrySlate(true);
          setSaveStatus('idle');
          if (partial.length < MIN_VALID_SCRIPT_CHARS) {
            setScriptText('');
          }
        }
        showToast(displayMsg, 'error');
      } finally {
        composerHandleRef.current = null;
        setComposerStreaming(false);
        setIsGlobalStreaming(false);
        setComposerPreviewText('');
        setComposerThinking('');
        setIsGeneratingScript(false);
      }
    },
    [
      activeModel,
      activeProvider,
      anyConnected,
      loadTaskRelatedData,
      refreshRecentProjects,
      refreshUsage,
      saveScript,
      showToast,
      temperature,
      thinkingLevel,
    ]
  );

  const isConfirmingDeleteRef = useRef(false);
  const handleDeleteProject = useCallback(
    async (projectId: string, title: string) => {
      if (!isTauri() || isConfirmingDeleteRef.current) return;
      isConfirmingDeleteRef.current = true;
      try {
        const confirmed = await confirmAction(
          `删除《${title}》？`,
          '剧本和历史版本、分镜、资产、图片和视频都将无法再打开。此操作无法撤销。',
          '删除'
        );
        if (!confirmed) return;
      } catch (err) {
        showToast(
          `没有删除，确认窗口打不开：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
        return;
      } finally {
        isConfirmingDeleteRef.current = false;
      }
      try {
        await deleteProject(projectId);
        const list = await refreshRecentProjects();
        if (activeProjectIdRef.current === projectId) {
          if (list.length > 0) {
            await openProject(list[0].projectId, {
              switchToTable: workspaceMode !== 'slate',
              redirectEmptyToSlate: true,
            });
          } else {
            setActiveProjectId(null);
            setActiveProject(null);
            setActiveTaskId(null);
            setActiveProjectTitle(null);
            setPrefillProject(null);
            setScriptText('');
            setShots([]);
            setAssetBible(EMPTY_BIBLE);
            setMediaGenerations([]);
            setWorkspaceMode('slate');
          }
        }
        showToast(`已删除《${title}》`, 'info');
      } catch (err) {
        // The project is still there, and so are its unsaved edits
        void flushEdits(projectId);
        showToast(
          `删除失败：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
      }
    },
    [flushEdits, openProject, refreshRecentProjects, showToast, workspaceMode]
  );

  // Pi Agentic pipeline subscription ("pi:agent-event" emitted by src-tauri/src/lib.rs)
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;

    void listen<AgentEvent>('pi:agent-event', (evt) => {
      if (disposed || !evt) return;
      if (
        activeAgentRunIdRef.current &&
        evt.runId &&
        evt.runId !== activeAgentRunIdRef.current &&
        evt.type !== 'run_start'
      ) {
        return;
      }

      switch (evt.type) {
        case 'run_start': {
          activeAgentRunIdRef.current = evt.runId;
          setAgentRunId(evt.runId);
          setAgentVisible(true);
          setAgentRunning(true);
          setAgentErrorMessage(null);
          setAgentStatusMessage('正在启动制片流水线…');
          break;
        }
        case 'stage_start': {
          setAgentStageStatuses((prev) => ({ ...prev, [evt.stage]: 'running' }));
          setAgentPendingApproval(null);
          setAgentStatusMessage(`正在生成阶段 ${evt.stage}（第 ${evt.attempt} 轮）`);
          break;
        }
        case 'stage_rework': {
          setAgentReworkCount((c) => c + 1);
          setAgentStageStatuses((prev) => ({ ...prev, [evt.stage]: 'reworking' }));
          setAgentStatusMessage(
            `评审 ${evt.score}/${evt.threshold}，正在自动返工…`
          );
          break;
        }
        case 'stage_awaiting_approval': {
          setAgentStageStatuses((prev) => ({ ...prev, [evt.stage]: 'awaiting_approval' }));
          setAgentPendingApproval({
            stage: evt.stage,
            attempt: evt.attempt,
            output: evt.output,
            review: (evt.review as Record<string, unknown> | null | undefined) ?? null,
          });
          setAgentStatusMessage('等待导演审片签字…');
          break;
        }
        case 'stage_done': {
          setAgentStageStatuses((prev) => ({ ...prev, [evt.stage]: 'done' }));
          setAgentPendingApproval((prev) => (prev?.stage === evt.stage ? null : prev));
          break;
        }
        case 'run_done': {
          setAgentRunning(false);
          setAgentPendingApproval(null);
          setAgentStatusMessage('流水线已完成，正在导入工程…');
          void refreshUsage();
          void (async () => {
            try {
              const archive = buildArchiveFromAgentArtifacts({
                title:
                  agentMetaRef.current.title ||
                  activeProjectTitleRef.current ||
                  '制片 Agent 项目',
                concept: agentMetaRef.current.concept,
                duration: agentMetaRef.current.duration,
                genres: agentMetaRef.current.genres,
                artifacts: evt.artifacts,
              });
              const imported = await importProjectArchive(JSON.stringify(archive));
              await refreshRecentProjects();
              if (imported.projectId) {
                await openProject(imported.projectId, {
                  switchToTable: true,
                  fallbackTaskId: imported.taskId ?? null,
                });
              }
              setAgentStatusMessage('已完成并载入创作工作台');
              showToast(
                `制片完成，已打开《${imported.projectName || agentMetaRef.current.title || '新项目'}》`,
                'ok'
              );
            } catch (err) {
              showToast(
                `自动导入工程失败：${err instanceof Error ? err.message : String(err)}`,
                'error'
              );
            }
          })();
          break;
        }
        case 'run_aborted': {
          setAgentRunning(false);
          setAgentPendingApproval(null);
          if (evt.stage) {
            setAgentStageStatuses((prev) => ({ ...prev, [evt.stage!]: 'aborted' }));
          }
          setAgentStatusMessage('已中止制片流水线');
          showToast('已中止制片流水线', 'info');
          break;
        }
        case 'run_error': {
          setAgentRunning(false);
          setAgentPendingApproval(null);
          setAgentErrorMessage(evt.error);
          if (evt.stage) {
            setAgentStageStatuses((prev) => ({ ...prev, [evt.stage!]: 'error' }));
          }
          showToast(`制片流水线出错：${evt.error}`, 'error');
          break;
        }
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [openProject, refreshRecentProjects, refreshUsage, showToast]);

  const handleStartAgentRun = useCallback(
    (input: { title: string; duration: string; genres: string[]; concept: string }) => {
      if (!activeProvider || !activeModel || !anyConnected) {
        setPiModalSection('auth');
        setPiModalOpen(true);
        showToast('请先连接模型服务商后再启动一键制片', 'warn');
        return;
      }
      if (!isTauri()) {
        showToast('浏览器预览模式无法调用 Pi 制片流水线', 'warn');
        return;
      }

      const clientRunId = `agent_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      activeAgentRunIdRef.current = clientRunId;
      agentMetaRef.current = {
        title: input.title,
        concept: input.concept,
        duration: input.duration,
        genres: input.genres,
      };
      setAgentRunId(clientRunId);
      setAgentVisible(true);
      setAgentRunning(true);
      setAgentErrorMessage(null);
      setAgentReworkCount(0);
      setAgentPendingApproval(null);
      setAgentStageStatuses(initialAgentStageStatuses());
      setAgentStatusMessage('正在初始化五阶段流水线…');

      void piAgentRun({
        runId: clientRunId,
        title: input.title,
        concept: input.concept,
        duration: input.duration,
        genres: input.genres,
        provider: activeProvider,
        modelId: activeModel,
        thinkingLevel,
        reviewThreshold: 82,
        maxReworkRounds: 2,
        pauseForApproval: true,
      }).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        setAgentRunning(false);
        setAgentErrorMessage(msg);
        showToast(`启动一键制片失败：${msg}`, 'error');
      });
    },
    [activeModel, activeProvider, anyConnected, showToast, thinkingLevel]
  );

  const handleTriggerAgentFromBar = useCallback(() => {
    if (agentRunning || agentVisible) {
      setAgentVisible(true);
      return;
    }
    const concept =
      activeProject?.init?.concept ||
      scriptText.trim().slice(0, 600) ||
      activeProjectTitle ||
      '';
    if (!concept) {
      setWorkspaceMode('slate');
      return;
    }
    handleStartAgentRun({
      title: activeProjectTitle || '未命名短片',
      duration: activeProject?.init?.duration || '8分钟',
      genres: activeProject?.init?.genres || ['温情'],
      concept,
    });
  }, [activeProject, activeProjectTitle, agentRunning, agentVisible, handleStartAgentRun, scriptText]);

  const handleAgentApprove = useCallback(
    (approved: boolean, feedback?: string) => {
      if (!agentRunId) return;
      void piAgentApprove(agentRunId, approved, feedback).catch((err) => {
        showToast(`审片操作失败：${err instanceof Error ? err.message : String(err)}`, 'error');
      });
    },
    [agentRunId, showToast]
  );

  const handleAgentAbort = useCallback(() => {
    if (!agentRunId) return;
    void piAgentAbort(agentRunId).catch(() => {});
  }, [agentRunId]);

  // Inline Director Composer (refine / continue / rewrite active scene)
  const handleRunDirectorCommand = useCallback(
    async (instruction: string, scene: ParsedScene) => {
      if (!activeProvider || !activeModel || !anyConnected) {
        setPiModalSection('auth');
        setPiModalOpen(true);
        return;
      }
      const targetProjectId = activeProjectId;
      setComposerError(null);
      setComposerErrorCanRetrySlate(false);
      setComposerStreaming(true);
      setIsGlobalStreaming(true);
      setComposerThinking('');
      setComposerPreviewText('');
      setComposerLabel(`Pi 导演正在处理${scene.label}`);

      const { systemPrompt, userPrompt } = buildDirectorRefinePrompts({
        projectTitle: activeProjectTitle || '',
        scenes,
        activeSceneIndex: scene.index,
        instruction,
        assetBible,
      });

      const handle = streamPiGeneration({
        sessionKey: `director:${targetProjectId || 'draft'}:scene:${scene.index}`,
        provider: activeProvider,
        modelId: activeModel,
        thinkingLevel,
        temperature,
        systemPrompt,
        messages: [
          {
            role: 'user',
            content: userPrompt,
            timestamp: Date.now(),
          },
        ],
        onThinkingDelta: (_d, acc) => {
          if (activeProjectIdRef.current !== targetProjectId) return;
          setComposerThinking(acc);
        },
        onTextDelta: (_d, acc) => {
          if (activeProjectIdRef.current !== targetProjectId) return;
          setComposerPreviewText(acc);
        },
      });
      composerHandleRef.current = handle;

      try {
        const res = await handle.promise;
        await refreshUsage();
        if (activeProjectIdRef.current !== targetProjectId) return;
        if (res.status === 'done') {
          const nextBody = res.text.trim();
          if (!nextBody) {
            const msg = '模型未返回修改后的正文，原内容已保留，请重试。';
            setComposerError(msg);
            showToast(msg, 'warn');
          } else {
            const nextText = replaceSceneContent(scenes, scene.index, scene.heading, nextBody);
            setScriptText(nextText);
            persistScript(nextText);
            showToast(`已将 Pi 修改写入${scene.label}`, 'ok');
          }
        } else if (res.status === 'aborted') {
          showToast('已中止导演指令', 'info');
        }
      } catch (err) {
        if (activeProjectIdRef.current === targetProjectId) {
          const msg = `Pi 导演执行失败：${err instanceof Error ? err.message : String(err)}`;
          setComposerError(msg);
          showToast(msg, 'error');
        }
      } finally {
        composerHandleRef.current = null;
        setComposerStreaming(false);
        setIsGlobalStreaming(false);
        setComposerPreviewText('');
        setComposerThinking('');
      }
    },
    [
      activeModel,
      activeProjectId,
      activeProjectTitle,
      activeProvider,
      anyConnected,
      assetBible,
      refreshUsage,
      scenes,
      persistScript,
      showToast,
      temperature,
      thinkingLevel,
    ]
  );

  const handleAbortComposer = useCallback(() => {
    void composerHandleRef.current?.abort();
  }, []);

  // Save Visual Bible
  const handleSaveBible = useCallback(
    async (nextBible: AssetBibleState) => {
      setAssetBible(nextBible);
      const tid = await resolveTaskId();
      if (!tid || !isTauri()) return;
      try {
        await updateAssets(
          tid,
          JSON.stringify(nextBible.characters),
          JSON.stringify(nextBible.scenes),
          JSON.stringify(nextBible.props)
        );
        showToast('角色与场景已保存', 'ok');
      } catch (err) {
        showToast(
          `保存角色与场景失败：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
      }
    },
    [resolveTaskId, showToast]
  );

  // Extract assets from script
  const handleExtractAssets = useCallback(async () => {
    if (!scriptText.trim()) {
      showToast('请先写下剧本内容再提取角色与场景', 'warn');
      return;
    }
    if (!activeProvider || !activeModel || !anyConnected) {
      setPiModalSection('auth');
      setPiModalOpen(true);
      return;
    }
    const targetProjectId = activeProjectId;
    setComposerError(null);
    setComposerErrorCanRetrySlate(false);
    setIsExtractingAssets(true);
    setIsGlobalStreaming(true);

    const tid = await resolveTaskId();
    const { systemPrompt, userPrompt } = buildAssetExtractionPrompts({ scriptText });
    const handle = streamPiGeneration({
      sessionKey: `assets:${tid || targetProjectId || 'draft'}`,
      provider: activeProvider,
      modelId: activeModel,
      thinkingLevel,
      temperature,
      systemPrompt,
      messages: [
        {
          role: 'user',
          content: userPrompt,
          timestamp: Date.now(),
        },
      ],
    });

    try {
      const res = await handle.promise;
      await refreshUsage();
      if (res.status === 'aborted') return;
      const parsed = extractJsonFromAiText(res.text);
      if (!parsed) {
        const msg = '未能解析模型返回的角色与场景 JSON，请重试。';
        if (activeProjectIdRef.current === targetProjectId) setComposerError(msg);
        showToast(msg, 'error');
        return;
      }
      const nextBible: AssetBibleState = {
        characters: normalizeAssetArray(parsed.characters),
        scenes: normalizeAssetArray(parsed.scenes),
        props: normalizeAssetArray(parsed.props),
      };
      if (activeProjectIdRef.current === targetProjectId) {
        setAssetBible(nextBible);
      }
      if (tid && isTauri()) {
        await updateAssets(
          tid,
          JSON.stringify(nextBible.characters),
          JSON.stringify(nextBible.scenes),
          JSON.stringify(nextBible.props)
        );
      }
      showToast(
        `已提取 ${nextBible.characters.length} 角色 · ${nextBible.scenes.length} 场景 · ${nextBible.props.length} 道具`,
        'ok'
      );
    } catch (err) {
      const msg = `资产提取失败：${err instanceof Error ? err.message : String(err)}`;
      if (activeProjectIdRef.current === targetProjectId) setComposerError(msg);
      showToast(msg, 'error');
    } finally {
      setIsExtractingAssets(false);
      setIsGlobalStreaming(false);
    }
  }, [
    activeModel,
    activeProjectId,
    activeProvider,
    anyConnected,
    refreshUsage,
    resolveTaskId,
    scriptText,
    showToast,
    temperature,
    thinkingLevel,
  ]);

  // Generate storyboard shots for active scene or entire script
  const handleGenerateShots = useCallback(
    async (targetScene: ParsedScene | null) => {
      const sourceText = targetScene
        ? `${targetScene.heading}\n${targetScene.body}`.trim()
        : scriptText.trim();
      if (!sourceText) {
        showToast('当前场次暂无剧本内容，请先撰写动作或对白', 'warn');
        return;
      }
      if (!activeProvider || !activeModel || !anyConnected) {
        setPiModalSection('auth');
        setPiModalOpen(true);
        return;
      }

      const targetProjectId = activeProjectId;
      const endJob = beginShotJob(targetProjectId, 'generate');
      if (!endJob) {
        showToast('这个项目的分镜正在生成或重写，请等它完成', 'warn');
        return;
      }
      try {
        setComposerError(null);
        setComposerErrorCanRetrySlate(false);
        setIsGeneratingShots(true);
        setIsGlobalStreaming(true);
        const tid = await resolveTaskId();
        const { systemPrompt, userPrompt } = buildSeedanceStoryboardPrompts({
          scriptText,
          targetScene,
          assetBible,
          existingShotCount: shots.length,
        });

        const handle = streamPiGeneration({
          sessionKey: `shots:${tid || targetProjectId || 'draft'}:${targetScene ? targetScene.index : 'all'}`,
          provider: activeProvider,
          modelId: activeModel,
          thinkingLevel,
          temperature,
          systemPrompt,
          messages: [
            {
              role: 'user',
              content: userPrompt,
              timestamp: Date.now(),
            },
          ],
        });

        const res = await handle.promise;
        await refreshUsage();
        if (res.status === 'aborted') return;
        const parsed = extractJsonFromAiText(res.text);
        const rawUnits = Array.isArray(parsed?.units) ? parsed.units : [];
        if (rawUnits.length === 0) {
          const msg = '未能解析分镜 JSON，请重试。';
          if (activeProjectIdRef.current === targetProjectId) setComposerError(msg);
          showToast(msg, 'error');
          return;
        }

        const generated: ShotCardData[] = rawUnits.map((raw, idx) => {
          const obj = (raw ?? {}) as Record<string, unknown>;
          return {
            unitIndex: idx,
            title: String(obj.title || `镜头 ${idx + 1}`),
            durationSec: Number(obj.durationSec) || 10,
            subShotCount: Number(obj.subShotCount) || 3,
            sceneType: String(obj.sceneType || '叙事'),
            summary: String(obj.summary || ''),
            copyArea: String(obj.copyArea || obj.prompt || ''),
            noteArea: String(obj.noteArea || ''),
            status: 'done',
            sceneIndexHint: targetScene
              ? targetScene.index
              : typeof obj.sceneIndex === 'number'
                ? obj.sceneIndex
                : null,
          };
        });

        const applyGenerated = (current: ShotCardData[]) =>
          targetScene
            ? [
                ...current.filter((s) => s.sceneIndexHint !== targetScene.index),
                ...generated,
              ].map((s, idx) => ({ ...s, unitIndex: idx }))
            : generated;
        const nextShots = tid ? await stageShots(tid, applyGenerated) : applyGenerated(shots);
        if (activeProjectIdRef.current === targetProjectId) setShots(nextShots);
        if (!(await persistShots(tid, flushShots))) return;
        showToast(
          targetScene
            ? `已为${targetScene.label}生成 ${generated.length} 个分镜`
            : `已完成全片分镜生成，共 ${generated.length} 个分镜`,
          'ok'
        );
      } catch (err) {
        const msg = `生成分镜失败：${err instanceof Error ? err.message : String(err)}`;
        if (activeProjectIdRef.current === targetProjectId) setComposerError(msg);
        showToast(msg, 'error');
      } finally {
        endJob();
        setIsGeneratingShots(false);
        setIsGlobalStreaming(false);
      }
    },
    [
      activeModel,
      activeProjectId,
      activeProvider,
      anyConnected,
      assetBible,
      persistShots,
      refreshUsage,
      resolveTaskId,
      scriptText,
      shots,
      showToast,
      temperature,
      thinkingLevel,
    ]
  );

  // Unified one-click action: extract characters/scenes/props, then generate Seedance storyboard shots
  const handleBuildVisuals = useCallback(async () => {
    if (!scriptText.trim()) {
      showToast('请先写下剧本内容再生成角色与分镜', 'warn');
      return;
    }
    if (!activeProvider || !activeModel || !anyConnected) {
      setPiModalSection('auth');
      setPiModalOpen(true);
      showToast('请先连接模型服务商', 'warn');
      return;
    }

    const targetProjectId = activeProjectId;
    const endJob = beginShotJob(targetProjectId, 'generate');
    if (!endJob) {
      showToast('这个项目的分镜正在生成或重写，请等它完成', 'warn');
      return;
    }
    setComposerError(null);
    setComposerErrorCanRetrySlate(false);
    setIsExtractingAssets(true);
    setIsGeneratingShots(true);
    setIsGlobalStreaming(true);

    try {
      const tid = await resolveTaskId();
      let extractedBible: AssetBibleState = assetBible;

      // Step 1: Extract characters, scenes & props
      const assetPrompts = buildAssetExtractionPrompts({ scriptText });
      const assetHandle = streamPiGeneration({
        sessionKey: `assets:${tid || targetProjectId || 'draft'}`,
        provider: activeProvider,
        modelId: activeModel,
        thinkingLevel,
        temperature,
        systemPrompt: assetPrompts.systemPrompt,
        messages: [
          {
            role: 'user',
            content: assetPrompts.userPrompt,
            timestamp: Date.now(),
          },
        ],
      });

      const assetRes = await assetHandle.promise;
      await refreshUsage();
      if (assetRes.status === 'aborted') return;

      const parsedAssets = extractJsonFromAiText(assetRes.text);
      if (parsedAssets) {
        extractedBible = {
          characters: normalizeAssetArray(parsedAssets.characters),
          scenes: normalizeAssetArray(parsedAssets.scenes),
          props: normalizeAssetArray(parsedAssets.props),
        };
        if (activeProjectIdRef.current === targetProjectId) {
          setAssetBible(extractedBible);
        }
        if (tid && isTauri()) {
          await updateAssets(
            tid,
            JSON.stringify(extractedBible.characters),
            JSON.stringify(extractedBible.scenes),
            JSON.stringify(extractedBible.props)
          ).catch(() => {});
        }
        showToast(
          `已整理 ${extractedBible.characters.length} 角色 · ${extractedBible.scenes.length} 场景 · ${extractedBible.props.length} 道具，正在生成分镜…`,
          'info'
        );
      } else {
        showToast('角色与场景 JSON 未能解析，将继续尝试生成分镜', 'warn');
      }
      setIsExtractingAssets(false);

      // Step 2: Generate Seedance storyboard shots grounded in the extracted assets
      const shotPrompts = buildSeedanceStoryboardPrompts({
        scriptText,
        targetScene: null,
        assetBible: extractedBible,
        existingShotCount: 0,
      });

      const shotHandle = streamPiGeneration({
        sessionKey: `shots:${tid || targetProjectId || 'draft'}:all`,
        provider: activeProvider,
        modelId: activeModel,
        thinkingLevel,
        temperature,
        systemPrompt: shotPrompts.systemPrompt,
        messages: [
          {
            role: 'user',
            content: shotPrompts.userPrompt,
            timestamp: Date.now(),
          },
        ],
      });

      const shotRes = await shotHandle.promise;
      await refreshUsage();
      if (shotRes.status === 'aborted') return;

      const parsedShots = extractJsonFromAiText(shotRes.text);
      const rawUnits = Array.isArray(parsedShots?.units) ? parsedShots.units : [];
      if (rawUnits.length === 0) {
        const msg = '未能解析分镜 JSON，请点击重新生成重试。';
        if (activeProjectIdRef.current === targetProjectId) setComposerError(msg);
        showToast(msg, 'warn');
        return;
      }

      const generated: ShotCardData[] = rawUnits.map((raw, idx) => {
        const obj = (raw ?? {}) as Record<string, unknown>;
        return {
          unitIndex: idx,
          title: String(obj.title || `镜头 ${idx + 1}`),
          durationSec: Number(obj.durationSec) || 10,
          subShotCount: Number(obj.subShotCount) || 3,
          sceneType: String(obj.sceneType || '叙事'),
          summary: String(obj.summary || ''),
          copyArea: String(obj.copyArea || obj.prompt || ''),
          noteArea: String(obj.noteArea || ''),
          status: 'done',
          sceneIndexHint:
            typeof obj.sceneIndex === 'number' ? obj.sceneIndex : null,
        };
      });

      if (activeProjectIdRef.current === targetProjectId) {
        setShots(generated);
      }
      if (!(await persistShots(tid, (id) => saveAllShots(id, generated)))) return;
      showToast(`已生成 ${generated.length} 个分镜`, 'ok');
    } catch (err) {
      const msg = `生成角色与分镜失败：${err instanceof Error ? err.message : String(err)}`;
      if (activeProjectIdRef.current === targetProjectId) setComposerError(msg);
      showToast(msg, 'error');
    } finally {
      endJob();
      setIsExtractingAssets(false);
      setIsGeneratingShots(false);
      setIsGlobalStreaming(false);
    }
  }, [
    activeModel,
    activeProjectId,
    activeProvider,
    anyConnected,
    assetBible,
    persistShots,
    refreshUsage,
    resolveTaskId,
    scriptText,
    showToast,
    temperature,
    thinkingLevel,
  ]);

  const handleUpdateShotCopy = useCallback(
    (unitIndex: number, nextCopy: string) => {
      const shot = shots.find((s) => s.unitIndex === unitIndex);
      if (!shot) return;
      setShots((prev) =>
        prev.map((s) => (s.unitIndex === unitIndex ? { ...s, copyArea: nextCopy } : s))
      );
      void persistShots(activeTaskId, (id) => saveShot(id, { ...shot, copyArea: nextCopy }));
    },
    [activeTaskId, persistShots, shots]
  );

  const handleRewriteShot = useCallback(
    async (shot: ShotCardData) => {
      if (!activeProvider || !activeModel || !anyConnected) {
        setPiModalSection('auth');
        setPiModalOpen(true);
        return;
      }

      const targetProjectId = activeProjectId;
      const updateShot = (patch: Partial<ShotCardData>) => {
        if (activeProjectIdRef.current !== targetProjectId) return;
        setShots((prev) =>
          prev.map((s) => (s.unitIndex === shot.unitIndex ? { ...s, ...patch } : s))
        );
      };
      const endJob = beginShotJob(targetProjectId, 'rewrite');
      if (!endJob) {
        showToast('分镜正在生成，请等它完成后再重写', 'warn');
        return;
      }
      try {
        updateShot({ status: 'running' });
        setIsGlobalStreaming(true);
        const tid = await resolveTaskId();

        const parentScene =
          (typeof shot.sceneIndexHint === 'number'
            ? scenes.find((s) => s.index === shot.sceneIndexHint)
            : undefined) ||
          scenes[activeSceneIndex] ||
          null;
        const { systemPrompt, userPrompt } = buildSingleShotRewritePrompts({
          shot,
          scene: parentScene,
          assetBible,
        });

        const handle = streamPiGeneration({
          sessionKey: `rewrite-shot:${tid || 'draft'}:${shot.unitIndex}`,
          provider: activeProvider,
          modelId: activeModel,
          thinkingLevel,
          temperature,
          systemPrompt,
          messages: [
            {
              role: 'user',
              content: userPrompt,
              timestamp: Date.now(),
            },
          ],
        });

        const res = await handle.promise;
        await refreshUsage();
        if (res.status === 'aborted') {
          updateShot({ status: 'done' });
          showToast('已中止镜头重写', 'info');
          return;
        }
        const parsed = extractJsonFromAiText(res.text);
        const nextCopy =
          typeof parsed?.copyArea === 'string' && parsed.copyArea.trim()
            ? parsed.copyArea.trim()
            : res.text.trim();
        if (!nextCopy) {
          updateShot({ status: 'failed' });
          showToast('重写返回了空内容，已保留原提示词', 'warn');
          return;
        }
        const nextNote =
          typeof parsed?.noteArea === 'string' ? parsed.noteArea : shot.noteArea;

        const patch = { copyArea: nextCopy, noteArea: nextNote, status: 'done' as const };
        updateShot(patch);
        if (!(await persistShots(tid, (id) => saveShot(id, { ...shot, ...patch })))) return;
        showToast(`已重写镜头 ${String(shot.unitIndex + 1).padStart(2, '0')}`, 'ok');
      } catch (err) {
        updateShot({ status: 'failed' });
        showToast(
          `重写失败：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
      } finally {
        endJob();
        setIsGlobalStreaming(false);
      }
    },
    [
      activeModel,
      activeProjectId,
      activeProvider,
      activeSceneIndex,
      anyConnected,
      assetBible,
      persistShots,
      refreshUsage,
      resolveTaskId,
      scenes,
      showToast,
      temperature,
      thinkingLevel,
    ]
  );

  // Quality check (backend or local fallback)
  const handleRunQualityCheck = useCallback(async () => {
    if (shots.length === 0) return;
    if (activeTaskId && isTauri()) {
      try {
        await flushShots(activeTaskId).catch(reportShotSaveError);
        const res = await runPromptQualityCheck(activeTaskId);
        if (res && typeof res.score === 'number') {
          setReviewResult(res);
          showToast(`分镜质检完成：${res.score} 分`, res.score >= 80 ? 'ok' : 'warn');
          return;
        }
      } catch {
        // Fallback to local check below
      }
    }
    const local = computeLocalQualityReview(shots);
    setReviewResult(local);
    showToast(`分镜质检完成：${local.score} 分`, local.score >= 80 ? 'ok' : 'warn');
  }, [activeTaskId, reportShotSaveError, shots, showToast]);

  const startMediaRequest = useCallback(
    (unitIndex: number, kind: MediaRequest['kind']): MediaRequest => {
      const request = {
        id: createRequestId(),
        projectId: activeProjectIdRef.current,
        unitIndex,
        kind,
      };
      setMediaRequests((prev) => [...prev, request]);
      return request;
    },
    []
  );

  const endMediaRequest = useCallback(
    (requestId: string) => {
      cancelledRequestsRef.current.delete(requestId);
      setMediaRequests((prev) => prev.filter((r) => r.id !== requestId));
    },
    []
  );

  /** Show the outcome of a request that ended in an error. After a cancel, only its cost is in doubt. */
  const reportMediaError = useCallback(
    (requestId: string, label: string, err: unknown) => {
      if (cancelledRequestsRef.current.has(requestId)) reportMediaCancelled(false);
      else showToast(`${label}：${err instanceof Error ? err.message : String(err)}`, 'error');
    },
    [reportMediaCancelled, showToast]
  );

  // Real image generation with darkroom reveal
  const handleGenerateShotImage = useCallback(
    async (shot: ShotCardData) => {
      if (!hasImageConfig) {
        setPiModalSection('media');
        setPiModalOpen(true);
        return;
      }
      if (!isTauri()) {
        showToast('浏览器预览模式无法调用生图引擎', 'warn');
        return;
      }
      const prompt = (shot.copyArea || shot.summary || shot.title).trim();
      if (!prompt) return;

      const request = startMediaRequest(shot.unitIndex, 'image');
      try {
        const tid = await resolveTaskId();
        if (cancelledRequestsRef.current.has(request.id)) {
          reportMediaCancelled();
          return;
        }
        const rec = await piGenerateImage({
          prompt,
          aspectRatio: '16:9',
          taskId: tid ?? undefined,
          unitIndex: shot.unitIndex,
          requestId: request.id,
        });
        if (rec.status === 'cancelled') {
          reportMediaCancelled(rec.remoteCancelled);
          return;
        }
        if (activeProjectIdRef.current !== request.projectId) return;
        setMediaGenerations((prev) => [rec, ...prev.filter((m) => m.id !== rec.id)]);
        setFreshMediaIds((prev) => new Set(prev).add(rec.id));
        showToast(`镜 ${String(shot.unitIndex + 1).padStart(2, '0')} 首帧图已显影`, 'ok');
      } catch (err) {
        reportMediaError(request.id, '首帧生图失败', err);
      } finally {
        endMediaRequest(request.id);
      }
    },
    [
      endMediaRequest,
      hasImageConfig,
      reportMediaCancelled,
      reportMediaError,
      resolveTaskId,
      showToast,
      startMediaRequest,
    ]
  );

  // Real video generation. The watcher follows the job from its first status on
  const handleGenerateShotVideo = useCallback(
    async (shot: ShotCardData, firstFrame: string | null) => {
      if (!hasVideoConfig) {
        setPiModalSection('media');
        setPiModalOpen(true);
        return;
      }
      if (!isTauri()) {
        showToast('浏览器预览模式无法调用视频引擎', 'warn');
        return;
      }
      const prompt = (shot.copyArea || shot.summary || shot.title).trim();
      if (!prompt) return;

      if (firstFrame && firstFrame.length > MAX_FIRST_FRAME_LENGTH) {
        showToast('首帧图太大，无法用来生成视频，请把“首帧驱动”切换为“纯文生”', 'warn');
        return;
      }

      const request = startMediaRequest(shot.unitIndex, 'video');
      try {
        const tid = await resolveTaskId();
        if (cancelledRequestsRef.current.has(request.id)) {
          reportMediaCancelled();
          return;
        }
        let job = await piGenerateVideo({
          prompt,
          durationSec: Math.min(Math.max(shot.durationSec || 5, 4), 10),
          aspectRatio: '16:9',
          imageBase64: firstFrame ?? undefined,
          taskId: tid ?? undefined,
          unitIndex: shot.unitIndex,
          requestId: request.id,
        });
        // The submit had already returned when the cancel got there
        if (cancelledRequestsRef.current.has(request.id) && isInProgress(job.status)) {
          job = await piCancelMedia({ jobId: job.jobId });
        }
        if (job.status === 'cancelled') {
          reportMediaCancelled(job.remoteCancelled);
          return;
        }

        const rec: MediaGenerationRecord = {
          id: job.jobId,
          kind: 'video',
          taskId: tid,
          unitIndex: shot.unitIndex,
          prompt,
          model: job.model,
          provider: job.provider,
          status: job.status,
          jobId: job.jobId,
          videoUrl: job.videoUrl,
          filePath: job.filePath,
          createdAt: new Date().toISOString(),
        };
        if (activeProjectIdRef.current === request.projectId) {
          setMediaGenerations((prev) => [rec, ...prev.filter((m) => m.id !== rec.id)]);
          if (!isInProgress(job.status)) announceVideo(job, shot.unitIndex);
        }
        if (isInProgress(job.status)) videoJobs.watch(job.jobId);
      } catch (err) {
        reportMediaError(request.id, '视频生成失败', err);
      } finally {
        endMediaRequest(request.id);
      }
    },
    [
      announceVideo,
      endMediaRequest,
      hasVideoConfig,
      reportMediaCancelled,
      reportMediaError,
      resolveTaskId,
      showToast,
      startMediaRequest,
      videoJobs,
    ]
  );

  const cancelVideoJob = useCallback(
    async (record: MediaGenerationRecord, jobId: string) => {
      videoJobs.stop(jobId);
      updateVideoRecord({ jobId, status: 'cancelled' });
      try {
        const job = await piCancelMedia({ jobId });
        updateVideoRecord(job);
        if (job.status === 'cancelled') reportMediaCancelled(job.remoteCancelled);
        else announceVideo(job, record.unitIndex);
      } catch (err) {
        updateVideoRecord({ jobId, status: record.status });
        videoJobs.watch(jobId);
        showToast(`取消失败：${err instanceof Error ? err.message : String(err)}`, 'error');
      }
    },
    [announceVideo, reportMediaCancelled, showToast, updateVideoRecord, videoJobs]
  );

  const handleCancelShotMedia = useCallback(
    (shot: ShotCardData, kind: MediaRequest['kind']) => {
      for (const request of visibleRequests) {
        if (request.unitIndex !== shot.unitIndex || request.kind !== kind) continue;
        cancelledRequestsRef.current.add(request.id);
        setMediaRequests((prev) => prev.filter((r) => r.id !== request.id));
        // The request itself reports how it ended
        void piCancelMedia({ requestId: request.id }).catch(() => {});
      }
      if (kind !== 'video') return;
      for (const record of runningVideos) {
        if (record.unitIndex === shot.unitIndex && record.jobId) {
          void cancelVideoJob(record, record.jobId);
        }
      }
    },
    [cancelVideoJob, runningVideos, visibleRequests]
  );

  // Reference image generation from VisualBibleDrawer
  const handleGenerateReferenceImage = useCallback(
    async (item: AssetItem) => {
      if (!hasImageConfig) {
        setPiModalSection('media');
        setPiModalOpen(true);
        return;
      }
      if (!isTauri()) {
        showToast('浏览器预览模式无法调用生图引擎', 'warn');
        return;
      }
      const isScene =
        visualBibleCategory === 'scenes' ||
        assetBible.scenes.some((s) => s.id === item.id);
      const prompt = (
        item.visualPrompt ||
        `${item.name}，${item.description || '影视设定'}，电影质感设定图，精致光影与材质`
      ).trim();
      const projectId = activeProjectIdRef.current;
      try {
        const tid = await resolveTaskId();
        const rec = await piGenerateImage({
          prompt,
          aspectRatio: isScene ? '16:9' : '3:4',
          taskId: tid ?? undefined,
        });
        if (activeProjectIdRef.current !== projectId) return;
        setMediaGenerations((prev) => [rec, ...prev]);
        setLightboxMedia(rec);
        showToast(`已生成「${item.name}」参考设定图`, 'ok');
      } catch (err) {
        showToast(
          `参考图生成失败：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
      }
    },
    [assetBible.scenes, hasImageConfig, resolveTaskId, showToast, visualBibleCategory]
  );

  // Copy prompt helper
  const handleCopyPrompt = useCallback(
    (text: string) => {
      void navigator.clipboard?.writeText(text).catch(() => {});
      showToast('提示词已复制到剪贴板', 'ok');
    },
    [showToast]
  );

  // Exports & Archive Import
  const handleExportFountain = useCallback(async () => {
    const content = buildFountainScript({
      title: activeProjectTitle || '未命名剧本',
      concept: activeProject?.init?.concept,
      duration: activeProject?.init?.duration,
      body: scriptText,
    });
    const res = await exportTextWithDialog({
      defaultName: `${activeProjectTitle || 'script'}.fountain`,
      filterName: 'Fountain Screenplay',
      extensions: ['fountain'],
      content,
    });
    if (!res.cancelled) showToast('已导出 Fountain 剧本', 'ok');
  }, [activeProject, activeProjectTitle, scriptText, showToast]);

  const handleExportPdf = useCallback(() => {
    const html = buildPrintableScreenplayHtml({
      title: activeProjectTitle || '未命名剧本',
      concept: activeProject?.init?.concept,
      duration: activeProject?.init?.duration,
      body: scriptText,
    });
    const win = window.open('', '_blank', 'width=900,height=720');
    if (win) {
      win.document.open();
      win.document.write(html);
      win.document.close();
      win.focus();
      window.setTimeout(() => win.print(), 260);
    } else {
      triggerScreenplayPrint();
    }
  }, [activeProject, activeProjectTitle, scriptText]);

  const handleExportCsv = useCallback(async () => {
    if (shots.length === 0) {
      showToast('暂无分镜可导出', 'warn');
      return;
    }
    const content = buildStoryboardCsv(toSeedanceUnits(shots, activeTaskId));
    const res = await exportTextWithDialog({
      defaultName: `${activeProjectTitle || 'storyboard'}-seedance.csv`,
      filterName: 'CSV Spreadsheet',
      extensions: ['csv'],
      content,
    });
    if (!res.cancelled) showToast('已导出 Seedance 分镜 CSV', 'ok');
  }, [activeProjectTitle, activeTaskId, shots, showToast]);

  const handleExportArchive = useCallback(async () => {
    if (!isTauri()) {
      showToast('浏览器预览模式暂不支持工程归档导出', 'warn');
      return;
    }
    try {
      let taskId = activeTaskId;
      if (activeProjectId && !(await flushEdits(activeProjectId))) {
        throw new Error('剧本还没有保存成功');
      }
      // Shots can only be saved, and exported, with a task
      if (activeProjectId && !taskId && shots.length > 0) {
        taskId = await resolveTaskId();
        if (!taskId) throw new Error('未能关联剧本任务，分镜还没有保存');
      }
      const { archive, isTaskMissing } = await exportProject(activeProjectId, taskId);
      const res = await exportTextWithDialog({
        defaultName: `${activeProjectTitle || 'project'}.cineforge.json`,
        filterName: 'CineForge Archive',
        extensions: ['json'],
        content: JSON.stringify(archive, null, 2),
      });
      if (res.cancelled) return;
      if (isTaskMissing && shots.length > 0) {
        showToast('已导出工程归档，但不含分镜：项目关联的剧本任务已不存在，分镜没有保存', 'warn');
      } else {
        showToast('已导出工程归档', 'ok');
      }
    } catch (err) {
      showToast(
        `导出归档失败：${err instanceof Error ? err.message : String(err)}`,
        'error'
      );
    }
  }, [
    activeProjectId,
    activeProjectTitle,
    activeTaskId,
    flushEdits,
    resolveTaskId,
    shots.length,
    showToast,
  ]);

  const performArchiveImport = useCallback(
    async (jsonText: string) => {
      if (!isTauri()) {
        showToast('浏览器预览模式无法导入数据库归档', 'warn');
        return;
      }
      try {
        const res = await importProjectArchive(jsonText);
        await refreshRecentProjects();
        if (res.projectId) {
          await openProject(res.projectId, {
            switchToTable: true,
            fallbackTaskId: res.taskId ?? null,
          });
        }
        showToast(`已导入工程《${res.projectName || '未命名'}》`, 'ok');
      } catch (err) {
        showToast(
          `导入归档失败：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
      }
    },
    [openProject, refreshRecentProjects, showToast]
  );

  const handleImportArchive = useCallback(async () => {
    if (isTauri()) {
      try {
        const picked = await selectTextFile();
        if (picked.error) throw new Error(picked.error);
        if (picked.cancelled || !picked.content) return;
        await performArchiveImport(picked.content);
      } catch (err) {
        showToast(
          `读取归档文件失败：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
      }
    } else {
      fileInputRef.current?.click();
    }
  }, [performArchiveImport, showToast]);

  const handleOpenVisualBible = useCallback(
    (category: AssetCategory = 'characters', highlightId?: string) => {
      setVisualBibleCategory(category);
      setVisualBibleHighlightId(highlightId);
      setVisualBibleOpen(true);
    },
    []
  );

  const showSetupBanner =
    workspaceMode !== 'slate' &&
    isTauri() &&
    piStateLoaded &&
    ((sidecarStatus && !sidecarStatus.running) || !anyConnected);

  return (
    <MotionConfig reducedMotion="user">
      <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--color-paper)] text-[var(--color-ink)]">
        {/* Hidden browser-preview file picker fallback */}
        <input
          ref={fileInputRef}
          type="file"
          accept=".json"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            void file.text().then((txt) => performArchiveImport(txt));
            e.target.value = '';
          }}
        />

        <StudioTopBar
          workspaceMode={workspaceMode}
          onChangeMode={setWorkspaceMode}
          activeProjectId={activeProjectId}
          activeProjectTitle={activeProjectTitle}
          recentProjects={recentProjects}
          onSelectProject={(pid) =>
            void openProject(pid, { switchToTable: true, redirectEmptyToSlate: true })
          }
          onNewSlate={() => {
            setPrefillProject(null);
            setWorkspaceMode('slate');
          }}
          onOpenArchiveDrawer={() => void openArchiveDrawer()}
          onExportFountain={() => void handleExportFountain()}
          onExportPdf={handleExportPdf}
          onExportCsv={() => void handleExportCsv()}
          onExportArchive={() => void handleExportArchive()}
          onImportArchive={() => void handleImportArchive()}
          agentRunning={agentRunning}
          onFocusAgentBar={() => setAgentVisible(true)}
          theme={theme}
          onToggleTheme={handleToggleTheme}
          activeModel={activeModel}
          activeProvider={activeProvider}
          thinkingLevel={thinkingLevel}
          providerConnected={anyConnected}
          isStreaming={isGlobalStreaming || agentRunning}
          onOpenPiModal={() => {
            setPiModalSection('model');
            setPiModalOpen(true);
          }}
          isMacTauri={isMacTauri}
        />

        {/* Quiet inline setup notice when sidecar / provider is not ready */}
        {showSetupBanner && (
          <div
            data-print-hide
            className="no-print flex shrink-0 items-center justify-between gap-3 border-b border-[var(--color-border)] bg-[var(--color-accent-soft)] px-5 py-2 text-[12px] text-[var(--color-ink)] print:hidden"
          >
            <div className="flex min-w-0 items-center gap-2">
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--color-accent)]" />
              <span className="truncate">
                {sidecarStatus && !sidecarStatus.running
                  ? `Pi 推理引擎尚未就绪${sidecarStatus.error ? `（${sidecarStatus.error}）` : ''}，请检查本地 Node 环境或模型配置。`
                  : '尚未连接任何模型服务商，可使用订阅登录或填入 API Key。'}
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                setPiModalSection('auth');
                setPiModalOpen(true);
              }}
              className="inline-flex shrink-0 items-center gap-1 font-medium text-[var(--color-accent)] hover:underline"
            >
              打开引擎控制台
              <ArrowRight className="h-3 w-3" />
            </button>
          </div>
        )}

        {/* Pi Agentic Filmstrip Progress Bar & Approval Gate */}
        <AgentFilmstripBar
          visible={agentVisible}
          isRunning={agentRunning}
          stageStatuses={agentStageStatuses}
          statusMessage={agentStatusMessage}
          reworkCount={agentReworkCount}
          errorMessage={agentErrorMessage}
          pendingApproval={agentPendingApproval}
          onApprove={handleAgentApprove}
          onAbort={handleAgentAbort}
          onDismiss={() => setAgentVisible(false)}
        />

        {/* Main Workspace Surface */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <AnimatePresence mode="wait">
            {workspaceMode === 'slate' ? (
              <SlateOpeningView
                key="mode-slate"
                recentProjects={recentProjects}
                prefillProject={prefillProject}
                providerConnected={anyConnected}
                isGeneratingScript={isGeneratingScript}
                onGenerateScript={handleGenerateScriptFromSlate}
                onStartAgent={handleStartAgentRun}
                onStartManual={handleStartManualProject}
                onOpenProject={(pid) =>
                  void openProject(pid, { switchToTable: true, redirectEmptyToSlate: true })
                }
                onDeleteProject={handleDeleteProject}
                onImportArchive={() => void handleImportArchive()}
                onOpenPiModal={() => {
                  setPiModalSection('auth');
                  setPiModalOpen(true);
                }}
              />
            ) : workspaceMode === 'contact_sheet' ? (
              <FilmContactSheetView
                key="mode-contact-sheet"
                projectTitle={activeProjectTitle || '全片总览'}
                scenes={scenes}
                shots={shots}
                assetBible={assetBible}
                mediaGenerations={mediaGenerations}
                onJumpToScene={(idx) => {
                  setActiveSceneIndex(idx);
                  setWorkspaceMode('table');
                }}
                onOpenVisualBible={handleOpenVisualBible}
                onExportFountain={() => void handleExportFountain()}
                onExportPdf={handleExportPdf}
                onExportCsv={() => void handleExportCsv()}
                onExportArchive={() => void handleExportArchive()}
              />
            ) : (
              <DirectorTableView
                key="mode-table"
                scenes={scenes}
                activeSceneIndex={activeSceneIndex}
                onSelectScene={setActiveSceneIndex}
                onAddScene={handleAddScene}
                onChangeSceneContent={handleChangeSceneContent}
                saveStatus={saveStatus}
                assetBible={assetBible}
                shots={shots}
                mediaGenerations={mediaGenerations}
                freshMediaIds={freshMediaIds}
                generatingImageUnits={generatingImageUnits}
                generatingVideoUnits={generatingVideoUnits}
                reviewResult={reviewResult}
                onBuildVisuals={() => void handleBuildVisuals()}
                onExtractAssets={() => void handleExtractAssets()}
                isExtractingAssets={isExtractingAssets}
                onGenerateShotsForScene={(scene) => void handleGenerateShots(scene)}
                onGenerateAllShots={() => void handleGenerateShots(null)}
                isGeneratingShots={isGeneratingShots}
                onRunQualityCheck={() => void handleRunQualityCheck()}
                onOpenVisualBible={handleOpenVisualBible}
                onGenerateShotImage={(shot) => void handleGenerateShotImage(shot)}
                onGenerateShotVideo={(shot, firstFrame) =>
                  void handleGenerateShotVideo(shot, firstFrame)
                }
                onCancelShotMedia={handleCancelShotMedia}
                onUpdateShotCopy={handleUpdateShotCopy}
                onRewriteShot={(shot) => void handleRewriteShot(shot)}
                onPreviewMedia={setLightboxMedia}
                onCopyPrompt={handleCopyPrompt}
                hasImageConfig={hasImageConfig}
                hasVideoConfig={hasVideoConfig}
                onOpenEngineConfig={() => {
                  setPiModalSection('media');
                  setPiModalOpen(true);
                }}
                isGeneratingScript={isGeneratingScript}
                composerStreaming={composerStreaming}
                composerThinking={composerThinking}
                composerPreviewText={composerPreviewText}
                composerLabel={composerLabel}
                composerError={composerError}
                onDismissComposerError={() => {
                  setComposerError(null);
                  setComposerErrorCanRetrySlate(false);
                }}
                onRetryGenerate={
                  composerErrorCanRetrySlate && lastSlateInputRef.current
                    ? () => void handleGenerateScriptFromSlate(lastSlateInputRef.current!)
                    : undefined
                }
                onRunDirectorCommand={(inst, scene) => void handleRunDirectorCommand(inst, scene)}
                onAbortComposer={handleAbortComposer}
                providerConnected={anyConnected}
                onOpenPiModal={() => {
                  setPiModalSection('auth');
                  setPiModalOpen(true);
                }}
              />
            )}
          </AnimatePresence>
        </div>

        {/* Locked Sibling Drawers & Modals */}
        <ScriptArchiveDrawer
          open={archiveDrawerOpen}
          onClose={() => setArchiveDrawerOpen(false)}
          project={activeProject}
          saveStatus={saveStatus}
          onSaveScript={saveScript}
          onRefreshProject={refreshActiveProject}
          activeProvider={activeProvider}
          activeModel={activeModel}
          thinkingLevel={thinkingLevel}
          temperature={temperature}
          providerConnected={anyConnected}
          onStreamStateChange={(st) => setIsGlobalStreaming(st.isStreaming)}
          onRefreshUsage={refreshUsage}
          onExportFountain={() => void handleExportFountain()}
          onExportPdf={handleExportPdf}
          onExportArchive={() => void handleExportArchive()}
          onImportArchive={() => void handleImportArchive()}
          onToast={showToast}
        />

        <VisualBibleDrawer
          open={visualBibleOpen}
          onClose={() => setVisualBibleOpen(false)}
          initialCategory={visualBibleCategory}
          highlightAssetId={visualBibleHighlightId}
          bible={assetBible}
          onSaveBible={handleSaveBible}
          onExtractFromScript={handleExtractAssets}
          isExtracting={isExtractingAssets}
          hasImageConfig={hasImageConfig}
          onGenerateReferenceImage={handleGenerateReferenceImage}
          onOpenEngineConfig={() => {
            setPiModalSection('media');
            setPiModalOpen(true);
          }}
          onToast={showToast}
        />

        <PiControlModal
          open={piModalOpen}
          onClose={() => setPiModalOpen(false)}
          initialSection={piModalSection}
          sidecarStatus={sidecarStatus}
          providers={providers}
          models={models}
          activeProvider={activeProvider}
          activeModel={activeModel}
          thinkingLevel={thinkingLevel}
          temperature={temperature}
          usageSummary={usageSummary}
          handoffNotice={handoffNotice}
          onChangeDefaults={handleChangeDefaults}
          onRefreshAll={refreshPiState}
          onMediaConfigSaved={(cfg) => {
            setMediaConfig(cfg);
            void refreshMediaConfig();
          }}
          onToast={showToast}
        />

        <CommandPalette
          open={commandPaletteOpen}
          onClose={() => setCommandPaletteOpen(false)}
          scenes={scenes}
          activeSceneIndex={activeSceneIndex}
          recentProjects={recentProjects}
          activeProjectId={activeProjectId}
          theme={theme}
          onSelectScene={(idx) => {
            setActiveSceneIndex(idx);
            setWorkspaceMode('table');
          }}
          onSelectProject={(pid) =>
            void openProject(pid, { switchToTable: true, redirectEmptyToSlate: true })
          }
          onNewSlate={() => {
            setPrefillProject(null);
            setWorkspaceMode('slate');
          }}
          onChangeMode={setWorkspaceMode}
          onOpenArchiveDrawer={() => void openArchiveDrawer()}
          onOpenVisualBible={handleOpenVisualBible}
          onOpenPiModal={(section) => {
            setPiModalSection(section || 'model');
            setPiModalOpen(true);
          }}
          onTriggerAgentRun={handleTriggerAgentFromBar}
          onExtractAssets={() => void handleExtractAssets()}
          onGenerateShots={() => void handleGenerateShots(scenes[activeSceneIndex] || null)}
          onToggleTheme={handleToggleTheme}
          onExportFountain={() => void handleExportFountain()}
        />

        {/* Fullscreen Media Lightbox */}
        <AnimatePresence>
          {lightboxMedia && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.18, ease: DIRECTOR_EASE }}
              onClick={() => setLightboxMedia(null)}
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/82 p-6 backdrop-blur-sm"
            >
              <motion.div
                variants={MODAL_VARIANTS}
                initial="initial"
                animate="animate"
                exit="exit"
                onClick={(e) => e.stopPropagation()}
                className="relative flex max-h-[90vh] max-w-[92vw] flex-col overflow-hidden rounded-[10px] border border-white/15 bg-[#121110] shadow-2xl"
              >
                <button
                  type="button"
                  onClick={() => setLightboxMedia(null)}
                  className="absolute right-3 top-3 z-10 inline-flex h-8 w-8 items-center justify-center rounded-full bg-black/60 text-white hover:bg-black/80"
                  aria-label="关闭预览"
                >
                  <X className="h-4 w-4" />
                </button>
                {lightboxMedia.kind === 'video' ? (
                  <VideoPlayer
                    record={lightboxMedia}
                    controls
                    autoPlay
                    className="max-h-[78vh] max-w-[88vw] object-contain"
                  />
                ) : (
                  <img
                    src={lightboxMedia.dataUrl || ''}
                    alt={lightboxMedia.prompt || '预览画面'}
                    className="max-h-[78vh] max-w-[88vw] object-contain"
                  />
                )}
                {lightboxMedia.prompt && (
                  <div className="border-t border-white/10 px-4 py-2.5 text-[12px] leading-relaxed text-white/80">
                    {lightboxMedia.prompt}
                  </div>
                )}
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Archival Toast Notification */}
        <AnimatePresence>
          {toast && (
            <motion.div
              role="status"
              aria-live="polite"
              data-print-hide
              initial={{ opacity: 0, y: 12, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, scale: 0.98 }}
              transition={{ duration: 0.18, ease: DIRECTOR_EASE }}
              className={`no-print fixed bottom-5 right-5 z-50 flex max-w-[420px] items-center gap-2 rounded-[6px] border px-3.5 py-2 text-[12px] shadow-[0_8px_24px_rgba(0,0,0,0.12)] print:hidden ${
                toast.tone === 'ok'
                  ? 'border-[var(--color-ok)]/30 bg-[var(--color-ok-soft)] text-[var(--color-ok)]'
                  : toast.tone === 'warn'
                    ? 'border-[var(--color-warn)]/30 bg-[var(--color-warn-soft)] text-[var(--color-warn)]'
                    : toast.tone === 'error'
                      ? 'border-[var(--color-danger)]/30 bg-[var(--color-danger-soft)] text-[var(--color-danger)]'
                      : 'border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-ink)]'
              }`}
            >
              <span className="break-words">{toast.message}</span>
              {toast.tone === 'error' && (
                <button
                  type="button"
                  onClick={() => setToast(null)}
                  aria-label="关闭提示"
                  className="ml-1 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded opacity-75 hover:opacity-100"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </motion.div>
          )}
        </AnimatePresence>

        <span className="sr-only">CineForge v{appVersion}</span>
      </div>
    </MotionConfig>
  );
}

export default App;
