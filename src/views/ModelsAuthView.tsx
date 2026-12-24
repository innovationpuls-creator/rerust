import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowRightLeft,
  CheckCircle2,
  Download,
  ExternalLink,
  Film,
  Image as ImageIcon,
  KeyRound,
  LogOut,
  Save,
  ShieldCheck,
  Unplug,
} from 'lucide-react';
import {
  EditorialButton,
  EditorialCard,
  SectionLabel,
  StatusPill,
} from '../components/EditorialPrimitives';
import { formatCost, formatTokens, providerBadgeLabel } from '../lib/pi';
import {
  openExternal,
  piImportLegacySettings,
  piMediaGetConfig,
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
  PiModelInfo,
  PiOAuthSession,
  PiProviderInfo,
  PiSidecarStatus,
  PiUsageSummary,
  ThinkingLevel,
} from '../types/cineforge';

export interface ModelsAuthViewProps {
  sidecarStatus: PiSidecarStatus | null;
  providers: PiProviderInfo[];
  models: PiModelInfo[];
  activeProvider: string | null;
  activeModel: string | null;
  thinkingLevel: ThinkingLevel;
  temperature: number;
  usageSummary: PiUsageSummary | null;
  onChangeDefaults: (next: {
    activeProvider: string;
    activeModel: string;
    thinkingLevel: ThinkingLevel;
    temperature: number;
  }) => Promise<void>;
  onRefreshAll: () => Promise<void>;
  onToast: (message: string, tone?: 'ok' | 'warn' | 'error' | 'info') => void;
}

const OAUTH_META: Record<string, { label: string; subtitle: string }> = {
  anthropic: {
    label: 'Anthropic Claude',
    subtitle: '使用 Claude Pro / Max 订阅账号直接登录',
  },
  'openai-codex': {
    label: 'OpenAI Codex',
    subtitle: '使用 ChatGPT Plus / Pro 订阅账号授权',
  },
  'github-copilot': {
    label: 'GitHub Copilot',
    subtitle: '通过 GitHub 设备授权接入 Copilot 模型',
  },
};

const DEFAULT_OAUTH_ORDER = ['anthropic', 'openai-codex', 'github-copilot'];

const THINKING_LEVELS: Array<{ value: ThinkingLevel; label: string }> = [
  { value: 'off', label: 'Off' },
  { value: 'minimal', label: 'Minimal' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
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

export function ModelsAuthView({
  sidecarStatus,
  providers,
  models,
  activeProvider,
  activeModel,
  thinkingLevel,
  temperature,
  usageSummary,
  onChangeDefaults,
  onRefreshAll,
  onToast,
}: ModelsAuthViewProps) {
  const [keyForms, setKeyForms] = useState<Record<string, KeyFormState>>({});
  const [savingProvider, setSavingProvider] = useState<string | null>(null);
  const [testStates, setTestStates] = useState<Record<string, TestState>>({});
  const [importingLegacy, setImportingLegacy] = useState(false);

  // Image / Video Generation Config state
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

  // OAuth interactive sessions
  const [oauthSessions, setOauthSessions] = useState<Record<string, PiOAuthSession>>({});
  const [oauthInputs, setOauthInputs] = useState<Record<string, string>>({});
  const pollTimersRef = useRef<Record<string, number>>({});

  useEffect(() => {
    void piMediaGetConfig()
      .then((cfg) => {
        setMediaConfig(cfg);
        if (cfg.imageProvider) setImageProvider(cfg.imageProvider);
        if (cfg.imageEndpoint !== undefined) setImageEndpoint(cfg.imageEndpoint);
        if (cfg.imageModel) setImageModel(cfg.imageModel);
        if (cfg.videoProvider) setVideoProvider(cfg.videoProvider);
        if (cfg.videoEndpoint !== undefined) setVideoEndpoint(cfg.videoEndpoint);
        if (cfg.videoModel) setVideoModel(cfg.videoModel);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    const timers = pollTimersRef.current;
    return () => {
      Object.values(timers).forEach((id) => window.clearInterval(id));
    };
  }, []);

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
      onToast('图像 / 视频生成服务配置已保存', 'ok');
    } catch (err) {
      onToast(`保存配置失败：${err instanceof Error ? err.message : String(err)}`, 'error');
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
      onToast(`已清除${target === 'image' ? '生图' : '生视频'} API Key`, 'info');
    } catch (err) {
      onToast(`清除失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setSavingMedia(false);
    }
  };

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
      onToast('请输入授权码或设备验证信息', 'warn');
      return;
    }
    try {
      await piOAuthSubmit(sessionId, input);
      setOauthInputs((prev) => ({ ...prev, [providerId]: '' }));
      onToast('已提交授权码，正在完成验证…', 'info');
    } catch (err) {
      onToast(`提交授权码失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleDisconnect = async (providerId: string) => {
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
      onToast(`已保存 ${provider.name} 配置`, 'ok');
    } catch (err) {
      onToast(`保存密钥失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setSavingProvider(null);
    }
  };

  const handleTestKey = async (provider: PiProviderInfo) => {
    const form = keyForms[provider.id];
    setTestStates((prev) => ({ ...prev, [provider.id]: { loading: true } }));
    try {
      const res = await piTestProvider({
        provider: provider.id,
        modelId: form?.defaultModel?.trim() || provider.defaultModel || undefined,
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
        onToast(`${provider.name} 连接正常（${res.latencyMs ?? 0}ms）`, 'ok');
      } else {
        onToast(`${provider.name} 连接失败：${res.error || '请检查密钥或地址'}`, 'error');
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

  const discoveredOAuth = providers.filter((p) => p.supportsOAuth);
  const oauthCards =
    discoveredOAuth.length > 0
      ? discoveredOAuth.map((p) => {
          const id = p.oauthProviderId || p.id;
          const meta = OAUTH_META[id] ?? OAUTH_META[p.id];
          return {
            targetId: id,
            label: meta?.label || p.name,
            subtitle: meta?.subtitle || `通过 OAuth 授权连接 ${p.name}`,
            info: p,
          };
        })
      : DEFAULT_OAUTH_ORDER.map((id) => ({
          targetId: id,
          label: OAUTH_META[id]?.label || id,
          subtitle: OAUTH_META[id]?.subtitle || `通过 OAuth 授权连接 ${id}`,
          info: providers.find((p) => p.id === id || p.oauthProviderId === id),
        }));

  const apiProviders = providers.length > 0 ? providers : [];
  const groupedModels = models.reduce<Record<string, PiModelInfo[]>>((acc, m) => {
    const key = m.provider || activeProvider || 'default';
    if (!acc[key]) acc[key] = [];
    acc[key].push(m);
    return acc;
  }, {});

  const selectedModelValue =
    activeProvider && activeModel ? `${activeProvider}::${activeModel}` : '';

  return (
    <main className="flex-1 overflow-y-auto bg-paper px-6 py-8 lg:px-10">
      <div className="mx-auto max-w-[960px] space-y-8">
        {/* Header */}
        <header className="flex flex-wrap items-end justify-between gap-4 border-b border-paper-border pb-5">
          <div>
            <span className="text-[12px] font-medium tracking-[0.06em] text-accent">
              MODELS &amp; AUTHENTICATION
            </span>
            <h1 className="script-heading mt-1">模型与鉴权</h1>
            <p className="mt-1 text-[13px] text-ink-muted">
              使用现有 AI 订阅 OAuth 登录或自有 API Key 驱动创作引擎，所有凭据仅存储于本地。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <StatusPill tone={sidecarStatus?.running ? 'ok' : 'warn'} dot>
              {sidecarStatus?.running
                ? `Pi 引擎已就绪${sidecarStatus.port ? ` :${sidecarStatus.port}` : ''}`
                : 'Pi 引擎未连接'}
            </StatusPill>
            <EditorialButton
              variant="secondary"
              size="sm"
              loading={importingLegacy}
              icon={<Download className="h-3.5 w-3.5" />}
              onClick={() => void handleImportLegacy()}
            >
              导入旧版设置
            </EditorialButton>
          </div>
        </header>

        {/* Section 1: OAuth Subscriptions */}
        <section className="space-y-3">
          <SectionLabel>OAuth 订阅登录</SectionLabel>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            {oauthCards.map((card) => {
              const info = card.info;
              const targetId = card.targetId;
              const isConnected = info?.connected && info.authType === 'oauth';
              const session = oauthSessions[targetId];
              const expiry = formatExpiry(info?.expiresAt);

              return (
                <EditorialCard key={targetId} padding="md" className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <ShieldCheck
                          className={`h-4 w-4 ${
                            isConnected ? 'text-ok' : 'text-ink-muted'
                          }`}
                        />
                        <h3 className="font-display text-[16px] font-semibold text-ink">
                          {card.label}
                        </h3>
                      </div>
                      <p className="mt-1 text-[12px] text-ink-muted">{card.subtitle}</p>
                    </div>
                    <StatusPill tone={isConnected ? 'ok' : 'neutral'} dot>
                      {isConnected ? '已连接' : '未登录'}
                    </StatusPill>
                  </div>

                  {isConnected && expiry ? (
                    <div className="font-mono-tabular text-[11px] text-ink-muted">
                      凭据有效期至 {expiry}
                    </div>
                  ) : null}

                  {/* Active OAuth session UI */}
                  {session && session.status !== 'completed' ? (
                    <div className="space-y-2.5 rounded-[4px] border border-paper-border bg-paper p-3 text-[12px]">
                      <div className="flex items-center justify-between">
                        <span className="font-medium text-ink">
                          {session.status === 'error'
                            ? '授权出错'
                            : session.status === 'awaiting_code'
                              ? '等待输入授权码'
                              : '等待浏览器授权…'}
                        </span>
                        <span className="font-mono-tabular text-[11px] text-ink-muted">
                          {session.status}
                        </span>
                      </div>

                      {session.instructions ? (
                        <p className="whitespace-pre-wrap text-ink-muted">
                          {session.instructions}
                        </p>
                      ) : null}

                      {session.progress ? (
                        <p className="text-accent">{session.progress}</p>
                      ) : null}

                      {session.authUrl ? (
                        <button
                          type="button"
                          onClick={() => void openExternal(session.authUrl!)}
                          className="inline-flex items-center gap-1.5 text-accent hover:underline cursor-pointer"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                          重新打开授权页面
                        </button>
                      ) : null}

                      {session.awaitingPrompt || session.status === 'awaiting_code' ? (
                        <div className="space-y-1.5 pt-1">
                          {session.promptMessage ? (
                            <label className="block text-[11px] text-ink-muted">
                              {session.promptMessage}
                            </label>
                          ) : null}
                          <div className="flex items-center gap-2">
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
                              className="h-8 min-w-0 flex-1 rounded-[4px] border border-paper-border bg-surface px-2.5 font-mono text-[12px] text-ink"
                            />
                            <EditorialButton
                              variant="primary"
                              size="sm"
                              onClick={() =>
                                void handleSubmitOAuth(targetId, session.sessionId)
                              }
                            >
                              提交
                            </EditorialButton>
                          </div>
                        </div>
                      ) : null}

                      {session.error ? (
                        <p className="text-danger">{session.error}</p>
                      ) : null}
                    </div>
                  ) : null}

                  <div className="flex items-center gap-2 pt-1">
                    {isConnected ? (
                      <EditorialButton
                        variant="secondary"
                        size="sm"
                        icon={<LogOut className="h-3.5 w-3.5" />}
                        onClick={() => void handleDisconnect(targetId)}
                      >
                        断开连接
                      </EditorialButton>
                    ) : (
                      <EditorialButton
                        variant="primary"
                        size="sm"
                        onClick={() => void handleStartOAuth(targetId)}
                      >
                        订阅登录
                      </EditorialButton>
                    )}
                  </div>
                </EditorialCard>
              );
            })}
          </div>
        </section>

        {/* Section 2: Image / Video Generation Service Config (v3.1.0) */}
        <section className="space-y-3" id="media-gen-config">
          <SectionLabel
            action={
              <EditorialButton
                variant="primary"
                size="sm"
                loading={savingMedia}
                icon={<Save className="h-3.5 w-3.5" />}
                onClick={() => void handleSaveMediaConfig()}
              >
                保存媒体配置
              </EditorialButton>
            }
          >
            图像 / 视频生成服务配置
          </SectionLabel>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {/* Image Generation Card */}
            <EditorialCard padding="md" className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ImageIcon className="h-4 w-4 text-accent" />
                  <h3 className="font-display text-[15px] font-semibold text-ink">
                    图像生成（Image）
                  </h3>
                </div>
                <StatusPill tone={mediaConfig?.hasImageKey ? 'ok' : 'neutral'} dot>
                  {mediaConfig?.hasImageKey ? '已保存密钥' : '未配置密钥'}
                </StatusPill>
              </div>

              <div className="space-y-2.5">
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="mb-1 block text-[11px] font-medium text-ink-muted">
                      服务商
                    </label>
                    <select
                      value={imageProvider}
                      onChange={(e) => setImageProvider(e.target.value)}
                      className="h-9 w-full rounded-[4px] border border-paper-border bg-paper px-2.5 text-[12px] text-ink focus:border-accent"
                    >
                      <option value="openai">OpenAI 兼容</option>
                      <option value="google">Google Imagen</option>
                      <option value="custom">自定义端点</option>
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] font-medium text-ink-muted">
                      默认模型
                    </label>
                    <input
                      type="text"
                      value={imageModel}
                      onChange={(e) => setImageModel(e.target.value)}
                      placeholder="gpt-image-1 / imagen-3.0-generate-002"
                      className="h-9 w-full rounded-[4px] border border-paper-border bg-paper px-2.5 font-mono text-[12px] text-ink focus:border-accent"
                    />
                  </div>
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-medium text-ink-muted">
                    Endpoint（可选自定义）
                  </label>
                  <input
                    type="text"
                    value={imageEndpoint}
                    onChange={(e) => setImageEndpoint(e.target.value)}
                    placeholder="如 https://api.openai.com/v1"
                    className="h-9 w-full rounded-[4px] border border-paper-border bg-paper px-2.5 font-mono text-[12px] text-ink focus:border-accent"
                  />
                </div>

                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <label className="text-[11px] font-medium text-ink-muted">
                      API Key（留空保持现有密钥不变）
                    </label>
                    {mediaConfig?.hasImageKey ? (
                      <button
                        type="button"
                        onClick={() => void handleClearMediaKey('image')}
                        className="text-[11px] text-danger hover:underline cursor-pointer"
                      >
                        清除密钥
                      </button>
                    ) : null}
                  </div>
                  <input
                    type="password"
                    value={imageKeyInput}
                    onChange={(e) => setImageKeyInput(e.target.value)}
                    placeholder={
                      mediaConfig?.hasImageKey
                        ? '已保存 ••••••••（输入新密钥以替换）'
                        : '输入图像生成 API Key…'
                    }
                    className="h-9 w-full rounded-[4px] border border-paper-border bg-paper px-2.5 font-mono text-[12px] text-ink focus:border-accent"
                  />
                </div>
              </div>
            </EditorialCard>

            {/* Video Generation Card */}
            <EditorialCard padding="md" className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Film className="h-4 w-4 text-accent" />
                  <h3 className="font-display text-[15px] font-semibold text-ink">
                    视频生成（Video）
                  </h3>
                </div>
                <StatusPill tone={mediaConfig?.hasVideoKey ? 'ok' : 'neutral'} dot>
                  {mediaConfig?.hasVideoKey ? '已保存密钥' : '未配置密钥'}
                </StatusPill>
              </div>

              <div className="space-y-2.5">
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="mb-1 block text-[11px] font-medium text-ink-muted">
                      服务商
                    </label>
                    <select
                      value={videoProvider}
                      onChange={(e) => setVideoProvider(e.target.value)}
                      className="h-9 w-full rounded-[4px] border border-paper-border bg-paper px-2.5 text-[12px] text-ink focus:border-accent"
                    >
                      <option value="openai">OpenAI 兼容</option>
                      <option value="custom">自定义端点</option>
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] font-medium text-ink-muted">
                      默认模型
                    </label>
                    <input
                      type="text"
                      value={videoModel}
                      onChange={(e) => setVideoModel(e.target.value)}
                      placeholder="sora / seedance-1.0"
                      className="h-9 w-full rounded-[4px] border border-paper-border bg-paper px-2.5 font-mono text-[12px] text-ink focus:border-accent"
                    />
                  </div>
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-medium text-ink-muted">
                    Endpoint
                  </label>
                  <input
                    type="text"
                    value={videoEndpoint}
                    onChange={(e) => setVideoEndpoint(e.target.value)}
                    placeholder="如 https://api.openai.com/v1"
                    className="h-9 w-full rounded-[4px] border border-paper-border bg-paper px-2.5 font-mono text-[12px] text-ink focus:border-accent"
                  />
                </div>

                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <label className="text-[11px] font-medium text-ink-muted">
                      API Key（留空保持现有密钥不变）
                    </label>
                    {mediaConfig?.hasVideoKey ? (
                      <button
                        type="button"
                        onClick={() => void handleClearMediaKey('video')}
                        className="text-[11px] text-danger hover:underline cursor-pointer"
                      >
                        清除密钥
                      </button>
                    ) : null}
                  </div>
                  <input
                    type="password"
                    value={videoKeyInput}
                    onChange={(e) => setVideoKeyInput(e.target.value)}
                    placeholder={
                      mediaConfig?.hasVideoKey
                        ? '已保存 ••••••••（输入新密钥以替换）'
                        : '输入视频生成 API Key…'
                    }
                    className="h-9 w-full rounded-[4px] border border-paper-border bg-paper px-2.5 font-mono text-[12px] text-ink focus:border-accent"
                  />
                </div>
              </div>
            </EditorialCard>
          </div>
        </section>

        {/* Section 3: Default Model & Thinking Depth */}
        <section className="space-y-3">
          <SectionLabel
            action={
              <span className="inline-flex items-center gap-1 text-[12px] text-ink-muted">
                <ArrowRightLeft className="h-3 w-3" />
                支持跨服务商交接上下文
              </span>
            }
          >
            默认模型与思考深度
          </SectionLabel>
          <EditorialCard padding="md" className="grid grid-cols-1 gap-6 md:grid-cols-2">
            <div className="space-y-4">
              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-ink-muted">
                  默认服务商与模型
                </label>
                <select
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
                  className="h-9 w-full rounded-[4px] border border-paper-border bg-paper px-3 text-[13px] text-ink focus:border-accent"
                >
                  {models.length === 0 ? (
                    <option value={selectedModelValue}>
                      {activeModel ? `${activeProvider ?? ''} · ${activeModel}` : '尚未加载可用模型'}
                    </option>
                  ) : (
                    Object.entries(groupedModels).map(([providerId, group]) => {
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
                    })
                  )}
                </select>
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between text-[12px]">
                  <span className="font-medium text-ink-muted">采样温度（Temperature）</span>
                  <span className="font-mono-tabular text-ink">
                    {temperature.toFixed(2)}
                  </span>
                </div>
                <input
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
                  className="w-full accent-accent"
                />
              </div>
            </div>

            <div className="space-y-3">
              <label className="block text-[12px] font-medium text-ink-muted">
                思考深度（Thinking Level）
              </label>
              <div
                role="radiogroup"
                aria-label="默认思考深度"
                className="grid grid-cols-5 rounded-[4px] border border-paper-border bg-paper p-0.5"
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
                      className={`h-8 rounded-[3px] text-[12px] font-medium cursor-pointer ${
                        active
                          ? 'border border-paper-border bg-surface text-accent shadow-[0_1px_2px_rgba(0,0,0,0.08)]'
                          : 'border border-transparent text-ink-muted hover:text-ink'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
              <p className="text-[12px] leading-[19px] text-ink-muted">
                跨模型交接（Cross-Provider Handoff）：在「剧本工作坊」或右侧边注栏随时切换服务商时，CineForge 会将当前步骤的完整对话上下文存入本地 SQLite，新模型直接无缝接力，无需重新粘贴稿件。
              </p>
            </div>
          </EditorialCard>
        </section>

        {/* Section 4: API Key Providers */}
        <section className="space-y-3">
          <SectionLabel>API Key 服务商</SectionLabel>
          {apiProviders.length === 0 ? (
            <EditorialCard padding="md">
              <p className="text-[13px] text-ink-muted">
                暂未从 Pi 引擎检测到服务商列表，请确认本地 Pi sidecar 正常运行。
              </p>
            </EditorialCard>
          ) : (
            <div className="divide-y divide-paper-border rounded-[6px] border border-paper-border bg-surface">
              {apiProviders.map((provider) => {
                const form = keyForms[provider.id] ?? {
                  apiKey: '',
                  baseUrl: provider.baseUrl || '',
                  defaultModel: provider.defaultModel || '',
                };
                const testState = testStates[provider.id];
                const isCustom = provider.id === 'custom';

                return (
                  <div key={provider.id} className="space-y-3 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2.5">
                        <KeyRound className="h-4 w-4 text-ink-muted" />
                        <span className="font-display text-[15px] font-semibold text-ink">
                          {provider.name}
                        </span>
                        <span className="font-mono-tabular text-[11px] text-ink-muted">
                          {provider.id}
                        </span>
                        {provider.modelCount ? (
                          <span className="font-mono-tabular text-[11px] text-ink-muted">
                            · {provider.modelCount} 模型
                          </span>
                        ) : null}
                      </div>

                      <div className="flex items-center gap-2">
                        {testState?.ok === true ? (
                          <span className="inline-flex items-center gap-1 font-mono-tabular text-[12px] text-ok">
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            {testState.latencyMs ?? 0}ms
                          </span>
                        ) : testState?.ok === false ? (
                          <span
                            className="max-w-[200px] truncate text-[12px] text-danger"
                            title={testState.error}
                          >
                            {testState.error || '连接失败'}
                          </span>
                        ) : null}

                        <StatusPill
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
                        </StatusPill>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                      <input
                        type="password"
                        value={form.apiKey}
                        onChange={(e) => updateForm(provider.id, { apiKey: e.target.value })}
                        placeholder={
                          provider.connected
                            ? '输入新密钥以替换现有凭据…'
                            : isCustom
                              ? 'API Key（本地 Ollama 可留空）'
                              : `输入 ${provider.name} API Key…`
                        }
                        className="h-9 rounded-[4px] border border-paper-border bg-paper px-3 font-mono text-[12px] text-ink sm:col-span-4 focus:border-accent"
                      />
                      <input
                        type="text"
                        value={form.baseUrl}
                        onChange={(e) => updateForm(provider.id, { baseUrl: e.target.value })}
                        placeholder={
                          isCustom
                            ? 'Base URL（如 http://127.0.0.1:11434/v1）'
                            : '自定义 Base URL（可选）'
                        }
                        className="h-9 rounded-[4px] border border-paper-border bg-paper px-3 font-mono text-[12px] text-ink sm:col-span-3 focus:border-accent"
                      />
                      <input
                        type="text"
                        value={form.defaultModel}
                        onChange={(e) =>
                          updateForm(provider.id, { defaultModel: e.target.value })
                        }
                        placeholder="默认模型 ID（可选）"
                        className="h-9 rounded-[4px] border border-paper-border bg-paper px-3 font-mono text-[12px] text-ink sm:col-span-2 focus:border-accent"
                      />
                      <div className="flex items-center gap-1.5 sm:col-span-3 sm:justify-end">
                        <EditorialButton
                          variant="primary"
                          size="sm"
                          loading={savingProvider === provider.id}
                          onClick={() => void handleSaveKey(provider)}
                        >
                          保存密钥
                        </EditorialButton>
                        <EditorialButton
                          variant="secondary"
                          size="sm"
                          loading={testState?.loading}
                          icon={<Activity className="h-3 w-3" />}
                          onClick={() => void handleTestKey(provider)}
                        >
                          测试
                        </EditorialButton>
                        {provider.connected ? (
                          <button
                            type="button"
                            title="移除凭据"
                            onClick={() => void handleDisconnect(provider.id)}
                            className="inline-flex h-8 w-8 items-center justify-center rounded-[4px] border border-paper-border text-ink-muted hover:bg-danger-soft hover:text-danger cursor-pointer"
                          >
                            <Unplug className="h-3.5 w-3.5" />
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Section 5: Token & Cost Ledger */}
        <section className="space-y-3">
          <SectionLabel>Token 与费用台账</SectionLabel>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <EditorialCard padding="sm">
              <div className="text-[12px] text-ink-muted">总 Token 用量</div>
              <div className="mt-1 font-mono-tabular text-[22px] font-semibold text-ink">
                {formatTokens(usageSummary?.totalTokens ?? 0)}
              </div>
            </EditorialCard>
            <EditorialCard padding="sm">
              <div className="text-[12px] text-ink-muted">累计费用（USD）</div>
              <div className="mt-1 font-mono-tabular text-[22px] font-semibold text-ink">
                {formatCost(usageSummary?.totalCostUsd ?? 0)}
              </div>
            </EditorialCard>
            <EditorialCard padding="sm">
              <div className="text-[12px] text-ink-muted">活跃服务商分布</div>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {usageSummary?.byProvider?.length ? (
                  usageSummary.byProvider.map((p) => (
                    <span
                      key={p.provider}
                      className="rounded-full border border-paper-border bg-paper px-2 py-0.5 font-mono-tabular text-[11px] text-ink"
                    >
                      {p.provider} · {formatCost(p.costUsd)}
                    </span>
                  ))
                ) : (
                  <span className="text-[12px] text-ink-muted">尚无调用记录</span>
                )}
              </div>
            </EditorialCard>
          </div>

          <EditorialCard padding="none" className="overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[12px]">
                <thead className="border-b border-paper-border bg-paper-muted text-ink-muted">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">时间</th>
                    <th className="px-4 py-2.5 font-medium">服务商</th>
                    <th className="px-4 py-2.5 font-medium">模型</th>
                    <th className="px-4 py-2.5 text-right font-medium">输入</th>
                    <th className="px-4 py-2.5 text-right font-medium">输出</th>
                    <th className="px-4 py-2.5 text-right font-medium">总 Token</th>
                    <th className="px-4 py-2.5 text-right font-medium">费用</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-paper-border">
                  {usageSummary?.recentLogs?.length ? (
                    usageSummary.recentLogs.map((log) => (
                      <tr key={log.id} className="hover:bg-paper">
                        <td className="px-4 py-2 font-mono-tabular text-ink-muted">
                          {(log.createdAt || '').replace('T', ' ').slice(0, 16)}
                        </td>
                        <td className="px-4 py-2 text-ink">{log.provider}</td>
                        <td className="px-4 py-2 font-mono text-ink-muted">
                          {log.modelId}
                        </td>
                        <td className="px-4 py-2 text-right font-mono-tabular text-ink-muted">
                          {formatTokens(log.inputTokens)}
                        </td>
                        <td className="px-4 py-2 text-right font-mono-tabular text-ink-muted">
                          {formatTokens(log.outputTokens)}
                        </td>
                        <td className="px-4 py-2 text-right font-mono-tabular font-medium text-ink">
                          {formatTokens(log.totalTokens)}
                        </td>
                        <td className="px-4 py-2 text-right font-mono-tabular text-ink">
                          {formatCost(log.costUsd)}
                        </td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td
                        colSpan={7}
                        className="px-4 py-8 text-center text-[12px] text-ink-muted"
                      >
                        尚未产生调用流水。开始在「剧本工作坊」或其它工坊生成内容后，这里将实时记录 Token 与费用明细。
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </EditorialCard>
        </section>
      </div>
    </main>
  );
}
