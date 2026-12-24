import { Moon, PanelRight, PanelRightClose, Sun } from 'lucide-react';
import { formatCost, thinkingLabel } from '../lib/pi';
import type { ThemeMode, ThinkingLevel, WorkflowTab } from '../types/cineforge';

export interface WorkflowTabItem {
  id: WorkflowTab;
  label: string;
}

export const WORKFLOW_TABS: WorkflowTabItem[] = [
  { id: 'screenplay', label: '剧本工作坊' },
  { id: 'assets', label: '视觉资产' },
  { id: 'seedance', label: '分镜 Seedance' },
  { id: 'prompts', label: '图/视提示词' },
  { id: 'agent', label: '制片 Agent' },
  { id: 'models', label: '模型与鉴权' },
];

export interface TopBarProps {
  activeTab: WorkflowTab;
  onSelectTab: (tab: WorkflowTab) => void;
  projectTitle?: string | null;
  activeModel?: string | null;
  activeProvider?: string | null;
  thinkingLevel: ThinkingLevel;
  totalCostUsd?: number;
  connected?: boolean;
  isStreaming?: boolean;
  marginaliaOpen: boolean;
  onToggleMarginalia: () => void;
  theme?: ThemeMode;
  onToggleTheme?: () => void;
}

export function TopBar({
  activeTab,
  onSelectTab,
  projectTitle,
  activeModel,
  activeProvider,
  thinkingLevel,
  totalCostUsd = 0,
  connected = false,
  isStreaming = false,
  marginaliaOpen,
  onToggleMarginalia,
  theme = 'light',
  onToggleTheme,
}: TopBarProps) {
  const modelDisplay = activeModel || activeProvider || '未配置模型';
  const isDark = theme === 'dark';

  return (
    <header
      data-print-hide
      className="no-print sticky top-0 z-30 flex h-14 shrink-0 items-center justify-between gap-4 border-b border-paper-border bg-paper px-5 print:hidden"
    >
      {/* Brand mark & active project */}
      <div className="flex min-w-0 items-center gap-3">
        <button
          type="button"
          onClick={() => onSelectTab('screenplay')}
          className="flex shrink-0 items-center gap-2 text-left cursor-pointer"
        >
          <span
            className="flex h-6 w-6 items-center justify-center rounded-[4px] bg-accent font-display text-[12px] font-semibold text-white"
            aria-hidden="true"
          >
            创
          </span>
          <span className="font-display text-[15px] font-semibold tracking-[0.02em] text-ink">
            创剧
          </span>
          <span className="hidden text-[12px] tracking-[0.04em] text-ink-muted sm:inline">
            CineForge
          </span>
        </button>

        {projectTitle ? (
          <>
            <span className="h-4 w-px shrink-0 bg-paper-border" aria-hidden="true" />
            <span
              className="max-w-[160px] truncate text-[13px] text-ink-muted lg:max-w-[220px]"
              title={projectTitle}
            >
              {projectTitle}
            </span>
          </>
        ) : null}
      </div>

      {/* Horizontal 6-stage navigation (⌘1–6) */}
      <nav
        aria-label="主工作流导航"
        className="flex h-full items-center gap-1 overflow-x-auto sm:gap-4 lg:gap-5"
      >
        {WORKFLOW_TABS.map((tab) => {
          const isActive = tab.id === activeTab;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => onSelectTab(tab.id)}
              aria-current={isActive ? 'page' : undefined}
              className={`relative flex h-full shrink-0 items-center px-1.5 text-[13px] whitespace-nowrap transition-colors cursor-pointer ${
                isActive
                  ? 'font-medium text-ink'
                  : 'font-normal text-ink-muted hover:text-ink'
              }`}
            >
              {tab.label}
              {isActive ? (
                <span
                  className="absolute right-0 bottom-0 left-0 h-[2px] bg-accent"
                  aria-hidden="true"
                />
              ) : null}
            </button>
          );
        })}
      </nav>

      {/* Right progressive controls: theme toggle + Pi status pill */}
      <div className="flex shrink-0 items-center gap-2">
        {onToggleTheme ? (
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={isDark ? '切换到暖纸亮色主题' : '切换到暗房深色主题'}
            title={isDark ? '切换到暖纸亮色主题' : '切换到暗房深色主题'}
            className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-paper-border bg-surface text-ink-muted transition-colors hover:bg-paper-muted hover:text-ink cursor-pointer"
          >
            {isDark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
          </button>
        ) : null}

        <button
          type="button"
          onClick={onToggleMarginalia}
          aria-pressed={marginaliaOpen}
          title={marginaliaOpen ? '收起 Pi 边注栏 (⌘\\)' : '展开 Pi 边注栏 (⌘\\)'}
          className={`inline-flex h-8 items-center gap-2 rounded-full border px-3 text-[12px] transition-colors cursor-pointer ${
            marginaliaOpen
              ? 'border-border-strong bg-paper-muted text-ink'
              : 'border-paper-border bg-surface text-ink hover:bg-paper-muted'
          }`}
        >
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${
              isStreaming
                ? 'bg-accent animate-pulse'
                : connected
                  ? 'bg-ok'
                  : 'bg-warn'
            }`}
            aria-hidden="true"
          />
          <span className="max-w-[130px] truncate font-medium">{modelDisplay}</span>
          <span className="hidden text-ink-muted xl:inline">·</span>
          <span className="hidden text-ink-muted xl:inline">
            思考深度: {thinkingLabel(thinkingLevel)}
          </span>
          <span className="hidden h-3 w-px bg-paper-border lg:inline" aria-hidden="true" />
          <span className="hidden font-mono-tabular text-ink-muted lg:inline">
            {formatCost(totalCostUsd)}
          </span>
          {marginaliaOpen ? (
            <PanelRightClose className="h-3.5 w-3.5 text-ink-muted" />
          ) : (
            <PanelRight className="h-3.5 w-3.5 text-ink-muted" />
          )}
        </button>
      </div>
    </header>
  );
}
