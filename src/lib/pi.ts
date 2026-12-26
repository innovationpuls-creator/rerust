import { listen, piAbortStream, piStreamGenerate } from './tauri';
import type {
  PiContext,
  PiMessage,
  PiProviderInfo,
  PiStreamEvent,
  ThinkingLevel,
  PiUsage,
} from '../types/cineforge';

export interface StreamPiOptions {
  requestId?: string;
  sessionKey?: string;
  provider: string;
  modelId: string;
  systemPrompt?: string;
  messages: PiMessage[];
  thinkingLevel?: ThinkingLevel;
  temperature?: number;
  maxTokens?: number;
  baseUrl?: string;
  customModel?: string;
  tools?: unknown[];
  onStart?: (event: Extract<PiStreamEvent, { type: 'start' }>) => void;
  onThinkingDelta?: (delta: string, accumulated: string) => void;
  onTextDelta?: (delta: string, accumulated: string) => void;
  onToolCallDelta?: (event: Extract<PiStreamEvent, { type: 'toolcall_delta' }>) => void;
  onEvent?: (event: PiStreamEvent) => void;
}

export interface StreamPiResult {
  requestId: string;
  status: 'done' | 'aborted';
  text: string;
  thinking: string;
  stopReason?: string;
  usage?: PiUsage;
  context?: PiContext;
}

export interface StreamPiHandle {
  requestId: string;
  abort: () => Promise<void>;
  promise: Promise<StreamPiResult>;
}

export function createRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Starts a streaming Pi SDK generation request over Tauri IPC.
 * Listens on `pi:stream-event` scoped strictly to `requestId`, calls
 * `pi_stream_generate`, and guarantees listener cleanup.
 */
export function streamPiGeneration(options: StreamPiOptions): StreamPiHandle {
  const requestId = options.requestId ?? createRequestId();
  let accumulatedText = '';
  let accumulatedThinking = '';
  let abortedLocally = false;

  const abort = async (): Promise<void> => {
    abortedLocally = true;
    try {
      await piAbortStream(requestId);
    } catch {
      // Ignore abort errors if the stream already finished
    }
  };

  const promise = (async (): Promise<StreamPiResult> => {
    let unlisten: (() => void) | null = null;
    let sawTerminalEvent = false;
    let terminalResult: StreamPiResult | null = null;
    let terminalError: string | null = null;

    const handleEvent = (event: PiStreamEvent) => {
      if (!event || event.requestId !== requestId) return;
      options.onEvent?.(event);

      switch (event.type) {
        case 'start':
          options.onStart?.(event);
          break;
        case 'thinking_delta':
          accumulatedThinking += event.delta ?? '';
          options.onThinkingDelta?.(event.delta ?? '', accumulatedThinking);
          break;
        case 'text_delta':
          accumulatedText += event.delta ?? '';
          options.onTextDelta?.(event.delta ?? '', accumulatedText);
          break;
        case 'toolcall_delta':
          options.onToolCallDelta?.(event);
          break;
        case 'done':
          sawTerminalEvent = true;
          if (event.stopReason === 'error') {
            terminalError =
              (event as { error?: string; errorMessage?: string }).error ||
              (event as { error?: string; errorMessage?: string }).errorMessage ||
              '模型生成中断（Provider 返回错误）';
            break;
          }
          terminalResult = {
            requestId,
            status: event.stopReason === 'aborted' ? 'aborted' : 'done',
            text:
              typeof event.text === 'string' && event.text.length > 0
                ? event.text
                : accumulatedText,
            thinking:
              typeof event.thinking === 'string' && event.thinking.length > 0
                ? event.thinking
                : accumulatedThinking,
            stopReason: event.stopReason,
            usage: event.usage,
            context: event.context,
          };
          break;
        case 'aborted':
          sawTerminalEvent = true;
          terminalResult = {
            requestId,
            status: 'aborted',
            text:
              typeof event.text === 'string' && event.text.length > 0
                ? event.text
                : accumulatedText,
            thinking:
              typeof event.thinking === 'string' && event.thinking.length > 0
                ? event.thinking
                : accumulatedThinking,
            context: event.context,
          };
          break;
        case 'error':
          sawTerminalEvent = true;
          terminalError =
            event.error ||
            (event as { errorMessage?: string }).errorMessage ||
            '生成失败';
          break;
      }
    };

    try {
      unlisten = await listen<PiStreamEvent>('pi:stream-event', handleEvent);

      if (abortedLocally) {
        return {
          requestId,
          status: 'aborted',
          text: accumulatedText,
          thinking: accumulatedThinking,
        };
      }

      const finalEvent = await piStreamGenerate({
        requestId,
        sessionKey: options.sessionKey,
        provider: options.provider,
        modelId: options.modelId,
        systemPrompt: options.systemPrompt,
        messages: options.messages,
        thinkingLevel: options.thinkingLevel ?? 'medium',
        temperature: options.temperature,
        maxTokens: options.maxTokens,
        baseUrl: options.baseUrl,
        customModel: options.customModel,
        tools: options.tools,
      });

      if (!sawTerminalEvent && finalEvent) {
        handleEvent(finalEvent);
      }

      if (terminalError) {
        throw new Error(terminalError);
      }

      if (terminalResult) {
        return terminalResult;
      }

      return {
        requestId,
        status: abortedLocally ? 'aborted' : 'done',
        text: accumulatedText,
        thinking: accumulatedThinking,
      };
    } catch (err) {
      if (abortedLocally) {
        return {
          requestId,
          status: 'aborted',
          text: accumulatedText,
          thinking: accumulatedThinking,
        };
      }
      throw err instanceof Error ? err : new Error(String(err));
    } finally {
      if (unlisten) {
        try {
          unlisten();
        } catch {
          // Ignore unlisten cleanup errors
        }
      }
    }
  })();

  return { requestId, abort, promise };
}

export function formatTokens(n: number | null | undefined): string {
  const value = typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(2)}M`;
  }
  if (value >= 10_000) {
    return `${(value / 1_000).toFixed(1)}k`;
  }
  return value.toLocaleString('en-US');
}

export function formatCost(usd: number | null | undefined): string {
  const value = typeof usd === 'number' && Number.isFinite(usd) ? Math.max(0, usd) : 0;
  if (value === 0) return '$0.00';
  if (value < 0.0001) return '<$0.0001';
  if (value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(3)}`;
}

export function thinkingLabel(level: ThinkingLevel | string | null | undefined): string {
  switch (level) {
    case 'off':
      return '关闭';
    case 'minimal':
      return '极简';
    case 'low':
      return '低';
    case 'medium':
      return '中';
    case 'high':
      return '高';
    default:
      return '中';
  }
}

export function providerBadgeLabel(
  provider: PiProviderInfo | { authType?: string | null; connected?: boolean } | null | undefined
): string {
  if (!provider || !provider.connected) return '未连接';
  switch (provider.authType) {
    case 'oauth':
      return 'OAuth 订阅';
    case 'api_key':
      return 'API Key';
    case 'env':
      return '环境变量';
    default:
      return '已连接';
  }
}
