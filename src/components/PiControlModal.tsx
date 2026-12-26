import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Activity,
  ArrowRightLeft,
  CheckCircle2,
  Cpu,
  Download,
  ExternalLink,
  Film,
  Image as ImageIcon,
  KeyRound,
  LogOut,
  RefreshCw,
  Save,
  Search,
  ShieldCheck,
  Sparkles,
  Unplug,
  X,
} from 'lucide-react';
import {
  DIRECTOR_EASE,
  FilmSprocketPulse,
  MODAL_VARIANTS,
} from '../lib/motion';
import { formatCost, formatTokens, providerBadgeLabel } from '../lib/pi';
import {
  isTauri,
  openExternal,
  piImportLegacySettings,
  piMediaGetConfig,
  piMediaListModels,
  piMediaSaveConfig,
  piOAuthStart,
  piOAuthStatus,
  piOAuthSubmit,
  piRemoveAuth,
  piSaveApiKey,
  piTestProvider,
} from '../lib/tauri';
import type {
  MediaConfig,
  MediaModelOption,
  PiModelInfo,
  PiOAuthSession,
  PiProviderInfo,
  PiSidecarStatus,
  PiUsageSummary,
  ThinkingLevel,
} from '../types/cineforge';

export type PiModalSection = 'model' | 'auth' | 'media';

export interface PiControlModalProps {
  open: boolean;
  onClose: () => void;
  initialSection?: 'model' | 'auth' | 'media';
  sidecarStatus: PiSidecarStatus | null;
  providers: PiProviderInfo[];
  models: PiModelInfo[];
  activeProvider: string | null;
  activeModel: string | null;
  thinkingLevel: ThinkingLevel;
  temperature: number;
  usageSummary: PiUsageSummary | null;
  handoffNotice: string | null;
  onChangeDefaults: (next: {
    activeProvider: string;
    activeModel: string;
    thinkingLevel: ThinkingLevel;
    temperature: number;
  }) => Promise<void>;
  onRefreshAll: () => Promise<void>;
  onMediaConfigSaved: (config: MediaConfig) => void;
  onToast: (message: string, tone?: 'ok' | 'warn' | 'error' | 'info') => void;
}

const SECTION_TABS: Array<{
  id: PiModalSection;
  label: string;
  icon: typeof Cpu;
}> = [
  { id: 'model', label: '模型与思考', icon: Cpu },
  { id: 'auth', label: '账号与鉴权', icon: ShieldCheck },
  { id: 'media', label: '生图与视频引擎', icon: ImageIcon },
];

const OAUTH_META: Record<string, { label: string; subtitle: string }> = {
  anthropic: {
    label: 'Anthropic Claude',
    subtitle: '使用 Claude Pro / Max 订阅账号授权登录',
  },
  'openai-codex': {
    label: 'OpenAI Codex',
    subtitle: '使用 ChatGPT Plus / Pro 订阅账号授权',
  },
  'github-copilot': {
    label: 'GitHub Copilot',
    subtitle: '通过 GitHub 设备码接入 Copilot 模型',
  },
};

const DEFAULT_OAUTH_ORDER = ['anthropic', 'openai-codex', 'github-copilot'];

const THINKING_LEVELS: Array<{ value: ThinkingLevel; label: string; hint: string }> = [
  { value: 'off', label: '关', hint: '直出结果，响应最快' },
  { value: 'minimal', label: '极简', hint: '轻度校验结构与逻辑' },
  { value: 'low', label: '低', hint: '适合对白润色与短场改写' },
  { value: 'medium', label: '中', hint: '均衡推演节奏与镜头语言' },
  { value: 'high', label: '高', hint: '适合全片构架与深度拆解' },
];

interface KeyFormState {
  apiKey: string;
  baseUrl: string;
  defaultModel: string;
}

interface TestState {
  loading: boolean;
  ok?: boolean;
  latencyMs?: number;
  error?: string;
}

interface MediaModelFetchState {
  loading: boolean;
  models: MediaModelOption[];
  fetched: boolean;
  totalCount: number;
  endpointUsed?: string | null;
  error?: string | null;
  filter: string;
}

const INITIAL_MEDIA_FETCH_STATE: MediaModelFetchState = {
  loading: false,
  models: [],
  fetched: false,
  totalCount: 0,
  endpointUsed: null,
  error: null,
  filter: '',
};

const IMAGE_PROVIDER_OPTIONS = [
  { value: 'openai', label: 'OpenAI 兼容' },
  { value: 'google', label: 'Google Imagen' },
  { value: 'custom', label: '自定义端点' },
];

const VIDEO_PROVIDER_OPTIONS = [
  { value: 'openai', label: 'OpenAI 兼容' },
  { value: 'custom', label: '自定义端点' },
];

function formatMediaModelLabel(option: MediaModelOption): string {
  const name = option.name?.trim();
  if (name && name !== option.id) {
    return `${name} · ${option.id}`;
  }
  return option.id;
}

interface MediaEngineCardProps {
  kind: 'image' | 'video';
  title: string;
  icon: typeof ImageIcon;
  provider: string;
  providerOptions: Array<{ value: string; label: string }>;
  onProviderChange: (value: string) => void;
  endpoint: string;
  onEndpointChange: (value: string) => void;
  hasSavedKey: boolean;
  apiKeyInput: string;
  apiKeyPlaceholder: string;
  onApiKeyChange: (value: string) => void;
  onClearSavedKey: () => void;
  model: string;
  modelPlaceholder: string;
  onModelChange: (value: string) => void;
  fetchState: MediaModelFetchState;
  onFetchModels: () => void;
  onFilterChange: (value: string) => void;
}

function MediaEngineCard({
  kind,
  title,
  icon: Icon,
  provider,
  providerOptions,
  onProviderChange,
  endpoint,
  onEndpointChange,
  hasSavedKey,
  apiKeyInput,
  apiKeyPlaceholder,
  onApiKeyChange,
  onClearSavedKey,
  model,
  modelPlaceholder,
  onModelChange,
  fetchState,
  onFetchModels,
  onFilterChange,
}: MediaEngineCardProps) {
  const isImage = kind === 'image';
  const showFilter = fetchState.models.length > 12;
  const normalizedFilter = fetchState.filter.trim().toLowerCase();

  const totalRecommendedCount = useMemo(
    () => fetchState.models.filter((m) => Boolean(m.recommended)).length,
    [fetchState.models]
  );

  const filteredModels = useMemo(() => {
    if (!normalizedFilter) return fetchState.models;
    return fetchState.models.filter(
      (m) =>
        m.id.toLowerCase().includes(normalizedFilter) ||
        (m.name || '').toLowerCase().includes(normalizedFilter) ||
        (m.ownedBy || '').toLowerCase().includes(normalizedFilter)
    );
  }, [fetchState.models, normalizedFilter]);

  const recommendedModels = useMemo(
    () => filteredModels.filter((m) => Boolean(m.recommended)),
    [filteredModels]
  );

  const otherModels = useMemo(
    () => filteredModels.filter((m) => !m.recommended),
    [filteredModels]
  );

  const trimmedModel = model.trim();
  const hasModelInFiltered =
    !trimmedModel || filteredModels.some((m) => m.id === trimmedModel);

  const providerId = `media-${kind}-provider`;
  const endpointId = `media-${kind}-endpoint`;
  const apiKeyId = `media-${kind}-apikey`;
  const filterId = `media-${kind}-model-filter`;
  const selectId = `media-${kind}-model-select`;
  const modelInputId = `media-${kind}-model-input`;

  return (
    <div className="flex flex-col space-y-3 rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Icon className="h-4 w-4 text-[var(--color-accent)]" />
          <h4 className="font-display text-[15px] font-semibold text-[var(--color-ink)]">
            {title}
          </h4>
        </div>
        <Pill tone={hasSavedKey ? 'ok' : 'neutral'} dot>
          {hasSavedKey ? '已保存密钥' : '未配置密钥'}
        </Pill>
      </div>

      <div className="space-y-3">
        {/* 1. 服务商 */}
        <div>
          <label
            htmlFor={providerId}
            className="mb-1 block text-[11.5px] font-medium text-[var(--color-ink-muted)]"
          >
            服务商
          </label>
          <select
            id={providerId}
            value={provider}
            onChange={(e) => onProviderChange(e.target.value)}
            className="h-9 w-full rounded-[5px] border border-[var(--color-border)] bg-[var(--color-paper)] px-2.5 text-[12.5px] text-[var(--color-ink)] focus:border-[var(--color-accent)]"
          >
            {providerOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        {/* 2. Base URL */}
        <div>
          <label
            htmlFor={endpointId}
            className="mb-1 block text-[11.5px] font-medium text-[var(--color-ink-muted)]"
          >
            Base URL
          </label>
          <input
            id={endpointId}
            type="text"
            value={endpoint}
            onChange={(e) => onEndpointChange(e.target.value)}
            placeholder="https://api.openai.com/v1 或任意兼容端点"
            className="h-9 w-full rounded-[5px] border border-[var(--color-border)] bg-[var(--color-paper)] px-2.5 font-mono text-[12px] text-[var(--color-ink)] focus:border-[var(--color-accent)]"
          />
        </div>

        {/* 3. API Key */}
        <div>
          <div className="mb-1 flex items-center justify-between gap-2">
            <label
              htmlFor={apiKeyId}
              className="text-[11.5px] font-medium text-[var(--color-ink-muted)]"
            >
              API Key（留空复用已保存密钥）
            </label>
            {hasSavedKey ? (
              <button
                type="button"
                onClick={onClearSavedKey}
                className="shrink-0 text-[11px] text-[var(--color-danger)] hover:underline cursor-pointer"
              >
                清除密钥
              </button>
            ) : null}
          </div>
          <input
            id={apiKeyId}
            type="password"
            value={apiKeyInput}
            onChange={(e) => onApiKeyChange(e.target.value)}
            placeholder={
              hasSavedKey ? '已保存 ••••••••（输入以替换）' : apiKeyPlaceholder
            }
            className="h-9 w-full rounded-[5px] border border-[var(--color-border)] bg-[var(--color-paper)] px-2.5 font-mono text-[12px] text-[var(--color-ink)] focus:border-[var(--color-accent)]"
          />
        </div>

        {/* 4. 模型选择 */}
        <div className="space-y-2 border-t border-[var(--color-border)] pt-3">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor={fetchState.models.length > 0 ? selectId : modelInputId}
              className="text-[11.5px] font-medium text-[var(--color-ink-muted)]"
            >
              模型选择
            </label>
            <button
              type="button"
              disabled={fetchState.loading}
              onClick={onFetchModels}
              className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[5px] border border-[var(--color-border)] bg-[var(--color-paper)] px-2.5 text-[11.5px] font-medium text-[var(--color-ink)] transition-colors hover:border-[var(--color-accent)]/50 hover:text-[var(--color-accent)] disabled:opacity-70 cursor-pointer"
            >
              {fetchState.loading ? (
                <>
                  <FilmSprocketPulse label="正在拉取可用模型" />
                  <span>拉取中…</span>
                </>
              ) : (
                <>
                  <RefreshCw className="h-3 w-3" />
                  <span>拉取可用模型</span>
                </>
              )}
            </button>
          </div>

          {showFilter ? (
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--color-ink-muted)]" />
              <input
                id={filterId}
                type="text"
                value={fetchState.filter}
                onChange={(e) => onFilterChange(e.target.value)}
                placeholder="筛选模型名称或 ID…"
                aria-label={`筛选${isImage ? '图像' : '视频'}模型`}
                className="h-8 w-full rounded-[5px] border border-[var(--color-border)] bg-[var(--color-paper)] pl-8 pr-7 text-[12px] text-[var(--color-ink)] placeholder:text-[var(--color-ink-muted)]/80 focus:border-[var(--color-accent)]"
              />
              {fetchState.filter ? (
                <button
                  type="button"
                  aria-label="清空筛选"
                  onClick={() => onFilterChange('')}
                  className="absolute right-2 top-1/2 inline-flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded text-[var(--color-ink-muted)] hover:text-[var(--color-ink)] cursor-pointer"
                >
                  <X className="h-3 w-3" />
                </button>
              ) : null}
            </div>
          ) : null}

          {fetchState.models.length > 0 ? (
            <select
              id={selectId}
              value={trimmedModel}
              onChange={(e) => {
                if (e.target.value) {
                  onModelChange(e.target.value);
                }
              }}
              aria-label={`选择${isImage ? '图像' : '视频'}模型`}
              className="h-9 w-full rounded-[5px] border border-[var(--color-border)] bg-[var(--color-paper)] px-2.5 text-[12.5px] text-[var(--color-ink)] focus:border-[var(--color-accent)]"
            >
              {!trimmedModel ? <option value="">请选择可用模型…</option> : null}
              {!hasModelInFiltered ? (
                <option value={trimmedModel}>{`${trimmedModel}（当前输入）`}</option>
              ) : null}
              {filteredModels.length === 0 ? (
                <option value="" disabled>
                  无匹配“{fetchState.filter.trim()}”的模型
                </option>
              ) : null}
              {recommendedModels.length > 0 ? (
                <optgroup label={isImage ? '推荐图像模型' : '推荐视频模型'}>
                  {recommendedModels.map((opt) => (
                    <option key={`rec::${opt.id}`} value={opt.id}>
                      {formatMediaModelLabel(opt)}
                    </option>
                  ))}
                </optgroup>
              ) : null}
              {otherModels.length > 0 ? (
                <optgroup label="全部可用模型">
                  {otherModels.map((opt) => (
                    <option key={`all::${opt.id}`} value={opt.id}>
                      {formatMediaModelLabel(opt)}
                    </option>
                  ))}
                </optgroup>
              ) : null}
            </select>
          ) : null}

          <input
            id={modelInputId}
            type="text"
            value={model}
            onChange={(e) => onModelChange(e.target.value)}
            placeholder={modelPlaceholder}
            aria-label={`${isImage ? '图像' : '视频'}模型 ID`}
            className="h-9 w-full rounded-[5px] border border-[var(--color-border)] bg-[var(--color-paper)] px-2.5 font-mono text-[12px] text-[var(--color-ink)] focus:border-[var(--color-accent)]"
          />

          {fetchState.error ? (
            <p className="text-[11.5px] leading-[17px] text-[var(--color-danger)]">
              {fetchState.error}
            </p>
          ) : fetchState.fetched && fetchState.models.length === 0 ? (
            <p
              className="text-[11.5px] leading-[17px] text-[var(--color-warn)]"
              title={fetchState.endpointUsed || undefined}
            >
              端点未返回可用模型，可直接在上方手动输入模型 ID
            </p>
          ) : fetchState.fetched && fetchState.models.length > 0 ? (
            <p
              className="flex items-center gap-1.5 text-[11.5px] leading-[17px] text-[var(--color-ink-muted)]"
              title={fetchState.endpointUsed || undefined}
            >
              <CheckCircle2 className="h-3 w-3 shrink-0 text-[var(--color-ok)]" />
              <span>
                已拉取{' '}
                <span className="font-mono-tabular font-medium text-[var(--color-ink)]">
                  {fetchState.totalCount}
                </span>{' '}
                个模型
                {totalRecommendedCount > 0 ? `（推荐 ${totalRecommendedCount} 个）` : ''}
                {normalizedFilter ? ` · 匹配 ${filteredModels.length} 个` : ''}
              </span>
            </p>
          ) : (
            <p className="text-[11.5px] leading-[17px] text-[var(--color-ink-muted)]">
              填写端点与密钥后点击拉取，也可直接输入自定义模型 ID。
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

function formatExpiry(expiresAt: number | string | null | undefined): string {
  if (!expiresAt) return '';
  const ts = typeof expiresAt === 'number' ? expiresAt : Date.parse(expiresAt);
  if (!Number.isFinite(ts)) return '';
  return new Date(ts).toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
}

function statusPillClasses(tone: 'ok' | 'warn' | 'info' | 'neutral' | 'danger'): string {
  switch (tone) {
    case 'ok':
      return 'bg-[var(--color-ok-soft)] text-[var(--color-ok)]';
    case 'warn':
      return 'bg-[var(--color-warn-soft)] text-[var(--color-warn)]';
    case 'info':
      return 'bg-[var(--color-info-soft)] text-[var(--color-info)]';
    case 'danger':
      return 'bg-[var(--color-danger-soft)] text-[var(--color-danger)]';
    default:
      return 'bg-[var(--color-paper-muted)] text-[var(--color-ink-muted)]';
  }
}

function statusDotClasses(tone: 'ok' | 'warn' | 'info' | 'neutral' | 'danger'): string {
  switch (tone) {
    case 'ok':
      return 'bg-[var(--color-ok)]';
    case 'warn':
      return 'bg-[var(--color-warn)]';
    case 'info':
      return 'bg-[var(--color-info)]';
    case 'danger':
      return 'bg-[var(--color-danger)]';
    default:
      return 'bg-[var(--color-ink-muted)]';
  }
}

function Pill({
  tone = 'neutral',
  dot = false,
  children,
}: {
  tone?: 'ok' | 'warn' | 'info' | 'neutral' | 'danger';
  dot?: boolean;
  children: React.ReactNode;
}) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-[11.5px] font-medium leading-[17px] ${statusPillClasses(tone)}`}
    >
      {dot ? (
        <span
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusDotClasses(tone)}`}
          aria-hidden="true"
        />
      ) : null}
      {children}
    </span>
  );
}

export function PiControlModal({
  open,
  onClose,
  initialSection = 'model',
  sidecarStatus,
  providers,
  models,
  activeProvider,
  activeModel,
  thinkingLevel,
  temperature,
  usageSummary,
  handoffNotice,
  onChangeDefaults,
  onRefreshAll,
  onMediaConfigSaved,
  onToast,
}: PiControlModalProps) {
  const [section, setSection] = useState<PiModalSection>(initialSection);
  const [refreshing, setRefreshing] = useState(false);

  // Auth tab state
  const [providerQuery, setProviderQuery] = useState('');
  const [keyForms, setKeyForms] = useState<Record<string, KeyFormState>>({});
  const [savingProvider, setSavingProvider] = useState<string | null>(null);
  const [confirmDisconnectId, setConfirmDisconnectId] = useState<string | null>(null);
  const [testStates, setTestStates] = useState<Record<string, TestState>>({});
  const [importingLegacy, setImportingLegacy] = useState(false);

  // OAuth sessions
  const [oauthSessions, setOauthSessions] = useState<Record<string, PiOAuthSession>>({});
  const [oauthInputs, setOauthInputs] = useState<Record<string, string>>({});
  const pollTimersRef = useRef<Record<string, number>>({});

  // Media tab state
  const [mediaConfig, setMediaConfig] = useState<MediaConfig | null>(null);
  const [imageProvider, setImageProvider] = useState('openai');
  const [imageEndpoint, setImageEndpoint] = useState('');
  const [imageModel, setImageModel] = useState('gpt-image-1');
  const [imageKeyInput, setImageKeyInput] = useState('');
  const [videoProvider, setVideoProvider] = useState('openai');
  const [videoEndpoint, setVideoEndpoint] = useState('');
  const [videoModel, setVideoModel] = useState('sora');
  const [videoKeyInput, setVideoKeyInput] = useState('');
  const [savingMedia, setSavingMedia] = useState(false);
  const [loadingMedia, setLoadingMedia] = useState(false);
  const [mediaModelFetch, setMediaModelFetch] = useState<
    Record<'image' | 'video', MediaModelFetchState>
  >({
    image: INITIAL_MEDIA_FETCH_STATE,
    video: INITIAL_MEDIA_FETCH_STATE,
  });

  // Sync active tab when modal opens
  useEffect(() => {
    if (open) {
      setSection(initialSection || 'model');
    }
  }, [open, initialSection]);

  // Close on Esc / global escape event
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    const onEscapeEvent = () => onClose();
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('cineforge:escape', onEscapeEvent);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('cineforge:escape', onEscapeEvent);
    };
  }, [open, onClose]);

  // Load media config when modal opens
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoadingMedia(true);
    void piMediaGetConfig()
      .then((cfg) => {
        if (cancelled) return;
        setMediaConfig(cfg);
        if (cfg.imageProvider) setImageProvider(cfg.imageProvider);
        setImageEndpoint(cfg.imageEndpoint ?? '');
        if (cfg.imageModel) setImageModel(cfg.imageModel);
        if (cfg.videoProvider) setVideoProvider(cfg.videoProvider);
        setVideoEndpoint(cfg.videoEndpoint ?? '');
        if (cfg.videoModel) setVideoModel(cfg.videoModel);
      })
      .catch(() => {
        // Ignore preview mode / unloaded engine errors
      })
      .finally(() => {
        if (!cancelled) setLoadingMedia(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  // Cleanup polling timers on unmount
  useEffect(() => {
    const timers = pollTimersRef.current;
    return () => {
      Object.values(timers).forEach((id) => window.clearInterval(id));
    };
  }, []);

  const stopPolling = useCallback((providerId: string) => {
    const timer = pollTimersRef.current[providerId];
    if (timer) {
      window.clearInterval(timer);
      delete pollTimersRef.current[providerId];
    }
  }, []);

  const startPolling = useCallback(
    (providerId: string, sessionId: string) => {
      stopPolling(providerId);
      pollTimersRef.current[providerId] = window.setInterval(() => {
        void piOAuthStatus(sessionId)
          .then(async (snapshot) => {
            setOauthSessions((prev) => ({ ...prev, [providerId]: snapshot }));
            if (snapshot.status === 'completed') {
              stopPolling(providerId);
              await onRefreshAll();
              onToast(`${providerId} 订阅登录成功`, 'ok');
            } else if (snapshot.status === 'error') {
              stopPolling(providerId);
              onToast(snapshot.error || `${providerId} 授权失败`, 'error');
            }
          })
          .catch(() => {
            stopPolling(providerId);
          });
      }, 1200);
    },
    [onRefreshAll, onToast, stopPolling]
  );

  const handleManualRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefreshAll();
      onToast('已刷新引擎状态与模型列表', 'info');
    } catch (err) {
      onToast(`刷新失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setRefreshing(false);
    }
  };

  const handleStartOAuth = async (providerId: string) => {
    try {
      const session = await piOAuthStart(providerId);
      setOauthSessions((prev) => ({ ...prev, [providerId]: session }));
      if (session.authUrl) {
        await openExternal(session.authUrl);
      }
      if (session.sessionId) {
        startPolling(providerId, session.sessionId);
      }
    } catch (err) {
      onToast(`启动 OAuth 失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleSubmitOAuth = async (providerId: string, sessionId: string) => {
    const input = (oauthInputs[providerId] || '').trim();
    if (!input) {
      onToast('请输入授权码或回调链接', 'warn');
      return;
    }
    try {
      await piOAuthSubmit(sessionId, input);
      setOauthInputs((prev) => ({ ...prev, [providerId]: '' }));
      onToast('已提交授权码，正在完成校验…', 'info');
    } catch (err) {
      onToast(`提交授权码失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleDisconnect = async (providerId: string) => {
    if (confirmDisconnectId !== providerId) {
      setConfirmDisconnectId(providerId);
      return;
    }
    setConfirmDisconnectId(null);
    try {
      await piRemoveAuth(providerId);
      stopPolling(providerId);
      setOauthSessions((prev) => {
        const next = { ...prev };
        delete next[providerId];
        return next;
      });
      await onRefreshAll();
      onToast(`已断开 ${providerId} 连接`, 'info');
    } catch (err) {
      onToast(`断开连接失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const updateForm = (providerId: string, patch: Partial<KeyFormState>) => {
    setKeyForms((prev) => ({
      ...prev,
      [providerId]: {
        apiKey: prev[providerId]?.apiKey ?? '',
        baseUrl: prev[providerId]?.baseUrl ?? '',
        defaultModel: prev[providerId]?.defaultModel ?? '',
        ...patch,
      },
    }));
  };

  const handleSaveKey = async (provider: PiProviderInfo) => {
    const form = keyForms[provider.id];
    const apiKey = (form?.apiKey || '').trim();
    if (!apiKey && provider.id !== 'custom') {
      onToast('请输入 API Key', 'warn');
      return;
    }
    setSavingProvider(provider.id);
    try {
      await piSaveApiKey({
        provider: provider.id,
        apiKey: apiKey || 'local-no-key',
        baseUrl: form?.baseUrl?.trim() || undefined,
        defaultModel: form?.defaultModel?.trim() || undefined,
      });
      updateForm(provider.id, { apiKey: '' });
      await onRefreshAll();
      onToast(`已保存 ${provider.name} 凭据`, 'ok');
    } catch (err) {
      onToast(`保存密钥失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setSavingProvider(null);
    }
  };

  const handleTestKey = async (provider: PiProviderInfo) => {
    const form = keyForms[provider.id];
    const resolvedModelId =
      form?.defaultModel?.trim() ||
      (provider.id === activeProvider ? activeModel : null) ||
      provider.defaultModel ||
      undefined;
    setTestStates((prev) => ({ ...prev, [provider.id]: { loading: true } }));
    try {
      const res = await piTestProvider({
        provider: provider.id,
        modelId: resolvedModelId,
        apiKey: form?.apiKey?.trim() || undefined,
        baseUrl: form?.baseUrl?.trim() || provider.baseUrl || undefined,
      });
      setTestStates((prev) => ({
        ...prev,
        [provider.id]: {
          loading: false,
          ok: res.ok,
          latencyMs: res.latencyMs,
          error: res.error || undefined,
        },
      }));
      if (res.ok) {
        onToast(`${provider.name} 连通正常（${res.latencyMs ?? 0}ms）`, 'ok');
      } else {
        onToast(`${provider.name} 连接失败：${res.error || '请检查密钥或端点'}`, 'error');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setTestStates((prev) => ({
        ...prev,
        [provider.id]: { loading: false, ok: false, error: msg },
      }));
      onToast(`测试失败：${msg}`, 'error');
    }
  };

  const handleImportLegacy = async () => {
    setImportingLegacy(true);
    try {
      const res = await piImportLegacySettings();
      if (res.imported) {
        await onRefreshAll();
        onToast(`已导入旧版配置（${res.provider || ''} ${res.model || ''}）`, 'ok');
      } else {
        onToast(res.reason || res.error || '未检测到可导入的旧版密钥配置', 'info');
      }
    } catch (err) {
      onToast(`导入失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setImportingLegacy(false);
    }
  };

  const handleSaveMediaConfig = async () => {
    setSavingMedia(true);
    try {
      const res = await piMediaSaveConfig({
        imageProvider,
        imageEndpoint: imageEndpoint.trim(),
        imageModel: imageModel.trim(),
        ...(imageKeyInput.trim() ? { imageKey: imageKeyInput.trim() } : {}),
        videoProvider,
        videoEndpoint: videoEndpoint.trim(),
        videoModel: videoModel.trim(),
        ...(videoKeyInput.trim() ? { videoKey: videoKeyInput.trim() } : {}),
      });
      setMediaConfig(res.config);
      setImageKeyInput('');
      setVideoKeyInput('');
      onMediaConfigSaved(res.config);
      onToast('生图与视频引擎配置已保存', 'ok');
    } catch (err) {
      onToast(`保存失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setSavingMedia(false);
    }
  };

  const handleClearMediaKey = async (target: 'image' | 'video') => {
    setSavingMedia(true);
    try {
      const res = await piMediaSaveConfig(
        target === 'image' ? { imageKey: '' } : { videoKey: '' }
      );
      setMediaConfig(res.config);
      onMediaConfigSaved(res.config);
      onToast(`已清除${target === 'image' ? '生图' : '生视频'} API Key`, 'info');
    } catch (err) {
      onToast(`清除失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setSavingMedia(false);
    }
  };

  const handleFetchMediaModels = async (kind: 'image' | 'video') => {
    const isImage = kind === 'image';
    const provider = isImage ? imageProvider : videoProvider;
    const endpoint = (isImage ? imageEndpoint : videoEndpoint).trim();
    const apiKey = (isImage ? imageKeyInput : videoKeyInput).trim();
    const label = isImage ? '图像' : '视频';

    setMediaModelFetch((prev) => ({
      ...prev,
      [kind]: {
        ...prev[kind],
        loading: true,
        error: null,
      },
    }));

    if (!isTauri()) {
      const previewMsg = '当前为浏览器预览模式，请在桌面端拉取模型，或手动输入模型 ID';
      setMediaModelFetch((prev) => ({
        ...prev,
        [kind]: {
          ...prev[kind],
          loading: false,
          fetched: true,
          models: [],
          totalCount: 0,
          error: previewMsg,
        },
      }));
      onToast(previewMsg, 'warn');
      return;
    }

    try {
      const res = await piMediaListModels({
        kind,
        provider: provider || undefined,
        endpoint: endpoint || undefined,
        apiKey: apiKey || undefined,
      });

      if (!res.ok) {
        const errMsg = res.error || `拉取${label}模型失败，请检查 Base URL 与 API Key`;
        setMediaModelFetch((prev) => ({
          ...prev,
          [kind]: {
            ...prev[kind],
            loading: false,
            fetched: true,
            models: [],
            totalCount: 0,
            endpointUsed: res.endpointUsed ?? null,
            error: errMsg,
          },
        }));
        onToast(errMsg, 'error');
        return;
      }

      const list = Array.isArray(res.models) ? res.models : [];
      const total = typeof res.totalCount === 'number' ? res.totalCount : list.length;
      const recommended = list.filter((m) => Boolean(m.recommended));

      setMediaModelFetch((prev) => ({
        ...prev,
        [kind]: {
          loading: false,
          fetched: true,
          models: list,
          totalCount: total,
          endpointUsed: res.endpointUsed ?? null,
          error: null,
          filter: '',
        },
      }));

      // Only auto-fill when the current model ID input is empty
      if (recommended.length > 0) {
        if (isImage) {
          setImageModel((prev) => (prev.trim() ? prev : recommended[0].id));
        } else {
          setVideoModel((prev) => (prev.trim() ? prev : recommended[0].id));
        }
      }

      if (list.length === 0) {
        onToast(`${label}端点已响应，但未返回可用模型，可手动输入模型 ID`, 'info');
      } else {
        const recHint = recommended.length > 0 ? `（推荐 ${recommended.length} 个）` : '';
        onToast(`已拉取 ${total} 个${label}模型${recHint}`, 'ok');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errMsg = `拉取${label}模型失败：${msg}`;
      setMediaModelFetch((prev) => ({
        ...prev,
        [kind]: {
          ...prev[kind],
          loading: false,
          fetched: true,
          models: [],
          totalCount: 0,
          error: errMsg,
        },
      }));
      onToast(errMsg, 'error');
    }
  };

  const groupedModels = useMemo(() => {
    return models.reduce<Record<string, PiModelInfo[]>>((acc, m) => {
      const key = m.provider || activeProvider || 'default';
      if (!acc[key]) acc[key] = [];
      acc[key].push(m);
      return acc;
    }, {});
  }, [models, activeProvider]);

  const selectedModelValue =
    activeProvider && activeModel ? `${activeProvider}::${activeModel}` : '';

  const hasSelectedModelInList = useMemo(
    () =>
      Boolean(
        activeProvider &&
          activeModel &&
          models.some((m) => m.provider === activeProvider && m.id === activeModel)
      ),
    [activeModel, activeProvider, models]
  );

  const connectedProviders = useMemo(
    () => providers.filter((p) => p.connected),
    [providers]
  );

  const oauthCards = useMemo(() => {
    const discoveredOAuth = providers.filter((p) => p.supportsOAuth);
    if (discoveredOAuth.length > 0) {
      return discoveredOAuth.map((p) => {
        const id = p.oauthProviderId || p.id;
        const meta = OAUTH_META[id] ?? OAUTH_META[p.id];
        return {
          targetId: id,
          label: meta?.label || p.name,
          subtitle: meta?.subtitle || `通过 OAuth 授权连接 ${p.name}`,
          info: p,
        };
      });
    }
    return DEFAULT_OAUTH_ORDER.map((id) => ({
      targetId: id,
      label: OAUTH_META[id]?.label || id,
      subtitle: OAUTH_META[id]?.subtitle || `通过 OAuth 授权连接 ${id}`,
      info: providers.find((p) => p.id === id || p.oauthProviderId === id),
    }));
  }, [providers]);

  const filteredProviders = useMemo(() => {
    const q = providerQuery.trim().toLowerCase();
    if (!q) return providers;
    return providers.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q) ||
        (p.defaultModel || '').toLowerCase().includes(q)
    );
  }, [providers, providerQuery]);

  const activeThinkingHint =
    THINKING_LEVELS.find((l) => l.value === thinkingLevel)?.hint || '';

  return (
    <AnimatePresence>
      {open ? (
        <motion.div
          key="pi-control-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18, ease: DIRECTOR_EASE }}
          onClick={onClose}
          className="no-print fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[4px] sm:p-6"
          role="dialog"
          aria-modal="true"
          aria-label="Pi 创作引擎控制台"
        >
          <motion.div
            key="pi-control-panel"
            variants={MODAL_VARIANTS}
            initial="initial"
            animate="animate"
            exit="exit"
            onClick={(e) => e.stopPropagation()}
            className="glass-panel flex max-h-[88vh] w-full max-w-[920px] flex-col overflow-hidden rounded-[10px] border border-[var(--color-border)] shadow-2xl"
          >
            {/* Header */}
            <div className="flex shrink-0 items-center justify-between gap-4 border-b border-[var(--color-border)] px-6 py-4">
              <div className="min-w-0">
                <div className="flex items-center gap-2.5">
                  <h2 className="font-display text-[19px] font-semibold tracking-tight text-[var(--color-ink)]">
                    Pi 引擎控制台
                  </h2>
                  <Pill tone={sidecarStatus?.running ? 'ok' : 'warn'} dot>
                    {sidecarStatus?.running
                      ? `已就绪${sidecarStatus.port ? ` :${sidecarStatus.port}` : ''}`
                      : '未连接'}
                  </Pill>
                </div>
                <p className="mt-0.5 text-[12.5px] text-[var(--color-ink-muted)]">
                  模型路由、思考深度、本地凭据与图像视频生成服务统一管理，密钥仅存本机。
                </p>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleManualRefresh()}
                  disabled={refreshing}
                  className="inline-flex h-8 items-center gap-1.5 rounded-[5px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 text-[12px] font-medium text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)] disabled:opacity-50 cursor-pointer"
                  title="刷新引擎状态与模型列表"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                  <span>刷新</span>
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="关闭控制台"
                  className="inline-flex h-8 w-8 items-center justify-center rounded-[5px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)] cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            {/* Tab bar */}
            <div
              role="tablist"
              aria-label="控制台分区"
              className="flex shrink-0 items-center gap-1 border-b border-[var(--color-border)] bg-[var(--color-paper-muted)]/45 px-6"
            >
              {SECTION_TABS.map((tab) => {
                const Icon = tab.icon;
                const active = section === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setSection(tab.id)}
                    className={`relative inline-flex items-center gap-1.5 px-3 py-2.5 text-[13px] font-medium transition-colors cursor-pointer ${
                      active
                        ? 'text-[var(--color-accent)]'
                        : 'text-[var(--color-ink-muted)] hover:text-[var(--color-ink)]'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    <span>{tab.label}</span>
                    {tab.id === 'auth' && connectedProviders.length > 0 ? (
                      <span className="ml-0.5 rounded-full bg-[var(--color-ok-soft)] px-1.5 py-[1px] font-mono-tabular text-[10.5px] font-medium text-[var(--color-ok)]">
                        {connectedProviders.length}
                      </span>
                    ) : null}
                    {active ? (
                      <motion.span
                        layoutId="pi-modal-tab-underline"
                        transition={{ duration: 0.22, ease: DIRECTOR_EASE }}
                        className="absolute inset-x-2 bottom-0 h-[2px] rounded-full bg-[var(--color-accent)]"
                      />
                    ) : null}
                  </button>
                );
              })}
            </div>

            {/* Scrollable Body */}
            <div className="flex-1 overflow-y-auto px-6 py-5">
              {/* ── Tab 1: 模型与思考 ── */}
              {section === 'model' ? (
                <div className="space-y-6">
                  {handoffNotice ? (
                    <div className="flex items-start gap-2.5 rounded-[6px] border border-[var(--color-accent)]/30 bg-[var(--color-accent-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--color-ink)]">
                      <ArrowRightLeft className="mt-0.5 h-4 w-4 shrink-0 text-[var(--color-accent)]" />
                      <div className="leading-[20px]">
                        <span className="font-medium text-[var(--color-accent)]">
                          跨模型交接：
                        </span>
                        <span>{handoffNotice}</span>
                      </div>
                    </div>
                  ) : null}

                  {/* Sidecar status strip */}
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-[var(--color-border)] bg-[var(--color-paper)] px-4 py-3 text-[12.5px]">
                    <div className="flex flex-wrap items-center gap-3">
                      <span className="inline-flex items-center gap-1.5 font-medium text-[var(--color-ink)]">
                        <Sparkles className="h-3.5 w-3.5 text-[var(--color-accent)]" />
                        <span>本地 Pi Sidecar</span>
                      </span>
                      <span className="text-[var(--color-border-strong)]">|</span>
                      <span className="font-mono-tabular text-[var(--color-ink-muted)]">
                        {sidecarStatus?.running
                          ? `运行中${sidecarStatus.port ? ` · 端口 ${sidecarStatus.port}` : ''}`
                          : sidecarStatus?.error || '尚未启动'}
                      </span>
                      <span className="text-[var(--color-border-strong)]">|</span>
                      <span className="text-[var(--color-ink-muted)]">
                        已接入{' '}
                        <span className="font-mono-tabular font-medium text-[var(--color-ink)]">
                          {connectedProviders.length}
                        </span>{' '}
                        家服务商 /{' '}
                        <span className="font-mono-tabular font-medium text-[var(--color-ink)]">
                          {models.length}
                        </span>{' '}
                        个模型
                      </span>
                    </div>
                    {connectedProviders.length === 0 ? (
                      <button
                        type="button"
                        onClick={() => setSection('auth')}
                        className="text-[12px] font-medium text-[var(--color-accent)] hover:underline cursor-pointer"
                      >
                        前往连接账号 →
                      </button>
                    ) : null}
                  </div>

                  {/* Quick Switch & Thinking Controls */}
                  <div className="grid grid-cols-1 gap-5 rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] p-5 md:grid-cols-2">
                    <div className="space-y-4">
                      <div>
                        <label
                          htmlFor="pi-active-model-select"
                          className="mb-1.5 block text-[12px] font-medium text-[var(--color-ink-muted)]"
                        >
                          当前创作模型
                        </label>
                        <select
                          id="pi-active-model-select"
                          value={selectedModelValue}
                          disabled={models.length === 0 && !activeModel}
                          onChange={(e) => {
                            const value = e.target.value;
                            const sep = value.indexOf('::');
                            if (sep > 0) {
                              void onChangeDefaults({
                                activeProvider: value.slice(0, sep),
                                activeModel: value.slice(sep + 2),
                                thinkingLevel,
                                temperature,
                              });
                            }
                          }}
                          className="h-9 w-full rounded-[5px] border border-[var(--color-border)] bg-[var(--color-paper)] px-3 text-[13px] text-[var(--color-ink)] focus:border-[var(--color-accent)]"
                        >
                          {models.length === 0 ? (
                            <option value={selectedModelValue}>
                              {activeModel
                                ? `${activeProvider ?? ''} · ${activeModel}`
                                : '尚未加载可用模型，请先在「账号与鉴权」接入'}
                            </option>
                          ) : (
                            <>
                              {selectedModelValue && !hasSelectedModelInList ? (
                                <option value={selectedModelValue}>
                                  {`${activeProvider} · ${activeModel}`}
                                </option>
                              ) : null}
                              {Object.entries(groupedModels).map(([providerId, group]) => {
                                const pName =
                                  providers.find((p) => p.id === providerId)?.name || providerId;
                                return (
                                  <optgroup key={providerId} label={pName}>
                                    {group.map((m) => (
                                      <option
                                        key={`${m.provider}::${m.id}`}
                                        value={`${m.provider}::${m.id}`}
                                      >
                                        {m.name || m.id}
                                      </option>
                                    ))}
                                  </optgroup>
                                );
                              })}
                            </>
                          )}
                        </select>
                        {connectedProviders.length > 0 ? (
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {connectedProviders.map((p) => (
                              <span
                                key={p.id}
                                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] ${
                                  p.id === activeProvider
                                    ? 'border-[var(--color-accent)]/40 bg-[var(--color-accent-soft)] text-[var(--color-accent)]'
                                    : 'border-[var(--color-border)] bg-[var(--color-paper)] text-[var(--color-ink-muted)]'
                                }`}
                              >
                                {p.name} · {providerBadgeLabel(p)}
                              </span>
                            ))}
                          </div>
                        ) : null}
                      </div>

                      <div>
                        <div className="mb-1.5 flex items-center justify-between text-[12px]">
                          <label
                            htmlFor="pi-temperature-range"
                            className="font-medium text-[var(--color-ink-muted)]"
                          >
                            采样温度
                          </label>
                          <span className="font-mono-tabular font-medium text-[var(--color-ink)]">
                            {temperature.toFixed(2)}
                          </span>
                        </div>
                        <input
                          id="pi-temperature-range"
                          type="range"
                          min={0}
                          max={1.5}
                          step={0.05}
                          value={temperature}
                          onChange={(e) => {
                            if (!activeProvider || !activeModel) return;
                            void onChangeDefaults({
                              activeProvider,
                              activeModel,
                              thinkingLevel,
                              temperature: Number(e.target.value),
                            });
                          }}
                          className="w-full cursor-pointer accent-[var(--color-accent)]"
                        />
                        <div className="mt-1 flex justify-between text-[11px] text-[var(--color-ink-muted)]">
                          <span>严谨贴稿（0.0）</span>
                          <span>平衡（0.7）</span>
                          <span>发散创意（1.5）</span>
                        </div>
                      </div>
                    </div>

                    <div className="space-y-3">
                      <div className="flex items-center justify-between">
                        <span className="text-[12px] font-medium text-[var(--color-ink-muted)]">
                          思考深度
                        </span>
                        <span className="text-[11.5px] text-[var(--color-ink-muted)]">
                          {activeThinkingHint}
                        </span>
                      </div>
                      <div
                        role="radiogroup"
                        aria-label="思考深度"
                        className="grid grid-cols-5 rounded-[6px] border border-[var(--color-border)] bg-[var(--color-paper)] p-1"
                      >
                        {THINKING_LEVELS.map((opt) => {
                          const active = thinkingLevel === opt.value;
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              onClick={() => {
                                if (!activeProvider || !activeModel) return;
                                void onChangeDefaults({
                                  activeProvider,
                                  activeModel,
                                  thinkingLevel: opt.value,
                                  temperature,
                                });
                              }}
                              className={`h-8 rounded-[4px] text-[12.5px] font-medium transition-colors cursor-pointer ${
                                active
                                  ? 'border border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-accent)] shadow-sm'
                                  : 'border border-transparent text-[var(--color-ink-muted)] hover:text-[var(--color-ink)]'
                              }`}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                      <p className="text-[12px] leading-[19px] text-[var(--color-ink-muted)]">
                        切换服务商或模型时，当前场次与剧本档案上下文保留在本地 SQLite 中，新模型直接无缝接力，无需手动搬运稿件。
                      </p>
                    </div>
                  </div>

                  {/* Usage Summary */}
                  <div className="space-y-3">
                    <h3 className="text-[12.5px] font-medium text-[var(--color-ink-muted)]">
                      用量与费用台账
                    </h3>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <div className="rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] p-3.5">
                        <div className="text-[11.5px] text-[var(--color-ink-muted)]">
                          总 Token 用量
                        </div>
                        <div className="mt-1 font-mono-tabular text-[20px] font-semibold text-[var(--color-ink)]">
                          {formatTokens(usageSummary?.totalTokens ?? 0)}
                        </div>
                      </div>
                      <div className="rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] p-3.5">
                        <div className="text-[11.5px] text-[var(--color-ink-muted)]">
                          累计费用（USD）
                        </div>
                        <div className="mt-1 font-mono-tabular text-[20px] font-semibold text-[var(--color-ink)]">
                          {formatCost(usageSummary?.totalCostUsd ?? 0)}
                        </div>
                      </div>
                      <div className="rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] p-3.5">
                        <div className="text-[11.5px] text-[var(--color-ink-muted)]">
                          服务商分布
                        </div>
                        <div className="mt-1.5 flex flex-wrap gap-1.5">
                          {usageSummary?.byProvider?.length ? (
                            usageSummary.byProvider.map((p) => (
                              <span
                                key={p.provider}
                                className="rounded-full border border-[var(--color-border)] bg-[var(--color-paper)] px-2 py-0.5 font-mono-tabular text-[11px] text-[var(--color-ink)]"
                              >
                                {p.provider} · {formatCost(p.costUsd)}
                              </span>
                            ))
                          ) : (
                            <span className="text-[12px] text-[var(--color-ink-muted)]">
                              尚无调用记录
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="overflow-hidden rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)]">
                      <div className="max-h-[210px] overflow-auto">
                        <table className="w-full text-left text-[12px]">
                          <thead className="sticky top-0 border-b border-[var(--color-border)] bg-[var(--color-paper-muted)] text-[var(--color-ink-muted)]">
                            <tr>
                              <th className="px-3.5 py-2 font-medium">时间</th>
                              <th className="px-3.5 py-2 font-medium">服务商</th>
                              <th className="px-3.5 py-2 font-medium">模型</th>
                              <th className="px-3.5 py-2 text-right font-medium">输入</th>
                              <th className="px-3.5 py-2 text-right font-medium">输出</th>
                              <th className="px-3.5 py-2 text-right font-medium">总计</th>
                              <th className="px-3.5 py-2 text-right font-medium">费用</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[var(--color-border)]">
                            {usageSummary?.recentLogs?.length ? (
                              usageSummary.recentLogs.map((log) => (
                                <tr
                                  key={log.id}
                                  className="transition-colors hover:bg-[var(--color-paper)]"
                                >
                                  <td className="whitespace-nowrap px-3.5 py-2 font-mono-tabular text-[var(--color-ink-muted)]">
                                    {(log.createdAt || '').replace('T', ' ').slice(0, 16)}
                                  </td>
                                  <td className="px-3.5 py-2 text-[var(--color-ink)]">
                                    {log.provider}
                                  </td>
                                  <td className="px-3.5 py-2 font-mono text-[11.5px] text-[var(--color-ink-muted)]">
                                    {log.modelId}
                                  </td>
                                  <td className="px-3.5 py-2 text-right font-mono-tabular text-[var(--color-ink-muted)]">
                                    {formatTokens(log.inputTokens)}
                                  </td>
                                  <td className="px-3.5 py-2 text-right font-mono-tabular text-[var(--color-ink-muted)]">
                                    {formatTokens(log.outputTokens)}
                                  </td>
                                  <td className="px-3.5 py-2 text-right font-mono-tabular font-medium text-[var(--color-ink)]">
                                    {formatTokens(log.totalTokens)}
                                  </td>
                                  <td className="px-3.5 py-2 text-right font-mono-tabular text-[var(--color-ink)]">
                                    {formatCost(log.costUsd)}
                                  </td>
                                </tr>
                              ))
                            ) : (
                              <tr>
                                <td
                                  colSpan={7}
                                  className="px-3.5 py-7 text-center text-[12px] text-[var(--color-ink-muted)]"
                                >
                                  尚未产生调用流水，开始写作或拆解镜头后将实时汇总 Token 与费用。
                                </td>
                              </tr>
                            )}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </div>
                </div>
              ) : null}

              {/* ── Tab 2: 账号与鉴权 ── */}
              {section === 'auth' ? (
                <div className="space-y-6">
                  {/* OAuth Subscriptions */}
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-[12.5px] font-medium text-[var(--color-ink-muted)]">
                        OAuth 订阅账号登录
                      </h3>
                      <button
                        type="button"
                        onClick={() => void handleImportLegacy()}
                        disabled={importingLegacy}
                        className="inline-flex h-8 items-center gap-1.5 rounded-[5px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 text-[12px] font-medium text-[var(--color-ink)] transition-colors hover:bg-[var(--color-paper-muted)] disabled:opacity-50 cursor-pointer"
                      >
                        <Download className="h-3.5 w-3.5" />
                        <span>{importingLegacy ? '正在导入…' : '导入旧版设置'}</span>
                      </button>
                    </div>

                    <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                      {oauthCards.map((card) => {
                        const info = card.info;
                        const targetId = card.targetId;
                        const isConnected = info?.connected && info.authType === 'oauth';
                        const session = oauthSessions[targetId];
                        const expiry = formatExpiry(info?.expiresAt);
                        const isPending =
                          session &&
                          session.status !== 'completed' &&
                          session.status !== 'error';

                        return (
                          <div
                            key={targetId}
                            className="flex flex-col justify-between gap-3 rounded-[7px] border border-[var(--color-border)] bg-[var(--color-surface)] p-4"
                          >
                            <div className="space-y-2">
                              <div className="flex items-start justify-between gap-2">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <ShieldCheck
                                    className={`h-4 w-4 shrink-0 ${
                                      isConnected
                                        ? 'text-[var(--color-ok)]'
                                        : 'text-[var(--color-ink-muted)]'
                                    }`}
                                  />
                                  <span className="truncate font-display text-[14.5px] font-semibold text-[var(--color-ink)]">
                                    {card.label}
                                  </span>
                                </div>
                                <Pill tone={isConnected ? 'ok' : 'neutral'} dot>
                                  {isConnected ? '已连接' : '未登录'}
                                </Pill>
                              </div>
                              <p className="text-[12px] leading-[18px] text-[var(--color-ink-muted)]">
                                {card.subtitle}
                              </p>
                              {isConnected && expiry ? (
                                <div className="font-mono-tabular text-[11px] text-[var(--color-ink-muted)]">
                                  有效期至 {expiry}
                                </div>
                              ) : null}

                              {session && session.status !== 'completed' ? (
                                <div className="space-y-2 rounded-[5px] border border-[var(--color-border)] bg-[var(--color-paper)] p-2.5 text-[11.5px]">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="inline-flex items-center gap-1.5 font-medium text-[var(--color-ink)]">
                                      {isPending ? <FilmSprocketPulse label="等待授权" /> : null}
                                      <span>
                                        {session.status === 'error'
                                          ? '授权出错'
                                          : session.status === 'awaiting_code'
                                            ? '等待输入授权码'
                                            : '等待浏览器授权…'}
                                      </span>
                                    </span>
                                  </div>

                                  {session.instructions ? (
                                    <p className="whitespace-pre-wrap text-[var(--color-ink-muted)]">
                                      {session.instructions}
                                    </p>
                                  ) : null}

                                  {session.progress ? (
                                    <p className="text-[var(--color-accent)]">
                                      {session.progress}
                                    </p>
                                  ) : null}

                                  {session.authUrl ? (
                                    <button
                                      type="button"
                                      onClick={() => void openExternal(session.authUrl!)}
                                      className="inline-flex items-center gap-1 text-[var(--color-accent)] hover:underline cursor-pointer"
                                    >
                                      <ExternalLink className="h-3 w-3" />
                                      <span>重新打开授权页面</span>
                                    </button>
                                  ) : null}

                                  {session.awaitingPrompt || session.status === 'awaiting_code' ? (
                                    <div className="space-y-1.5 pt-1">
                                      {session.promptMessage ? (
                                        <label className="block text-[11px] text-[var(--color-ink-muted)]">
                                          {session.promptMessage}
                                        </label>
                                      ) : null}
                                      <div className="flex items-center gap-1.5">
                                        <input
                                          type="text"
                                          value={oauthInputs[targetId] || ''}
                                          onChange={(e) =>
                                            setOauthInputs((prev) => ({
                                              ...prev,
                                              [targetId]: e.target.value,
                                            }))
                                          }
                                          placeholder="粘贴授权码或回调链接…"
                                          className="h-7 min-w-0 flex-1 rounded-[4px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2 font-mono text-[11.5px] text-[var(--color-ink)] focus:border-[var(--color-accent)]"
                                        />
                                        <button
                                          type="button"
                                          onClick={() =>
                                            void handleSubmitOAuth(targetId, session.sessionId)
                                          }
                                          className="h-7 shrink-0 rounded-[4px] bg-[var(--color-accent)] px-2.5 text-[11.5px] font-medium text-white hover:bg-[var(--color-accent-hover)] cursor-pointer"
                                        >
                                          提交
                                        </button>
                                      </div>
                                    </div>
                                  ) : null}

                                  {session.error ? (
                                    <p className="text-[var(--color-danger)]">{session.error}</p>
                                  ) : null}
                                </div>
                              ) : null}
                            </div>

                            <div className="pt-1">
                              {isConnected ? (
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={testStates[targetId]?.loading}
                                    onClick={() =>
                                      void handleTestKey(
                                        info ?? {
                                          id: targetId,
                                          name: card.label,
                                          supportsOAuth: true,
                                          connected: true,
                                          authType: 'oauth',
                                        }
                                      )
                                    }
                                    className="inline-flex h-8 items-center gap-1.5 rounded-[5px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 text-[12px] font-medium text-[var(--color-ink)] transition-colors hover:bg-[var(--color-paper-muted)] disabled:opacity-50 cursor-pointer"
                                  >
                                    <Activity className="h-3.5 w-3.5" />
                                    <span>
                                      {testStates[targetId]?.loading ? '测速…' : '测试连接'}
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleDisconnect(targetId)}
                                    onBlur={() =>
                                      setConfirmDisconnectId((prev) =>
                                        prev === targetId ? null : prev
                                      )
                                    }
                                    className={`inline-flex h-8 items-center gap-1.5 rounded-[5px] border px-3 text-[12px] font-medium transition-colors cursor-pointer ${
                                      confirmDisconnectId === targetId
                                        ? 'border-[var(--color-danger)]/50 bg-[var(--color-danger-soft)] text-[var(--color-danger)]'
                                        : 'border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-ink)] hover:bg-[var(--color-danger-soft)] hover:text-[var(--color-danger)]'
                                    }`}
                                  >
                                    <LogOut className="h-3.5 w-3.5" />
                                    <span>
                                      {confirmDisconnectId === targetId ? '确认断开' : '断开连接'}
                                    </span>
                                  </button>
                                  {testStates[targetId]?.ok === true ? (
                                    <span className="inline-flex items-center gap-1 font-mono-tabular text-[11px] text-[var(--color-ok)]">
                                      <CheckCircle2 className="h-3 w-3" />
                                      {testStates[targetId]?.latencyMs ?? 0}ms
                                    </span>
                                  ) : testStates[targetId]?.ok === false ? (
                                    <span
                                      className="max-w-full truncate text-[11px] text-[var(--color-danger)]"
                                      title={testStates[targetId]?.error}
                                    >
                                      {testStates[targetId]?.error || '连接失败'}
                                    </span>
                                  ) : null}
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => void handleStartOAuth(targetId)}
                                  className="inline-flex h-8 items-center gap-1.5 rounded-[5px] bg-[var(--color-accent)] px-3 text-[12px] font-medium text-white transition-colors hover:bg-[var(--color-accent-hover)] cursor-pointer"
                                >
                                  <span>订阅登录</span>
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* API Key Providers */}
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-[12.5px] font-medium text-[var(--color-ink-muted)]">
                        API Key 服务商
                      </h3>
                      <div className="relative w-full sm:w-56">
                        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--color-ink-muted)]" />
                        <input
                          type="text"
                          value={providerQuery}
                          onChange={(e) => setProviderQuery(e.target.value)}
                          placeholder="筛选服务商或模型…"
                          className="h-8 w-full rounded-[5px] border border-[var(--color-border)] bg-[var(--color-surface)] pl-8 pr-2.5 text-[12px] text-[var(--color-ink)] placeholder:text-[var(--color-ink-muted)]/80 focus:border-[var(--color-accent)]"
                        />
                      </div>
                    </div>

                    {filteredProviders.length === 0 ? (
                      <div className="rounded-[7px] border border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-8 text-center text-[12.5px] text-[var(--color-ink-muted)]">
                        {providers.length === 0
                          ? '暂未检测到服务商列表，请确认本地 Pi sidecar 已正常运行。'
                          : '没有匹配当前搜索词的服务商。'}
                      </div>
                    ) : (
                      <div className="divide-y divide-[var(--color-border)] rounded-[7px] border border-[var(--color-border)] bg-[var(--color-surface)]">
                        {filteredProviders.map((provider) => {
                          const form = keyForms[provider.id] ?? {
                            apiKey: '',
                            baseUrl: provider.baseUrl || '',
                            defaultModel: provider.defaultModel || '',
                          };
                          const testState = testStates[provider.id];
                          const isCustom = provider.id === 'custom';

                          return (
                            <div key={provider.id} className="space-y-2.5 p-3.5">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex flex-wrap items-center gap-2 min-w-0">
                                  <KeyRound className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink-muted)]" />
                                  <span className="font-display text-[14px] font-semibold text-[var(--color-ink)]">
                                    {provider.name}
                                  </span>
                                  <span className="font-mono-tabular text-[11px] text-[var(--color-ink-muted)]">
                                    {provider.id}
                                  </span>
                                  {provider.modelCount ? (
                                    <span className="font-mono-tabular text-[11px] text-[var(--color-ink-muted)]">
                                      · {provider.modelCount} 模型
                                    </span>
                                  ) : null}
                                </div>

                                <div className="flex items-center gap-2">
                                  {testState?.ok === true ? (
                                    <span className="inline-flex items-center gap-1 font-mono-tabular text-[11.5px] text-[var(--color-ok)]">
                                      <CheckCircle2 className="h-3.5 w-3.5" />
                                      {testState.latencyMs ?? 0}ms
                                    </span>
                                  ) : testState?.ok === false ? (
                                    <span
                                      className="max-w-[180px] truncate text-[11.5px] text-[var(--color-danger)]"
                                      title={testState.error}
                                    >
                                      {testState.error || '连接失败'}
                                    </span>
                                  ) : null}

                                  <Pill
                                    tone={
                                      !provider.connected
                                        ? 'neutral'
                                        : provider.authType === 'oauth'
                                          ? 'ok'
                                          : 'info'
                                    }
                                    dot
                                  >
                                    {providerBadgeLabel(provider)}
                                  </Pill>
                                </div>
                              </div>

                              <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                                <input
                                  type="password"
                                  value={form.apiKey}
                                  onChange={(e) =>
                                    updateForm(provider.id, { apiKey: e.target.value })
                                  }
                                  placeholder={
                                    provider.connected
                                      ? '输入新密钥以替换现有凭据…'
                                      : isCustom
                                        ? 'API Key（本地 Ollama 可留空）'
                                        : `输入 ${provider.name} API Key…`
                                  }
                                  className="h-8 rounded-[4px] border border-[var(--color-border)] bg-[var(--color-paper)] px-2.5 font-mono text-[12px] text-[var(--color-ink)] focus:border-[var(--color-accent)] sm:col-span-4"
                                />
                                <input
                                  type="text"
                                  value={form.baseUrl}
                                  onChange={(e) =>
                                    updateForm(provider.id, { baseUrl: e.target.value })
                                  }
                                  placeholder={
                                    isCustom
                                      ? 'Base URL（如 http://127.0.0.1:11434/v1）'
                                      : '自定义 Base URL（可选）'
                                  }
                                  className="h-8 rounded-[4px] border border-[var(--color-border)] bg-[var(--color-paper)] px-2.5 font-mono text-[12px] text-[var(--color-ink)] focus:border-[var(--color-accent)] sm:col-span-3"
                                />
                                <input
                                  type="text"
                                  value={form.defaultModel}
                                  onChange={(e) =>
                                    updateForm(provider.id, { defaultModel: e.target.value })
                                  }
                                  placeholder="默认模型 ID（可选）"
                                  className="h-8 rounded-[4px] border border-[var(--color-border)] bg-[var(--color-paper)] px-2.5 font-mono text-[12px] text-[var(--color-ink)] focus:border-[var(--color-accent)] sm:col-span-2"
                                />
                                <div className="flex items-center gap-1.5 sm:col-span-3 sm:justify-end">
                                  <button
                                    type="button"
                                    disabled={savingProvider === provider.id}
                                    onClick={() => void handleSaveKey(provider)}
                                    className="inline-flex h-8 items-center justify-center rounded-[4px] bg-[var(--color-accent)] px-2.5 text-[12px] font-medium text-white transition-colors hover:bg-[var(--color-accent-hover)] disabled:opacity-50 cursor-pointer whitespace-nowrap"
                                  >
                                    {savingProvider === provider.id ? '保存中…' : '保存'}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={testState?.loading}
                                    onClick={() => void handleTestKey(provider)}
                                    className="inline-flex h-8 items-center gap-1 rounded-[4px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 text-[12px] font-medium text-[var(--color-ink)] transition-colors hover:bg-[var(--color-paper-muted)] disabled:opacity-50 cursor-pointer whitespace-nowrap"
                                  >
                                    <Activity className="h-3 w-3" />
                                    <span>{testState?.loading ? '测速…' : '测试'}</span>
                                  </button>
                                  {provider.connected ? (
                                    <button
                                      type="button"
                                      title={
                                        confirmDisconnectId === provider.id
                                          ? '再次点击确认移除凭据'
                                          : '移除凭据'
                                      }
                                      onClick={() => void handleDisconnect(provider.id)}
                                      onBlur={() =>
                                        setConfirmDisconnectId((prev) =>
                                          prev === provider.id ? null : prev
                                        )
                                      }
                                      className={`inline-flex h-8 shrink-0 items-center justify-center rounded-[4px] border px-2 text-[11.5px] transition-colors cursor-pointer ${
                                        confirmDisconnectId === provider.id
                                          ? 'border-[var(--color-danger)]/50 bg-[var(--color-danger-soft)] text-[var(--color-danger)]'
                                          : 'w-8 border-[var(--color-border)] px-0 text-[var(--color-ink-muted)] hover:bg-[var(--color-danger-soft)] hover:text-[var(--color-danger)]'
                                      }`}
                                    >
                                      {confirmDisconnectId === provider.id ? (
                                        <span>确认</span>
                                      ) : (
                                        <Unplug className="h-3.5 w-3.5" />
                                      )}
                                    </button>
                                  ) : null}
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              ) : null}

              {/* ── Tab 3: 生图与视频引擎 ── */}
              {section === 'media' ? (
                <div className="space-y-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-[13px] font-medium text-[var(--color-ink)]">
                        外部图像与视频生成接口
                      </h3>
                      <p className="mt-0.5 text-[12px] text-[var(--color-ink-muted)]">
                        配置后可在工作台分镜卡与角色抽屉中直接生成参考图与样片镜头。
                      </p>
                    </div>
                    {loadingMedia ? (
                      <span className="inline-flex items-center gap-1.5 text-[12px] text-[var(--color-ink-muted)]">
                        <FilmSprocketPulse label="读取配置" />
                        <span>读取配置中…</span>
                      </span>
                    ) : null}
                  </div>

                  <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                    <MediaEngineCard
                      kind="image"
                      title="图像生成引擎"
                      icon={ImageIcon}
                      provider={imageProvider}
                      providerOptions={IMAGE_PROVIDER_OPTIONS}
                      onProviderChange={setImageProvider}
                      endpoint={imageEndpoint}
                      onEndpointChange={setImageEndpoint}
                      hasSavedKey={Boolean(mediaConfig?.hasImageKey)}
                      apiKeyInput={imageKeyInput}
                      apiKeyPlaceholder="输入图像生成 API Key…"
                      onApiKeyChange={setImageKeyInput}
                      onClearSavedKey={() => void handleClearMediaKey('image')}
                      model={imageModel}
                      modelPlaceholder="手动输入模型 ID，如 gpt-image-1"
                      onModelChange={setImageModel}
                      fetchState={mediaModelFetch.image}
                      onFetchModels={() => void handleFetchMediaModels('image')}
                      onFilterChange={(filter) =>
                        setMediaModelFetch((prev) => ({
                          ...prev,
                          image: { ...prev.image, filter },
                        }))
                      }
                    />

                    <MediaEngineCard
                      kind="video"
                      title="视频生成引擎"
                      icon={Film}
                      provider={videoProvider}
                      providerOptions={VIDEO_PROVIDER_OPTIONS}
                      onProviderChange={setVideoProvider}
                      endpoint={videoEndpoint}
                      onEndpointChange={setVideoEndpoint}
                      hasSavedKey={Boolean(mediaConfig?.hasVideoKey)}
                      apiKeyInput={videoKeyInput}
                      apiKeyPlaceholder="输入视频生成 API Key…"
                      onApiKeyChange={setVideoKeyInput}
                      onClearSavedKey={() => void handleClearMediaKey('video')}
                      model={videoModel}
                      modelPlaceholder="手动输入模型 ID，如 sora / seedance-1.0"
                      onModelChange={setVideoModel}
                      fetchState={mediaModelFetch.video}
                      onFetchModels={() => void handleFetchMediaModels('video')}
                      onFilterChange={(filter) =>
                        setMediaModelFetch((prev) => ({
                          ...prev,
                          video: { ...prev.video, filter },
                        }))
                      }
                    />
                  </div>
                </div>
              ) : null}
            </div>

            {/* Footer */}
            <div className="flex shrink-0 items-center justify-between gap-3 border-t border-[var(--color-border)] bg-[var(--color-paper-muted)]/40 px-6 py-3">
              <span className="text-[11.5px] text-[var(--color-ink-muted)]">
                按{' '}
                <kbd className="rounded border border-[var(--color-border-strong)] bg-[var(--color-surface)] px-1.5 py-[1px] font-mono-tabular text-[10.5px] text-[var(--color-ink)]">
                  Esc
                </kbd>{' '}
                关闭 · 凭据只保存在本机的应用目录，仅当前系统用户可读
              </span>
              <div className="flex items-center gap-2">
                {section === 'media' ? (
                  <button
                    type="button"
                    disabled={savingMedia}
                    onClick={() => void handleSaveMediaConfig()}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[5px] bg-[var(--color-accent)] px-3.5 text-[12.5px] font-medium text-white transition-colors hover:bg-[var(--color-accent-hover)] disabled:opacity-50 cursor-pointer"
                  >
                    <Save className="h-3.5 w-3.5" />
                    <span>{savingMedia ? '保存中…' : '保存媒体配置'}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={onClose}
                  className="inline-flex h-8 items-center rounded-[5px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3.5 text-[12.5px] font-medium text-[var(--color-ink)] transition-colors hover:bg-[var(--color-paper-muted)] cursor-pointer"
                >
                  完成
                </button>
              </div>
            </div>
          </motion.div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}
