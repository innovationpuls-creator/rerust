import { PanelRight, PanelRightClose } from 'lucide-react';
import { formatCost, thinkingLabel } from '../lib/pi';
import type { ThinkingLevel, WorkflowTab } from '../types/cineforge';

export interface WorkflowTabItem {
  id: WorkflowTab;
  label: string;
}

export const WORKFLOW_TABS: WorkflowTabItem[] = [
  { id: 'screenplay', label: '剧本工作坊' },
  { id: 'assets', label: '视觉资产' },
  { id: 'seedance', label: '分镜 Seedance' },
  { id: 'prompts', label: '图/视提示词' },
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
}: TopBarProps) {
  const modelDisplay = activeModel || activeProvider || '未配置模型';

  return (
    <header className="sticky top-0 z-30 flex h-14 shrink-0 items-center justify-between gap-4 border-b border-[#E5E0D8] bg-[#FAF8F5] px-5">
      {/* Brand mark & active project */}
      <div className="flex min-w-0 items-center gap-3">
        <button
          type="button"
          onClick={() => onSelectTab('screenplay')}
          className="flex shrink-0 items-center gap-2 text-left cursor-pointer"
        >
          <span
            className="flex h-6 w-6 items-center justify-center rounded-[4px] bg-[#8C3B2B] font-display text-[12px] font-semibold text-[#FFFFFF]"
            aria-hidden="true"
          >
            创
          </span>
          <span className="font-display text-[15px] font-semibold tracking-[0.02em] text-[#1C1917]">
            创剧
          </span>
          <span className="hidden text-[12px] tracking-[0.04em] text-[#57534E] sm:inline">
            CineForge
          </span>
        </button>

        {projectTitle ? (
          <>
            <span className="h-4 w-px shrink-0 bg-[#E5E0D8]" aria-hidden="true" />
            <span
              className="max-w-[180px] truncate text-[13px] text-[#57534E] lg:max-w-[240px]"
              title={projectTitle}
            >
              {projectTitle}
            </span>
          </>
        ) : null}
      </div>

      {/* Horizontal 5-stage navigation */}
      <nav
        aria-label="主工作流导航"
        className="flex h-full items-center gap-1 overflow-x-auto sm:gap-5"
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
                  ? 'font-medium text-[#1C1917]'
                  : 'font-normal text-[#57534E] hover:text-[#1C1917]'
              }`}
            >
              {tab.label}
              {isActive ? (
                <span
                  className="absolute right-0 bottom-0 left-0 h-[2px] bg-[#8C3B2B]"
                  aria-hidden="true"
                />
              ) : null}
            </button>
          );
        })}
      </nav>

      {/* Right progressive Pi status pill */}
      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          onClick={onToggleMarginalia}
          aria-pressed={marginaliaOpen}
          title={marginaliaOpen ? '收起 Pi 边注栏' : '展开 Pi 边注栏'}
          className={`inline-flex h-8 items-center gap-2 rounded-full border px-3 text-[12px] transition-colors cursor-pointer ${
            marginaliaOpen
              ? 'border-[#D6CFC3] bg-[#F2EFE9] text-[#1C1917]'
              : 'border-[#E5E0D8] bg-[#FFFFFF] text-[#1C1917] hover:bg-[#F2EFE9]'
          }`}
        >
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${
              isStreaming
                ? 'bg-[#8C3B2B] animate-pulse'
                : connected
                  ? 'bg-[#15803D]'
                  : 'bg-[#B45309]'
            }`}
            aria-hidden="true"
          />
          <span className="max-w-[140px] truncate font-medium">{modelDisplay}</span>
          <span className="hidden text-[#57534E] md:inline">·</span>
          <span className="hidden text-[#57534E] md:inline">
            思考深度: {thinkingLabel(thinkingLevel)}
          </span>
          <span className="hidden h-3 w-px bg-[#E5E0D8] lg:inline" aria-hidden="true" />
          <span className="hidden font-mono-tabular text-[#57534E] lg:inline">
            {formatCost(totalCostUsd)}
          </span>
          {marginaliaOpen ? (
            <PanelRightClose className="h-3.5 w-3.5 text-[#57534E]" />
          ) : (
            <PanelRight className="h-3.5 w-3.5 text-[#57534E]" />
          )}
        </button>
      </div>
    </header>
  );
}
