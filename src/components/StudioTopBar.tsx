import { useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  BookOpen,
  ChevronDown,
  FolderOpen,
  Moon,
  Plus,
  Search,
  Sparkles,
  Sun,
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
  onImportArchive: () => void;
  onOpenArchiveDrawer: () => void;
  onOpenCommandPalette: () => void;
  onTriggerAgentRun: () => void;
  agentRunning: boolean;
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
  onImportArchive,
  onOpenArchiveDrawer,
  onOpenCommandPalette,
  onTriggerAgentRun,
  agentRunning,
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

  const showProjectTabs = workspaceMode !== 'slate' && Boolean(activeProjectId);

  return (
    <header
      data-tauri-drag-region
      className={`glass-bar no-print relative z-40 flex h-12 shrink-0 select-none items-center justify-between border-b border-[var(--color-border)] pr-4 ${
        isMacTauri ? 'pl-[84px]' : 'pl-4'
      }`}
    >
      {/* Left: Brand & Project Switcher */}
      <div className="flex min-w-0 items-center gap-2.5" ref={menuRef}>
        <button
          type="button"
          onClick={onNewSlate}
          className="flex shrink-0 items-center gap-1.5 rounded-[5px] px-1.5 py-1 text-[var(--color-ink)] transition-colors hover:bg-[var(--color-paper-muted)]"
          title="创剧 CineForge — 立项开拍页"
        >
          <span className="inline-flex h-5 w-5 items-center justify-center rounded-[4px] bg-[var(--color-ink)] font-display text-[11px] font-semibold text-[var(--color-paper)]">
            创
          </span>
          <span className="font-display text-[13.5px] font-semibold tracking-tight">
            创剧
          </span>
        </button>

        {showProjectTabs && (
          <>
            <span className="h-3.5 w-px bg-[var(--color-border-strong)]" aria-hidden />
            <div className="relative min-w-0">
              <button
                type="button"
                onClick={() => setMenuOpen((prev) => !prev)}
                className="flex max-w-[230px] items-center gap-1 rounded-[5px] px-2 py-1 text-[13px] font-medium text-[var(--color-ink)] transition-colors hover:bg-[var(--color-paper-muted)]"
              >
                <span className="truncate font-display">
                  {activeProjectTitle || '未命名剧本'}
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
                    initial={{ opacity: 0, y: 6, scale: 0.98 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: 4, scale: 0.98 }}
                    transition={{ duration: 0.16, ease: DIRECTOR_EASE }}
                    className="glass-panel absolute left-0 top-[calc(100%+6px)] z-50 w-72 rounded-[8px] border border-[var(--color-border)] p-1.5 shadow-lg"
                  >
                    <div className="px-2.5 py-1.5 text-[11.5px] text-[var(--color-ink-muted)]">
                      近期作品
                    </div>
                    <div className="max-h-56 overflow-y-auto">
                      {recentProjects.length === 0 ? (
                        <div className="px-2.5 py-3 text-[12px] text-[var(--color-ink-muted)]">
                          暂无更多项目
                        </div>
                      ) : (
                        recentProjects.map((proj) => {
                          const isCurrent = proj.projectId === activeProjectId;
                          return (
                            <button
                              key={proj.projectId}
                              type="button"
                              onClick={() => {
                                setMenuOpen(false);
                                onSelectProject(proj.projectId);
                              }}
                              className={`flex w-full items-center justify-between gap-2 rounded-[5px] px-2.5 py-2 text-left text-[12.5px] transition-colors ${
                                isCurrent
                                  ? 'bg-[var(--color-accent-soft)] font-medium text-[var(--color-accent)]'
                                  : 'text-[var(--color-ink)] hover:bg-[var(--color-paper-muted)]'
                              }`}
                            >
                              <span className="flex min-w-0 items-center gap-2">
                                <FolderOpen className="h-3.5 w-3.5 shrink-0 opacity-70" />
                                <span className="truncate font-display">
                                  {proj.name || proj.concept?.slice(0, 18) || '未命名剧本'}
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
                    <div className="my-1 h-px bg-[var(--color-border)]" />
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        onNewSlate();
                      }}
                      className="flex w-full items-center gap-2 rounded-[5px] px-2.5 py-1.5 text-[12.5px] text-[var(--color-ink)] transition-colors hover:bg-[var(--color-paper-muted)]"
                    >
                      <Plus className="h-3.5 w-3.5 text-[var(--color-accent)]" />
                      新建立项
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        onImportArchive();
                      }}
                      className="flex w-full items-center gap-2 rounded-[5px] px-2.5 py-1.5 text-[12.5px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)]"
                    >
                      <Upload className="h-3.5 w-3.5" />
                      导入归档 (.cineforge.json)
                    </button>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          </>
        )}
      </div>

      {/* Center: Whisper-quiet 2-mode toggle + Script Archive trigger */}
      {showProjectTabs ? (
        <nav
          className="flex items-center gap-1 rounded-[7px] bg-[var(--color-paper-muted)]/85 p-0.5"
          aria-label="工作空间视图"
        >
          {(
            [
              { id: 'table', label: '联排桌' },
              { id: 'contact_sheet', label: '全片胶片墙' },
            ] as Array<{ id: WorkspaceMode; label: string }>
          ).map((item) => {
            const active = workspaceMode === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onChangeMode(item.id)}
                className={`relative rounded-[5px] px-3 py-1 text-[12.5px] transition-colors ${
                  active
                    ? 'font-medium text-[var(--color-ink)]'
                    : 'text-[var(--color-ink-muted)] hover:text-[var(--color-ink)]'
                }`}
              >
                {active && (
                  <motion.span
                    layoutId="studio-mode-pill"
                    transition={{ type: 'spring', stiffness: 440, damping: 34 }}
                    className="absolute inset-0 rounded-[5px] bg-[var(--color-surface)] shadow-[0_1px_2px_rgba(28,25,23,0.08)]"
                  />
                )}
                <span className="relative z-10">{item.label}</span>
              </button>
            );
          })}
          <span className="mx-0.5 h-3.5 w-px bg-[var(--color-border-strong)]/70" aria-hidden />
          <button
            type="button"
            onClick={onOpenArchiveDrawer}
            className="flex items-center gap-1 rounded-[5px] px-2.5 py-1 text-[12.5px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-surface)]/70 hover:text-[var(--color-ink)]"
            title="打开 8 步剧作档案、历史版本与导出 (⌘\)"
          >
            <BookOpen className="h-3.5 w-3.5" />
            <span>剧作档案</span>
          </button>
        </nav>
      ) : (
        <div className="hidden text-[12px] text-[var(--color-ink-muted)] sm:block">
          {recentProjects.length > 0 ? '选择一部作品继续，或立项开拍' : '胶片手稿室'}
        </div>
      )}

      {/* Right: Quick search, Agent run, Theme toggle, Pi Model Pill */}
      <div className="flex shrink-0 items-center gap-1.5">
        {showProjectTabs && (
          <>
            <button
              type="button"
              onClick={onOpenCommandPalette}
              className="hidden h-7 items-center gap-1.5 rounded-[5px] border border-[var(--color-border)] bg-[var(--color-surface)]/70 px-2 text-[11.5px] text-[var(--color-ink-muted)] transition-colors hover:border-[var(--color-border-strong)] hover:text-[var(--color-ink)] md:inline-flex"
              title="指令面板 (⌘K)"
            >
              <Search className="h-3 w-3" />
              <span className="font-mono-tabular text-[10.5px] opacity-80">⌘K</span>
            </button>

            <button
              type="button"
              onClick={onTriggerAgentRun}
              className={`inline-flex h-7 items-center gap-1.5 rounded-[5px] px-2.5 text-[12px] font-medium transition-colors ${
                agentRunning
                  ? 'bg-[var(--color-accent-soft)] text-[var(--color-accent)]'
                  : 'text-[var(--color-ink)] hover:bg-[var(--color-paper-muted)]'
              }`}
              title="启动或查看 Pi 一键制片流水线"
            >
              {agentRunning ? (
                <FilmSprocketPulse />
              ) : (
                <Sparkles className="h-3.5 w-3.5 text-[var(--color-accent)]" />
              )}
              <span>{agentRunning ? '制片中' : '一键制片'}</span>
            </button>
          </>
        )}

        <button
          type="button"
          onClick={onToggleTheme}
          className="inline-flex h-7 w-7 items-center justify-center rounded-[5px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)]"
          title={theme === 'dark' ? '切换至白昼手稿室' : '切换至暗房审片室'}
          aria-label="切换主题"
        >
          {theme === 'dark' ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
        </button>

        <button
          type="button"
          onClick={onOpenPiModal}
          className="inline-flex h-7 items-center gap-2 rounded-full border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 text-[12px] text-[var(--color-ink)] transition-colors hover:border-[var(--color-border-strong)]"
          title="模型、思考深度与账号鉴权 (⌘,)"
        >
          {isStreaming ? (
            <FilmSprocketPulse />
          ) : (
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                providerConnected ? 'bg-[var(--color-ok)]' : 'bg-[var(--color-warn)]'
              }`}
            />
          )}
          <span className="max-w-[120px] truncate font-medium">
            {shortModelName(activeModel, activeProvider)}
          </span>
          {providerConnected && (
            <span className="hidden text-[11px] text-[var(--color-ink-muted)] lg:inline">
              {THINKING_LABEL_CN[thinkingLevel]}
            </span>
          )}
        </button>
      </div>
    </header>
  );
}
