import { ArrowRightLeft, KeyRound, Settings2, ShieldCheck } from 'lucide-react';
import { formatCost, formatTokens, providerBadgeLabel } from '../lib/pi';
import type {
  PiModelInfo,
  PiProviderInfo,
  PiUsageSummary,
  ThinkingLevel,
} from '../types/cineforge';
import { SectionLabel, StatusPill, ThinkingDisclosure } from './EditorialPrimitives';

const THINKING_OPTIONS: Array<{ value: ThinkingLevel; label: string }> = [
  { value: 'off', label: 'Off' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
];

export interface PiMarginaliaProps {
  open: boolean;
  providers: PiProviderInfo[];
  models: PiModelInfo[];
  activeProvider?: string | null;
  activeModel?: string | null;
  thinkingLevel: ThinkingLevel;
  onChangeThinkingLevel: (level: ThinkingLevel) => void;
  onChangeModel: (provider: string, modelId: string) => void;
  streamThinking?: string;
  isStreaming?: boolean;
  thinkingDurationSec?: number | null;
  usageSummary?: PiUsageSummary | null;
  lastTokens?: number;
  lastCostUsd?: number;
  onOpenModelsView: () => void;
  handoffNotice?: string | null;
}

export function PiMarginalia({
  open,
  providers,
  models,
  activeProvider,
  activeModel,
  thinkingLevel,
  onChangeThinkingLevel,
  onChangeModel,
  streamThinking = '',
  isStreaming = false,
  thinkingDurationSec,
  usageSummary,
  lastTokens,
  lastCostUsd,
  onOpenModelsView,
  handoffNotice,
}: PiMarginaliaProps) {
  if (!open) return null;

  const connectedProviders = providers.filter((p) => p.connected);
  const displayProviders = connectedProviders.length > 0 ? connectedProviders : providers.slice(0, 4);
  const selectedKey = activeProvider && activeModel ? `${activeProvider}::${activeModel}` : '';

  const groupedModels = models.reduce<Record<string, PiModelInfo[]>>((acc, model) => {
    const groupKey = model.provider || activeProvider || 'default';
    if (!acc[groupKey]) acc[groupKey] = [];
    acc[groupKey].push(model);
    return acc;
  }, {});

  const totalTokens = usageSummary?.totalTokens ?? 0;
  const totalCostUsd = usageSummary?.totalCostUsd ?? 0;

  return (
    <aside
      aria-label="Pi 边注与推理控制"
      className="flex h-full w-[320px] shrink-0 flex-col border-l border-[#E5E0D8] bg-[#F2EFE9]"
    >
      {/* Header */}
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-[#E5E0D8] px-4">
        <div className="flex items-center gap-2">
          <Settings2 className="h-3.5 w-3.5 text-[#57534E]" />
          <span className="text-[12px] font-medium tracking-[0.04em] text-[#1C1917]">
            Pi 创作边注
          </span>
        </div>
        {isStreaming ? (
          <StatusPill tone="accent" dot>
            生成中
          </StatusPill>
        ) : (
          <StatusPill tone={connectedProviders.length > 0 ? 'ok' : 'warn'} dot>
            {connectedProviders.length > 0 ? `${connectedProviders.length} 已连接` : '待配置'}
          </StatusPill>
        )}
      </div>

      {/* Scrollable controls */}
      <div className="flex-1 space-y-6 overflow-y-auto px-4 py-5">
        {/* Live Thinking Disclosure */}
        <section className="space-y-2">
          <SectionLabel>思考过程</SectionLabel>
          <ThinkingDisclosure
            thinking={streamThinking}
            isStreaming={isStreaming}
            durationSec={thinkingDurationSec}
            defaultOpen={isStreaming || streamThinking.length > 0}
          />
        </section>

        {/* Thinking Depth segmented control */}
        <section className="space-y-2.5">
          <SectionLabel>思考深度</SectionLabel>
          <div
            role="radiogroup"
            aria-label="思考深度"
            className="grid grid-cols-4 rounded-[4px] border border-[#E5E0D8] bg-[#FAF8F5] p-0.5"
          >
            {THINKING_OPTIONS.map((opt) => {
              const active =
                thinkingLevel === opt.value ||
                (opt.value === 'low' && thinkingLevel === 'minimal');
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => onChangeThinkingLevel(opt.value)}
                  className={`h-7 rounded-[3px] text-[12px] font-medium transition-colors cursor-pointer ${
                    active
                      ? 'bg-[#FFFFFF] text-[#8C3B2B] shadow-[0_1px_2px_rgba(28,25,23,0.06)] border border-[#E5E0D8]'
                      : 'border border-transparent text-[#57534E] hover:text-[#1C1917]'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
          <p className="text-[12px] leading-[18px] text-[#57534E]">
            调整当前任务的推理预算；更高深度适合结构拆解与分镜审校。
          </p>
        </section>

        {/* Cross-Provider Handoff model switcher */}
        <section className="space-y-2.5">
          <SectionLabel
            action={
              <span className="inline-flex items-center gap-1 text-[12px] text-[#57534E]">
                <ArrowRightLeft className="h-3 w-3" />
                保留上下文
              </span>
            }
          >
            跨模型交接
          </SectionLabel>
          <div className="space-y-2">
            <select
              aria-label="切换模型"
              value={selectedKey}
              disabled={models.length === 0 && !activeModel}
              onChange={(e) => {
                const value = e.target.value;
                const sep = value.indexOf('::');
                if (sep > 0) {
                  onChangeModel(value.slice(0, sep), value.slice(sep + 2));
                }
              }}
              className="h-9 w-full rounded-[4px] border border-[#E5E0D8] bg-[#FFFFFF] px-3 text-[13px] text-[#1C1917] focus:border-[#8C3B2B]"
            >
              {models.length === 0 ? (
                <option value={selectedKey}>
                  {activeModel ? `${activeProvider ?? ''} · ${activeModel}` : '尚未加载可用模型'}
                </option>
              ) : (
                Object.entries(groupedModels).map(([providerId, group]) => {
                  const providerName =
                    providers.find((p) => p.id === providerId)?.name || providerId;
                  return (
                    <optgroup key={providerId} label={providerName}>
                      {group.map((model) => (
                        <option
                          key={`${model.provider}::${model.id}`}
                          value={`${model.provider}::${model.id}`}
                        >
                          {model.name || model.id}
                        </option>
                      ))}
                    </optgroup>
                  );
                })
              )}
            </select>
            {handoffNotice ? (
              <p className="rounded-[4px] border border-[#E5E0D8] bg-[#FAF8F5] px-2.5 py-1.5 text-[12px] leading-[18px] text-[#57534E]">
                {handoffNotice}
              </p>
            ) : (
              <p className="text-[12px] leading-[18px] text-[#57534E]">
                中途切换服务商或模型时，当前稿件上下文将自动交接延续。
              </p>
            )}
          </div>
        </section>

        {/* Compact Provider & Auth status */}
        <section className="space-y-2.5">
          <SectionLabel
            action={
              <button
                type="button"
                onClick={onOpenModelsView}
                className="text-[12px] font-medium text-[#8C3B2B] hover:underline cursor-pointer"
              >
                管理
              </button>
            }
          >
            模型与鉴权
          </SectionLabel>

          <div className="divide-y divide-[#E5E0D8] rounded-[6px] border border-[#E5E0D8] bg-[#FAF8F5]">
            {displayProviders.length === 0 ? (
              <div className="px-3 py-3 text-[12px] text-[#57534E]">
                尚未检测到可用服务商，请前往「模型与鉴权」配置订阅或密钥。
              </div>
            ) : (
              displayProviders.slice(0, 6).map((provider) => {
                const isOAuth = provider.authType === 'oauth';
                const isActive = provider.id === activeProvider;
                return (
                  <div
                    key={provider.id}
                    className="flex items-center justify-between gap-2 px-3 py-2"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      {isOAuth && provider.connected ? (
                        <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-[#15803D]" />
                      ) : (
                        <KeyRound className="h-3.5 w-3.5 shrink-0 text-[#57534E]" />
                      )}
                      <span
                        className={`truncate text-[12px] ${
                          isActive ? 'font-medium text-[#1C1917]' : 'text-[#57534E]'
                        }`}
                      >
                        {provider.name}
                      </span>
                    </div>
                    <StatusPill
                      tone={
                        !provider.connected
                          ? 'neutral'
                          : isOAuth
                            ? 'ok'
                            : 'info'
                      }
                      className="shrink-0 px-2 py-0 text-[11px]"
                    >
                      {provider.connected
                        ? isOAuth
                          ? 'OAuth 订阅登录'
                          : providerBadgeLabel(provider)
                        : '未连接'}
                    </StatusPill>
                  </div>
                );
              })
            )}
          </div>

          <button
            type="button"
            onClick={onOpenModelsView}
            className="flex h-8 w-full items-center justify-center rounded-[4px] border border-[#E5E0D8] bg-[#FFFFFF] text-[12px] font-medium text-[#1C1917] transition-colors hover:bg-[#FAF8F5] cursor-pointer"
          >
            打开完整「模型与鉴权」设置
          </button>
        </section>
      </div>

      {/* Bottom-pinned Token & Cost ledger readout */}
      <div className="shrink-0 border-t border-[#E5E0D8] bg-[#FAF8F5] px-4 py-3.5">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-[12px] font-medium text-[#57534E]">Token 与费用</span>
          <span className="font-mono-tabular text-[12px] text-[#57534E]">USD</span>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <div className="text-[12px] text-[#57534E]">累计 Token</div>
            <div className="font-mono-tabular text-[15px] font-medium text-[#1C1917]">
              {formatTokens(totalTokens)}
            </div>
          </div>
          <div className="text-right">
            <div className="text-[12px] text-[#57534E]">累计费用</div>
            <div className="font-mono-tabular text-[15px] font-medium text-[#1C1917]">
              {formatCost(totalCostUsd)}
            </div>
          </div>
        </div>
        {typeof lastTokens === 'number' && lastTokens > 0 ? (
          <div className="mt-2.5 flex items-center justify-between border-t border-[#E5E0D8] pt-2 text-[12px] text-[#57534E]">
            <span>最近一轮</span>
            <span className="font-mono-tabular">
              {formatTokens(lastTokens)} tok · {formatCost(lastCostUsd ?? 0)}
            </span>
          </div>
        ) : null}
      </div>
    </aside>
  );
}
