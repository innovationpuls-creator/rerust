import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { listen as tauriListen, type UnlistenFn } from '@tauri-apps/api/event';
import { open as shellOpen } from '@tauri-apps/plugin-shell';
import type {
  AppSettings,
  AssetRecord,
  DatabaseMeta,
  FileSelectImageResult,
  FileSelectTextResult,
  MediaReviewResult,
  MediaTaskSummary,
  PiAuthStatus,
  PiContext,
  PiLegacyImportResult,
  PiModelInfo,
  PiOAuthSession,
  PiProviderInfo,
  PiProviderTestResult,
  PiSidecarStatus,
  PiStreamEvent,
  PiStreamRequestPayload,
  PiStoredContext,
  PiUsageSummary,
  ProjectSummary,
  ScreenplayProject,
  ScreenplayProjectInit,
  ScreenplayProjectSummary,
  ScreenplayVersion,
  ScriptTaskDetail,
  ScriptTaskSummary,
  SeedanceAnalysis,
  SeedanceUnit,
  ThinkingLevel,
} from '../types/cineforge';

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
    __TAURI__?: unknown;
  }
}

export function isTauri(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
}

export async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) {
    throw new Error(`当前运行在浏览器预览模式，无法调用桌面命令: ${cmd}`);
  }
  return tauriInvoke<T>(cmd, args);
}

export async function listen<T>(
  event: string,
  handler: (payload: T) => void
): Promise<UnlistenFn> {
  if (!isTauri()) {
    return () => {};
  }
  return tauriListen<T>(event, (evt) => handler(evt.payload));
}

export async function openExternal(url: string): Promise<void> {
  if (!url || !/^https?:\/\//i.test(url)) return;
  if (isTauri()) {
    try {
      await shellOpen(url);
      return;
    } catch {
      // Fallback to browser open below
    }
  }
  if (typeof window !== 'undefined') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

// ── Pi Engine Sidecar Commands (exact rust-pi-bridge contract) ──

export function piStatus(): Promise<PiSidecarStatus> {
  return invoke<PiSidecarStatus>('pi_status');
}

export async function piListProviders(): Promise<PiProviderInfo[]> {
  const res = await invoke<{ providers?: PiProviderInfo[] } | PiProviderInfo[]>('pi_list_providers');
  return Array.isArray(res) ? res : res?.providers ?? [];
}

export async function piListModels(provider: string): Promise<PiModelInfo[]> {
  const res = await invoke<{ models?: PiModelInfo[] } | PiModelInfo[]>('pi_list_models', { provider });
  return Array.isArray(res) ? res : res?.models ?? [];
}

export function piGetAuthStatus(): Promise<PiAuthStatus> {
  return invoke<PiAuthStatus>('pi_get_auth_status');
}

export function piSaveApiKey(payload: {
  provider: string;
  apiKey: string;
  baseUrl?: string;
  defaultModel?: string;
}): Promise<{ ok: boolean; provider: string }> {
  return invoke('pi_save_api_key', { payload });
}

export function piRemoveAuth(provider: string): Promise<{ ok: boolean; provider: string }> {
  return invoke('pi_remove_auth', { provider });
}

export function piSaveDefaults(payload: {
  activeProvider: string;
  activeModel: string;
  thinkingLevel?: ThinkingLevel;
  temperature?: number;
}): Promise<{ ok: boolean }> {
  return invoke('pi_save_defaults', { payload });
}

export function piTestProvider(payload: {
  provider: string;
  modelId?: string;
  apiKey?: string;
  baseUrl?: string;
}): Promise<PiProviderTestResult> {
  return invoke<PiProviderTestResult>('pi_test_provider', { payload });
}

export function piOAuthStart(provider: string): Promise<PiOAuthSession> {
  return invoke<PiOAuthSession>('pi_oauth_start', { provider });
}

export function piOAuthStatus(sessionId: string): Promise<PiOAuthSession> {
  return invoke<PiOAuthSession>('pi_oauth_status', { sessionId });
}

export function piOAuthSubmit(sessionId: string, input: string): Promise<{ ok: boolean }> {
  return invoke('pi_oauth_submit', { sessionId, input });
}

export function piStreamGenerate(payload: PiStreamRequestPayload): Promise<PiStreamEvent> {
  return invoke<PiStreamEvent>('pi_stream_generate', { payload });
}

export function piAbortStream(requestId: string): Promise<{ ok: boolean; aborted: boolean }> {
  return invoke('pi_abort_stream', { requestId });
}

export function piGetUsageSummary(): Promise<PiUsageSummary> {
  return invoke<PiUsageSummary>('pi_get_usage_summary');
}

export function piGetContext(sessionKey: string): Promise<PiStoredContext | null> {
  return invoke<PiStoredContext | null>('pi_get_context', { sessionKey });
}

export function piSaveContext(
  sessionKey: string,
  provider: string,
  modelId: string,
  context: PiContext
): Promise<void> {
  return invoke<void>('pi_save_context', { sessionKey, provider, modelId, context });
}

export function piImportLegacySettings(): Promise<PiLegacyImportResult> {
  return invoke<PiLegacyImportResult>('pi_import_legacy_settings');
}

// ── Projects & Tasks ──

export function getProjects(): Promise<ProjectSummary[]> {
  return invoke<ProjectSummary[]>('get_projects');
}

export function renameProject(
  projectId: string,
  newName: string
): Promise<{ success: boolean }> {
  return invoke('rename_project', { projectId, newName });
}

export function deleteProject(
  projectId: string
): Promise<{ success: boolean; projectId: string }> {
  return invoke('delete_project', { projectId });
}

export function getRecentScriptTasks(): Promise<ScriptTaskSummary[]> {
  return invoke<ScriptTaskSummary[]>('get_recent_script_tasks');
}

export function loadScriptTask(taskId: string): Promise<ScriptTaskDetail | null> {
  return invoke<ScriptTaskDetail | null>('load_script_task', { taskId });
}

export function saveScriptDraft(payload: {
  mode: string;
  duration?: string;
  inputSummary: string;
  stylePreset?: string;
  genres?: string;
  audience?: string;
  tone?: string;
  ending?: string;
  outputMode?: string;
  episodes?: string;
  customStyle?: string;
  projectId?: string;
  taskId?: string;
}): Promise<{ projectId: string; taskId: string; savedAt: string }> {
  return invoke('save_script_draft', { payload });
}

export function updateScriptBody(taskId: string, newBody: string): Promise<void> {
  return invoke<void>('update_script_body', { taskId, newBody });
}

export function deleteScriptTask(
  taskId: string
): Promise<{ success: boolean; taskId: string }> {
  return invoke('delete_script_task', { taskId });
}

// ── Assets ──

export function getAssetsByTask(taskId: string): Promise<AssetRecord[]> {
  return invoke<AssetRecord[]>('get_assets_by_task', { taskId });
}

export function updateAssets(
  taskId: string,
  characters: string,
  scenes: string,
  props: string
): Promise<void> {
  return invoke<void>('update_assets', { taskId, characters, scenes, props });
}

// ── Seedance & Quality Check ──

export function seedanceGetAnalysis(taskId: string): Promise<SeedanceAnalysis | null> {
  return invoke<SeedanceAnalysis | null>('seedance_get_analysis', {
    payload: { taskId },
  });
}

export function seedanceListUnits(taskId: string): Promise<SeedanceUnit[]> {
  return invoke<SeedanceUnit[]>('seedance_list_units', {
    payload: { taskId },
  });
}

export function runPromptQualityCheck(taskId: string): Promise<MediaReviewResult> {
  return invoke<MediaReviewResult>('run_prompt_quality_check', { taskId });
}

// ── Image & Video Prompt Tasks ──

export function getRecentImageTasks(): Promise<MediaTaskSummary[]> {
  return invoke<MediaTaskSummary[]>('get_recent_image_tasks');
}

export function getRecentVideoTasks(): Promise<MediaTaskSummary[]> {
  return invoke<MediaTaskSummary[]>('get_recent_video_tasks');
}

export function saveImagePromptDraft(payload: {
  mode: string;
  sourceScript?: string;
  visualStyle?: string;
  imageGoal?: string;
  projectId?: string;
}): Promise<{ projectId: string; taskId: string; savedAt: string }> {
  return invoke('save_image_prompt_draft', { payload });
}

export function saveVideoPromptDraft(payload: {
  mode: string;
  projectId?: string;
  scriptBeats?: string;
  videoStyle?: string;
  motionFocus?: string;
}): Promise<{ projectId: string; taskId: string; savedAt: string }> {
  return invoke('save_video_prompt_draft', { payload });
}

export function deleteImageTask(
  taskId: string
): Promise<{ success: boolean; taskId: string }> {
  return invoke('delete_image_task', { taskId });
}

export function deleteVideoTask(
  taskId: string
): Promise<{ success: boolean; taskId: string }> {
  return invoke('delete_video_task', { taskId });
}

// ── Screenplay Workshop ──

export function screenplaySkillStatus(): Promise<Record<string, unknown>> {
  return invoke('screenplay_skill_status');
}

export function screenplayCreateProject(
  init: ScreenplayProjectInit
): Promise<ScreenplayProject> {
  return invoke<ScreenplayProject>('screenplay_create_project', { init });
}

export function screenplayGetProject(
  projectId: string
): Promise<ScreenplayProject | null> {
  return invoke<ScreenplayProject | null>('screenplay_get_project', { projectId });
}

export function screenplayListRecentProjects(
  limit = 20
): Promise<ScreenplayProjectSummary[]> {
  return invoke<ScreenplayProjectSummary[]>('screenplay_list_recent_projects', { limit });
}

export function screenplayDeleteProject(
  projectId: string
): Promise<{ success: boolean }> {
  return invoke('screenplay_delete_project', { projectId });
}

export function screenplayUpdateStepStructured(payload: {
  projectId: string;
  stepNumber: number;
  structured: unknown;
}): Promise<{ success: boolean }> {
  return invoke('screenplay_update_step_structured', { payload });
}

export function screenplayRenameProject(payload: {
  projectId: string;
  newName: string;
}): Promise<{ success: boolean }> {
  return invoke('screenplay_rename_project', { payload });
}

export function screenplayFinalizeToScriptTask(payload: {
  projectId: string;
}): Promise<{ taskId: string; projectId?: string; [key: string]: unknown }> {
  return invoke('screenplay_finalize_to_script_task', { payload });
}

export function screenplayApproveStep(payload: {
  projectId: string;
  stepNumber: number;
  nextStep?: number;
}): Promise<ScreenplayProject> {
  return invoke<ScreenplayProject>('screenplay_approve_step', { payload });
}

export function screenplayRollbackTo(payload: {
  projectId: string;
  targetStep: number;
}): Promise<ScreenplayProject> {
  return invoke<ScreenplayProject>('screenplay_rollback_to', { payload });
}

export function screenplayListVersions(payload: {
  projectId: string;
  stepNumber: number;
}): Promise<ScreenplayVersion[]> {
  return invoke<ScreenplayVersion[]>('screenplay_list_versions', { payload });
}

export function screenplayRestoreVersion(payload: {
  projectId: string;
  stepNumber: number;
  versionId: string;
}): Promise<void> {
  return invoke<void>('screenplay_restore_version', { payload });
}

export function screenplaySetStepSelection(payload: {
  projectId: string;
  stepNumber: number;
  selectionId?: string | null;
}): Promise<void> {
  return invoke<void>('screenplay_set_step_selection', { payload });
}

export function screenplayGetCheckpoint(payload: {
  projectId: string;
  trigger: string;
}): Promise<string | null> {
  return invoke<string | null>('screenplay_get_checkpoint', { payload });
}

export function screenplayGetCachedSelfcheck(payload: {
  projectId: string;
  stepNumber: number;
}): Promise<Record<string, unknown> | null> {
  return invoke('screenplay_get_cached_selfcheck', { payload });
}

// ── File Pickers & System ──

export function selectTextFile(): Promise<FileSelectTextResult> {
  return invoke<FileSelectTextResult>('select_text_file');
}

export function selectImageFile(): Promise<FileSelectImageResult> {
  return invoke<FileSelectImageResult>('select_image_file');
}

export function getVersion(): Promise<string> {
  return invoke<string>('get_version');
}

export function getDatabaseMeta(): Promise<DatabaseMeta> {
  return invoke<DatabaseMeta>('get_database_meta');
}

export function getAppSettings(): Promise<AppSettings> {
  return invoke<AppSettings>('get_app_settings');
}

export function saveAppSettings(payload: AppSettings): Promise<AppSettings> {
  return invoke<AppSettings>('save_app_settings', { payload });
}
