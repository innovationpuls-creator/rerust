import { useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  ChevronDown,
  Download,
  FileText,
  FolderOpen,
  History,
  Moon,
  Plus,
  Printer,
  Sun,
  Table2,
  Upload,
} from 'lucide-react';
import { DIRECTOR_EASE, FilmSprocketPulse } from '../lib/motion';
import type {
  ScreenplayProjectSummary,
  ThemeMode,
  ThinkingLevel,
  WorkspaceMode,
} from '../types/cineforge';

const THINKING_LABEL_CN: Record<ThinkingLevel, string> = {
  off: '无思考',
  minimal: '极简',
  low: '轻思考',
  medium: '中思考',
  high: '深思考',
};

export interface StudioTopBarProps {
  workspaceMode: WorkspaceMode;
  onChangeMode: (mode: WorkspaceMode) => void;
  activeProjectId: string | null;
  activeProjectTitle: string | null;
  recentProjects: ScreenplayProjectSummary[];
  onSelectProject: (projectId: string) => void;
  onNewSlate: () => void;
  onOpenArchiveDrawer: () => void;
  onExportFountain: () => void;
  onExportPdf: () => void;
  onExportCsv: () => void;
  onExportArchive: () => void;
  onImportArchive: () => void;
  agentRunning: boolean;
  onFocusAgentBar: () => void;
  theme: ThemeMode;
  onToggleTheme: () => void;
  activeModel: string | null;
  activeProvider: string | null;
  thinkingLevel: ThinkingLevel;
  providerConnected: boolean;
  isStreaming: boolean;
  onOpenPiModal: () => void;
  isMacTauri?: boolean;
}

function shortModelName(modelId: string | null, provider: string | null): string {
  if (!modelId && !provider) return '未连接模型';
  const raw = (modelId || provider || '').trim();
  if (/gpt-6-luna/i.test(raw)) return 'GPT-6 Luna';
  if (/claude/i.test(raw)) return raw.replace(/^anthropic\//i, '').replace(/-\d{8}$/, '');
  return raw.split('/').pop() || raw;
}

export function StudioTopBar({
  workspaceMode,
  onChangeMode,
  activeProjectId,
  activeProjectTitle,
  recentProjects,
  onSelectProject,
  onNewSlate,
  onOpenArchiveDrawer,
  onExportFountain,
  onExportPdf,
  onExportCsv,
  onExportArchive,
  onImportArchive,
  agentRunning,
  onFocusAgentBar,
  theme,
  onToggleTheme,
  activeModel,
  activeProvider,
  thinkingLevel,
  providerConnected,
  isStreaming,
  onOpenPiModal,
  isMacTauri = false,
}: StudioTopBarProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onEsc = () => setMenuOpen(false);
    document.addEventListener('mousedown', onOutside);
    window.addEventListener('cineforge:escape', onEsc);
    return () => {
      document.removeEventListener('mousedown', onOutside);
      window.removeEventListener('cineforge:escape', onEsc);
    };
  }, [menuOpen]);

  const showProjectChrome = workspaceMode !== 'slate' && Boolean(activeProjectId);

  const runMenuAction = (action: () => void) => {
    setMenuOpen(false);
    action();
  };

  return (
    <header
      data-tauri-drag-region
      className={`glass-bar no-print relative z-40 flex h-12 shrink-0 select-none items-center justify-between border-b border-[var(--color-border)]/80 pr-4 ${
        isMacTauri ? 'pl-[84px]' : 'pl-4'
      }`}
    >
      {/* Left: Brand mark & Project dropdown */}
      <div className="flex min-w-0 items-center gap-2" ref={menuRef}>
        <button
          type="button"
          onClick={onNewSlate}
          className="flex shrink-0 items-center gap-1.5 rounded-[5px] px-1.5 py-1 text-[var(--color-ink)] transition-colors hover:bg-[var(--color-paper-muted)]"
          title="返回开始页"
        >
          <span className="inline-flex h-5 w-5 items-center justify-center rounded-[4px] bg-[var(--color-ink)] font-display text-[11px] font-semibold text-[var(--color-paper)]">
            创
          </span>
          <span className="font-display text-[13.5px] font-semibold tracking-tight">
            创剧
          </span>
        </button>

        {showProjectChrome && (
          <>
            <span className="h-3.5 w-px bg-[var(--color-border-strong)]/80" aria-hidden />
            <div className="relative min-w-0">
              <button
                type="button"
                onClick={() => setMenuOpen((prev) => !prev)}
                className="flex max-w-[260px] items-center gap-1 rounded-[5px] px-2 py-1 text-[13px] font-medium text-[var(--color-ink)] transition-colors hover:bg-[var(--color-paper-muted)]"
              >
                <span className="truncate font-display">
                  {activeProjectTitle || '未命名故事'}
                </span>
                <ChevronDown
                  className={`h-3.5 w-3.5 shrink-0 text-[var(--color-ink-muted)] transition-transform duration-200 ${
                    menuOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>

              <AnimatePresence>
                {menuOpen && (
                  <motion.div
                    initial={{ opacity: 0, y: 6, scale: 0.985 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: 4, scale: 0.985 }}
                    transition={{ duration: 0.16, ease: DIRECTOR_EASE }}
                    className="glass-panel absolute left-0 top-[calc(100%+6px)] z-50 w-72 rounded-[8px] border border-[var(--color-border)] p-1.5 shadow-lg"
                  >
                    <div className="px-2.5 py-1.5 text-[11.5px] text-[var(--color-ink-muted)]">
                      切换作品
                    </div>
                    <div className="max-h-48 overflow-y-auto">
                      {recentProjects.length === 0 ? (
                        <div className="px-2.5 py-2.5 text-[12px] text-[var(--color-ink-muted)]">
                          暂无其他作品
                        </div>
                      ) : (
                        recentProjects.map((proj) => {
                          const isCurrent = proj.projectId === activeProjectId;
                          return (
                            <button
                              key={proj.projectId}
                              type="button"
                              onClick={() => runMenuAction(() => onSelectProject(proj.projectId))}
                              className={`flex w-full items-center justify-between gap-2 rounded-[5px] px-2.5 py-1.5 text-left text-[12.5px] transition-colors ${
                                isCurrent
                                  ? 'bg-[var(--color-accent-soft)] font-medium text-[var(--color-accent)]'
                                  : 'text-[var(--color-ink)] hover:bg-[var(--color-paper-muted)]'
                              }`}
                            >
                              <span className="flex min-w-0 items-center gap-2">
                                <FolderOpen className="h-3.5 w-3.5 shrink-0 opacity-65" />
                                <span className="truncate font-display">
                                  {proj.name || proj.concept?.slice(0, 18) || '未命名故事'}
                                </span>
                              </span>
                              {isCurrent && (
                                <span className="shrink-0 text-[11px] opacity-80">当前</span>
                              )}
                            </button>
                          );
                        })
                      )}
                    </div>

                    <div className="my-1.5 h-px bg-[var(--color-border)]" />

                    <button
                      type="button"
                      onClick={() => runMenuAction(onNewSlate)}
                      className="flex w-full items-center gap-2 rounded-[5px] px-2.5 py-1.5 text-[12.5px] text-[var(--color-ink)] transition-colors hover:bg-[var(--color-paper-muted)]"
                    >
                      <Plus className="h-3.5 w-3.5 text-[var(--color-accent)]" />
                      新建故事
                    </button>
                    <button
                      type="button"
                      onClick={() => runMenuAction(onOpenArchiveDrawer)}
                      className="flex w-full items-center gap-2 rounded-[5px] px-2.5 py-1.5 text-[12.5px] text-[var(--color-ink)] transition-colors hover:bg-[var(--color-paper-muted)]"
                    >
                      <History className="h-3.5 w-3.5 text-[var(--color-ink-muted)]" />
                      8 步草稿与历史版本
                    </button>

                    <div className="my-1.5 h-px bg-[var(--color-border)]" />

                    <div className="px-2.5 py-1 text-[11.5px] text-[var(--color-ink-muted)]">
                      导出
                    </div>
                    <button
                      type="button"
                      onClick={() => runMenuAction(onExportFountain)}
                      className="flex w-full items-center gap-2 rounded-[5px] px-2.5 py-1.5 text-[12.5px] text-[var(--color-ink)] transition-colors hover:bg-[var(--color-paper-muted)]"
                    >
                      <FileText className="h-3.5 w-3.5 text-[var(--color-ink-muted)]" />
                      导出 Fountain
                    </button>
                    <button
                      type="button"
                      onClick={() => runMenuAction(onExportPdf)}
                      className="flex w-full items-center gap-2 rounded-[5px] px-2.5 py-1.5 text-[12.5px] text-[var(--color-ink)] transition-colors hover:bg-[var(--color-paper-muted)]"
                    >
                      <Printer className="h-3.5 w-3.5 text-[var(--color-ink-muted)]" />
                      打印或 PDF
                    </button>
                    <button
                      type="button"
                      onClick={() => runMenuAction(onExportCsv)}
                      className="flex w-full items-center gap-2 rounded-[5px] px-2.5 py-1.5 text-[12.5px] text-[var(--color-ink)] transition-colors hover:bg-[var(--color-paper-muted)]"
                    >
                      <Table2 className="h-3.5 w-3.5 text-[var(--color-ink-muted)]" />
                      导出分镜 CSV
                    </button>
                    <button
                      type="button"
                      onClick={() => runMenuAction(onExportArchive)}
                      className="flex w-full items-center gap-2 rounded-[5px] px-2.5 py-1.5 text-[12.5px] text-[var(--color-ink)] transition-colors hover:bg-[var(--color-paper-muted)]"
                    >
                      <Download className="h-3.5 w-3.5 text-[var(--color-ink-muted)]" />
                      导出工程归档
                    </button>

                    <div className="my-1.5 h-px bg-[var(--color-border)]" />

                    <button
                      type="button"
                      onClick={() => runMenuAction(onImportArchive)}
                      className="flex w-full items-center gap-2 rounded-[5px] px-2.5 py-1.5 text-[12.5px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)]"
                    >
                      <Upload className="h-3.5 w-3.5" />
                      导入归档
                    </button>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          </>
        )}
      </div>

      {/* Center: Calm 2-tab pill (only inside a project) */}
      {showProjectChrome && (
        <div className="flex items-center gap-2">
          <nav
            className="flex items-center gap-0.5 rounded-full bg-[var(--color-paper-muted)]/90 p-0.5"
            aria-label="视图切换"
          >
            {(
              [
                { id: 'table', label: '工作台' },
                { id: 'contact_sheet', label: '全片总览' },
              ] as Array<{ id: WorkspaceMode; label: string }>
            ).map((item) => {
              const active = workspaceMode === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onChangeMode(item.id)}
                  className={`relative rounded-full px-3.5 py-1 text-[12.5px] transition-colors ${
                    active
                      ? 'font-medium text-[var(--color-ink)]'
                      : 'text-[var(--color-ink-muted)] hover:text-[var(--color-ink)]'
                  }`}
                >
                  {active && (
                    <motion.span
                      layoutId="studio-mode-pill"
                      transition={{ type: 'spring', stiffness: 440, damping: 34 }}
                      className="absolute inset-0 rounded-full bg-[var(--color-surface)] shadow-[0_1px_2px_rgba(28,25,23,0.08)]"
                    />
                  )}
                  <span className="relative z-10">{item.label}</span>
                </button>
              );
            })}
          </nav>

          {agentRunning && (
            <button
              type="button"
              onClick={onFocusAgentBar}
              className="inline-flex h-6 items-center gap-1.5 rounded-full bg-[var(--color-accent-soft)] px-2.5 text-[11.5px] font-medium text-[var(--color-accent)] transition-opacity hover:opacity-85"
              title="查看生成进度"
            >
              <FilmSprocketPulse />
              <span>生成中</span>
            </button>
          )}
        </div>
      )}

      {/* Right: Theme toggle & quiet model pill */}
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={onToggleTheme}
          className="inline-flex h-7 w-7 items-center justify-center rounded-full text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)]"
          title={theme === 'dark' ? '切换为浅色纸面' : '切换为深色暗房'}
          aria-label="切换主题"
        >
          {theme === 'dark' ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
        </button>

        <button
          type="button"
          onClick={onOpenPiModal}
          className="inline-flex h-7 items-center gap-1.5 rounded-full border border-[var(--color-border)] bg-[var(--color-surface)]/90 px-3 text-[12px] text-[var(--color-ink)] transition-colors hover:border-[var(--color-border-strong)]"
          title="模型与账号设置 (⌘,)"
        >
          {isStreaming ? (
            <FilmSprocketPulse />
          ) : (
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                providerConnected ? 'bg-[var(--color-ok)]' : 'bg-[var(--color-warn)]'
              }`}
            />
          )}
          <span className="max-w-[130px] truncate font-medium">
            {shortModelName(activeModel, activeProvider)}
          </span>
          {providerConnected && (
            <span className="hidden text-[11px] text-[var(--color-ink-muted)] sm:inline">
              · {THINKING_LABEL_CN[thinkingLevel]}
            </span>
          )}
        </button>
      </div>
    </header>
  );
}
