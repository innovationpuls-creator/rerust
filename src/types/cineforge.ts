export type WorkspaceMode = 'slate' | 'table' | 'contact_sheet';

export type AssetCategory = 'characters' | 'scenes' | 'props';

export interface AssetItem {
  id: string;
  name: string;
  subtitle?: string;
  description: string;
  visualPrompt?: string;
}

export interface AssetBibleState {
  characters: AssetItem[];
  scenes: AssetItem[];
  props: AssetItem[];
}

export interface ParsedScene {
  id: string;
  index: number;
  label: string;
  heading: string;
  intExt: string;
  location: string;
  timeOfDay: string;
  body: string;
  rawStart: number;
  rawEnd: number;
  estimatedSec: number;
}

export interface ShotCardData {
  unitIndex: number;
  title: string;
  durationSec: number;
  subShotCount: number;
  sceneType: string;
  summary: string;
  copyArea: string;
  noteArea: string;
  status: 'pending' | 'running' | 'done' | 'failed';
  errorMessage?: string;
  sceneIndexHint?: number | null;
}

export type WorkflowTab =
  | 'screenplay'
  | 'assets'
  | 'seedance'
  | 'prompts'
  | 'agent'
  | 'models';

export type ThemeMode = 'light' | 'dark';

export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high';

export type PiAuthType = 'oauth' | 'api_key' | 'env' | null;

export interface PiSidecarStatus {
  running: boolean;
  ready?: boolean;
  port?: number | null;
  nodePath?: string | null;
  enginePath?: string | null;
  error?: string | null;
}

export interface PiProviderInfo {
  id: string;
  name: string;
  supportsOAuth: boolean;
  oauthProviderId?: string | null;
  envKey?: string | null;
  connected: boolean;
  authType: PiAuthType;
  expiresAt?: number | string | null;
  baseUrl?: string | null;
  defaultModel?: string | null;
  modelCount?: number;
}

export interface PiModelCost {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface PiModelInfo {
  id: string;
  name: string;
  provider: string;
  api?: string;
  reasoning?: boolean;
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
  cost?: PiModelCost;
}

export interface PiAuthStatus {
  activeProvider?: string | null;
  activeModel?: string | null;
  thinkingLevel?: ThinkingLevel | null;
  temperature?: number | null;
  providers: PiProviderInfo[];
}

export interface PiUsageCost {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  total: number;
}

export interface PiUsage {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens: number;
  cost?: PiUsageCost;
}

export interface PiUsageLog {
  id: string;
  sessionKey?: string | null;
  provider: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens: number;
  costUsd: number;
  stopReason?: string | null;
  createdAt: string;
}

export interface PiProviderUsageBreakdown {
  provider: string;
  totalTokens: number;
  costUsd: number;
  calls?: number;
}

export interface PiUsageSummary {
  totalTokens: number;
  totalCostUsd: number;
  byProvider: PiProviderUsageBreakdown[];
  recentLogs: PiUsageLog[];
}

export interface PiMessageContentPart {
  type: 'text' | 'image' | 'thinking' | 'toolCall' | string;
  text?: string;
  thinking?: string;
  data?: string;
  mimeType?: string;
  [key: string]: unknown;
}

export interface PiMessage {
  role: 'user' | 'assistant' | 'toolResult' | 'system' | string;
  content: string | PiMessageContentPart[];
  timestamp?: number;
  [key: string]: unknown;
}

export interface PiContext {
  systemPrompt?: string;
  messages: PiMessage[];
  tools?: unknown[];
  [key: string]: unknown;
}

export interface PiStoredContext {
  sessionKey: string;
  provider: string;
  modelId: string;
  context: PiContext;
  updatedAt: string;
}

export type PiOAuthSessionStatus =
  | 'starting'
  | 'pending_auth'
  | 'awaiting_code'
  | 'completed'
  | 'error';

export interface PiOAuthSession {
  sessionId: string;
  provider: string;
  status: PiOAuthSessionStatus;
  authUrl?: string | null;
  instructions?: string | null;
  awaitingPrompt?: boolean;
  promptMessage?: string | null;
  progress?: string | null;
  error?: string | null;
}

export type PiStreamEvent =
  | {
      type: 'start';
      requestId: string;
      provider: string;
      model: string;
    }
  | {
      type: 'thinking_delta';
      requestId: string;
      delta: string;
    }
  | {
      type: 'text_delta';
      requestId: string;
      delta: string;
    }
  | {
      type: 'toolcall_delta';
      requestId: string;
      toolName?: string;
      partialArgs?: string;
    }
  | {
      type: 'done';
      requestId: string;
      text: string;
      thinking?: string;
      stopReason?: string;
      usage?: PiUsage;
      context?: PiContext;
    }
  | {
      type: 'aborted';
      requestId: string;
      text?: string;
      thinking?: string;
      context?: PiContext;
    }
  | {
      type: 'error';
      requestId: string;
      error: string;
    };

export interface PiStreamRequestPayload {
  requestId: string;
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
}

export interface PiProviderTestResult {
  ok: boolean;
  latencyMs?: number;
  model?: string | null;
  error?: string | null;
}

export interface PiLegacyImportResult {
  imported: boolean;
  provider?: string;
  model?: string;
  reason?: string;
  error?: string;
}

// ── Media Generation (v3.1.0) ──

export interface MediaConfig {
  imageProvider: string;
  imageEndpoint: string;
  imageModel: string;
  hasImageKey: boolean;
  videoProvider: string;
  videoEndpoint: string;
  videoModel: string;
  hasVideoKey: boolean;
}

export interface MediaConfigPatch {
  imageProvider?: string;
  imageEndpoint?: string;
  imageKey?: string;
  imageModel?: string;
  videoProvider?: string;
  videoEndpoint?: string;
  videoKey?: string;
  videoModel?: string;
}

export interface MediaModelOption {
  id: string;
  name: string;
  ownedBy?: string | null;
  recommended?: boolean;
}

export interface MediaModelsListResult {
  ok: boolean;
  models: MediaModelOption[];
  endpointUsed?: string | null;
  totalCount?: number;
  error?: string | null;
}

export interface MediaGenerationRecord {
  id: string;
  kind: 'image' | 'video' | string;
  taskId?: string | null;
  unitIndex?: number | null;
  prompt: string;
  model?: string | null;
  provider?: string | null;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | string;
  jobId?: string | null;
  filePath?: string | null;
  dataUrl?: string | null;
  videoUrl?: string | null;
  mimeType?: string | null;
  errorMessage?: string | null;
  /** Only on a cancelled image: false when the upstream had already been asked for it */
  remoteCancelled?: boolean;
  createdAt: string;
  updatedAt?: string;
}

export interface VideoJobStatus {
  id?: string;
  jobId: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | string;
  /** Only on a cancelled job: whether the upstream service accepted the cancel too */
  remoteCancelled?: boolean;
  videoUrl?: string | null;
  filePath?: string | null;
  dataUrl?: string | null;
  mimeType?: string | null;
  progress?: number | null;
  error?: string | null;
  errorMessage?: string | null;
  prompt?: string | null;
  model?: string | null;
  provider?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

// ── Pi Agentic Director Pipeline (v3.1.0) ──

export type AgentStageId =
  | 'script'
  | 'review'
  | 'assets'
  | 'storyboard'
  | 'media_prompts';

export interface AgentRunArtifacts {
  script?: Record<string, unknown> | string | null;
  review?: MediaReviewResult | Record<string, unknown> | null;
  assets?: Record<string, unknown> | unknown[] | string | null;
  storyboard?: Record<string, unknown> | unknown[] | string | null;
  mediaPrompts?: Record<string, unknown> | unknown[] | string | null;
  [key: string]: unknown;
}

export type AgentEvent =
  | {
      type: 'run_start';
      runId: string;
      stages: AgentStageId[];
    }
  | {
      type: 'stage_start';
      runId: string;
      stage: AgentStageId;
      attempt: number;
    }
  | {
      type: 'thinking_delta';
      runId: string;
      stage: AgentStageId;
      delta: string;
    }
  | {
      type: 'text_delta';
      runId: string;
      stage: AgentStageId;
      delta: string;
    }
  | {
      type: 'stage_rework';
      runId: string;
      stage: AgentStageId;
      attempt: number;
      score: number;
      threshold: number;
      feedback: string;
    }
  | {
      type: 'stage_awaiting_approval';
      runId: string;
      stage: AgentStageId;
      attempt: number;
      output: unknown;
      review?: MediaReviewResult | Record<string, unknown> | null;
    }
  | {
      type: 'stage_done';
      runId: string;
      stage: AgentStageId;
      output: unknown;
      usage?: PiUsage | null;
    }
  | {
      type: 'run_done';
      runId: string;
      artifacts: AgentRunArtifacts;
      totalUsage?: PiUsage | null;
    }
  | {
      type: 'run_aborted';
      runId: string;
      stage?: AgentStageId | null;
      partialArtifacts?: AgentRunArtifacts | null;
    }
  | {
      type: 'run_error';
      runId: string;
      stage?: AgentStageId | null;
      error: string;
    };

export interface AgentRunPayload {
  runId?: string;
  title?: string;
  concept: string;
  duration?: string;
  style?: string;
  genres?: string[];
  provider?: string;
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
  reviewThreshold?: number;
  maxReworkRounds?: number;
  pauseForApproval?: boolean;
  [key: string]: unknown;
}

// ── Export & Archive (v3.1.0) ──

export interface ExportFileResult {
  cancelled: boolean;
  filePath?: string | null;
}

export interface ImportedArchiveResult {
  projectId: string;
  taskId?: string | null;
  projectName?: string | null;
}

export interface ProjectTaskSummary {
  taskId: string;
  moduleType: 'script' | 'image' | 'video' | string;
  mode?: string;
  stage?: string;
  updatedAt?: string;
  reviewScore?: number | null;
  reviewStatus?: string | null;
}

export interface ProjectSummary {
  projectId: string;
  id?: string;
  name: string;
  moduleType?: string;
  status?: string;
  updatedAt: string;
  tasks?: ProjectTaskSummary[];
  taskCount?: number;
  [key: string]: unknown;
}

export interface ScreenplayProjectInit {
  name?: string | null;
  concept?: string | null;
  duration?: string | null;
  path?: string | null;
  importedScript?: string | null;
  importedFileName?: string | null;
  format?: string | null;
  ultrashortMode?: string | null;
  genres?: string[] | null;
  chinese?: boolean | null;
  master?: string | null;
}

export interface ScreenplayVersion {
  id: string;
  stepNumber: number;
  versionNumber: number;
  label?: string | null;
  output?: string | null;
  structured?: Record<string, unknown> | unknown[] | null;
  userFeedback?: string | null;
  createdAt: string;
  isActive: boolean;
}

export interface ScreenplayStepRecord {
  versions: ScreenplayVersion[];
}

export interface ScreenplayProjectSummary {
  projectId: string;
  updatedAt: string;
  name?: string | null;
  concept?: string | null;
}

export interface ScreenplayProject {
  projectId: string;
  init: ScreenplayProjectInit;
  createdAt: string;
  updatedAt: string;
  currentStep: number;
  doneSteps: number[];
  steps: Record<string, ScreenplayStepRecord>;
  selections: Record<string, string>;
  selfchecks?: Record<string, { items: unknown[]; createdAt: string }>;
  linkedScriptTaskId?: string | null;
  checkpoints?: Record<string, string>;
  structuralChoices?: unknown;
}

export interface ScriptTaskSummary {
  taskId: string;
  projectId: string;
  projectName: string;
  mode: string;
  inputSummary: string;
  genre: string;
  style: string;
  duration: string;
  stage: string;
  updatedAt: string;
  reviewScore?: number | null;
  reviewStatus?: string | null;
}

export interface ScriptTaskDetail {
  taskId?: string;
  id?: string;
  projectId?: string;
  projectName?: string;
  title?: string;
  body?: string;
  scriptBody?: string;
  content?: string;
  inputSummary?: string;
  duration?: string;
  genre?: string;
  style?: string;
  stage?: string;
  sections?: Array<{ title?: string; content?: string; [key: string]: unknown }>;
  characters?: Array<{ name?: string; description?: string; [key: string]: unknown }>;
  updatedAt?: string;
  [key: string]: unknown;
}

export interface AssetRecord {
  id: string;
  assetType: 'character' | 'scene' | 'prop' | 'characters' | 'scenes' | 'props' | string;
  assetDataJson?: string | null;
  assetData?: Record<string, unknown> | unknown[] | null;
  createdAt?: string;
}

export interface SeedanceAnalysis {
  taskId?: string | null;
  paragraphIndexJson?: string | null;
  structureType?: string | null;
  emotionMapJson?: string | null;
  unitsPlanJson?: string | null;
  totalSec?: number | null;
  totalUnits?: number | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface SeedanceUnit {
  id?: string | null;
  taskId?: string | null;
  unitIndex?: number | null;
  durationSec?: number | null;
  sceneType?: string | null;
  subShotCount?: number | null;
  copyArea?: string | null;
  noteAreaJson?: string | null;
  status?: 'pending' | 'running' | 'completed' | 'done' | 'failed' | 'error' | string | null;
  retryCount?: number | null;
  errorMessage?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface MediaPromptSection {
  id?: string;
  title: string;
  prompt: string;
  negativePrompt?: string;
  camera?: string;
  lighting?: string;
  duration?: string;
  ratio?: string;
  notes?: string;
}

export interface MediaReviewDimension {
  name: string;
  score: number;
  comment?: string;
}

export interface MediaReviewIssue {
  severity?: 'low' | 'medium' | 'high' | 'info' | 'warn' | 'error' | string;
  message: string;
  suggestion?: string;
}

export interface MediaReviewResult {
  score: number;
  summary?: string;
  status?: string;
  dimensions?: MediaReviewDimension[];
  issues?: Array<MediaReviewIssue | string>;
  suggestions?: string[];
  [key: string]: unknown;
}

export interface MediaTaskSummary {
  taskId: string;
  projectId?: string;
  projectName?: string;
  mode?: string;
  stage?: string;
  sourceScript?: string;
  visualStyle?: string;
  imageGoal?: string;
  scriptBeats?: string;
  videoStyle?: string;
  motionFocus?: string;
  updatedAt?: string;
  [key: string]: unknown;
}

export interface AppSettings {
  textEndpoint: string;
  textKey: string;
  textModel: string;
  textMode: string;
  imageEndpoint: string;
  imageKey: string;
  imageModel: string;
  reviewThreshold: number;
  enableLocalSave: boolean;
}

export interface DatabaseMeta {
  dbPath?: string;
  dataDir?: string;
  error?: string;
}

export interface FileSelectTextResult {
  cancelled: boolean;
  filePath?: string;
  content: string;
  error?: string;
}

export interface FileSelectImageResult {
  cancelled: boolean;
  filePath?: string;
  base64: string;
  mimeType: string;
  error?: string;
}
