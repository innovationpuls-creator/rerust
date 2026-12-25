import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  FileArchive,
  FileCode2,
  FileText,
  History,
  Printer,
  RotateCcw,
  Save,
  Send,
  Sparkles,
  Square,
  Upload,
  X,
} from 'lucide-react';
import { EditorialButton, StatusPill } from './EditorialPrimitives';
import { DIRECTOR_EASE, DRAWER_VARIANTS, FilmSprocketPulse } from '../lib/motion';
import { formatTokens, streamPiGeneration, type StreamPiHandle } from '../lib/pi';
import { buildStepWorkshopPrompts } from '../lib/prompt-engine';
import {
  piGetContext,
  piSaveContext,
  screenplayApproveStep,
  screenplayGetCachedSelfcheck,
  screenplayListVersions,
  screenplayRestoreVersion,
  screenplayUpdateStepStructured,
} from '../lib/tauri';
import type {
  PiContext,
  PiMessage,
  ScreenplayProject,
  ScreenplayVersion,
  ThinkingLevel,
} from '../types/cineforge';

export interface ScriptArchiveDrawerProps {
  open: boolean;
  onClose: () => void;
  project: ScreenplayProject | null;
  /** Resolves to false, after telling the user, when the main view could not be updated. */
  onRefreshProject: () => Promise<boolean>;
  activeProvider: string | null;
  activeModel: string | null;
  thinkingLevel: ThinkingLevel;
  temperature: number;
  providerConnected: boolean;
  onStreamStateChange: (state: { isStreaming: boolean; thinking: string }) => void;
  onRefreshUsage: () => Promise<void>;
  onExportFountain: () => void;
  onExportPdf: () => void;
  onExportArchive: () => void;
  onImportArchive: () => void;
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
      '请以编辑室审稿级中文，输出本项目的故事核、一句话主题、核心冲突、情绪基调与受众共鸣点。使用清晰的 Markdown 小标题排版。',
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
      '请梳理本片视觉风格设定：主色调与辅助色、自然与人工布光原则、服化道质感、镜头焦段偏好、画面颗粒与声音氛围。',
  },
  {
    number: 8,
    code: '08',
    label: '终稿润色',
    subtitle: '整合全稿校对并输出可用于拍摄制作的定稿',
    promptHint:
      '请整理一份可直接进入资产提取与分镜制作的最终剧本定稿，包含片名与规格、最终梗概、核心角色与场景清单、以及润色后的完整定稿剧本。',
  },
];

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
      parts.push(`## 第${i}步 · ${def?.label ?? ''}\n${text.slice(0, 2200)}`);
    }
  }
  return parts.join('\n\n');
}

function formatSelfcheckItem(item: unknown): { title: string; detail?: string; passed?: boolean } {
  if (typeof item === 'string') {
    return { title: item };
  }
  if (item && typeof item === 'object') {
    const obj = item as Record<string, unknown>;
    const title = String(
      obj.title || obj.label || obj.name || obj.check || obj.message || obj.item || JSON.stringify(obj)
    );
    const detail = obj.detail || obj.note || obj.reason || obj.suggestion
      ? String(obj.detail || obj.note || obj.reason || obj.suggestion)
      : undefined;
    const passed =
      typeof obj.passed === 'boolean'
        ? obj.passed
        : typeof obj.ok === 'boolean'
          ? obj.ok
          : obj.status === 'pass' || obj.status === 'ok'
            ? true
            : obj.status === 'fail' || obj.status === 'warn'
              ? false
              : undefined;
    return { title, detail, passed };
  }
  return { title: String(item) };
}

export function ScriptArchiveDrawer({
  open,
  onClose,
  project,
  onRefreshProject,
  activeProvider,
  activeModel,
  thinkingLevel,
  temperature,
  providerConnected,
  onStreamStateChange,
  onRefreshUsage,
  onExportFountain,
  onExportPdf,
  onExportArchive,
  onImportArchive,
  onToast,
}: ScriptArchiveDrawerProps) {
  const [activeStep, setActiveStep] = useState<number>(1);
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [dirtySteps, setDirtySteps] = useState<Record<number, boolean>>({});
  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'dirty'>('saved');
  const [approving, setApproving] = useState(false);

  // Pi streaming state
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamingText, setStreamingText] = useState('');
  const [thinkingText, setThinkingText] = useState('');
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [streamDurationSec, setStreamDurationSec] = useState<number | null>(null);
  const [instruction, setInstruction] = useState('');
  const streamHandleRef = useRef<StreamPiHandle | null>(null);
  const streamStartRef = useRef<number>(0);
  const streamEndRef = useRef<HTMLDivElement | null>(null);

  // Versions & selfcheck
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [versions, setVersions] = useState<ScreenplayVersion[]>([]);
  const [loadingVersions, setLoadingVersions] = useState(false);
  const [restoringVersionId, setRestoringVersionId] = useState<string | null>(null);
  const [selfcheckOpen, setSelfcheckOpen] = useState(true);
  const [selfcheckItems, setSelfcheckItems] = useState<unknown[]>([]);

  const autosaveTimerRef = useRef<number | null>(null);
  const prevProjectIdRef = useRef<string | null>(null);
  const dirtyStepsRef = useRef<Record<number, boolean>>({});
  const draftsRef = useRef<Record<number, string>>({});
  const wasOpenRef = useRef(false);
  // Autosaves do not reach the main view until the next refresh
  const needsRefreshRef = useRef(false);

  useEffect(() => {
    dirtyStepsRef.current = dirtySteps;
  }, [dirtySteps]);

  useEffect(() => {
    draftsRef.current = drafts;
  }, [drafts]);

  const currentStepDef = SCREENPLAY_STEPS[activeStep - 1] ?? SCREENPLAY_STEPS[0];
  const currentContent = drafts[activeStep] ?? '';
  const wordCount = useMemo(
    () => currentContent.replace(/\s+/g, '').length,
    [currentContent]
  );
  const isStepDone = project?.doneSteps?.includes(activeStep) ?? false;

  // Sync drafts from project without clobbering locally dirty steps of the same project
  useEffect(() => {
    const pid = project?.projectId ?? null;
    const isNewProject = pid !== prevProjectIdRef.current;
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;

    if (!project) {
      prevProjectIdRef.current = null;
      dirtyStepsRef.current = {};
      setDrafts({});
      setDirtySteps({});
      setSaveState('saved');
      return;
    }

    if (isNewProject) {
      prevProjectIdRef.current = pid;
      dirtyStepsRef.current = {};
      const next: Record<number, string> = {};
      for (let i = 1; i <= 8; i++) {
        next[i] = extractStepText(project, i);
      }
      if (!next[5] && project.init?.importedScript) {
        next[5] = project.init.importedScript;
      }
      setDrafts(next);
      setDirtySteps({});
      setSaveState('saved');
      const target = Math.min(8, Math.max(1, project.currentStep || 1));
      setActiveStep(target);
      setThinkingText('');
      setStreamDurationSec(null);
      setInstruction('');
      return;
    }

    if (justOpened || Object.keys(dirtyStepsRef.current).length === 0) {
      setDrafts((prev) => {
        const next: Record<number, string> = { ...prev };
        for (let i = 1; i <= 8; i++) {
          if (!dirtyStepsRef.current[i]) {
            next[i] = extractStepText(project, i);
          }
        }
        return next;
      });
    }
  }, [project, open]);

  // Cleanup timer & stream when drawer closes or unmounts
  useEffect(() => {
    if (!open && streamHandleRef.current) {
      void streamHandleRef.current.abort();
    }
  }, [open]);

  useEffect(() => {
    return () => {
      if (autosaveTimerRef.current) window.clearTimeout(autosaveTimerRef.current);
      if (streamHandleRef.current) {
        void streamHandleRef.current.abort();
      }
    };
  }, []);

  // Scroll streaming text into view
  useEffect(() => {
    if (isStreaming && streamingText) {
      streamEndRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' });
    }
  }, [isStreaming, streamingText]);

  // Load cached self-check for current step
  useEffect(() => {
    if (!open || !project) {
      setSelfcheckItems([]);
      return;
    }
    let cancelled = false;
    void screenplayGetCachedSelfcheck({
      projectId: project.projectId,
      stepNumber: activeStep,
    })
      .then((cached) => {
        if (cancelled) return;
        const items = cached && Array.isArray((cached as { items?: unknown[] }).items)
          ? (cached as { items: unknown[] }).items
          : [];
        setSelfcheckItems(items);
      })
      .catch(() => {
        if (!cancelled) setSelfcheckItems([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open, project, activeStep]);

  // Load versions when version panel is open
  const loadVersions = useCallback(
    async (pid: string, stepNum: number) => {
      setLoadingVersions(true);
      try {
        const list = await screenplayListVersions({ projectId: pid, stepNumber: stepNum });
        setVersions(Array.isArray(list) ? list : []);
      } catch {
        setVersions([]);
      } finally {
        setLoadingVersions(false);
      }
    },
    []
  );

  useEffect(() => {
    if (open && versionsOpen && project) {
      void loadVersions(project.projectId, activeStep);
    }
  }, [open, versionsOpen, project, activeStep, loadVersions]);

  const refreshProject = useCallback(async (): Promise<boolean> => {
    needsRefreshRef.current = false;
    const refreshed = await onRefreshProject();
    if (!refreshed) needsRefreshRef.current = true;
    return refreshed;
  }, [onRefreshProject]);

  const persistStep = useCallback(
    async (
      pid: string,
      stepNum: number,
      text: string,
      opts?: { createVersion?: boolean; label?: string; refresh?: boolean }
    ): Promise<boolean> => {
      const reportFailure = () => {
        // Generated text is not marked as an edit until its save fails
        if (prevProjectIdRef.current === pid) {
          setDirtySteps((prev) => ({ ...prev, [stepNum]: true }));
        }
        setSaveState('dirty');
        onToast('保存失败，请重试', 'error');
        return false;
      };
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
        if (res && res.success === false) return reportFailure();
        needsRefreshRef.current = true;
        // Text typed during the save, or another project's step, is not what was saved
        if (prevProjectIdRef.current === pid && draftsRef.current[stepNum] === text) {
          setDirtySteps((prev) => {
            const next = { ...prev };
            delete next[stepNum];
            return next;
          });
          setSaveState('saved');
        }
        if (opts?.refresh) await refreshProject();
        return true;
      } catch {
        return reportFailure();
      }
    },
    [onToast, refreshProject]
  );

  /** Save every edit and show it in the main view. False means something is still unsaved; the user is told. */
  const flushEdits = useCallback(async (): Promise<boolean> => {
    if (autosaveTimerRef.current) window.clearTimeout(autosaveTimerRef.current);
    if (project) {
      for (const step of Object.keys(dirtyStepsRef.current).map(Number)) {
        if (!(await persistStep(project.projectId, step, draftsRef.current[step] ?? ''))) return false;
      }
    }
    return !needsRefreshRef.current || refreshProject();
  }, [persistStep, project, refreshProject]);

  const handleClose = useCallback(async () => {
    if (await flushEdits()) onClose();
  }, [flushEdits, onClose]);

  const handleExportArchive = async () => {
    if (await flushEdits()) onExportArchive();
  };

  // Global Escape handler
  useEffect(() => {
    if (!open) return;
    const onEsc = () => void handleClose();
    window.addEventListener('cineforge:escape', onEsc);
    return () => window.removeEventListener('cineforge:escape', onEsc);
  }, [open, handleClose]);

  const handleContentChange = (nextValue: string) => {
    setDrafts((prev) => ({ ...prev, [activeStep]: nextValue }));
    setDirtySteps((prev) => ({ ...prev, [activeStep]: true }));
    setSaveState('dirty');
    if (!project) return;
    if (autosaveTimerRef.current) window.clearTimeout(autosaveTimerRef.current);
    const pid = project.projectId;
    const stepNum = activeStep;
    autosaveTimerRef.current = window.setTimeout(() => {
      void persistStep(pid, stepNum, nextValue);
    }, 650);
  };

  const handleManualSave = async () => {
    if (!project) return;
    if (autosaveTimerRef.current) window.clearTimeout(autosaveTimerRef.current);
    const ok = await persistStep(project.projectId, activeStep, currentContent, {
      refresh: true,
    });
    if (ok) {
      onToast(`已保存「${currentStepDef.code} ${currentStepDef.label}」`, 'ok');
    }
  };

  const handleApproveStep = async () => {
    if (!project) return;
    setApproving(true);
    try {
      if (autosaveTimerRef.current) window.clearTimeout(autosaveTimerRef.current);
      if (dirtySteps[activeStep] && currentContent.trim()) {
        const saved = await persistStep(project.projectId, activeStep, currentContent);
        if (!saved) return;
      }
      const nextStep = Math.min(8, activeStep + 1);
      await screenplayApproveStep({
        projectId: project.projectId,
        stepNumber: activeStep,
        nextStep,
      });
      await refreshProject();
      if (activeStep < 8) {
        setActiveStep(nextStep);
        onToast(
          `已确认「${currentStepDef.code} ${currentStepDef.label}」，进入第 ${String(nextStep).padStart(2, '0')} 步`,
          'ok'
        );
      } else {
        onToast('全部八步均已确认定稿', 'ok');
      }
    } catch (err) {
      onToast(`确认步骤失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setApproving(false);
    }
  };

  const handleRestoreVersion = async (versionId: string) => {
    if (!project) return;
    setRestoringVersionId(versionId);
    try {
      await screenplayRestoreVersion({
        projectId: project.projectId,
        stepNumber: activeStep,
        versionId,
      });
      setDirtySteps((prev) => {
        const next = { ...prev };
        delete next[activeStep];
        return next;
      });
      await refreshProject();
      await loadVersions(project.projectId, activeStep);
      onToast('已恢复所选历史版本', 'ok');
    } catch (err) {
      onToast(`恢复版本失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setRestoringVersionId(null);
    }
  };

  const runPiRefine = async (mode: 'fresh' | 'continue' | 'instruct') => {
    if (!project) return;
    if (!activeProvider || !activeModel || !providerConnected) {
      onToast('请先在模型设置中连接可用模型', 'warn');
      return;
    }
    if (mode === 'instruct' && !instruction.trim()) return;

    const sessionKey = `screenplay:${project.projectId}:step-${activeStep}`;
    const prevContextText = collectPreviousStepsContext(project, activeStep);
    const { systemPrompt, userPrompt } = buildStepWorkshopPrompts({
      stepNumber: activeStep,
      stepLabel: currentStepDef.label,
      promptHint: currentStepDef.promptHint,
      project,
      prevContext: prevContextText,
      mode,
      currentDraft: currentContent,
      instruction,
    });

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
      mode === 'fresh'
        ? [{ role: 'user', content: userPrompt, timestamp: Date.now() }]
        : [...priorMessages, { role: 'user', content: userPrompt, timestamp: Date.now() }];

    const baseContent = mode === 'continue' ? currentContent : '';
    setIsStreaming(true);
    setStreamingText('');
    setThinkingText('');
    setThinkingOpen(false);
    setStreamDurationSec(null);
    streamStartRef.current = Date.now();
    onStreamStateChange({ isStreaming: true, thinking: '' });

    const handle = streamPiGeneration({
      sessionKey,
      provider: activeProvider,
      modelId: activeModel,
      systemPrompt,
      messages: requestMessages,
      thinkingLevel,
      temperature,
      onThinkingDelta: (_d, acc) => {
        setThinkingText(acc);
        setThinkingOpen(true);
        setStreamDurationSec((Date.now() - streamStartRef.current) / 1000);
        onStreamStateChange({ isStreaming: true, thinking: acc });
      },
      onTextDelta: (_d, acc) => {
        setStreamingText(acc);
      },
    });
    streamHandleRef.current = handle;

    try {
      const result = await handle.promise;
      const durationSec = (Date.now() - streamStartRef.current) / 1000;
      setStreamDurationSec(durationSec);
      const finalText = result.text || '';
      let saved = true;

      if (result.thinking) {
        setThinkingText(result.thinking);
      }

      if (finalText.trim() && result.status !== 'aborted') {
        const merged =
          mode === 'continue' && baseContent
            ? `${baseContent.replace(/\s+$/, '')}\n\n${finalText.replace(/^\s+/, '')}`
            : finalText;
        setDrafts((prev) => ({ ...prev, [activeStep]: merged }));
        saved = await persistStep(project.projectId, activeStep, merged, {
          createVersion: true,
          label: `${activeModel || 'AI'} · ${new Date().toLocaleTimeString('zh-CN', {
            hour12: false,
          })}`,
          refresh: true,
        });
        if (mode === 'instruct') setInstruction('');
        if (versionsOpen) {
          void loadVersions(project.projectId, activeStep);
        }
      }

      if (result.context) {
        try {
          const ctxToSave: PiContext = result.context;
          await piSaveContext(sessionKey, activeProvider, activeModel, ctxToSave);
        } catch {
          // Non-fatal context persistence failure
        }
      }

      onStreamStateChange({ isStreaming: false, thinking: result.thinking || '' });
      await onRefreshUsage();

      if (result.status === 'aborted') {
        onToast('已中断当前生成', 'info');
      } else if (finalText.trim()) {
        if (saved) onToast('已生成新版本并保存至档案', 'ok');
      } else {
        onToast('模型返回了空内容，请重试', 'warn');
      }
    } catch (err) {
      setStreamDurationSec((Date.now() - streamStartRef.current) / 1000);
      onStreamStateChange({ isStreaming: false, thinking: '' });
      onToast(`生成失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      streamHandleRef.current = null;
      setIsStreaming(false);
      setStreamingText('');
    }
  };

  return (
    <AnimatePresence>
      {open ? (
        <div
          className="no-print fixed inset-0 z-50 flex justify-end"
          role="dialog"
          aria-modal="true"
          aria-label="历史与草稿"
        >
          {/* Backdrop */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2, ease: DIRECTOR_EASE }}
            onClick={() => void handleClose()}
            className="absolute inset-0 bg-black/30 backdrop-blur-[2px]"
          />

          {/* Right-sliding Editorial Drawer */}
          <motion.aside
            variants={DRAWER_VARIANTS}
            initial="initial"
            animate="animate"
            exit="exit"
            className="relative z-10 flex h-full w-full max-w-[760px] flex-col border-l border-[var(--color-border)] bg-[var(--color-paper)] shadow-2xl"
          >
            {/* Header */}
            <header className="flex shrink-0 items-start justify-between gap-4 border-b border-[var(--color-border)] bg-[var(--color-surface)] px-6 py-4">
              <div className="min-w-0">
                <div className="flex items-center gap-2.5">
                  <h2 className="font-display text-[20px] font-semibold leading-tight text-[var(--color-ink)]">
                    历史与草稿
                  </h2>
                  {project?.init?.duration ? (
                    <StatusPill tone="neutral">{project.init.duration}</StatusPill>
                  ) : null}
                  {saveState === 'saving' ? (
                    <StatusPill tone="warn">保存中…</StatusPill>
                  ) : saveState === 'dirty' ? (
                    <StatusPill tone="accent">未保存</StatusPill>
                  ) : project ? (
                    <StatusPill tone="ok">已归档</StatusPill>
                  ) : null}
                </div>
                <p className="mt-1 truncate text-[12px] text-[var(--color-ink-muted)]">
                  {project
                    ? `《${project.init?.name || '未命名剧本'}》 · 八步结构稿件、版本回溯与导出`
                    : '查看八步草稿、历史版本或导入导出工程文件'}
                </p>
              </div>

              <button
                type="button"
                onClick={() => void handleClose()}
                aria-label="关闭历史与草稿"
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[5px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </header>

            {/* Export Actions Bar */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--color-border)] bg-[var(--color-paper-muted)]/60 px-6 py-2">
              <span className="text-[12px] text-[var(--color-ink-muted)]">
                导出与工程流转
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={!project}
                  onClick={onExportFountain}
                  className="inline-flex h-7 items-center gap-1.5 rounded-[4px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 text-[12px] text-[var(--color-ink)] transition-colors hover:bg-[var(--color-paper-muted)] disabled:opacity-45 cursor-pointer disabled:cursor-not-allowed"
                >
                  <FileCode2 className="h-3.5 w-3.5 text-[var(--color-ink-muted)]" />
                  Fountain
                </button>
                <button
                  type="button"
                  disabled={!project}
                  onClick={onExportPdf}
                  className="inline-flex h-7 items-center gap-1.5 rounded-[4px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 text-[12px] text-[var(--color-ink)] transition-colors hover:bg-[var(--color-paper-muted)] disabled:opacity-45 cursor-pointer disabled:cursor-not-allowed"
                >
                  <Printer className="h-3.5 w-3.5 text-[var(--color-ink-muted)]" />
                  PDF / 打印
                </button>
                <button
                  type="button"
                  disabled={!project}
                  onClick={() => void handleExportArchive()}
                  className="inline-flex h-7 items-center gap-1.5 rounded-[4px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 text-[12px] text-[var(--color-ink)] transition-colors hover:bg-[var(--color-paper-muted)] disabled:opacity-45 cursor-pointer disabled:cursor-not-allowed"
                >
                  <FileArchive className="h-3.5 w-3.5 text-[var(--color-ink-muted)]" />
                  工程归档
                </button>
                <button
                  type="button"
                  onClick={onImportArchive}
                  className="inline-flex h-7 items-center gap-1.5 rounded-[4px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 text-[12px] text-[var(--color-accent)] transition-colors hover:bg-[var(--color-accent-soft)] cursor-pointer"
                >
                  <Upload className="h-3.5 w-3.5" />
                  导入归档
                </button>
              </div>
            </div>

            {!project ? (
              <div className="flex flex-1 flex-col items-center justify-center px-8 text-center">
                <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-full border border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-accent)]">
                  <FileText className="h-5 w-5" />
                </div>
                <p className="font-display text-[18px] font-semibold text-[var(--color-ink)]">
                  尚未打开剧本项目
                </p>
                <p className="mt-1.5 max-w-[340px] text-[13px] text-[var(--color-ink-muted)]">
                  请先在开始页创建项目，或点击上方「导入归档」载入已有剧本工程。
                </p>
                <EditorialButton
                  variant="secondary"
                  size="sm"
                  icon={<Upload className="h-3.5 w-3.5" />}
                  onClick={onImportArchive}
                  className="mt-5"
                >
                  导入项目归档
                </EditorialButton>
              </div>
            ) : (
              <>
                {/* 8-Step Structured Tabs */}
                <nav
                  aria-label="八步结构切换"
                  className="flex shrink-0 gap-1 overflow-x-auto border-b border-[var(--color-border)] bg-[var(--color-surface)] px-5 py-2.5"
                >
                  {SCREENPLAY_STEPS.map((step) => {
                    const active = step.number === activeStep;
                    const done = project.doneSteps?.includes(step.number) ?? false;
                    const hasContent = Boolean(drafts[step.number]?.trim());
                    return (
                      <button
                        key={step.number}
                        type="button"
                        onClick={() => {
                          setActiveStep(step.number);
                          setThinkingText('');
                          setStreamDurationSec(null);
                        }}
                        className={`inline-flex shrink-0 items-center gap-1.5 rounded-[5px] border px-2.5 py-1.5 text-[12px] transition-colors cursor-pointer ${
                          active
                            ? 'border-[var(--color-accent)]/40 bg-[var(--color-accent-soft)] font-medium text-[var(--color-accent)]'
                            : 'border-transparent text-[var(--color-ink-muted)] hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)]'
                        }`}
                      >
                        <span className="flex h-3 w-3 items-center justify-center">
                          {done ? (
                            <Check className="h-3 w-3 text-[var(--color-ok)]" />
                          ) : hasContent ? (
                            <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-warn)]" />
                          ) : (
                            <span className="h-1 w-1 rounded-full bg-[var(--color-border-strong)]" />
                          )}
                        </span>
                        <span className="font-mono-tabular text-[11px] opacity-80">
                          {step.code}
                        </span>
                        <span className="whitespace-nowrap">{step.label}</span>
                      </button>
                    );
                  })}
                </nav>

                {/* Scrollable Body */}
                <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
                  {/* Step Title & Controls */}
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono-tabular text-[12px] font-medium text-[var(--color-accent)]">
                          {currentStepDef.code}
                        </span>
                        <h3 className="font-display text-[22px] font-semibold leading-tight text-[var(--color-ink)]">
                          {currentStepDef.label}
                        </h3>
                        {isStepDone ? <StatusPill tone="ok">已确认</StatusPill> : null}
                      </div>
                      <p className="mt-1 text-[12px] text-[var(--color-ink-muted)]">
                        {currentStepDef.subtitle} · {formatTokens(wordCount)} 字
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setVersionsOpen((v) => !v)}
                        className={`inline-flex h-8 items-center gap-1.5 rounded-[4px] border px-2.5 text-[12px] transition-colors cursor-pointer ${
                          versionsOpen
                            ? 'border-[var(--color-accent)]/40 bg-[var(--color-accent-soft)] text-[var(--color-accent)]'
                            : 'border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-ink-muted)] hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)]'
                        }`}
                      >
                        <History className="h-3.5 w-3.5" />
                        历史版本
                      </button>
                      <EditorialButton
                        variant="secondary"
                        size="sm"
                        disabled={!dirtySteps[activeStep] || isStreaming}
                        icon={<Save className="h-3.5 w-3.5" />}
                        onClick={() => void handleManualSave()}
                      >
                        保存
                      </EditorialButton>
                      <EditorialButton
                        variant="secondary"
                        size="sm"
                        loading={approving}
                        disabled={isStreaming}
                        icon={<CheckCircle2 className="h-3.5 w-3.5" />}
                        onClick={() => void handleApproveStep()}
                      >
                        {activeStep < 8 ? '确认并下一步' : '确认终稿'}
                      </EditorialButton>
                    </div>
                  </div>

                  {/* Story concept blockquote on step 1 */}
                  {activeStep === 1 && project.init?.concept ? (
                    <blockquote className="rounded-[5px] border-l-2 border-[var(--color-accent)]/60 bg-[var(--color-surface)] px-4 py-3 text-[13px] leading-[21px] text-[var(--color-ink-muted)]">
                      {project.init.concept}
                    </blockquote>
                  ) : null}

                  {/* Collapsible Version History Panel */}
                  <AnimatePresence initial={false}>
                    {versionsOpen ? (
                      <motion.section
                        initial={{ opacity: 0, height: 0 }}
                        animate={{ opacity: 1, height: 'auto' }}
                        exit={{ opacity: 0, height: 0 }}
                        transition={{ duration: 0.22, ease: DIRECTOR_EASE }}
                        className="overflow-hidden"
                      >
                        <div className="rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
                          <div className="mb-2.5 flex items-center justify-between">
                            <span className="text-[12px] font-medium text-[var(--color-ink)]">
                              版本记录 · {currentStepDef.code} {currentStepDef.label}
                            </span>
                            <button
                              type="button"
                              onClick={() => setVersionsOpen(false)}
                              className="text-[12px] text-[var(--color-ink-muted)] hover:text-[var(--color-ink)] cursor-pointer"
                            >
                              收起
                            </button>
                          </div>
                          {loadingVersions ? (
                            <div className="flex items-center gap-2 py-4 text-[12px] text-[var(--color-ink-muted)]">
                              <FilmSprocketPulse />
                              正在加载历史版本…
                            </div>
                          ) : versions.length === 0 ? (
                            <p className="py-3 text-[12px] text-[var(--color-ink-muted)]">
                              当前步骤暂无历史版本记录。
                            </p>
                          ) : (
                            <div className="max-h-[220px] space-y-2 overflow-y-auto pr-1">
                              {versions.map((ver) => (
                                <div
                                  key={ver.id}
                                  className="flex items-start justify-between gap-3 rounded-[5px] border border-[var(--color-border)] bg-[var(--color-paper)] px-3 py-2.5"
                                >
                                  <div className="min-w-0">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <span className="font-mono-tabular text-[12px] font-medium text-[var(--color-ink)]">
                                        v{ver.versionNumber}
                                      </span>
                                      {ver.isActive ? (
                                        <StatusPill tone="ok">当前</StatusPill>
                                      ) : null}
                                      {ver.label ? (
                                        <span className="truncate text-[11px] text-[var(--color-ink-muted)]">
                                          {ver.label}
                                        </span>
                                      ) : null}
                                      <span className="font-mono-tabular text-[11px] text-[var(--color-ink-muted)]">
                                        {ver.createdAt.replace('T', ' ').slice(0, 16)}
                                      </span>
                                    </div>
                                    {ver.output ? (
                                      <p className="mt-1 line-clamp-2 text-[12px] text-[var(--color-ink-muted)]">
                                        {ver.output.slice(0, 110)}
                                      </p>
                                    ) : null}
                                  </div>
                                  {!ver.isActive ? (
                                    <EditorialButton
                                      variant="secondary"
                                      size="sm"
                                      loading={restoringVersionId === ver.id}
                                      icon={<RotateCcw className="h-3 w-3" />}
                                      onClick={() => void handleRestoreVersion(ver.id)}
                                    >
                                      恢复
                                    </EditorialButton>
                                  ) : null}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </motion.section>
                    ) : null}
                  </AnimatePresence>

                  {/* Collapsible Thinking Disclosure during/after Pi generation */}
                  {isStreaming || thinkingText ? (
                    <div className="overflow-hidden rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)]">
                      <button
                        type="button"
                        onClick={() => setThinkingOpen((prev) => !prev)}
                        className="flex w-full items-center justify-between gap-2 px-3.5 py-2 text-left transition-colors hover:bg-[var(--color-paper-muted)]/60 cursor-pointer"
                        aria-expanded={thinkingOpen}
                      >
                        <div className="flex items-center gap-2">
                          {thinkingOpen ? (
                            <ChevronDown className="h-3.5 w-3.5 text-[var(--color-ink-muted)]" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5 text-[var(--color-ink-muted)]" />
                          )}
                          <span className="text-[12px] font-medium text-[var(--color-ink)]">
                            思考推演
                          </span>
                          {isStreaming ? (
                            <span className="inline-flex items-center gap-1.5 text-[12px] text-[var(--color-accent)]">
                              <FilmSprocketPulse />
                              推演中
                            </span>
                          ) : null}
                        </div>
                        {typeof streamDurationSec === 'number' && streamDurationSec > 0 ? (
                          <span className="font-mono-tabular text-[11px] text-[var(--color-ink-muted)]">
                            {streamDurationSec.toFixed(1)}s
                          </span>
                        ) : null}
                      </button>
                      {thinkingOpen ? (
                        <div className="max-h-[180px] overflow-y-auto border-t border-[var(--color-border)] bg-[var(--color-paper)] px-3.5 py-2.5">
                          <p className="whitespace-pre-wrap break-words font-mono text-[12px] leading-[19px] text-[var(--color-ink-muted)]">
                            {thinkingText || '正在展开思考脉络…'}
                            {isStreaming ? (
                              <span className="streaming-cursor" aria-hidden="true" />
                            ) : null}
                          </p>
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {/* Editorial Sheet Editor / Live Streaming Output */}
                  <div className="editorial-sheet rounded-[6px] p-5 sm:p-6">
                    {isStreaming ? (
                      <div className="script-body min-h-[280px] whitespace-pre-wrap break-words">
                        {streamingText ? (
                          <>
                            {streamingText}
                            <span className="streaming-cursor" aria-hidden="true" />
                          </>
                        ) : (
                          <div className="flex items-center gap-2.5 py-6 text-[13px] text-[var(--color-ink-muted)]">
                            <FilmSprocketPulse />
                            <span>正在起草「{currentStepDef.label}」…</span>
                          </div>
                        )}
                        <div ref={streamEndRef} />
                      </div>
                    ) : (
                      <textarea
                        value={currentContent}
                        onChange={(e) => handleContentChange(e.target.value)}
                        onKeyDown={(e) => {
                          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                            e.preventDefault();
                            void handleManualSave();
                          }
                        }}
                        rows={15}
                        placeholder={`在此编辑「${currentStepDef.label}」内容，或在下方输入修改指令交由 AI 重写与润色…`}
                        className="script-body min-h-[280px] w-full resize-y border-0 bg-transparent p-0 placeholder:text-[var(--color-ink-muted)]/55 focus:outline-none"
                      />
                    )}
                  </div>

                  {/* Cached Self-check List */}
                  {selfcheckItems.length > 0 ? (
                    <section className="overflow-hidden rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)]">
                      <button
                        type="button"
                        onClick={() => setSelfcheckOpen((v) => !v)}
                        className="flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left transition-colors hover:bg-[var(--color-paper-muted)]/60 cursor-pointer"
                        aria-expanded={selfcheckOpen}
                      >
                        <div className="flex items-center gap-2">
                          <ClipboardCheck className="h-3.5 w-3.5 text-[var(--color-accent)]" />
                          <span className="text-[12px] font-medium text-[var(--color-ink)]">
                            审校自检记录
                          </span>
                          <span className="font-mono-tabular text-[11px] text-[var(--color-ink-muted)]">
                            {selfcheckItems.length} 项
                          </span>
                        </div>
                        {selfcheckOpen ? (
                          <ChevronDown className="h-3.5 w-3.5 text-[var(--color-ink-muted)]" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5 text-[var(--color-ink-muted)]" />
                        )}
                      </button>
                      {selfcheckOpen ? (
                        <ul className="divide-y divide-[var(--color-border)] border-t border-[var(--color-border)]">
                          {selfcheckItems.map((raw, idx) => {
                            const entry = formatSelfcheckItem(raw);
                            return (
                              <li
                                key={idx}
                                className="flex items-start gap-2.5 px-4 py-2.5 text-[12px]"
                              >
                                <span
                                  className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${
                                    entry.passed === true
                                      ? 'bg-[var(--color-ok)]'
                                      : entry.passed === false
                                        ? 'bg-[var(--color-warn)]'
                                        : 'bg-[var(--color-ink-muted)]'
                                  }`}
                                />
                                <div className="min-w-0">
                                  <p className="leading-[19px] text-[var(--color-ink)]">
                                    {entry.title}
                                  </p>
                                  {entry.detail ? (
                                    <p className="mt-0.5 leading-[18px] text-[var(--color-ink-muted)]">
                                      {entry.detail}
                                    </p>
                                  ) : null}
                                </div>
                              </li>
                            );
                          })}
                        </ul>
                      ) : null}
                    </section>
                  ) : null}
                </div>

                {/* Bottom AI Regenerate / Refine Composer */}
                <footer className="shrink-0 border-t border-[var(--color-border)] bg-[var(--color-surface)] px-6 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex min-w-[200px] flex-1 items-center gap-2 rounded-[5px] border border-[var(--color-border)] bg-[var(--color-paper)] px-3 py-1">
                      <input
                        type="text"
                        value={instruction}
                        disabled={isStreaming}
                        onChange={(e) => setInstruction(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault();
                            void runPiRefine('instruct');
                          }
                        }}
                        placeholder="输入修改指令以润色当前步（回车执行）…"
                        className="min-w-0 flex-1 bg-transparent py-1 text-[13px] text-[var(--color-ink)] placeholder:text-[var(--color-ink-muted)]/65 focus:outline-none disabled:opacity-55"
                      />
                      {isStreaming ? (
                        <EditorialButton
                          variant="danger"
                          size="sm"
                          icon={<Square className="h-3 w-3 fill-current" />}
                          onClick={() => void streamHandleRef.current?.abort()}
                        >
                          中断
                        </EditorialButton>
                      ) : (
                        <EditorialButton
                          variant="primary"
                          size="sm"
                          disabled={!instruction.trim()}
                          icon={<Send className="h-3.5 w-3.5" />}
                          onClick={() => void runPiRefine('instruct')}
                        >
                          润色
                        </EditorialButton>
                      )}
                    </div>

                    {!isStreaming ? (
                      <div className="flex items-center gap-1.5">
                        <EditorialButton
                          variant="secondary"
                          size="sm"
                          icon={<Sparkles className="h-3.5 w-3.5" />}
                          onClick={() => void runPiRefine('fresh')}
                        >
                          {currentContent.trim() ? 'AI 重写' : 'AI 生成'}
                        </EditorialButton>
                        {currentContent.trim() ? (
                          <EditorialButton
                            variant="ghost"
                            size="sm"
                            onClick={() => void runPiRefine('continue')}
                          >
                            续写
                          </EditorialButton>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </footer>
              </>
            )}
          </motion.aside>
        </div>
      ) : null}
    </AnimatePresence>
  );
}
