import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, ArrowRight } from 'lucide-react';
import { PiMarginalia } from './components/PiMarginalia';
import { TopBar } from './components/TopBar';
import {
  getProjects,
  getRecentScriptTasks,
  getVersion,
  isTauri,
  piGetAuthStatus,
  piGetUsageSummary,
  piListModels,
  piListProviders,
  piSaveDefaults,
  piStatus,
  screenplayListRecentProjects,
} from './lib/tauri';
import type {
  PiAuthStatus,
  PiModelInfo,
  PiProviderInfo,
  PiSidecarStatus,
  PiUsageSummary,
  ScreenplayProjectSummary,
  ThinkingLevel,
  WorkflowTab,
} from './types/cineforge';
import { MediaPromptsView } from './views/MediaPromptsView';
import { ModelsAuthView } from './views/ModelsAuthView';
import { ScreenplayWorkshop } from './views/ScreenplayWorkshop';
import { SeedanceStoryboardView } from './views/SeedanceStoryboardView';
import { VisualAssetsView } from './views/VisualAssetsView';

interface ToastState {
  message: string;
  tone: 'ok' | 'warn' | 'error' | 'info';
}

export function App() {
  const [activeTab, setActiveTab] = useState<WorkflowTab>('screenplay');
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [activeProjectTitle, setActiveProjectTitle] = useState<string | null>(null);
  const [recentScreenplayProjects, setRecentScreenplayProjects] = useState<
    ScreenplayProjectSummary[]
  >([]);
  const [appVersion, setAppVersion] = useState<string>('3.0.0');

  // Pi SDK state
  const [sidecarStatus, setSidecarStatus] = useState<PiSidecarStatus | null>(null);
  const [authStatus, setAuthStatus] = useState<PiAuthStatus | null>(null);
  const [providers, setProviders] = useState<PiProviderInfo[]>([]);
  const [models, setModels] = useState<PiModelInfo[]>([]);
  const [activeProvider, setActiveProvider] = useState<string | null>(null);
  const [activeModel, setActiveModel] = useState<string | null>(null);
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel>('medium');
  const [temperature, setTemperature] = useState<number>(0.7);
  const [usageSummary, setUsageSummary] = useState<PiUsageSummary | null>(null);

  // Streaming & marginalia state
  const [marginaliaOpen, setMarginaliaOpen] = useState<boolean>(true);
  const [isStreaming, setIsStreaming] = useState<boolean>(false);
  const [streamThinking, setStreamThinking] = useState<string>('');
  const [thinkingDurationSec, setThinkingDurationSec] = useState<number | null>(null);
  const [lastTokens, setLastTokens] = useState<number | undefined>(undefined);
  const [lastCostUsd, setLastCostUsd] = useState<number | undefined>(undefined);
  const [handoffNotice, setHandoffNotice] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);

  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback(
    (message: string, tone: ToastState['tone'] = 'info') => {
      setToast({ message, tone });
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = window.setTimeout(() => setToast(null), 3200);
    },
    []
  );

  const refreshUsage = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const summary = await piGetUsageSummary();
      setUsageSummary(summary);
    } catch {
      // Ignore if table not initialized yet
    }
  }, []);

  const refreshScreenplayProjects = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const list = await screenplayListRecentProjects(20);
      setRecentScreenplayProjects(list);
    } catch {
      setRecentScreenplayProjects([]);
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
    const mergedProviders =
      provRes.length > 0 ? provRes : authRes?.providers ?? [];
    setProviders(mergedProviders);
    setAuthStatus(authRes);

    const connected = mergedProviders.filter((p) => p.connected);
    const resolvedProvider =
      authRes?.activeProvider || connected[0]?.id || null;
    setActiveProvider(resolvedProvider);

    const resolvedThinking = authRes?.thinkingLevel || 'medium';
    setThinkingLevel(resolvedThinking);
    if (typeof authRes?.temperature === 'number') {
      setTemperature(authRes.temperature);
    }

    // Load models for connected providers (or active provider)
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

    await refreshUsage();
  }, [refreshUsage]);

  useEffect(() => {
    if (!isTauri()) return;
    void (async () => {
      const [, , tasks, spList, ver] = await Promise.all([
        refreshPiState(),
        getProjects().catch(() => []),
        getRecentScriptTasks().catch(() => []),
        screenplayListRecentProjects(20).catch(() => []),
        getVersion().catch(() => '3.0.0'),
      ]);

      setAppVersion(ver || '3.0.0');
      setRecentScreenplayProjects(spList);

      if (spList.length > 0) {
        setActiveProjectId(spList[0].projectId);
        setActiveProjectTitle(spList[0].name || spList[0].concept || '未命名剧本');
      }
      if (tasks.length > 0) {
        setActiveTaskId(tasks[0].taskId);
        if (spList.length === 0) {
          setActiveProjectTitle(tasks[0].projectName || '未命名剧本');
        }
      }
    })();
  }, [refreshPiState]);

  const anyConnected = useMemo(
    () => providers.some((p) => p.connected) || Boolean(authStatus?.providers?.some((p) => p.connected)),
    [authStatus, providers]
  );

  const handleChangeDefaults = useCallback(
    async (next: {
      activeProvider: string;
      activeModel: string;
      thinkingLevel: ThinkingLevel;
      temperature: number;
    }) => {
      const providerChanged =
        activeProvider !== next.activeProvider || activeModel !== next.activeModel;
      setActiveProvider(next.activeProvider);
      setActiveModel(next.activeModel);
      setThinkingLevel(next.thinkingLevel);
      setTemperature(next.temperature);

      if (providerChanged) {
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

  const handleChangeThinking = useCallback(
    (level: ThinkingLevel) => {
      setThinkingLevel(level);
      if (activeProvider && activeModel && isTauri()) {
        void piSaveDefaults({
          activeProvider,
          activeModel,
          thinkingLevel: level,
          temperature,
        }).catch(() => {});
      }
    },
    [activeModel, activeProvider, temperature]
  );

  const handleChangeModel = useCallback(
    (provider: string, modelId: string) => {
      void handleChangeDefaults({
        activeProvider: provider,
        activeModel: modelId,
        thinkingLevel,
        temperature,
      });
    },
    [handleChangeDefaults, temperature, thinkingLevel]
  );

  const handleStreamStateChange = useCallback(
    (state: {
      isStreaming: boolean;
      thinking: string;
      durationSec?: number | null;
      lastTokens?: number;
      lastCostUsd?: number;
    }) => {
      setIsStreaming(state.isStreaming);
      setStreamThinking(state.thinking);
      if (state.durationSec !== undefined) setThinkingDurationSec(state.durationSec);
      if (state.lastTokens !== undefined) setLastTokens(state.lastTokens);
      if (state.lastCostUsd !== undefined) setLastCostUsd(state.lastCostUsd);
    },
    []
  );

  const showSetupBanner =
    activeTab !== 'models' &&
    isTauri() &&
    ((sidecarStatus && !sidecarStatus.running) || !anyConnected);

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[#FAF8F5] text-[#1C1917]">
      <TopBar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        projectTitle={activeProjectTitle}
        activeModel={activeModel}
        activeProvider={activeProvider}
        thinkingLevel={thinkingLevel}
        totalCostUsd={usageSummary?.totalCostUsd ?? 0}
        connected={anyConnected && Boolean(sidecarStatus?.running ?? isTauri())}
        isStreaming={isStreaming}
        marginaliaOpen={marginaliaOpen}
        onToggleMarginalia={() => setMarginaliaOpen((prev) => !prev)}
      />

      {/* Calm inline banner when Pi sidecar isn't connected or no provider is configured */}
      {showSetupBanner ? (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[#E5E0D8] bg-[#F5EBE8] px-5 py-2 text-[12px] text-[#1C1917]">
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[#8C3B2B]" />
            <span className="truncate">
              {sidecarStatus && !sidecarStatus.running
                ? `Pi 推理引擎尚未就绪${sidecarStatus.error ? `（${sidecarStatus.error}）` : ''}，请检查本地 Node 环境或模型配置。`
                : '尚未连接任何模型服务商。可使用 Claude / ChatGPT / GitHub Copilot 订阅登录，或填入自有 API Key。'}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setActiveTab('models')}
            className="inline-flex shrink-0 items-center gap-1 font-medium text-[#8C3B2B] hover:underline cursor-pointer"
          >
            前往模型与鉴权
            <ArrowRight className="h-3 w-3" />
          </button>
        </div>
      ) : null}

      {/* Main workspace shell: [Active View | Optional 320px PiMarginalia] */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {activeTab === 'screenplay' ? (
          <ScreenplayWorkshop
            activeProjectId={activeProjectId}
            activeTaskId={activeTaskId}
            onSelectProject={(pid, title) => {
              setActiveProjectId(pid);
              if (title !== undefined) setActiveProjectTitle(title);
            }}
            onTaskFinalized={(taskId, pid, title) => {
              setActiveTaskId(taskId);
              if (pid) setActiveProjectId(pid);
              if (title) setActiveProjectTitle(title);
            }}
            onNavigateTab={setActiveTab}
            recentProjects={recentScreenplayProjects}
            onRefreshProjects={refreshScreenplayProjects}
            activeProvider={activeProvider}
            activeModel={activeModel}
            thinkingLevel={thinkingLevel}
            temperature={temperature}
            providerConnected={anyConnected}
            onStreamStateChange={handleStreamStateChange}
            onRefreshUsage={refreshUsage}
            onToast={showToast}
          />
        ) : null}

        {activeTab === 'assets' ? (
          <VisualAssetsView
            activeTaskId={activeTaskId}
            onSelectTask={(tid, title) => {
              setActiveTaskId(tid);
              if (title) setActiveProjectTitle(title);
            }}
            onNavigateTab={setActiveTab}
            activeProvider={activeProvider}
            activeModel={activeModel}
            thinkingLevel={thinkingLevel}
            temperature={temperature}
            providerConnected={anyConnected}
            onStreamStateChange={handleStreamStateChange}
            onRefreshUsage={refreshUsage}
            onToast={showToast}
          />
        ) : null}

        {activeTab === 'seedance' ? (
          <SeedanceStoryboardView
            activeTaskId={activeTaskId}
            onSelectTask={(tid, title) => {
              setActiveTaskId(tid);
              if (title) setActiveProjectTitle(title);
            }}
            onNavigateTab={setActiveTab}
            activeProvider={activeProvider}
            activeModel={activeModel}
            thinkingLevel={thinkingLevel}
            temperature={temperature}
            providerConnected={anyConnected}
            onStreamStateChange={handleStreamStateChange}
            onRefreshUsage={refreshUsage}
            onToast={showToast}
          />
        ) : null}

        {activeTab === 'prompts' ? (
          <MediaPromptsView
            activeProjectId={activeProjectId}
            onNavigateTab={setActiveTab}
            activeProvider={activeProvider}
            activeModel={activeModel}
            thinkingLevel={thinkingLevel}
            temperature={temperature}
            providerConnected={anyConnected}
            onStreamStateChange={handleStreamStateChange}
            onRefreshUsage={refreshUsage}
            onToast={showToast}
          />
        ) : null}

        {activeTab === 'models' ? (
          <ModelsAuthView
            sidecarStatus={sidecarStatus}
            providers={providers}
            models={models}
            activeProvider={activeProvider}
            activeModel={activeModel}
            thinkingLevel={thinkingLevel}
            temperature={temperature}
            usageSummary={usageSummary}
            onChangeDefaults={handleChangeDefaults}
            onRefreshAll={refreshPiState}
            onToast={showToast}
          />
        ) : null}

        <PiMarginalia
          open={marginaliaOpen}
          providers={providers}
          models={models}
          activeProvider={activeProvider}
          activeModel={activeModel}
          thinkingLevel={thinkingLevel}
          onChangeThinkingLevel={handleChangeThinking}
          onChangeModel={handleChangeModel}
          streamThinking={streamThinking}
          isStreaming={isStreaming}
          thinkingDurationSec={thinkingDurationSec}
          usageSummary={usageSummary}
          lastTokens={lastTokens}
          lastCostUsd={lastCostUsd}
          onOpenModelsView={() => setActiveTab('models')}
          handoffNotice={handoffNotice}
        />
      </div>

      {/* Subtle archival toast */}
      {toast ? (
        <div
          role="status"
          aria-live="polite"
          className={`fixed right-5 bottom-5 z-50 flex items-center gap-2 rounded-[6px] border px-3.5 py-2 text-[12px] shadow-[0_8px_24px_rgba(28,25,23,0.08)] ${
            toast.tone === 'ok'
              ? 'border-[#BBF7D0] bg-[#DCFCE7] text-[#15803D]'
              : toast.tone === 'warn'
                ? 'border-[#FDE68A] bg-[#FEF3C7] text-[#B45309]'
                : toast.tone === 'error'
                  ? 'border-[#FECACA] bg-[#FEE2E2] text-[#B91C1C]'
                  : 'border-[#E5E0D8] bg-[#FFFFFF] text-[#1C1917]'
          }`}
        >
          <span>{toast.message}</span>
        </div>
      ) : null}

      {/* Quiet version mark for screen readers / dev */}
      <span className="sr-only">CineForge v{appVersion}</span>
    </div>
  );
}

export default App;
