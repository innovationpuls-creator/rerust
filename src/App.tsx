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
import { VisualBibleDrawer } from './components/VisualBibleDrawer';
import {
  buildFountainScript,
  buildPrintableScreenplayHtml,
  buildStoryboardCsv,
  exportTextWithDialog,
  triggerScreenplayPrint,
} from './lib/export';
import { DIRECTOR_EASE, MODAL_VARIANTS } from './lib/motion';
import { streamPiGeneration, type StreamPiHandle } from './lib/pi';
import {
  createNextSceneTemplate,
  ensureLinkedTaskId,
  extractJsonFromAiText,
  extractBestScriptText,
  mapSeedanceDbUnits,
  parseAssetRecordsToBible,
  parseScreenplayScenes,
  rebuildScriptFromScenes,
  replaceSceneContent,
} from './lib/scenes';
import {
  exportProjectArchive,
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
  screenplayDeleteProject,
  screenplayGetProject,
  screenplayListRecentProjects,
  screenplayUpdateStepStructured,
  seedanceListUnits,
  selectTextFile,
  updateAssets,
  updateScriptBody,
} from './lib/tauri';
import type {
  AgentEvent,
  AgentRunArtifacts,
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
  ScriptTaskDetail,
  SeedanceUnit,
  ShotCardData,
  ThemeMode,
  ThinkingLevel,
  WorkspaceMode,
} from './types/cineforge';

interface ToastState {
  message: string;
  tone: 'ok' | 'warn' | 'error' | 'info';
}

type PiModalSection = 'model' | 'auth' | 'media';

const EMPTY_BIBLE: AssetBibleState = {
  characters: [],
  scenes: [],
  props: [],
};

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

function seedanceStorageKey(taskId: string): string {
  return `cineforge:seedance:${taskId}`;
}

function loadShotsFromLocal(taskId: string): ShotCardData[] {
  try {
    const raw = window.localStorage.getItem(seedanceStorageKey(taskId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return parsed as ShotCardData[];
    if (
      parsed &&
      typeof parsed === 'object' &&
      Array.isArray((parsed as Record<string, unknown>).units)
    ) {
      return (parsed as Record<string, unknown>).units as ShotCardData[];
    }
    return [];
  } catch {
    return [];
  }
}

function saveShotsToLocal(taskId: string, shots: ShotCardData[]): void {
  try {
    window.localStorage.setItem(
      seedanceStorageKey(taskId),
      JSON.stringify({ units: shots, updatedAt: new Date().toISOString() })
    );
  } catch {
    // Ignore quota errors
  }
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

function formatStageOutput(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function buildArchiveFromAgentArtifacts(params: {
  title: string;
  concept: string;
  duration: string;
  artifacts: AgentRunArtifacts;
}): Record<string, unknown> {
  const now = new Date().toISOString();
  const title = params.title.trim() || '制片 Agent 项目';
  const scriptBody =
    typeof params.artifacts.script === 'string'
      ? params.artifacts.script
      : formatStageOutput(params.artifacts.script);

  const reviewObj =
    params.artifacts.review && typeof params.artifacts.review === 'object'
      ? (params.artifacts.review as Record<string, unknown>)
      : null;

  const assetRecords: Array<{ assetType: string; assetDataJson: string }> = [];
  if (
    params.artifacts.assets &&
    typeof params.artifacts.assets === 'object' &&
    !Array.isArray(params.artifacts.assets)
  ) {
    const assetsObj = params.artifacts.assets as Record<string, unknown>;
    if (assetsObj.characters) {
      assetRecords.push({
        assetType: 'character',
        assetDataJson: JSON.stringify(assetsObj.characters),
      });
    }
    if (assetsObj.scenes) {
      assetRecords.push({
        assetType: 'scene',
        assetDataJson: JSON.stringify(assetsObj.scenes),
      });
    }
    if (assetsObj.props) {
      assetRecords.push({
        assetType: 'prop',
        assetDataJson: JSON.stringify(assetsObj.props),
      });
    }
  } else if (params.artifacts.assets) {
    assetRecords.push({
      assetType: 'character',
      assetDataJson: JSON.stringify(params.artifacts.assets),
    });
  }

  let rawBoard: unknown = params.artifacts.storyboard;
  if (typeof rawBoard === 'string') {
    try {
      rawBoard = JSON.parse(rawBoard) as unknown;
    } catch {
      rawBoard = [{ title: '完整分镜稿', copyArea: rawBoard, durationSec: 10, subShotCount: 3 }];
    }
  }
  const unitsList = Array.isArray(rawBoard)
    ? rawBoard
    : rawBoard &&
        typeof rawBoard === 'object' &&
        Array.isArray((rawBoard as Record<string, unknown>).units)
      ? ((rawBoard as Record<string, unknown>).units as unknown[])
      : [];

  const seedanceUnits = unitsList.map((u, idx) => {
    const obj = (u && typeof u === 'object' ? u : {}) as Record<string, unknown>;
    return {
      unitIndex: typeof obj.unitIndex === 'number' ? obj.unitIndex : idx,
      durationSec: Number(obj.durationSec) || 10,
      sceneType: String(obj.sceneType || obj.title || `分镜单元 ${idx + 1}`),
      subShotCount: Number(obj.subShotCount) || 3,
      copyArea: String(obj.copyArea || obj.prompt || formatStageOutput(u)),
      noteAreaJson:
        typeof obj.noteArea === 'string'
          ? obj.noteArea
          : JSON.stringify(obj.noteArea ?? obj.notes ?? ''),
      status: 'completed',
      retryCount: 0,
    };
  });

  const totalSec = seedanceUnits.reduce((sum, u) => sum + (Number(u.durationSec) || 0), 0);

  return {
    version: '3.2.0',
    exportedAt: now,
    project: {
      name: title,
      moduleType: 'script',
      status: 'active',
    },
    scriptTask: {
      mode: 'agentic',
      inputSummary: params.concept || title,
      duration: params.duration || '8分钟',
      stage: 'finalized',
      reviewScore: typeof reviewObj?.score === 'number' ? reviewObj.score : null,
      reviewStatus: reviewObj ? 'reviewed' : null,
    },
    scriptOutputs: [
      {
        stage: 'final',
        scriptBody,
        reviewJson: reviewObj ? JSON.stringify(reviewObj) : null,
      },
    ],
    assets: assetRecords,
    seedanceAnalysis:
      seedanceUnits.length > 0
        ? {
            structureType: 'Agent 自动拆解',
            totalSec,
            totalUnits: seedanceUnits.length,
            unitsPlanJson: JSON.stringify(seedanceUnits),
          }
        : null,
    seedanceUnits,
    promptOutput: params.artifacts.mediaPrompts
      ? {
          outputJson:
            typeof params.artifacts.mediaPrompts === 'string'
              ? params.artifacts.mediaPrompts
              : JSON.stringify(params.artifacts.mediaPrompts),
        }
      : null,
    mediaGenerations: [],
  };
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
        suggestion: '点击右上角重写图标或 AI 拆镜补齐提示词。',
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

function toSeedanceUnits(shots: ShotCardData[], taskId: string | null): SeedanceUnit[] {
  return shots.map((s) => ({
    taskId,
    unitIndex: s.unitIndex,
    durationSec: s.durationSec,
    sceneType: s.sceneType,
    subShotCount: s.subShotCount,
    copyArea: s.copyArea,
    noteAreaJson: JSON.stringify({
      title: s.title,
      summary: s.summary,
      note: s.noteArea,
      sceneIndex: s.sceneIndexHint ?? undefined,
    }),
    status: s.status === 'done' ? 'completed' : s.status,
    errorMessage: s.errorMessage ?? null,
  }));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

export function App() {
  const isMacTauri = useMemo(() => detectMacTauri(), []);
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>('slate');
  const [appVersion, setAppVersion] = useState<string>('3.2.0');

  // Active project & linked data
  const [recentProjects, setRecentProjects] = useState<ScreenplayProjectSummary[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [activeProject, setActiveProject] = useState<ScreenplayProject | null>(null);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [activeTask, setActiveTask] = useState<ScriptTaskDetail | null>(null);
  const [activeProjectTitle, setActiveProjectTitle] = useState<string | null>(null);

  // Scene-first manuscript editing
  const [scriptText, setScriptText] = useState<string>('');
  const [sourceStep, setSourceStep] = useState<number | null>(5);
  const [activeSceneIndex, setActiveSceneIndex] = useState<number>(0);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved'>('idle');

  // Visual bible, shots, quality review & media generations
  const [assetBible, setAssetBible] = useState<AssetBibleState>(EMPTY_BIBLE);
  const [shots, setShots] = useState<ShotCardData[]>([]);
  const [mediaGenerations, setMediaGenerations] = useState<MediaGenerationRecord[]>([]);
  const [freshMediaIds, setFreshMediaIds] = useState<Set<string>>(() => new Set());
  const [generatingImageUnits, setGeneratingImageUnits] = useState<Set<number>>(() => new Set());
  const [generatingVideoUnits, setGeneratingVideoUnits] = useState<Set<number>>(() => new Set());
  const [reviewResult, setReviewResult] = useState<MediaReviewResult | null>(null);
  const [isExtractingAssets, setIsExtractingAssets] = useState(false);
  const [isGeneratingShots, setIsGeneratingShots] = useState(false);

  // Pi SDK & media config state
  const [sidecarStatus, setSidecarStatus] = useState<PiSidecarStatus | null>(null);
  const [authStatus, setAuthStatus] = useState<PiAuthStatus | null>(null);
  const [providers, setProviders] = useState<PiProviderInfo[]>([]);
  const [models, setModels] = useState<PiModelInfo[]>([]);
  const [activeProvider, setActiveProvider] = useState<string | null>(null);
  const [activeModel, setActiveModel] = useState<string | null>(null);
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel>('medium');
  const [temperature, setTemperature] = useState<number>(0.7);
  const [usageSummary, setUsageSummary] = useState<PiUsageSummary | null>(null);
  const [mediaConfig, setMediaConfig] = useState<MediaConfig | null>(null);
  const [handoffNotice, setHandoffNotice] = useState<string | null>(null);

  // Streaming state (global + inline composer)
  const [isGlobalStreaming, setIsGlobalStreaming] = useState(false);
  const [composerStreaming, setComposerStreaming] = useState(false);
  const [composerThinking, setComposerThinking] = useState('');
  const [composerPreviewText, setComposerPreviewText] = useState('');
  const [composerLabel, setComposerLabel] = useState('');

  // Drawers, modals, lightbox & toast
  const [archiveDrawerOpen, setArchiveDrawerOpen] = useState(false);
  const [visualBibleOpen, setVisualBibleOpen] = useState(false);
  const [visualBibleCategory, setVisualBibleCategory] = useState<AssetCategory>('characters');
  const [visualBibleHighlightId, setVisualBibleHighlightId] = useState<string | undefined>(undefined);
  const [piModalOpen, setPiModalOpen] = useState(false);
  const [piModalSection, setPiModalSection] = useState<PiModalSection>('model');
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
  const saveTimerRef = useRef<number | null>(null);
  const saveSavedTimerRef = useRef<number | null>(null);
  const composerHandleRef = useRef<StreamPiHandle | null>(null);
  const activeAgentRunIdRef = useRef<string | null>(null);
  const agentMetaRef = useRef<{ title: string; concept: string; duration: string }>({
    title: '',
    concept: '',
    duration: '8分钟',
  });
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Derived parsed scenes
  const scenes = useMemo(() => parseScreenplayScenes(scriptText), [scriptText]);

  const anyConnected = useMemo(
    () =>
      providers.some((p) => p.connected) ||
      Boolean(authStatus?.providers?.some((p) => p.connected)),
    [authStatus, providers]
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
      toastTimerRef.current = window.setTimeout(() => setToast(null), 3200);
    },
    []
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
    const [statusRes, authRes, provRes] = await Promise.all([
      piStatus().catch(() => null),
      piGetAuthStatus().catch(() => null),
      piListProviders().catch(() => []),
    ]);

    setSidecarStatus(statusRes);
    const mergedProviders = provRes.length > 0 ? provRes : authRes?.providers ?? [];
    setProviders(mergedProviders);
    setAuthStatus(authRes);

    const connected = mergedProviders.filter((p) => p.connected);
    const resolvedProvider = authRes?.activeProvider || connected[0]?.id || null;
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
      const flattened = lists.flat();
      setModels(flattened);
      const candidateModel =
        authRes?.activeModel ||
        flattened.find((m) => m.provider === resolvedProvider)?.id ||
        flattened[0]?.id ||
        null;
      setActiveModel(candidateModel);
    } else {
      setModels([]);
      setActiveModel(authRes?.activeModel || null);
    }

    await Promise.all([refreshUsage(), refreshMediaConfig()]);
  }, [refreshMediaConfig, refreshUsage]);

  const loadTaskRelatedData = useCallback(async (taskId: string | null) => {
    if (!taskId || !isTauri()) {
      setActiveTask(null);
      setAssetBible(EMPTY_BIBLE);
      setShots([]);
      setMediaGenerations([]);
      return;
    }

    const [taskRes, assetRes, unitRes, mediaRes] = await Promise.all([
      loadScriptTask(taskId).catch(() => null),
      getAssetsByTask(taskId).catch(() => []),
      seedanceListUnits(taskId).catch(() => []),
      listMediaGenerations(undefined, taskId).catch(() => []),
    ]);

    setActiveTask(taskRes);
    setAssetBible(parseAssetRecordsToBible(assetRes));

    const dbShots = mapSeedanceDbUnits(unitRes);
    if (dbShots.length > 0) {
      setShots(dbShots);
    } else {
      setShots(loadShotsFromLocal(taskId));
    }
    setMediaGenerations(mediaRes);
    return taskRes;
  }, []);

  const openProject = useCallback(
    async (projectId: string, options?: { switchToTable?: boolean; fallbackTaskId?: string | null }) => {
      if (!isTauri()) {
        setActiveProjectId(projectId);
        if (options?.switchToTable !== false) setWorkspaceMode('table');
        return;
      }

      try {
        const proj = await screenplayGetProject(projectId);
        if (!proj) {
          showToast('未找到该项目数据', 'warn');
          return;
        }
        setActiveProjectId(proj.projectId);
        setActiveProject(proj);
        setActiveProjectTitle(proj.init?.name || proj.init?.concept?.slice(0, 18) || '未命名剧本');
        setReviewResult(null);
        setActiveSceneIndex(0);
        setSaveStatus('idle');

        const linkedId = proj.linkedScriptTaskId || options?.fallbackTaskId || null;
        setActiveTaskId(linkedId);

        const taskRes = await loadTaskRelatedData(linkedId);
        const extracted = extractBestScriptText(proj, taskRes ?? null);
        setScriptText(extracted.text);
        setSourceStep(extracted.sourceStep ?? 5);

        if (options?.switchToTable !== false) {
          setWorkspaceMode('table');
        }
      } catch (err) {
        showToast(
          `加载项目失败：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
      }
    },
    [loadTaskRelatedData, showToast]
  );

  const refreshActiveProject = useCallback(async () => {
    if (!activeProjectId || !isTauri()) return;
    try {
      const proj = await screenplayGetProject(activeProjectId);
      if (!proj) return;
      setActiveProject(proj);
      setActiveProjectTitle(proj.init?.name || proj.init?.concept?.slice(0, 18) || '未命名剧本');
      const extracted = extractBestScriptText(proj, activeTask);
      setScriptText(extracted.text);
      setSourceStep(extracted.sourceStep ?? 5);
      await refreshRecentProjects();
    } catch {
      // Ignore refresh errors
    }
  }, [activeProjectId, activeTask, refreshRecentProjects]);

  // Initial mount bootstrap
  useEffect(() => {
    if (!isTauri()) return;
    void (async () => {
      const [, spList, tasks, ver] = await Promise.all([
        refreshPiState(),
        screenplayListRecentProjects(20).catch(() => []),
        getRecentScriptTasks().catch(() => []),
        getVersion().catch(() => '3.2.0'),
      ]);

      setAppVersion(ver || '3.2.0');
      setRecentProjects(spList);

      if (spList.length > 0) {
        const firstProj = spList[0];
        await openProject(firstProj.projectId, { switchToTable: true });
      } else {
        setWorkspaceMode('slate');
        if (tasks.length > 0) {
          setActiveTaskId(tasks[0].taskId);
        }
      }
    })();
  }, [openProject, refreshPiState]);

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
        } else if (archiveDrawerOpen) {
          setArchiveDrawerOpen(false);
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
        setArchiveDrawerOpen((prev) => !prev);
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
  }, [activeProjectId, archiveDrawerOpen, commandPaletteOpen, lightboxMedia, piModalOpen, visualBibleOpen]);

  // Persist script text changes with debounce
  const schedulePersistScript = useCallback(
    (nextText: string) => {
      if (!isTauri() || !activeProjectId) return;
      setSaveStatus('saving');
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
      if (saveSavedTimerRef.current) window.clearTimeout(saveSavedTimerRef.current);

      saveTimerRef.current = window.setTimeout(() => {
        void (async () => {
          try {
            const stepNum = sourceStep ?? 5;
            await screenplayUpdateStepStructured({
              projectId: activeProjectId,
              stepNumber: stepNum,
              structured: { content: nextText },
            });
            if (activeTaskId) {
              await updateScriptBody(activeTaskId, nextText).catch(() => {});
            }
            setSaveStatus('saved');
            saveSavedTimerRef.current = window.setTimeout(() => setSaveStatus('idle'), 1800);
          } catch {
            setSaveStatus('idle');
          }
        })();
      }, 650);
    },
    [activeProjectId, activeTaskId, sourceStep]
  );

  const handleChangeSceneContent = useCallback(
    (sceneIndex: number, nextHeading: string, nextBody: string) => {
      const nextText = replaceSceneContent(scenes, sceneIndex, nextHeading, nextBody);
      setScriptText(nextText);
      schedulePersistScript(nextText);
    },
    [scenes, schedulePersistScript]
  );

  const handleAddScene = useCallback(() => {
    const template = createNextSceneTemplate(scenes.length);
    const nextScenes = [...scenes, template];
    const nextText = rebuildScriptFromScenes(nextScenes);
    setScriptText(nextText);
    setActiveSceneIndex(nextScenes.length - 1);
    schedulePersistScript(nextText);
  }, [scenes, schedulePersistScript]);

  // Silently ensure a linked ScriptTask ID exists for downstream asset/storyboard/media commands
  const resolveTaskId = useCallback(async (): Promise<string | null> => {
    if (activeTaskId) return activeTaskId;
    if (!activeProjectId || !isTauri()) return null;
    const id = await ensureLinkedTaskId(activeProjectId, activeTaskId);
    if (id) {
      setActiveTaskId(id);
      if (scriptText.trim()) {
        await updateScriptBody(id, scriptText).catch(() => {});
      }
      setActiveProject((prev) => (prev ? { ...prev, linkedScriptTaskId: id } : prev));
    }
    return id;
  }, [activeProjectId, activeTaskId, scriptText]);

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
    async (input: { title: string; duration: string; genres: string[]; concept: string }) => {
      if (!isTauri()) {
        setActiveProjectId(`preview-${Date.now()}`);
        setActiveProjectTitle(input.title);
        setScriptText(`第一场 · ${input.title} · 夜 · 内\n\n${input.concept}`);
        setWorkspaceMode('table');
        return;
      }
      try {
        const created = await screenplayCreateProject({
          name: input.title,
          concept: input.concept,
          duration: input.duration,
          genres: input.genres,
          chinese: true,
        });
        const initialDraft = `第一场 · 开场 · 夜 · 内\n\n${input.concept}`;
        await screenplayUpdateStepStructured({
          projectId: created.projectId,
          stepNumber: 5,
          structured: { content: initialDraft },
        }).catch(() => {});
        await refreshRecentProjects();
        await openProject(created.projectId, { switchToTable: true });
        showToast(`已立项《${input.title}》`, 'ok');
      } catch (err) {
        showToast(
          `立项失败：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
      }
    },
    [openProject, refreshRecentProjects, showToast]
  );

  const handleDeleteProject = useCallback(
    async (projectId: string, title: string) => {
      if (!isTauri()) return;
      try {
        await screenplayDeleteProject(projectId);
        const list = await refreshRecentProjects();
        if (activeProjectId === projectId) {
          if (list.length > 0) {
            await openProject(list[0].projectId, { switchToTable: workspaceMode !== 'slate' });
          } else {
            setActiveProjectId(null);
            setActiveProject(null);
            setActiveTaskId(null);
            setActiveProjectTitle(null);
            setScriptText('');
            setShots([]);
            setAssetBible(EMPTY_BIBLE);
            setMediaGenerations([]);
            setWorkspaceMode('slate');
          }
        }
        showToast(`已删除《${title}》`, 'info');
      } catch (err) {
        showToast(
          `删除失败：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
      }
    },
    [activeProjectId, openProject, refreshRecentProjects, showToast, workspaceMode]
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
                title: agentMetaRef.current.title || activeProjectTitle || '制片 Agent 项目',
                concept: agentMetaRef.current.concept,
                duration: agentMetaRef.current.duration,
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
              setAgentStatusMessage('已完成并载入导演联排桌');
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
  }, [activeProjectTitle, openProject, refreshRecentProjects, refreshUsage, showToast]);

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
      setComposerStreaming(true);
      setIsGlobalStreaming(true);
      setComposerThinking('');
      setComposerPreviewText('');
      setComposerLabel(`Pi 导演正在处理${scene.label}`);

      const handle = streamPiGeneration({
        sessionKey: `director:${activeProjectId || 'draft'}:scene:${scene.index}`,
        provider: activeProvider,
        modelId: activeModel,
        thinkingLevel,
        temperature,
        systemPrompt:
          '你是资深电影编剧与导演。请严格按用户指令修改或续写当前场次正文，直接输出修改后的完整场次正文（不要包含场次标题行，不要解释修改过程，不要 markdown 代码块）。',
        messages: [
          {
            role: 'user',
            content: [
              `【当前场次】${scene.heading}`,
              `【现有正文】\n${scene.body || '（空白场次）'}`,
              `【导演指令】${instruction}`,
              '请直接输出新的场次正文：',
            ].join('\n\n'),
            timestamp: Date.now(),
          },
        ],
        onThinkingDelta: (_d, acc) => setComposerThinking(acc),
        onTextDelta: (_d, acc) => setComposerPreviewText(acc),
      });
      composerHandleRef.current = handle;

      try {
        const res = await handle.promise;
        if (res.status === 'done' && res.text.trim()) {
          handleChangeSceneContent(scene.index, scene.heading, res.text.trim());
          showToast(`已将 Pi 修改写入${scene.label}`, 'ok');
        } else if (res.status === 'aborted') {
          showToast('已中止导演指令', 'info');
        }
        await refreshUsage();
      } catch (err) {
        showToast(
          `Pi 导演执行失败：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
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
      activeProvider,
      anyConnected,
      handleChangeSceneContent,
      refreshUsage,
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
        showToast('视觉圣经已保存', 'ok');
      } catch (err) {
        showToast(
          `保存视觉圣经失败：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
      }
    },
    [resolveTaskId, showToast]
  );

  // Extract assets from script
  const handleExtractAssets = useCallback(async () => {
    if (!scriptText.trim()) {
      showToast('请先写下剧本内容再提取视觉资产', 'warn');
      return;
    }
    if (!activeProvider || !activeModel || !anyConnected) {
      setPiModalSection('auth');
      setPiModalOpen(true);
      return;
    }
    setIsExtractingAssets(true);
    setIsGlobalStreaming(true);

    const tid = await resolveTaskId();
    const handle = streamPiGeneration({
      sessionKey: `assets:${tid || activeProjectId || 'draft'}`,
      provider: activeProvider,
      modelId: activeModel,
      thinkingLevel,
      temperature,
      systemPrompt:
        '你是影视美术指导与制片统筹。请从剧本中精准提取角色、场景与关键道具，严格输出 JSON 对象，不要包含额外解释文字。',
      messages: [
        {
          role: 'user',
          content: [
            '请提取以下剧本的视觉资产，返回严格 JSON：',
            '{"characters":[{"name":"","role":"","description":"","visualPrompt":""}],"scenes":[{"name":"","category":"","description":"","visualPrompt":""}],"props":[{"name":"","category":"","description":"","visualPrompt":""}]}',
            `【剧本正文】\n${scriptText.slice(0, 14000)}`,
          ].join('\n\n'),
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
        showToast('未能解析模型返回的资产 JSON，请重试', 'error');
        return;
      }
      const nextBible: AssetBibleState = {
        characters: normalizeAssetArray(parsed.characters),
        scenes: normalizeAssetArray(parsed.scenes),
        props: normalizeAssetArray(parsed.props),
      };
      setAssetBible(nextBible);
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
      showToast(
        `资产提取失败：${err instanceof Error ? err.message : String(err)}`,
        'error'
      );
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

      setIsGeneratingShots(true);
      setIsGlobalStreaming(true);
      const tid = await resolveTaskId();

      const handle = streamPiGeneration({
        sessionKey: `shots:${tid || activeProjectId || 'draft'}:${targetScene ? targetScene.index : 'all'}`,
        provider: activeProvider,
        modelId: activeModel,
        thinkingLevel,
        temperature,
        systemPrompt:
          '你是电影分镜导演与 Seedance 视频提示词设计师。请将剧本拆分为可直接生成的连续镜头单元，严格输出 JSON，不附带额外文字。',
        messages: [
          {
            role: 'user',
            content: [
              targetScene
                ? `请为「${targetScene.label}」拆解 2–4 个 Seedance 分镜单元：`
                : '请为以下完整剧本拆解 4–8 个 Seedance 分镜单元：',
              '返回严格 JSON：{"units":[{"title":"","durationSec":10,"subShotCount":3,"sceneType":"叙事/特写/情绪","summary":"镜头内容摘要","copyArea":"完整可投喂视频/生图模型的电影感提示词（含景别、运镜、主体动作、光线色温、声音）","noteArea":"剪辑与光影衔接备注"}]}',
              sourceText.slice(0, 12000),
            ].join('\n\n'),
            timestamp: Date.now(),
          },
        ],
      });

      try {
        const res = await handle.promise;
        await refreshUsage();
        if (res.status === 'aborted') return;
        const parsed = extractJsonFromAiText(res.text);
        const rawUnits = Array.isArray(parsed?.units) ? parsed.units : [];
        if (rawUnits.length === 0) {
          showToast('未能解析分镜 JSON，请重试', 'error');
          return;
        }

        const baseOffset = targetScene ? shots.length : 0;
        const generated: ShotCardData[] = rawUnits.map((raw, idx) => {
          const obj = (raw ?? {}) as Record<string, unknown>;
          return {
            unitIndex: baseOffset + idx,
            title: String(obj.title || `镜头 ${baseOffset + idx + 1}`),
            durationSec: Number(obj.durationSec) || 10,
            subShotCount: Number(obj.subShotCount) || 3,
            sceneType: String(obj.sceneType || '叙事'),
            summary: String(obj.summary || ''),
            copyArea: String(obj.copyArea || obj.prompt || ''),
            noteArea: String(obj.noteArea || ''),
            status: 'done',
            sceneIndexHint: targetScene ? targetScene.index : null,
          };
        });

        const nextShots = targetScene
          ? [
              ...shots.filter((s) => s.sceneIndexHint !== targetScene.index),
              ...generated,
            ].map((s, idx) => ({ ...s, unitIndex: idx }))
          : generated;

        setShots(nextShots);
        if (tid) saveShotsToLocal(tid, nextShots);
        showToast(
          targetScene
            ? `已为${targetScene.label}生成 ${generated.length} 个分镜`
            : `已完成全片拆镜，共 ${generated.length} 个分镜`,
          'ok'
        );
      } catch (err) {
        showToast(
          `拆镜失败：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
      } finally {
        setIsGeneratingShots(false);
        setIsGlobalStreaming(false);
      }
    },
    [
      activeModel,
      activeProjectId,
      activeProvider,
      anyConnected,
      refreshUsage,
      resolveTaskId,
      scriptText,
      shots,
      showToast,
      temperature,
      thinkingLevel,
    ]
  );

  const handleUpdateShotCopy = useCallback(
    (unitIndex: number, nextCopy: string) => {
      setShots((prev) => {
        const next = prev.map((s) =>
          s.unitIndex === unitIndex ? { ...s, copyArea: nextCopy } : s
        );
        if (activeTaskId) saveShotsToLocal(activeTaskId, next);
        return next;
      });
    },
    [activeTaskId]
  );

  const handleRewriteShot = useCallback(
    async (shot: ShotCardData) => {
      if (!activeProvider || !activeModel || !anyConnected) {
        setPiModalSection('auth');
        setPiModalOpen(true);
        return;
      }

      setShots((prev) =>
        prev.map((s) =>
          s.unitIndex === shot.unitIndex ? { ...s, status: 'running' } : s
        )
      );
      setIsGlobalStreaming(true);

      const handle = streamPiGeneration({
        sessionKey: `rewrite-shot:${activeTaskId || 'draft'}:${shot.unitIndex}`,
        provider: activeProvider,
        modelId: activeModel,
        thinkingLevel,
        temperature,
        systemPrompt:
          '你是电影分镜提示词专家。请优化并重写单镜头 Seedance 提示词，增强光影、材质、景别与运镜电影感。直接输出 JSON：{"copyArea":"...","noteArea":"..."}',
        messages: [
          {
            role: 'user',
            content: [
              `镜头标题：${shot.title}`,
              `时长：${shot.durationSec}s · 子镜：${shot.subShotCount} · 类型：${shot.sceneType}`,
              `当前摘要：${shot.summary}`,
              `原提示词：${shot.copyArea}`,
            ].join('\n'),
            timestamp: Date.now(),
          },
        ],
      });

      try {
        const res = await handle.promise;
        await refreshUsage();
        const parsed = extractJsonFromAiText(res.text);
        const nextCopy =
          typeof parsed?.copyArea === 'string' && parsed.copyArea.trim()
            ? parsed.copyArea.trim()
            : res.text.trim();
        const nextNote =
          typeof parsed?.noteArea === 'string' ? parsed.noteArea : shot.noteArea;

        setShots((prev) => {
          const next = prev.map((s) =>
            s.unitIndex === shot.unitIndex
              ? { ...s, copyArea: nextCopy, noteArea: nextNote, status: 'done' as const }
              : s
          );
          if (activeTaskId) saveShotsToLocal(activeTaskId, next);
          return next;
        });
        showToast(`已重写镜头 ${String(shot.unitIndex + 1).padStart(2, '0')}`, 'ok');
      } catch (err) {
        setShots((prev) =>
          prev.map((s) =>
            s.unitIndex === shot.unitIndex ? { ...s, status: 'failed' } : s
          )
        );
        showToast(
          `重写失败：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
      } finally {
        setIsGlobalStreaming(false);
      }
    },
    [activeModel, activeProvider, activeTaskId, anyConnected, refreshUsage, showToast, temperature, thinkingLevel]
  );

  // Quality check (backend or local fallback)
  const handleRunQualityCheck = useCallback(async () => {
    if (shots.length === 0) return;
    if (activeTaskId && isTauri()) {
      try {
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
  }, [activeTaskId, shots, showToast]);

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

      setGeneratingImageUnits((prev) => new Set(prev).add(shot.unitIndex));
      try {
        const tid = await resolveTaskId();
        const rec = await piGenerateImage({
          prompt,
          aspectRatio: '16:9',
          taskId: tid ?? undefined,
          unitIndex: shot.unitIndex,
        });
        setMediaGenerations((prev) => [rec, ...prev.filter((m) => m.id !== rec.id)]);
        setFreshMediaIds((prev) => new Set(prev).add(rec.id));
        showToast(`镜 ${String(shot.unitIndex + 1).padStart(2, '0')} 首帧图已显影`, 'ok');
      } catch (err) {
        showToast(
          `首帧生图失败：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
      } finally {
        setGeneratingImageUnits((prev) => {
          const next = new Set(prev);
          next.delete(shot.unitIndex);
          return next;
        });
      }
    },
    [hasImageConfig, resolveTaskId, showToast]
  );

  // Real video generation + polling piVideoStatus
  const handleGenerateShotVideo = useCallback(
    async (shot: ShotCardData) => {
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

      setGeneratingVideoUnits((prev) => new Set(prev).add(shot.unitIndex));
      try {
        const tid = await resolveTaskId();
        let job = await piGenerateVideo({
          prompt,
          durationSec: Math.min(Math.max(shot.durationSec || 5, 4), 10),
          aspectRatio: '16:9',
          taskId: tid ?? undefined,
          unitIndex: shot.unitIndex,
        });

        const maxAttempts = 60;
        for (let i = 0; i < maxAttempts; i += 1) {
          if (job.status === 'completed' || job.status === 'failed') break;
          await sleep(2500);
          job = await piVideoStatus(job.jobId);
        }

        if (job.status === 'completed') {
          const rec: MediaGenerationRecord = {
            id: job.id || job.jobId,
            kind: 'video',
            taskId: tid,
            unitIndex: shot.unitIndex,
            prompt,
            model: job.model,
            provider: job.provider,
            status: 'completed',
            jobId: job.jobId,
            videoUrl: job.videoUrl,
            dataUrl: job.dataUrl,
            filePath: job.filePath,
            createdAt: job.createdAt || new Date().toISOString(),
          };
          setMediaGenerations((prev) => [rec, ...prev.filter((m) => m.id !== rec.id)]);
          setFreshMediaIds((prev) => new Set(prev).add(rec.id));
          showToast(`镜 ${String(shot.unitIndex + 1).padStart(2, '0')} 动态视频已就绪`, 'ok');
        } else {
          showToast(
            `视频生成失败：${job.error || job.errorMessage || '任务超时或未完成'}`,
            'error'
          );
        }
      } catch (err) {
        showToast(
          `视频生成失败：${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
      } finally {
        setGeneratingVideoUnits((prev) => {
          const next = new Set(prev);
          next.delete(shot.unitIndex);
          return next;
        });
      }
    },
    [hasVideoConfig, resolveTaskId, showToast]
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
      try {
        const tid = await resolveTaskId();
        const rec = await piGenerateImage({
          prompt,
          aspectRatio: isScene ? '16:9' : '3:4',
          taskId: tid ?? undefined,
        });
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
      const archive = await exportProjectArchive(
        activeProjectId ?? undefined,
        activeTaskId ?? undefined
      );
      const res = await exportTextWithDialog({
        defaultName: `${activeProjectTitle || 'project'}.cineforge.json`,
        filterName: 'CineForge Archive',
        extensions: ['json'],
        content: JSON.stringify(archive, null, 2),
      });
      if (!res.cancelled) showToast('已导出工程归档', 'ok');
    } catch (err) {
      showToast(
        `导出归档失败：${err instanceof Error ? err.message : String(err)}`,
        'error'
      );
    }
  }, [activeProjectId, activeProjectTitle, activeTaskId, showToast]);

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
          onSelectProject={(pid) => void openProject(pid, { switchToTable: true })}
          onNewSlate={() => setWorkspaceMode('slate')}
          onImportArchive={() => void handleImportArchive()}
          onOpenArchiveDrawer={() => setArchiveDrawerOpen(true)}
          onOpenCommandPalette={() => setCommandPaletteOpen(true)}
          onTriggerAgentRun={handleTriggerAgentFromBar}
          agentRunning={agentRunning}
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
                providerConnected={anyConnected}
                onStartAgent={handleStartAgentRun}
                onStartManual={handleStartManualProject}
                onOpenProject={(pid) => void openProject(pid, { switchToTable: true })}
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
                projectTitle={activeProjectTitle || '全片胶片墙'}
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
                onExtractAssets={() => void handleExtractAssets()}
                isExtractingAssets={isExtractingAssets}
                onGenerateShotsForScene={(scene) => void handleGenerateShots(scene)}
                onGenerateAllShots={() => void handleGenerateShots(null)}
                isGeneratingShots={isGeneratingShots}
                onRunQualityCheck={() => void handleRunQualityCheck()}
                onOpenVisualBible={handleOpenVisualBible}
                onGenerateShotImage={(shot) => void handleGenerateShotImage(shot)}
                onGenerateShotVideo={(shot) => void handleGenerateShotVideo(shot)}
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
                composerStreaming={composerStreaming}
                composerThinking={composerThinking}
                composerPreviewText={composerPreviewText}
                composerLabel={composerLabel}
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
          onSelectProject={(pid) => void openProject(pid, { switchToTable: true })}
          onNewSlate={() => setWorkspaceMode('slate')}
          onChangeMode={setWorkspaceMode}
          onOpenArchiveDrawer={() => setArchiveDrawerOpen(true)}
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
                {lightboxMedia.kind === 'video' && lightboxMedia.videoUrl ? (
                  <video
                    src={lightboxMedia.videoUrl}
                    controls
                    autoPlay
                    className="max-h-[78vh] max-w-[88vw] object-contain"
                  />
                ) : (
                  <img
                    src={lightboxMedia.dataUrl || lightboxMedia.videoUrl || ''}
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
              className={`no-print fixed bottom-5 right-5 z-50 flex items-center gap-2 rounded-[6px] border px-3.5 py-2 text-[12px] shadow-[0_8px_24px_rgba(0,0,0,0.12)] print:hidden ${
                toast.tone === 'ok'
                  ? 'border-[var(--color-ok)]/30 bg-[var(--color-ok-soft)] text-[var(--color-ok)]'
                  : toast.tone === 'warn'
                    ? 'border-[var(--color-warn)]/30 bg-[var(--color-warn-soft)] text-[var(--color-warn)]'
                    : toast.tone === 'error'
                      ? 'border-[var(--color-danger)]/30 bg-[var(--color-danger-soft)] text-[var(--color-danger)]'
                      : 'border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-ink)]'
              }`}
            >
              <span>{toast.message}</span>
            </motion.div>
          )}
        </AnimatePresence>

        <span className="sr-only">CineForge v{appVersion}</span>
      </div>
    </MotionConfig>
  );
}

export default App;
