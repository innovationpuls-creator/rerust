import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ClipboardCheck,
  Download,
  FileArchive,
  FileCode2,
  FileText,
  History,
  Pencil,
  Plus,
  Printer,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  EditorialButton,
  EmptySheetState,
  SectionLabel,
  StatusPill,
} from '../components/EditorialPrimitives';
import {
  buildFountainScript,
  buildPrintableScreenplayHtml,
  exportTextWithDialog,
  triggerScreenplayPrint,
} from '../lib/export';
import { formatTokens, streamPiGeneration, type StreamPiHandle } from '../lib/pi';
import {
  exportProjectArchive,
  importProjectArchive,
  isTauri,
  piGetContext,
  piSaveContext,
  screenplayApproveStep,
  screenplayCreateProject,
  screenplayDeleteProject,
  screenplayFinalizeToScriptTask,
  screenplayGetCachedSelfcheck,
  screenplayGetProject,
  screenplayListRecentProjects,
  screenplayListVersions,
  screenplayRenameProject,
  screenplayRestoreVersion,
  screenplayUpdateStepStructured,
  selectTextFile,
  updateScriptBody,
} from '../lib/tauri';
import type {
  PiContext,
  PiMessage,
  ScreenplayProject,
  ScreenplayProjectSummary,
  ScreenplayVersion,
  ThinkingLevel,
  WorkflowTab,
} from '../types/cineforge';

export interface ScreenplayWorkshopProps {
  activeProjectId: string | null;
  activeTaskId: string | null;
  onSelectProject: (projectId: string | null, title?: string | null) => void;
  onTaskFinalized: (taskId: string, projectId?: string, title?: string) => void;
  onNavigateTab: (tab: WorkflowTab) => void;
  recentProjects: ScreenplayProjectSummary[];
  onRefreshProjects: () => Promise<void>;
  activeProvider: string | null;
  activeModel: string | null;
  thinkingLevel: ThinkingLevel;
  temperature: number;
  providerConnected: boolean;
  onStreamStateChange: (state: {
    isStreaming: boolean;
    thinking: string;
    durationSec?: number | null;
    lastTokens?: number;
    lastCostUsd?: number;
  }) => void;
  onRefreshUsage: () => Promise<void>;
  onToast: (message: string, tone?: 'ok' | 'warn' | 'error' | 'info') => void;
}

interface StepDef {
  number: number;
  code: string;
  label: string;
  subtitle: string;
  promptHint: string;
}

const SCREENPLAY_STEPS: StepDef[] = [
  {
    number: 1,
    code: '01',
    label: '故事核与主题',
    subtitle: '提炼核心命题、戏剧钩子与情感落点',
    promptHint:
      '请以编辑室审稿级中文，输出本项目的故事核（Logline）、一句话主题、核心冲突、情绪基调与受众共鸣点。使用清晰的 Markdown 小标题排版。',
  },
  {
    number: 2,
    code: '02',
    label: '三幕结构与节拍',
    subtitle: '搭建起承转合、激励事件与高潮反转',
    promptHint:
      '请基于故事核搭建完整三幕结构与关键节拍表（开场意象、激励事件、第一幕转折、中点反转、至暗时刻、高潮抉择、余韵结局），标注每段预计时长。',
  },
  {
    number: 3,
    code: '03',
    label: '角色小传与弧光',
    subtitle: '确立人物欲望、缺陷、秘密与关系张力',
    promptHint:
      '请塑造核心角色群，每人包含：姓名与年龄气质、外在目标、内在渴望、致命盲点、关键秘密、人物弧光起点与终点，以及角色间张力矩阵。',
  },
  {
    number: 4,
    code: '04',
    label: '场景大纲拆解',
    subtitle: '编排分场次序、时空环境与信息推进',
    promptHint:
      '请输出完整分场大纲。每场使用【场景一：地点】格式并标注（日/夜 · 内/外 · 约 X 秒），简述本场目标、阻力、情绪转折与画面锚点。',
  },
  {
    number: 5,
    code: '05',
    label: '剧本初稿正文',
    subtitle: '撰写具象画面动作与克制真实的对白',
    promptHint:
      '请撰写电影感剧本正文。每场以【场景一：地点】（日/夜 · 内/外 · 约 X 秒）开头，强调可见动作、空间声音与潜台词，避免空泛情绪形容词。',
  },
  {
    number: 6,
    code: '06',
    label: '分镜语言规划',
    subtitle: '推演景别节奏、运镜逻辑与剪辑呼吸',
    promptHint:
      '请围绕核心场景撰写导演分镜语言方案，涵盖景别递进、摄影机运动动机、光影色温对比、声音桥设计与剪辑节奏节点。',
  },
  {
    number: 7,
    code: '07',
    label: '视觉风格基调',
    subtitle: '确立影调色彩、美术质感与参考气质',
    promptHint:
      '请梳理本片视觉风格圣经（Visual Bible）：主色调与辅助色、自然/人工布光原则、服化道质感、镜头焦段偏好、画面颗粒与声音氛围。',
  },
  {
    number: 8,
    code: '08',
    label: '最终定稿包',
    subtitle: '整合全稿校对并输出可用于拍摄制作的定稿',
    promptHint:
      '请整理一份可直接进入资产提取与分镜制作的最终剧本定稿包，包含片名与规格、最终梗概、核心角色与场景清单、以及润色后的完整定稿剧本。',
  },
];

const STARTER_DRAMA = {
  name: '末班地铁的失物招领',
  duration: '8分钟',
  concept:
    '深夜十一点四十，即将退休的地铁失物招领处值班员陈叔，在最后一天收到一只没有贴签的旧铁皮饭盒，里面夹着一张二十年前尚未寄出的车票与半截口琴。一名急匆匆赶来寻找蓝色双肩包的年轻女插画师，却在无意间认出了饭盒底部的刻字。两个陌生人在末班车进站前的最后十二分钟里，围绕“是否要拆开那封压在饭盒夹层里的信”展开一段克制而温热的对话。',
};

function extractStepText(project: ScreenplayProject | null, stepNum: number): string {
  if (!project?.steps) return '';
  const stepRecord = project.steps[String(stepNum)];
  if (!stepRecord?.versions?.length) return '';
  const active =
    stepRecord.versions.find((v) => v.isActive) ??
    stepRecord.versions[stepRecord.versions.length - 1];
  if (!active) return '';
  if (typeof active.output === 'string' && active.output.trim()) {
    return active.output;
  }
  const s = active.structured;
  if (s && !Array.isArray(s) && typeof s === 'object') {
    if (typeof s.content === 'string') return s.content;
    if (typeof s.text === 'string') return s.text;
    if (typeof s.body === 'string') return s.body;
    if (typeof s.markdown === 'string') return s.markdown;
    const keys = Object.keys(s);
    if (keys.length > 0) {
      return keys
        .map((k) => {
          const val = s[k];
          if (typeof val === 'string') return val;
          return `### ${k}\n${JSON.stringify(val, null, 2)}`;
        })
        .join('\n\n');
    }
  }
  if (Array.isArray(s)) {
    return JSON.stringify(s, null, 2);
  }
  return '';
}

function collectPreviousStepsContext(project: ScreenplayProject, upToStep: number): string {
  const parts: string[] = [];
  for (let i = 1; i < upToStep; i++) {
    const text = extractStepText(project, i).trim();
    if (text) {
      const def = SCREENPLAY_STEPS[i - 1];
      parts.push(`## 第${i}步 · ${def?.label ?? ''}\n${text.slice(0, 2600)}`);
    }
  }
  return parts.join('\n\n');
}

function parseQuickScenes(text: string): string[] {
  const lines = text.split('\n');
  const found: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^【\s*(场景|场)\s*[一二三四五六七八九十百零\d]+/.test(trimmed)) {
      found.push(trimmed.slice(0, 32));
    } else if (/^(INT\.|EXT\.|内景|外景)\s*/i.test(trimmed) && trimmed.length < 48) {
      found.push(trimmed.slice(0, 32));
    }
  }
  return found.slice(0, 12);
}

function parseQuickCharacters(text: string): string[] {
  const names = new Set<string>();
  const matches = text.matchAll(
    /(?:^|\n)[-*•]?\s*\*{0,2}([\u4e00-\u9fa5]{2,4})\*{0,2}\s*[（(][^）)\n]{1,18}[）)]\s*[:：]/g
  );
  for (const m of matches) {
    if (m[1]) names.add(m[1]);
  }
  const simple = text.matchAll(/(?:^|\n)\s*([\u4e00-\u9fa5]{2,3})\s*[:：]\s*(?!【)/g);
  for (const m of simple) {
    const candidate = m[1];
    if (
      candidate &&
      ![
        '场景',
        '地点',
        '时间',
        '人物',
        '时长',
        '主题',
        '冲突',
        '备注',
        '标题',
        '梗概',
        '结构',
        '风格',
        '光线',
        '音效',
        '镜头',
        '画面',
      ].includes(candidate)
    ) {
      names.add(candidate);
    }
  }
  return Array.from(names).slice(0, 10);
}

export function ScreenplayWorkshop({
  activeProjectId,
  activeTaskId,
  onSelectProject,
  onTaskFinalized,
  onNavigateTab,
  recentProjects,
  onRefreshProjects,
  activeProvider,
  activeModel,
  thinkingLevel,
  temperature,
  providerConnected,
  onStreamStateChange,
  onRefreshUsage,
  onToast,
}: ScreenplayWorkshopProps) {
  const [project, setProject] = useState<ScreenplayProject | null>(null);
  const [activeStep, setActiveStep] = useState<number>(1);
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'dirty'>('saved');
  const [loadingProject, setLoadingProject] = useState(false);

  // Streaming & instructions
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamingText, setStreamingText] = useState('');
  const [streamKind, setStreamKind] = useState<'generate' | 'review' | null>(null);
  const [instruction, setInstruction] = useState('');
  const [reviewOutput, setReviewOutput] = useState<string>('');
  const streamHandleRef = useRef<StreamPiHandle | null>(null);
  const streamStartTimeRef = useRef<number>(0);

  // Create / rename / versions / export modals & menus
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newName, setNewName] = useState('');
  const [newConcept, setNewConcept] = useState('');
  const [newDuration, setNewDuration] = useState('8分钟');
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [showVersions, setShowVersions] = useState(false);
  const [versions, setVersions] = useState<ScreenplayVersion[]>([]);
  const [loadingVersions, setLoadingVersions] = useState(false);
  const [finalizing, setFinalizing] = useState(false);
  const [showProjectMenu, setShowProjectMenu] = useState(false);
  const [showExportMenu, setShowExportMenu] = useState(false);

  const autosaveTimerRef = useRef<number | null>(null);
  const sheetEndRef = useRef<HTMLDivElement | null>(null);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);

  const currentStepDef = SCREENPLAY_STEPS[activeStep - 1] ?? SCREENPLAY_STEPS[0];
  const currentContent = drafts[activeStep] ?? '';
  const wordCount = useMemo(
    () => currentContent.replace(/\s+/g, '').length,
    [currentContent]
  );

  const allTextForOutline = useMemo(() => {
    const joined = Object.values(drafts).join('\n');
    return joined || project?.init?.concept || '';
  }, [drafts, project]);

  const quickScenes = useMemo(
    () => parseQuickScenes(drafts[5] || drafts[4] || allTextForOutline),
    [drafts, allTextForOutline]
  );
  const quickCharacters = useMemo(
    () => parseQuickCharacters(drafts[3] || drafts[5] || allTextForOutline),
    [drafts, allTextForOutline]
  );

  // Listen to global Escape event to close modals/popovers cleanly
  useEffect(() => {
    const onEsc = () => {
      setShowCreateModal(false);
      setShowVersions(false);
      setShowProjectMenu(false);
      setShowExportMenu(false);
      setRenaming(false);
    };
    window.addEventListener('cineforge:escape', onEsc);
    return () => window.removeEventListener('cineforge:escape', onEsc);
  }, []);

  // Close export popover when clicking outside
  useEffect(() => {
    if (!showExportMenu) return;
    const onClick = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setShowExportMenu(false);
      }
    };
    document.addEventListener('mousedown', onClick);
    return () => document.removeEventListener('mousedown', onClick);
  }, [showExportMenu]);

  const loadProjectById = useCallback(
    async (projectId: string | null) => {
      if (!projectId) {
        setProject(null);
        setDrafts({});
        return;
      }
      setLoadingProject(true);
      try {
        const rec = await screenplayGetProject(projectId);
        if (rec) {
          setProject(rec);
          const nextDrafts: Record<number, string> = {};
          for (let i = 1; i <= 8; i++) {
            nextDrafts[i] = extractStepText(rec, i);
          }
          if (!nextDrafts[1] && rec.init?.importedScript && !nextDrafts[5]) {
            nextDrafts[5] = rec.init.importedScript;
          }
          setDrafts(nextDrafts);
          const targetStep = Math.min(8, Math.max(1, rec.currentStep || 1));
          setActiveStep(targetStep);
          setSaveState('saved');
          setReviewOutput('');
          try {
            const cached = await screenplayGetCachedSelfcheck({
              projectId: rec.projectId,
              stepNumber: targetStep,
            });
            if (cached && Array.isArray((cached as { items?: unknown[] }).items)) {
              const items = (cached as { items: unknown[] }).items;
              if (items.length > 0) {
                setReviewOutput(
                  items
                    .map((it) => (typeof it === 'string' ? it : JSON.stringify(it)))
                    .join('\n')
                );
              }
            }
          } catch {
            // Optional cache lookup
          }
        }
      } catch (err) {
        onToast(`加载项目失败：${err instanceof Error ? err.message : String(err)}`, 'error');
      } finally {
        setLoadingProject(false);
      }
    },
    [onToast]
  );

  useEffect(() => {
    void loadProjectById(activeProjectId);
  }, [activeProjectId, loadProjectById]);

  useEffect(() => {
    if (isStreaming) {
      sheetEndRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' });
    }
  }, [streamingText, isStreaming]);

  useEffect(() => {
    return () => {
      if (autosaveTimerRef.current) window.clearTimeout(autosaveTimerRef.current);
      if (streamHandleRef.current) {
        void streamHandleRef.current.abort();
      }
    };
  }, []);

  const persistStepContent = useCallback(
    async (
      pid: string,
      stepNum: number,
      text: string,
      opts?: { createVersion?: boolean; label?: string }
    ): Promise<boolean> => {
      setSaveState('saving');
      try {
        const res = await screenplayUpdateStepStructured({
          projectId: pid,
          stepNumber: stepNum,
          structured: {
            content: text,
            title: SCREENPLAY_STEPS[stepNum - 1]?.label ?? `步骤 ${stepNum}`,
            updatedAt: new Date().toISOString(),
          },
          createVersion: opts?.createVersion,
          label: opts?.label,
        });
        if (res && res.success === false) {
          setSaveState('dirty');
          onToast('保存失败，请重试', 'error');
          return false;
        }
        if (activeTaskId && (stepNum === 5 || stepNum === 8)) {
          await updateScriptBody(activeTaskId, text);
        }
        setSaveState('saved');
        return true;
      } catch {
        setSaveState('dirty');
        onToast('保存失败，请重试', 'error');
        return false;
      }
    },
    [activeTaskId, onToast]
  );

  const handleContentChange = (nextValue: string) => {
    setDrafts((prev) => ({ ...prev, [activeStep]: nextValue }));
    setSaveState('dirty');
    if (!project) return;
    if (autosaveTimerRef.current) window.clearTimeout(autosaveTimerRef.current);
    const pid = project.projectId;
    const stepNum = activeStep;
    autosaveTimerRef.current = window.setTimeout(() => {
      void persistStepContent(pid, stepNum, nextValue);
    }, 650);
  };

  const handleCreateProject = async (preset?: {
    name: string;
    concept: string;
    duration: string;
    importedScript?: string;
    importedFileName?: string;
  }) => {
    const name = (preset?.name ?? newName).trim();
    const concept = (preset?.concept ?? newConcept).trim();
    const duration = (preset?.duration ?? newDuration).trim() || '8分钟';
    if (!name && !concept && !preset?.importedScript) {
      onToast('请输入片名或故事构想', 'warn');
      return;
    }
    try {
      const created = await screenplayCreateProject({
        name: name || concept.slice(0, 14) || '未命名剧本',
        concept: concept || preset?.importedScript?.slice(0, 200) || '',
        duration,
        path: preset?.importedScript ? 'import' : 'original',
        importedScript: preset?.importedScript ?? null,
        importedFileName: preset?.importedFileName ?? null,
        chinese: true,
      });
      await onRefreshProjects();
      setShowCreateModal(false);
      setNewName('');
      setNewConcept('');
      onSelectProject(created.projectId, created.init?.name || name || '未命名剧本');
      await loadProjectById(created.projectId);
      if (preset?.importedScript) {
        setActiveStep(5);
        await persistStepContent(created.projectId, 5, preset.importedScript);
      }
      onToast(`已创建项目《${created.init?.name || name}》`, 'ok');
    } catch (err) {
      onToast(`创建项目失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleImportFile = async () => {
    try {
      const res = await selectTextFile();
      if (res.cancelled) {
        if (res.error) onToast(res.error, 'error');
        return;
      }
      const fileName = res.filePath?.split(/[\\/]/).pop() || '导入剧本.txt';
      const baseName = fileName.replace(/\.[^.]+$/, '');
      if (project) {
        const nextText = res.content;
        setDrafts((prev) => ({ ...prev, [activeStep]: nextText }));
        await persistStepContent(project.projectId, activeStep, nextText);
        onToast(`已导入《${fileName}》到当前步骤`, 'ok');
      } else {
        await handleCreateProject({
          name: baseName,
          concept: res.content.slice(0, 200),
          duration: '8分钟',
          importedScript: res.content,
          importedFileName: fileName,
        });
      }
    } catch (err) {
      onToast(`导入文件失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  // Export / Import helpers (v3.1.0)
  const buildExportInput = () => {
    const title = project?.init?.name || '未命名剧本';
    const body = currentContent.trim() || drafts[8]?.trim() || drafts[5]?.trim() || '';
    return {
      title,
      concept: project?.init?.concept || '',
      duration: project?.init?.duration || '',
      body,
    };
  };

  const safeFileBase = (project?.init?.name || 'cineforge-script').replace(
    /[\\/:*?"<>|]/g,
    '_'
  );

  const handleExportFountain = async () => {
    setShowExportMenu(false);
    try {
      const fountain = buildFountainScript(buildExportInput());
      const res = await exportTextWithDialog({
        defaultName: `${safeFileBase}.fountain`,
        filterName: 'Fountain 剧本',
        extensions: ['fountain'],
        content: fountain,
      });
      if (!res.cancelled) onToast('已导出 Fountain 剧本 (.fountain)', 'ok');
    } catch (err) {
      onToast(`导出失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handlePrintPdf = () => {
    setShowExportMenu(false);
    window.setTimeout(() => triggerScreenplayPrint(), 80);
  };

  const handleExportHtml = async () => {
    setShowExportMenu(false);
    try {
      const html = buildPrintableScreenplayHtml(buildExportInput());
      const res = await exportTextWithDialog({
        defaultName: `${safeFileBase}.html`,
        filterName: '可打印 HTML 剧本',
        extensions: ['html'],
        content: html,
      });
      if (!res.cancelled) onToast('已导出可打印 HTML', 'ok');
    } catch (err) {
      onToast(`导出失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleExportArchive = async () => {
    setShowExportMenu(false);
    try {
      const archive = await exportProjectArchive(
        project?.projectId ?? undefined,
        activeTaskId ?? undefined
      );
      const res = await exportTextWithDialog({
        defaultName: `${safeFileBase}.cineforge.json`,
        filterName: 'CineForge 项目归档',
        extensions: ['json'],
        content: JSON.stringify(archive, null, 2),
      });
      if (!res.cancelled) onToast('已导出项目归档 (.cineforge.json)', 'ok');
    } catch (err) {
      onToast(`导出归档失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleImportArchive = async () => {
    setShowExportMenu(false);
    try {
      const file = await selectTextFile();
      if (file.cancelled) {
        if (file.error) onToast(file.error, 'error');
        return;
      }
      const res = await importProjectArchive(file.content);
      await onRefreshProjects();
      if (res.taskId) {
        onTaskFinalized(res.taskId, res.projectId, res.projectName || undefined);
      }
      onSelectProject(res.projectId, res.projectName || '导入项目');
      await loadProjectById(res.projectId);
      onToast(`已导入项目归档《${res.projectName || '未命名'}》`, 'ok');
    } catch (err) {
      onToast(`导入归档失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleRenameProject = async () => {
    if (!project || !renameValue.trim()) return;
    try {
      await screenplayRenameProject({
        projectId: project.projectId,
        newName: renameValue.trim(),
      });
      setProject((prev) =>
        prev ? { ...prev, init: { ...prev.init, name: renameValue.trim() } } : prev
      );
      onSelectProject(project.projectId, renameValue.trim());
      await onRefreshProjects();
      setRenaming(false);
      onToast('项目名称已更新', 'ok');
    } catch (err) {
      onToast(`重命名失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleDeleteProject = async (pid: string) => {
    try {
      await screenplayDeleteProject(pid);
      await onRefreshProjects();
      if (project?.projectId === pid) {
        const nextList = await screenplayListRecentProjects(20);
        const fallback = nextList.find((item) => item.projectId !== pid);
        onSelectProject(fallback?.projectId ?? null, fallback?.name ?? null);
        if (!fallback) {
          setProject(null);
          setDrafts({});
        }
      }
      setShowProjectMenu(false);
      onToast('项目已删除', 'info');
    } catch (err) {
      onToast(`删除项目失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const runPiStream = async (
    kind: 'generate' | 'review',
    mode: 'fresh' | 'continue' | 'instruct'
  ) => {
    if (!project) return;
    if (!activeProvider || !activeModel || !providerConnected) {
      onToast('请先前往「模型与鉴权」连接 OAuth 订阅或配置 API Key', 'warn');
      onNavigateTab('models');
      return;
    }

    const sessionKey = `screenplay:${project.projectId}:step-${activeStep}`;
    const prevContextText = collectPreviousStepsContext(project, activeStep);
    const systemPrompt = [
      '你是创剧（CineForge）编辑室的资深电影编剧与剧本统筹。',
      '请以冷静、克制、富有电影画面感的现代中文书写，避免浮夸网络腔与陈词滥调。',
      kind === 'review'
        ? '你当前担任审校编辑，请指出逻辑漏洞、人物动机问题、对白潜台词与节奏失衡，并给出可直接落地的改写建议。'
        : `你当前正在协助撰写第 ${activeStep} 步「${currentStepDef.label}」。${currentStepDef.promptHint}`,
    ].join('\n');

    let userPrompt = '';
    if (kind === 'review') {
      userPrompt = [
        `片名：《${project.init?.name || '未命名'}》`,
        `时长规格：${project.init?.duration || '8分钟'}`,
        `当前步骤：${currentStepDef.code} · ${currentStepDef.label}`,
        '请审校以下稿件正文，按「整体评分（0-100）」「结构亮点」「核心问题」「可执行修改建议」四个小节输出：',
        currentContent || project.init?.concept || '',
      ].join('\n\n');
    } else if (mode === 'continue') {
      userPrompt = [
        `片名：《${project.init?.name || '未命名'}》`,
        '请紧接下面已写完的最后一句自然续写，保持语体与格式统一，不要重复前文：',
        currentContent.slice(-2400),
      ].join('\n\n');
    } else if (mode === 'instruct') {
      userPrompt = [
        `片名：《${project.init?.name || '未命名'}》`,
        instruction.trim(),
        currentContent
          ? `【当前稿件】\n${currentContent}`
          : `【故事构想】\n${project.init?.concept || ''}`,
      ].join('\n\n');
    } else {
      userPrompt = [
        `片名：《${project.init?.name || '未命名'}》`,
        `时长规格：${project.init?.duration || '8分钟'}`,
        project.init?.concept ? `故事构想：${project.init.concept}` : '',
        prevContextText ? `【前序步骤定稿参考】\n${prevContextText}` : '',
        `请直接输出第 ${activeStep} 步「${currentStepDef.label}」的完整稿件正文。`,
      ]
        .filter(Boolean)
        .join('\n\n');
    }

    let priorMessages: PiMessage[] = [];
    try {
      const stored = await piGetContext(sessionKey);
      if (stored?.context?.messages?.length) {
        priorMessages = stored.context.messages.slice(-8);
      }
    } catch {
      // Fresh context fallback
    }

    const requestMessages: PiMessage[] =
      kind === 'review' || mode === 'fresh'
        ? [{ role: 'user', content: userPrompt, timestamp: Date.now() }]
        : [...priorMessages, { role: 'user', content: userPrompt, timestamp: Date.now() }];

    const baseContent = mode === 'continue' ? currentContent : '';
    setIsStreaming(true);
    setStreamKind(kind);
    setStreamingText('');
    if (kind === 'review') setReviewOutput('');
    streamStartTimeRef.current = Date.now();
    onStreamStateChange({ isStreaming: true, thinking: '', durationSec: null });

    const handle = streamPiGeneration({
      sessionKey,
      provider: activeProvider,
      modelId: activeModel,
      systemPrompt,
      messages: requestMessages,
      thinkingLevel,
      temperature,
      onThinkingDelta: (_d, acc) => {
        onStreamStateChange({
          isStreaming: true,
          thinking: acc,
          durationSec: (Date.now() - streamStartTimeRef.current) / 1000,
        });
      },
      onTextDelta: (_d, acc) => {
        setStreamingText(acc);
      },
    });
    streamHandleRef.current = handle;

    try {
      const result = await handle.promise;
      const durationSec = (Date.now() - streamStartTimeRef.current) / 1000;
      const finalText = result.text || '';

      let savedOk = true;
      if (kind === 'review') {
        setReviewOutput(finalText);
      } else if (finalText.trim()) {
        const merged =
          mode === 'continue' && baseContent
            ? `${baseContent.replace(/\s+$/, '')}\n\n${finalText.replace(/^\s+/, '')}`
            : finalText;
        setDrafts((prev) => ({ ...prev, [activeStep]: merged }));
        savedOk = await persistStepContent(project.projectId, activeStep, merged, {
          createVersion: true,
          label: `${activeModel || 'AI'} · ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`,
        });
        if (mode === 'instruct') setInstruction('');
      }

      if (result.context) {
        try {
          const ctxToSave: PiContext = result.context;
          await piSaveContext(sessionKey, activeProvider, activeModel, ctxToSave);
        } catch {
          // Non-fatal context persistence error
        }
      }

      onStreamStateChange({
        isStreaming: false,
        thinking: result.thinking,
        durationSec,
        lastTokens: result.usage?.totalTokens,
        lastCostUsd: result.usage?.cost?.total,
      });
      await onRefreshUsage();

      if (result.status === 'aborted') {
        onToast('已中断当前生成', 'info');
      } else if (kind === 'review') {
        onToast('审校完成', 'ok');
      } else if (savedOk) {
        onToast('稿件已生成并保存至本地', 'ok');
      }
    } catch (err) {
      const durationSec = (Date.now() - streamStartTimeRef.current) / 1000;
      onStreamStateChange({
        isStreaming: false,
        thinking: '',
        durationSec,
      });
      onToast(`生成失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      streamHandleRef.current = null;
      setIsStreaming(false);
      setStreamKind(null);
      setStreamingText('');
    }
  };

  const handleAbort = async () => {
    if (streamHandleRef.current) {
      await streamHandleRef.current.abort();
    }
  };

  const handleApproveAndNext = async () => {
    if (!project) return;
    if (currentContent.trim()) {
      const ok = await persistStepContent(project.projectId, activeStep, currentContent);
      if (!ok) return;
    }
    const nextStep = Math.min(8, activeStep + 1);
    try {
      const updated = await screenplayApproveStep({
        projectId: project.projectId,
        stepNumber: activeStep,
        nextStep,
      });
      setProject(updated);
      if (activeStep < 8) {
        setActiveStep(nextStep);
        setReviewOutput('');
        onToast(
          `已确认第 ${currentStepDef.code} 步，进入第 ${String(nextStep).padStart(2, '0')} 步`,
          'ok'
        );
      } else {
        onToast('已确认全部 8 个步骤，可点击「定稿至任务」', 'ok');
      }
    } catch (err) {
      onToast(`确认步骤失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleFinalizeToTask = async () => {
    if (!project) return;
    setFinalizing(true);
    try {
      if (currentContent.trim()) {
        const ok = await persistStepContent(project.projectId, activeStep, currentContent);
        if (!ok) return;
      }
      const res = await screenplayFinalizeToScriptTask({ projectId: project.projectId });
      if (res?.taskId) {
        onTaskFinalized(res.taskId, project.projectId, project.init?.name || '未命名剧本');
        onToast('已定稿并生成制作任务，可继续前往「视觉资产」', 'ok');
      }
    } catch (err) {
      onToast(`定稿失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setFinalizing(false);
    }
  };

  const openVersionsDrawer = async () => {
    if (!project) return;
    setShowVersions(true);
    setLoadingVersions(true);
    try {
      const list = await screenplayListVersions({
        projectId: project.projectId,
        stepNumber: activeStep,
      });
      setVersions(list);
    } catch {
      setVersions([]);
    } finally {
      setLoadingVersions(false);
    }
  };

  const handleRestoreVersion = async (versionId: string) => {
    if (!project) return;
    try {
      await screenplayRestoreVersion({
        projectId: project.projectId,
        stepNumber: activeStep,
        versionId,
      });
      await loadProjectById(project.projectId);
      setShowVersions(false);
      onToast('已恢复所选历史版本', 'ok');
    } catch (err) {
      onToast(`恢复版本失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleSendInstruction = () => {
    if (!instruction.trim() || isStreaming) return;
    void runPiStream('generate', 'instruct');
  };

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden">
      {/* Left Index Sidebar (220px) — hidden on print */}
      <aside
        aria-label="剧本大纲与项目索引"
        data-print-hide
        className="no-print flex h-full w-[220px] shrink-0 flex-col border-r border-paper-border bg-paper print:hidden"
      >
        {/* Project Switcher Header */}
        <div className="border-b border-paper-border p-3">
          <div className="relative">
            <button
              type="button"
              onClick={() => setShowProjectMenu((v) => !v)}
              className="flex h-8 w-full items-center justify-between gap-2 rounded-[4px] border border-paper-border bg-surface px-2.5 text-left text-[12px] font-medium text-ink transition-colors hover:bg-paper-muted cursor-pointer"
            >
              <span className="truncate">{project?.init?.name || '选择剧本项目'}</span>
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
            </button>

            {showProjectMenu ? (
              <div className="absolute right-0 left-0 z-20 mt-1 max-h-[260px] overflow-y-auto rounded-[6px] border border-paper-border bg-surface p-1 shadow-[0_6px_20px_rgba(0,0,0,0.12)]">
                {recentProjects.length === 0 ? (
                  <div className="px-2.5 py-2 text-[12px] text-ink-muted">暂无已保存项目</div>
                ) : (
                  recentProjects.map((item) => {
                    const selected = item.projectId === project?.projectId;
                    return (
                      <div
                        key={item.projectId}
                        className={`group flex items-center justify-between gap-1 rounded-[4px] px-2 py-1.5 text-[12px] ${
                          selected
                            ? 'bg-accent-soft font-medium text-accent'
                            : 'text-ink hover:bg-paper-muted'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setShowProjectMenu(false);
                            onSelectProject(item.projectId, item.name || '未命名剧本');
                          }}
                          className="min-w-0 flex-1 truncate text-left cursor-pointer"
                        >
                          {item.name || item.concept || '未命名剧本'}
                        </button>
                        <button
                          type="button"
                          title="删除项目"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDeleteProject(item.projectId);
                          }}
                          className="hidden h-5 w-5 shrink-0 items-center justify-center rounded text-ink-muted hover:text-danger group-hover:flex cursor-pointer"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            ) : null}
          </div>

          <div className="mt-2 flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setShowCreateModal(true)}
              className="inline-flex h-7 flex-1 items-center justify-center gap-1 rounded-[4px] border border-paper-border bg-surface text-[12px] text-ink transition-colors hover:bg-paper-muted cursor-pointer"
            >
              <Plus className="h-3 w-3" />
              新建项目
            </button>
            <button
              type="button"
              onClick={() => void handleImportFile()}
              title="导入本地剧本文本"
              className="inline-flex h-7 w-7 items-center justify-center rounded-[4px] border border-paper-border bg-surface text-ink-muted transition-colors hover:bg-paper-muted hover:text-ink cursor-pointer"
            >
              <Upload className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* 8-Step Screenplay Outline */}
        <div className="flex-1 overflow-y-auto px-2.5 py-3">
          <SectionLabel className="px-1.5 pb-2">八步创作大纲</SectionLabel>
          <ol className="space-y-0.5">
            {SCREENPLAY_STEPS.map((step) => {
              const isActive = step.number === activeStep;
              const isDone = project?.doneSteps?.includes(step.number) ?? false;
              const hasContent = Boolean(drafts[step.number]?.trim());
              return (
                <li key={step.number}>
                  <button
                    type="button"
                    disabled={!project}
                    onClick={() => {
                      setActiveStep(step.number);
                      setReviewOutput('');
                    }}
                    className={`flex w-full items-center gap-2 rounded-[4px] px-2 py-1.5 text-left transition-colors cursor-pointer disabled:cursor-default disabled:opacity-50 ${
                      isActive
                        ? 'border border-paper-border bg-surface text-ink shadow-[0_1px_2px_rgba(0,0,0,0.05)]'
                        : 'border border-transparent text-ink-muted hover:bg-paper-muted/70 hover:text-ink'
                    }`}
                  >
                    <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                      {isActive ? (
                        <span className="h-1.5 w-1.5 rounded-full bg-accent" />
                      ) : isDone ? (
                        <Check className="h-3 w-3 text-ok" />
                      ) : hasContent ? (
                        <span className="h-1.5 w-1.5 rounded-full bg-warn/70" />
                      ) : (
                        <span className="h-1 w-1 rounded-full bg-border-strong" />
                      )}
                    </span>
                    <span className="font-mono-tabular text-[11px] text-ink-muted">
                      {step.code}
                    </span>
                    <span
                      className={`truncate text-[12px] ${
                        isActive ? 'font-medium text-ink' : ''
                      }`}
                    >
                      {step.label}
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>

          {/* Quick Scene & Character Index */}
          {project && (quickScenes.length > 0 || quickCharacters.length > 0) ? (
            <div className="mt-5 space-y-4 border-t border-paper-border pt-4">
              {quickCharacters.length > 0 ? (
                <div className="px-1.5">
                  <SectionLabel className="pb-1.5">出场人物</SectionLabel>
                  <div className="flex flex-wrap gap-1.5">
                    {quickCharacters.map((name) => (
                      <span
                        key={name}
                        className="rounded-full border border-paper-border bg-surface px-2 py-0.5 text-[11px] text-ink-muted"
                      >
                        {name}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}

              {quickScenes.length > 0 ? (
                <div className="px-1.5">
                  <SectionLabel className="pb-1.5">场景索引</SectionLabel>
                  <ul className="space-y-1">
                    {quickScenes.map((scene, idx) => (
                      <li
                        key={`${scene}-${idx}`}
                        className="truncate text-[12px] text-ink-muted"
                        title={scene}
                      >
                        {scene}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Autosave footer */}
        <div
          data-print-hide
          className="no-print flex h-10 shrink-0 items-center justify-between border-t border-paper-border px-3 text-[11px] text-ink-muted print:hidden"
        >
          <span className="inline-flex items-center gap-1.5">
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                saveState === 'saving'
                  ? 'bg-warn animate-pulse'
                  : saveState === 'dirty'
                    ? 'bg-accent'
                    : 'bg-ok'
              }`}
            />
            {saveState === 'saving'
              ? '正在保存…'
              : saveState === 'dirty'
                ? '待自动保存'
                : '已保存至本地'}
          </span>
          {project?.linkedScriptTaskId || activeTaskId ? (
            <button
              type="button"
              onClick={() => onNavigateTab('assets')}
              className="text-accent hover:underline cursor-pointer"
            >
              视觉资产
            </button>
          ) : null}
        </div>
      </aside>

      {/* Center Editorial Script Canvas */}
      <main className="flex min-w-0 flex-1 flex-col bg-paper">
        <div className="flex-1 overflow-y-auto px-6 py-8 lg:px-10">
          {loadingProject ? (
            <div className="mx-auto max-w-[680px] py-16 text-center text-[13px] text-ink-muted">
              正在读取项目稿件…
            </div>
          ) : !project ? (
            <div className="py-10">
              <EmptySheetState
                eyebrow="QUIET DAYLIGHT STUDIO"
                title="开启新的剧本创作"
                description="从一段当代剧情构想出发，或导入已有剧本文本。所有草稿与修订版本均保存于本地。"
                icon={<FileText className="h-4 w-4" />}
              >
                <div className="space-y-4 text-left">
                  <button
                    type="button"
                    onClick={() => void handleCreateProject(STARTER_DRAMA)}
                    className="w-full rounded-[6px] border border-paper-border bg-paper p-4 text-left transition-colors hover:border-accent/50 hover:bg-accent-soft/50 cursor-pointer"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-display text-[15px] font-semibold text-ink">
                        《{STARTER_DRAMA.name}》
                      </span>
                      <StatusPill tone="accent">{STARTER_DRAMA.duration} 剧情短片</StatusPill>
                    </div>
                    <p className="mt-1.5 text-[12px] leading-[19px] text-ink-muted">
                      {STARTER_DRAMA.concept}
                    </p>
                  </button>

                  <div className="relative py-1 text-center">
                    <span className="relative z-10 bg-surface px-2 text-[11px] text-ink-muted">
                      或输入你的故事构想
                    </span>
                    <span className="absolute inset-x-0 top-1/2 h-px bg-paper-border" />
                  </div>

                  <div className="space-y-2.5">
                    <div className="grid grid-cols-3 gap-2">
                      <input
                        type="text"
                        value={newName}
                        onChange={(e) => setNewName(e.target.value)}
                        placeholder="片名（可选）"
                        className="col-span-2 h-9 rounded-[4px] border border-paper-border bg-paper px-3 text-[13px] text-ink placeholder:text-ink-muted/70 focus:border-accent"
                      />
                      <select
                        value={newDuration}
                        onChange={(e) => setNewDuration(e.target.value)}
                        className="h-9 rounded-[4px] border border-paper-border bg-paper px-2.5 text-[13px] text-ink focus:border-accent"
                      >
                        <option value="3分钟">3 分钟</option>
                        <option value="5分钟">5 分钟</option>
                        <option value="8分钟">8 分钟</option>
                        <option value="15分钟">15 分钟</option>
                        <option value="30分钟">30 分钟</option>
                      </select>
                    </div>
                    <textarea
                      rows={3}
                      value={newConcept}
                      onChange={(e) => setNewConcept(e.target.value)}
                      placeholder="写下核心人物、情境或一句你想讲的故事…"
                      className="w-full resize-none rounded-[4px] border border-paper-border bg-paper px-3 py-2 text-[13px] leading-[20px] text-ink placeholder:text-ink-muted/70 focus:border-accent"
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <EditorialButton
                          variant="secondary"
                          size="sm"
                          icon={<Upload className="h-3.5 w-3.5" />}
                          onClick={() => void handleImportFile()}
                        >
                          导入剧本
                        </EditorialButton>
                        <EditorialButton
                          variant="ghost"
                          size="sm"
                          icon={<FileArchive className="h-3.5 w-3.5" />}
                          onClick={() => void handleImportArchive()}
                        >
                          导入归档
                        </EditorialButton>
                      </div>
                      <EditorialButton
                        variant="primary"
                        size="sm"
                        icon={<Plus className="h-3.5 w-3.5" />}
                        onClick={() => void handleCreateProject()}
                      >
                        创建并进入工作坊
                      </EditorialButton>
                    </div>
                  </div>
                </div>
              </EmptySheetState>

              {!isTauri() ? (
                <p className="mt-4 text-center text-[12px] text-ink-muted">
                  提示：当前处于浏览器预览模式，创建与保存操作需在桌面端 Tauri 环境运行。
                </p>
              ) : null}
            </div>
          ) : (
            <div className="mx-auto max-w-[680px] space-y-5">
              {/* Centered Archival Script Sheet */}
              <article
                data-print-content
                className="editorial-sheet rounded-[6px] px-8 py-9 sm:px-12 sm:py-11"
              >
                {/* Sheet Metadata Header */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-paper-border pb-4">
                  <div className="flex items-center gap-2.5 text-[12px] text-ink-muted">
                    <span className="font-mono-tabular font-medium text-accent">
                      STEP {currentStepDef.code}
                    </span>
                    <span aria-hidden="true">·</span>
                    {renaming ? (
                      <div className="inline-flex items-center gap-1.5">
                        <input
                          type="text"
                          value={renameValue}
                          onChange={(e) => setRenameValue(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void handleRenameProject();
                            if (e.key === 'Escape') setRenaming(false);
                          }}
                          autoFocus
                          className="h-6 rounded border border-accent bg-paper px-2 text-[12px] text-ink"
                        />
                        <button
                          type="button"
                          onClick={() => void handleRenameProject()}
                          className="text-ok hover:opacity-80 cursor-pointer"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setRenameValue(project.init?.name || '');
                          setRenaming(true);
                        }}
                        className="group inline-flex items-center gap-1 text-ink-muted hover:text-ink cursor-pointer"
                      >
                        <span>{project.init?.name || '未命名剧本'}</span>
                        <Pencil className="h-3 w-3 opacity-0 transition-opacity group-hover:opacity-100" />
                      </button>
                    )}
                  </div>

                  <div className="no-print flex items-center gap-2 print:hidden" data-print-hide>
                    <span className="font-mono-tabular text-[12px] text-ink-muted">
                      {project.init?.duration || '8分钟'} · {formatTokens(wordCount)} 字
                    </span>

                    {/* Compact Export / Import Dropdown */}
                    <div className="relative" ref={exportMenuRef}>
                      <button
                        type="button"
                        onClick={() => setShowExportMenu((v) => !v)}
                        className="inline-flex items-center gap-1 rounded-[4px] px-2 py-1 text-[12px] text-ink-muted transition-colors hover:bg-paper-muted hover:text-ink cursor-pointer"
                      >
                        <Download className="h-3.5 w-3.5" />
                        导出 / 导入
                        <ChevronDown className="h-3 w-3" />
                      </button>

                      {showExportMenu ? (
                        <div className="absolute right-0 z-30 mt-1 w-52 rounded-[6px] border border-paper-border bg-surface p-1 shadow-[0_8px_24px_rgba(0,0,0,0.14)]">
                          <button
                            type="button"
                            onClick={() => void handleExportFountain()}
                            className="flex w-full items-center gap-2 rounded-[4px] px-2.5 py-2 text-left text-[12px] text-ink hover:bg-paper-muted cursor-pointer"
                          >
                            <FileCode2 className="h-3.5 w-3.5 text-ink-muted" />
                            导出 Fountain (.fountain)
                          </button>
                          <button
                            type="button"
                            onClick={handlePrintPdf}
                            className="flex w-full items-center gap-2 rounded-[4px] px-2.5 py-2 text-left text-[12px] text-ink hover:bg-paper-muted cursor-pointer"
                          >
                            <Printer className="h-3.5 w-3.5 text-ink-muted" />
                            打印 / 导出 PDF
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleExportHtml()}
                            className="flex w-full items-center gap-2 rounded-[4px] px-2.5 py-2 text-left text-[12px] text-ink hover:bg-paper-muted cursor-pointer"
                          >
                            <FileText className="h-3.5 w-3.5 text-ink-muted" />
                            导出可打印 HTML
                          </button>
                          <div className="my-1 border-t border-paper-border" />
                          <button
                            type="button"
                            onClick={() => void handleExportArchive()}
                            className="flex w-full items-center gap-2 rounded-[4px] px-2.5 py-2 text-left text-[12px] text-ink hover:bg-paper-muted cursor-pointer"
                          >
                            <FileArchive className="h-3.5 w-3.5 text-ink-muted" />
                            导出归档 (.cineforge.json)
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleImportArchive()}
                            className="flex w-full items-center gap-2 rounded-[4px] px-2.5 py-2 text-left text-[12px] text-accent hover:bg-accent-soft cursor-pointer"
                          >
                            <Upload className="h-3.5 w-3.5" />
                            导入项目归档
                          </button>
                        </div>
                      ) : null}
                    </div>

                    <button
                      type="button"
                      onClick={() => void openVersionsDrawer()}
                      className="inline-flex items-center gap-1 rounded-[4px] px-2 py-1 text-[12px] text-ink-muted transition-colors hover:bg-paper-muted hover:text-ink cursor-pointer"
                    >
                      <History className="h-3.5 w-3.5" />
                      版本
                    </button>
                  </div>
                </div>

                {/* Editorial Display Heading */}
                <div className="pt-6 pb-5">
                  <h1 className="script-heading">{currentStepDef.label}</h1>
                  <p className="mt-1.5 text-[13px] text-ink-muted">
                    {currentStepDef.subtitle}
                  </p>
                </div>

                {/* Concept prompt quote on Step 1 */}
                {activeStep === 1 && project.init?.concept ? (
                  <blockquote className="mb-6 border-l-2 border-accent/60 bg-paper px-4 py-3 text-[13px] leading-[22px] text-ink-muted">
                    {project.init.concept}
                  </blockquote>
                ) : null}

                {/* Script Sheet Body / Live Streaming */}
                {isStreaming && streamKind === 'generate' ? (
                  <div className="script-body min-h-[340px] whitespace-pre-wrap break-words">
                    {streamingText ? (
                      <>
                        {streamingText}
                        <span className="streaming-cursor" aria-hidden="true" />
                      </>
                    ) : (
                      <span className="text-ink-muted">
                        正在构思第 {currentStepDef.code} 步稿件…
                        <span className="streaming-cursor" aria-hidden="true" />
                      </span>
                    )}
                    <div ref={sheetEndRef} />
                  </div>
                ) : (
                  <textarea
                    value={currentContent}
                    onChange={(e) => handleContentChange(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !isStreaming) {
                        e.preventDefault();
                        void runPiStream('generate', currentContent.trim() ? 'continue' : 'fresh');
                      }
                    }}
                    placeholder={`在这里书写「${currentStepDef.label}」，或点击下方「生成当前步」由 Pi 流式起草…`}
                    rows={16}
                    className="script-body min-h-[340px] w-full resize-y border-0 bg-transparent p-0 placeholder:text-ink-muted/50 focus:outline-none"
                  />
                )}

                {/* Sheet Footer Actions — hidden on print */}
                <div
                  data-print-hide
                  className="no-print mt-8 flex flex-wrap items-center justify-between gap-2 border-t border-paper-border pt-5 print:hidden"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    {isStreaming ? (
                      <EditorialButton
                        variant="danger"
                        size="sm"
                        icon={<Square className="h-3 w-3 fill-current" />}
                        onClick={() => void handleAbort()}
                      >
                        中断
                      </EditorialButton>
                    ) : (
                      <>
                        <EditorialButton
                          variant="primary"
                          size="sm"
                          icon={<Sparkles className="h-3.5 w-3.5" />}
                          onClick={() => void runPiStream('generate', 'fresh')}
                        >
                          {currentContent.trim() ? '重写当前步' : '生成当前步'}
                        </EditorialButton>
                        {currentContent.trim() ? (
                          <EditorialButton
                            variant="secondary"
                            size="sm"
                            onClick={() => void runPiStream('generate', 'continue')}
                          >
                            继续生成
                          </EditorialButton>
                        ) : null}
                        <EditorialButton
                          variant="secondary"
                          size="sm"
                          icon={<ClipboardCheck className="h-3.5 w-3.5" />}
                          onClick={() => void runPiStream('review', 'fresh')}
                        >
                          审校当前步
                        </EditorialButton>
                      </>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    {activeStep < 8 ? (
                      <EditorialButton
                        variant="secondary"
                        size="sm"
                        disabled={isStreaming}
                        onClick={() => void handleApproveAndNext()}
                      >
                        确认进入下一步
                        <ArrowRight className="h-3.5 w-3.5" />
                      </EditorialButton>
                    ) : null}
                    <EditorialButton
                      variant={activeStep === 8 ? 'primary' : 'ghost'}
                      size="sm"
                      loading={finalizing}
                      disabled={isStreaming}
                      onClick={() => void handleFinalizeToTask()}
                    >
                      定稿至任务
                    </EditorialButton>
                  </div>
                </div>
              </article>

              {/* Review / Selfcheck Card */}
              {reviewOutput || (isStreaming && streamKind === 'review') ? (
                <section
                  data-print-hide
                  className="no-print editorial-card rounded-[6px] p-6 print:hidden"
                >
                  <div className="mb-3 flex items-center justify-between">
                    <SectionLabel>编辑审校意见</SectionLabel>
                    {isStreaming && streamKind === 'review' ? (
                      <StatusPill tone="accent" dot>
                        审校中
                      </StatusPill>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setReviewOutput('')}
                        className="text-[12px] text-ink-muted hover:text-ink cursor-pointer"
                      >
                        收起
                      </button>
                    )}
                  </div>
                  <div className="whitespace-pre-wrap break-words text-[13px] leading-[22px] text-ink">
                    {isStreaming && streamKind === 'review' ? streamingText : reviewOutput}
                    {isStreaming && streamKind === 'review' ? (
                      <span className="streaming-cursor" aria-hidden="true" />
                    ) : null}
                  </div>
                </section>
              ) : null}
            </div>
          )}
        </div>

        {/* Quiet Bottom Instruction Bar — hidden on print */}
        {project ? (
          <div
            data-print-hide
            className="no-print shrink-0 border-t border-paper-border bg-paper px-6 py-3 print:hidden"
          >
            <div className="mx-auto flex max-w-[680px] items-center gap-2 rounded-[6px] border border-paper-border bg-surface px-3 py-1.5 shadow-[0_1px_2px_rgba(0,0,0,0.04)]">
              <input
                type="text"
                value={instruction}
                disabled={isStreaming}
                onChange={(e) => setInstruction(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !isStreaming) {
                    e.preventDefault();
                    if (instruction.trim()) {
                      handleSendInstruction();
                    } else {
                      void runPiStream('generate', currentContent.trim() ? 'continue' : 'fresh');
                    }
                    return;
                  }
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    handleSendInstruction();
                  }
                }}
                placeholder="输入修改指令或按 ⌘Enter 生成…（例如：让陈叔的对白更克制，增加地铁进站的声响细节）"
                className="min-w-0 flex-1 bg-transparent py-1 text-[13px] text-ink placeholder:text-ink-muted/70 focus:outline-none disabled:opacity-60"
              />
              {isStreaming ? (
                <EditorialButton
                  variant="danger"
                  size="sm"
                  icon={<Square className="h-3 w-3 fill-current" />}
                  onClick={() => void handleAbort()}
                >
                  中断
                </EditorialButton>
              ) : (
                <EditorialButton
                  variant="primary"
                  size="sm"
                  disabled={!instruction.trim()}
                  icon={<Send className="h-3.5 w-3.5" />}
                  onClick={handleSendInstruction}
                >
                  执行
                </EditorialButton>
              )}
            </div>
          </div>
        ) : null}
      </main>

      {/* Create Project Modal — hidden on print */}
      {showCreateModal ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="新建剧本项目"
          data-print-hide
          className="no-print fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 print:hidden"
        >
          <div className="w-full max-w-[480px] rounded-[6px] border border-paper-border bg-surface p-6 shadow-[0_12px_40px_rgba(0,0,0,0.24)]">
            <div className="flex items-center justify-between border-b border-paper-border pb-3">
              <h2 className="font-display text-[18px] font-semibold text-ink">
                新建剧本项目
              </h2>
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                className="rounded p-1 text-ink-muted hover:bg-paper-muted cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-4 space-y-3">
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink-muted">
                  片名
                </label>
                <input
                  type="text"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="例如：末班地铁的失物招领"
                  className="h-9 w-full rounded-[4px] border border-paper-border bg-paper px-3 text-[13px] text-ink focus:border-accent"
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink-muted">
                  时长规格
                </label>
                <select
                  value={newDuration}
                  onChange={(e) => setNewDuration(e.target.value)}
                  className="h-9 w-full rounded-[4px] border border-paper-border bg-paper px-3 text-[13px] text-ink focus:border-accent"
                >
                  <option value="3分钟">3 分钟超短片</option>
                  <option value="5分钟">5 分钟短片</option>
                  <option value="8分钟">8 分钟剧情短片</option>
                  <option value="15分钟">15 分钟中短片</option>
                  <option value="30分钟">30 分钟单元剧</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink-muted">
                  故事构想
                </label>
                <textarea
                  rows={4}
                  value={newConcept}
                  onChange={(e) => setNewConcept(e.target.value)}
                  placeholder="描述核心人物、冲突与情感基调…"
                  className="w-full resize-none rounded-[4px] border border-paper-border bg-paper px-3 py-2 text-[13px] leading-[20px] text-ink focus:border-accent"
                />
              </div>
            </div>
            <div className="mt-5 flex items-center justify-end gap-2">
              <EditorialButton
                variant="secondary"
                size="sm"
                onClick={() => setShowCreateModal(false)}
              >
                取消
              </EditorialButton>
              <EditorialButton
                variant="primary"
                size="sm"
                onClick={() => void handleCreateProject()}
              >
                创建项目
              </EditorialButton>
            </div>
          </div>
        </div>
      ) : null}

      {/* Version History Modal — hidden on print */}
      {showVersions ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="历史版本"
          data-print-hide
          className="no-print fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 print:hidden"
        >
          <div className="w-full max-w-[560px] rounded-[6px] border border-paper-border bg-surface p-6 shadow-[0_12px_40px_rgba(0,0,0,0.24)]">
            <div className="flex items-center justify-between border-b border-paper-border pb-3">
              <h2 className="font-display text-[18px] font-semibold text-ink">
                版本历史 · {currentStepDef.code} {currentStepDef.label}
              </h2>
              <button
                type="button"
                onClick={() => setShowVersions(false)}
                className="rounded p-1 text-ink-muted hover:bg-paper-muted cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-4 max-h-[360px] space-y-2 overflow-y-auto">
              {loadingVersions ? (
                <div className="py-8 text-center text-[13px] text-ink-muted">
                  加载版本记录中…
                </div>
              ) : versions.length === 0 ? (
                <div className="py-8 text-center text-[13px] text-ink-muted">
                  当前步骤暂无可回滚的历史版本。
                </div>
              ) : (
                versions.map((ver) => (
                  <div
                    key={ver.id}
                    className="flex items-start justify-between gap-3 rounded-[6px] border border-paper-border bg-paper p-3"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-mono-tabular text-[12px] font-medium text-ink">
                          v{ver.versionNumber}
                        </span>
                        {ver.isActive ? <StatusPill tone="ok">当前</StatusPill> : null}
                        {ver.label ? (
                          <span className="truncate text-[11px] text-ink-muted">
                            {ver.label}
                          </span>
                        ) : null}
                        <span className="font-mono-tabular text-[11px] text-ink-muted">
                          {ver.createdAt.replace('T', ' ').slice(0, 16)}
                        </span>
                      </div>
                      {ver.output ? (
                        <p className="mt-1 line-clamp-2 text-[12px] text-ink-muted">
                          {ver.output.slice(0, 120)}
                        </p>
                      ) : null}
                    </div>
                    {!ver.isActive ? (
                      <EditorialButton
                        variant="secondary"
                        size="sm"
                        icon={<RotateCcw className="h-3 w-3" />}
                        onClick={() => void handleRestoreVersion(ver.id)}
                      >
                        恢复
                      </EditorialButton>
                    ) : null}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
