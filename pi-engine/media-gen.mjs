import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import {
  createHttpError,
  resolveApiKey,
  sanitizeSecret,
} from "./providers.mjs";

const IMAGE_TIMEOUT_MS = 120_000;
const VIDEO_SUBMIT_TIMEOUT_MS = 60_000;
const VIDEO_POLL_TIMEOUT_MS = 30_000;
const MEDIA_MODELS_TIMEOUT_MS = 25_000;
const VIDEO_CANCEL_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
// A new job may not be visible on every upstream node yet, so a 404 only counts as final after this
const JOB_GONE_AFTER_MS = 10 * 60_000;
const MAX_MEDIA_BYTES = 200 * 1024 * 1024;

const IMAGE_MODEL_PATTERN =
  /image|flux|dall|imagen|sd|stable|midjourney|jimeng|kolors|cogview|ideogram|recraft|seedream|qwen-image|gpt-image/i;
const VIDEO_MODEL_PATTERN =
  /video|sora|veo|seedance|kling|runway|luma|minimax|hailuo|wan|vidu|pika|cogvideo|jimeng|pixverse/i;

const SAFE_JOB_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,119}$/;

const ENDPOINT_SUFFIXES = [
  "/images/generations",
  "/videos/generations",
  "/chat/completions",
  "/videos",
  "/models",
];

function writeFileAtomic(filePath, data, mode = 0o600) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    writeFileSync(tmpPath, data, { mode });
    chmodSync(tmpPath, mode);
    renameSync(tmpPath, filePath);
    chmodSync(filePath, mode);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failures
    }
    throw err;
  }
}

export function validateHttpUrl(rawUrl, label = "端点 URL") {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw createHttpError(400, `${label} 不能为空。`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw createHttpError(400, `${label} 格式无效：${rawUrl.trim()}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw createHttpError(
      400,
      `${label} 仅支持 http 或 https 协议（收到 ${parsed.protocol}）。`,
    );
  }
  return parsed.toString();
}

function normalizeOpenAIEndpoint(rawEndpoint, suffix) {
  const validated = validateHttpUrl(rawEndpoint, "媒体生成端点");
  const trimmed = validated.replace(/\/+$/, "");
  if (trimmed.endsWith(suffix)) {
    return trimmed;
  }
  // Support base URLs ending in /videos when suffix is /videos/generations
  if (suffix === "/videos/generations" && trimmed.endsWith("/videos")) {
    return trimmed;
  }
  return `${trimmed}${suffix}`;
}

function detectImageFormat(buffer, contentType = "") {
  if (buffer.length >= 8) {
    // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
    if (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    ) {
      return { mimeType: "image/png", ext: "png" };
    }
    // JPEG magic bytes: FF D8 FF
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      return { mimeType: "image/jpeg", ext: "jpg" };
    }
    // WEBP magic bytes: RIFF....WEBP
    if (
      buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
      buffer.length >= 12 &&
      buffer.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
      return { mimeType: "image/webp", ext: "webp" };
    }
    // GIF magic bytes
    if (buffer.subarray(0, 4).toString("ascii") === "GIF8") {
      return { mimeType: "image/gif", ext: "gif" };
    }
  }
  const lower = String(contentType || "").toLowerCase();
  if (lower.includes("webp")) return { mimeType: "image/webp", ext: "webp" };
  if (lower.includes("jpeg") || lower.includes("jpg")) {
    return { mimeType: "image/jpeg", ext: "jpg" };
  }
  if (lower.includes("gif")) return { mimeType: "image/gif", ext: "gif" };
  return { mimeType: "image/png", ext: "png" };
}

function aspectRatioToSize(aspectRatio) {
  switch (String(aspectRatio || "").trim()) {
    case "16:9":
    case "21:9":
      return "1536x1024";
    case "9:16":
    case "3:4":
      return "1024x1536";
    case "4:3":
      return "1280x960";
    case "1:1":
      return "1024x1024";
    default:
      return "1024x1024";
  }
}

async function readResponseBuffer(response, maxBytes = MAX_MEDIA_BYTES) {
  const lenHeader = response.headers.get("content-length");
  if (lenHeader) {
    const expected = Number(lenHeader);
    if (Number.isFinite(expected) && expected > maxBytes) {
      throw createHttpError(502, "生成的媒体文件超出大小限制。");
    }
  }
  const arrayBuf = await response.arrayBuffer();
  const buf = Buffer.from(arrayBuf);
  if (buf.length > maxBytes) {
    throw createHttpError(502, "生成的媒体文件超出大小限制。");
  }
  if (buf.length === 0) {
    throw createHttpError(502, "上游服务返回了空的媒体文件。");
  }
  return buf;
}

async function parseErrorMessage(response, secrets) {
  let detail = "";
  try {
    const text = await response.text();
    if (text) {
      try {
        const parsed = JSON.parse(text);
        detail =
          parsed?.error?.message ||
          parsed?.message ||
          (typeof parsed?.error === "string" ? parsed.error : "") ||
          text.slice(0, 400);
      } catch {
        detail = text.slice(0, 400);
      }
    }
  } catch {
    detail = "";
  }
  const msg = detail
    ? `HTTP ${response.status}: ${detail}`
    : `HTTP ${response.status} ${response.statusText || ""}`.trim();
  return sanitizeSecret(msg, secrets);
}

function normalizeJobStatus(rawStatus) {
  const s = String(rawStatus || "").trim().toLowerCase();
  if (["completed", "succeeded", "success", "done", "finished"].includes(s)) {
    return "completed";
  }
  if (["failed", "error", "rejected"].includes(s)) {
    return "failed";
  }
  if (["cancelled", "canceled"].includes(s)) {
    return "cancelled";
  }
  if (["queued", "pending", "submitted", "created"].includes(s)) {
    return "queued";
  }
  return "processing";
}

/** The upstream chooses the job id, so it only becomes a file name when it is a plain one. */
function videoFileName(jobId) {
  const name = SAFE_JOB_ID_PATTERN.test(jobId)
    ? jobId
    : createHash("sha256").update(jobId).digest("hex");
  return `${name}.mp4`;
}

function isLocalhostUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    return (
      u.hostname === "127.0.0.1" ||
      u.hostname === "localhost" ||
      u.hostname === "::1"
    );
  } catch {
    return false;
  }
}

function normalizeModelsBaseUrl(rawEndpoint) {
  const validated = validateHttpUrl(rawEndpoint, "模型列表端点");
  const parsed = new URL(validated);
  let pathname = parsed.pathname.replace(/\/+$/, "");

  for (let i = 0; i < 3; i += 1) {
    const matched = ENDPOINT_SUFFIXES.find((suffix) =>
      pathname.toLowerCase().endsWith(suffix),
    );
    if (!matched) break;
    pathname = pathname.slice(0, -matched.length).replace(/\/+$/, "");
  }

  parsed.pathname = pathname || "";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString().replace(/\/+$/, "");
}

function redactUrlSecrets(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.searchParams.has("key")) {
      parsed.searchParams.set("key", "[REDACTED]");
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

function parseRawModelEntries(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.models)) return data.models;
  return null;
}

function normalizeAndSortModels(entries, kind, { isGoogle = false } = {}) {
  const pattern = kind === "video" ? VIDEO_MODEL_PATTERN : IMAGE_MODEL_PATTERN;
  const seen = new Set();
  const normalized = [];

  for (const item of entries) {
    if (!item) continue;
    let rawId = "";
    let rawName = "";
    let ownedBy = isGoogle ? "google" : "";

    if (typeof item === "string") {
      rawId = item.trim();
      rawName = rawId;
    } else if (typeof item === "object") {
      rawId = String(item.id || item.name || "").trim();
      rawName = String(item.displayName || item.name || rawId).trim();
      ownedBy = String(
        item.owned_by || item.ownedBy || item.provider || (isGoogle ? "google" : ""),
      ).trim();
    }

    if (isGoogle && rawId.startsWith("models/")) {
      rawId = rawId.slice("models/".length);
    }
    if (isGoogle && rawName.startsWith("models/")) {
      rawName = rawName.slice("models/".length);
    }
    if (!rawId || seen.has(rawId)) continue;
    seen.add(rawId);

    const displayName = rawName || rawId;
    const recommended = pattern.test(`${rawId} ${displayName}`);
    normalized.push({
      id: rawId,
      name: displayName,
      ownedBy,
      recommended,
    });
  }

  normalized.sort((a, b) => {
    if (a.recommended !== b.recommended) {
      return a.recommended ? -1 : 1;
    }
    return a.id.localeCompare(b.id);
  });

  return normalized;
}

export async function listMediaModels(authStore, payload = {}) {
  const rawKind =
    typeof payload?.kind === "string" && payload.kind.trim()
      ? payload.kind.trim().toLowerCase()
      : "image";
  if (rawKind !== "image" && rawKind !== "video") {
    throw createHttpError(400, `无效的媒体类型 kind：${rawKind}（仅支持 image 或 video）。`);
  }

  const cfg = authStore.getMediaConfig();
  const defaultProvider =
    rawKind === "video" ? cfg.videoProvider || "openai" : cfg.imageProvider || "openai";
  const provider =
    (typeof payload?.provider === "string" && payload.provider.trim()) ||
    defaultProvider;
  const savedKey = rawKind === "video" ? cfg.videoKey || "" : cfg.imageKey || "";
  const explicitKey =
    typeof payload?.apiKey === "string" ? payload.apiKey.trim() : "";
  const apiKey = explicitKey || savedKey.trim();
  const secrets = [explicitKey, savedKey].filter(Boolean);

  const savedEndpoint =
    rawKind === "video" ? cfg.videoEndpoint || "" : cfg.imageEndpoint || "";
  const rawEndpoint =
    (typeof payload?.endpoint === "string" && payload.endpoint.trim()) ||
    savedEndpoint.trim() ||
    (provider === "google"
      ? "https://generativelanguage.googleapis.com/v1beta"
      : provider === "openai"
        ? "https://api.openai.com/v1"
        : "");

  if (!rawEndpoint) {
    throw createHttpError(
      400,
      `请先填写${rawKind === "video" ? "视频" : "图像"}端点地址（endpoint）后再获取模型列表。`,
    );
  }

  const baseUrl = normalizeModelsBaseUrl(rawEndpoint);
  const parsedBase = new URL(baseUrl);
  const isGoogleModelsApi =
    provider === "google" &&
    parsedBase.hostname.toLowerCase().includes("generativelanguage.googleapis.com");

  const allowKeyless = provider === "custom" || isLocalhostUrl(baseUrl);
  if (!apiKey && !allowKeyless) {
    throw createHttpError(
      400,
      `请先填写${rawKind === "video" ? "视频" : "图像"} API Key 后再获取模型列表。`,
    );
  }

  const doFetchModels = async (targetUrl, headers = {}) => {
    try {
      return await fetch(targetUrl, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(MEDIA_MODELS_TIMEOUT_MS),
      });
    } catch (err) {
      const rawMsg =
        err instanceof Error && err.name === "TimeoutError"
          ? "获取模型列表请求超时（25s），请检查端点连通性。"
          : err instanceof Error
            ? err.message
            : String(err);
      throw createHttpError(
        502,
        sanitizeSecret(`获取模型列表失败：${rawMsg}`, secrets),
      );
    }
  };

  let endpointUsed = "";
  let response;

  if (isGoogleModelsApi) {
    const googleUrl = new URL(`${baseUrl}/models`);
    if (apiKey) {
      googleUrl.searchParams.set("key", apiKey);
    }
    endpointUsed = redactUrlSecrets(googleUrl.toString());
    response = await doFetchModels(googleUrl.toString());
  } else {
    const headers = { Accept: "application/json" };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    const primaryUrl = `${baseUrl}/models`;
    endpointUsed = primaryUrl;
    response = await doFetchModels(primaryUrl, headers);

    const basePath = parsedBase.pathname.replace(/\/+$/, "").toLowerCase();
    if (response.status === 404 && !basePath.endsWith("/v1")) {
      const fallbackUrl = `${baseUrl}/v1/models`;
      endpointUsed = fallbackUrl;
      response = await doFetchModels(fallbackUrl, headers);
    }
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      const detail = await parseErrorMessage(response, secrets);
      throw createHttpError(
        response.status,
        sanitizeSecret(
          `获取模型列表鉴权失败（${detail}），请检查 API Key 是否有效或是否有权访问 /models 接口。`,
          secrets,
        ),
      );
    }
    const detail = await parseErrorMessage(response, secrets);
    throw createHttpError(
      response.status >= 400 && response.status < 600 ? response.status : 502,
      sanitizeSecret(`获取模型列表失败：${detail}`, secrets),
    );
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw createHttpError(
      502,
      sanitizeSecret("上游模型列表接口返回了非 JSON 响应。", secrets),
    );
  }

  const rawEntries = parseRawModelEntries(data);
  if (!rawEntries) {
    throw createHttpError(
      502,
      sanitizeSecret(
        "上游模型列表响应格式不支持（需要包含 data 数组、models 数组或顶层数组）。",
        secrets,
      ),
    );
  }

  const models = normalizeAndSortModels(rawEntries, rawKind, {
    isGoogle: isGoogleModelsApi,
  });

  return {
    ok: true,
    models,
    endpointUsed,
    totalCount: models.length,
  };
}

export class MediaGenerator {
  constructor(authStore, dataDir = authStore.dataDir) {
    this.authStore = authStore;
    this.mediaRoot = path.join(path.resolve(dataDir), "generated-media");
    this.imagesDir = path.join(this.mediaRoot, "images");
    this.videosDir = path.join(this.mediaRoot, "videos");
    this.jobsFilePath = path.join(this.mediaRoot, "video-jobs.json");
    this.jobs = this._loadJobs();
    this.requests = new Map();
  }

  /** The abort switch of one generation request. A cancel can get here before the request itself does. */
  _requestController(requestId) {
    const controller = this.requests.get(requestId) ?? new AbortController();
    if (requestId) this.requests.set(requestId, controller);
    return controller;
  }

  _loadJobs() {
    const map = new Map();
    if (!existsSync(this.jobsFilePath)) {
      return map;
    }
    try {
      const raw = JSON.parse(readFileSync(this.jobsFilePath, "utf8"));
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [jobId, record] of Object.entries(raw)) {
          if (jobId && record && typeof record === "object") {
            map.set(jobId, record);
          }
        }
      }
    } catch {
      // Ignore corrupt job map and start fresh
    }
    return map;
  }

  _persistJobs() {
    const obj = Object.fromEntries(this.jobs.entries());
    writeFileAtomic(this.jobsFilePath, `${JSON.stringify(obj, null, 2)}\n`, 0o600);
  }

  _saveJob(job) {
    this.jobs.set(job.jobId, job);
    this._persistJobs();
    return { ...job };
  }

  /** Save what a status query found, unless the job was cancelled while the query was running. */
  _saveProgress(job) {
    const stored = this.jobs.get(job.jobId);
    if (stored?.status !== "cancelled") return this._saveJob(job);
    if (job.filePath) rmSync(job.filePath, { force: true });
    return { ...stored };
  }

  /** Like _saveProgress, but a download that has to be tried again is an error of this status query. */
  _saveDownload(job) {
    const saved = this._saveProgress(job);
    if (saved.downloadPending) throw createHttpError(502, saved.error);
    return saved;
  }

  _findJob(jobId) {
    if (!this.jobs.has(jobId)) this.jobs = this._loadJobs();
    return this.jobs.get(jobId);
  }

  async listModels(payload = {}) {
    return listMediaModels(this.authStore, payload);
  }

  async _resolveApiKeyForMedia(explicitKey, provider) {
    if (typeof explicitKey === "string" && explicitKey.trim()) {
      return explicitKey.trim();
    }
    // Fall back to existing LLM credential in auth-store if matching provider
    if (provider && provider !== "custom") {
      try {
        return await resolveApiKey(provider, this.authStore);
      } catch {
        return "";
      }
    }
    return "";
  }

  async _resolveImageConfig(params = {}) {
    const cfg = this.authStore.getMediaConfig();
    const provider =
      (typeof params.provider === "string" && params.provider.trim()) ||
      cfg.imageProvider ||
      "openai";
    const model =
      (typeof params.model === "string" && params.model.trim()) ||
      cfg.imageModel ||
      (provider === "google" ? "imagen-3.0-generate-002" : "gpt-image-1");
    const apiKey = await this._resolveApiKeyForMedia(cfg.imageKey, provider);

    if (provider === "google") {
      if (!apiKey) {
        throw createHttpError(
          400,
          "尚未配置 Google Gemini 图像生成 API Key（imageKey），请在「设置 → 媒体生成」中填写。",
        );
      }
      let endpoint;
      if (cfg.imageEndpoint) {
        const validated = validateHttpUrl(cfg.imageEndpoint, "Google 图像生成端点");
        const trimmed = validated.replace(/\/+$/, "");
        if (trimmed.includes(":predict") || trimmed.includes(":generateContent")) {
          endpoint = trimmed;
        } else {
          endpoint = `${trimmed}/models/${encodeURIComponent(model)}:predict`;
        }
      } else {
        endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:predict`;
      }
      return { provider, model, apiKey, endpoint };
    }

    let endpoint = "";
    if (cfg.imageEndpoint) {
      endpoint = normalizeOpenAIEndpoint(cfg.imageEndpoint, "/images/generations");
    } else if (provider === "openai") {
      endpoint = "https://api.openai.com/v1/images/generations";
    } else {
      const cred = this.authStore.getCredential(provider);
      if (cred?.baseUrl) {
        endpoint = normalizeOpenAIEndpoint(cred.baseUrl, "/images/generations");
      }
    }

    if (!endpoint) {
      throw createHttpError(
        400,
        "尚未配置图像生成端点（imageEndpoint），请在「设置 → 媒体生成」中填写 OpenAI 兼容端点地址。",
      );
    }

    if (!apiKey && !isLocalhostUrl(endpoint)) {
      throw createHttpError(
        400,
        "尚未配置图像生成 API Key（imageKey），请在「设置 → 媒体生成」中填写后重试。",
      );
    }

    return { provider, model, apiKey, endpoint };
  }

  async _resolveVideoConfig(params = {}) {
    const cfg = this.authStore.getMediaConfig();
    const provider =
      (typeof params.provider === "string" && params.provider.trim()) ||
      cfg.videoProvider ||
      "openai";
    const model =
      (typeof params.model === "string" && params.model.trim()) ||
      cfg.videoModel ||
      "sora-2";
    const apiKey = await this._resolveApiKeyForMedia(cfg.videoKey, provider);

    let endpoint = "";
    if (cfg.videoEndpoint) {
      endpoint = normalizeOpenAIEndpoint(cfg.videoEndpoint, "/videos/generations");
    } else if (provider === "openai") {
      endpoint = "https://api.openai.com/v1/videos/generations";
    } else {
      const cred = this.authStore.getCredential(provider);
      if (cred?.baseUrl) {
        endpoint = normalizeOpenAIEndpoint(cred.baseUrl, "/videos/generations");
      }
    }

    if (!endpoint) {
      throw createHttpError(
        400,
        "尚未配置视频生成端点（videoEndpoint），请在「设置 → 媒体生成」中填写视频生成接口地址（如 OpenAI 兼容 /videos/generations）。",
      );
    }

    if (!apiKey && !isLocalhostUrl(endpoint)) {
      throw createHttpError(
        400,
        "尚未配置视频生成 API Key（videoKey），请在「设置 → 媒体生成」中填写后重试。",
      );
    }

    return { provider, model, apiKey, endpoint };
  }

  async generateImage(params = {}) {
    const { signal } = this._requestController(params.requestId);
    try {
      return await this._generateImage(params, signal);
    } catch (err) {
      // The upstream may finish and bill an image it was already asked for
      if (signal.aborted) return { id: randomUUID(), status: "cancelled", remoteCancelled: false };
      throw err;
    } finally {
      this.requests.delete(params.requestId);
    }
  }

  async _generateImage(params, cancelSignal) {
    const prompt = typeof params.prompt === "string" ? params.prompt.trim() : "";
    if (!prompt) {
      throw createHttpError(400, "图像生成 prompt 不能为空。");
    }

    const { provider, model, apiKey, endpoint } =
      await this._resolveImageConfig(params);
    const secrets = [apiKey].filter(Boolean);
    const size =
      (typeof params.size === "string" && params.size.trim()) ||
      aspectRatioToSize(params.aspectRatio);
    const aspectRatio =
      typeof params.aspectRatio === "string" && params.aspectRatio.trim()
        ? params.aspectRatio.trim()
        : undefined;
    const finalPrompt =
      typeof params.style === "string" && params.style.trim()
        ? `${prompt}\nStyle: ${params.style.trim()}`
        : prompt;

    if (cancelSignal.aborted) return { id: randomUUID(), status: "cancelled" };

    let imageBuffer;
    let headerContentType = "";

    try {
      if (provider === "google") {
        const isGenerateContent = endpoint.includes(":generateContent");
        const payload = isGenerateContent
          ? {
              contents: [{ parts: [{ text: finalPrompt }] }],
              generationConfig: {
                responseModalities: ["IMAGE", "TEXT"],
              },
            }
          : {
              instances: [{ prompt: finalPrompt }],
              parameters: {
                sampleCount: 1,
                ...(aspectRatio ? { aspectRatio } : {}),
              },
            };

        const response = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.any([cancelSignal, AbortSignal.timeout(IMAGE_TIMEOUT_MS)]),
        });

        if (!response.ok) {
          throw createHttpError(
            response.status >= 400 && response.status < 600 ? response.status : 502,
            `Google 图像生成失败：${await parseErrorMessage(response, secrets)}`,
          );
        }

        const data = await response.json();
        let b64 = "";
        if (isGenerateContent) {
          const parts = data?.candidates?.[0]?.content?.parts || [];
          const imagePart = parts.find(
            (p) => p?.inlineData?.data && typeof p.inlineData.data === "string",
          );
          if (imagePart) {
            b64 = imagePart.inlineData.data;
            headerContentType = imagePart.inlineData.mimeType || "";
          }
        } else {
          const prediction = data?.predictions?.[0];
          if (typeof prediction?.bytesBase64Encoded === "string") {
            b64 = prediction.bytesBase64Encoded;
            headerContentType = prediction.mimeType || "";
          }
        }

        if (!b64) {
          throw createHttpError(
            502,
            "Google 图像生成响应中未包含有效的图像数据（bytesBase64Encoded / inlineData）。",
          );
        }
        imageBuffer = Buffer.from(b64, "base64");
      } else {
        const headers = { "Content-Type": "application/json" };
        if (apiKey) {
          headers.Authorization = `Bearer ${apiKey}`;
        }
        const payload = {
          model,
          prompt: finalPrompt,
          n: 1,
          size,
        };

        const response = await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          signal: AbortSignal.any([cancelSignal, AbortSignal.timeout(IMAGE_TIMEOUT_MS)]),
        });

        if (!response.ok) {
          throw createHttpError(
            response.status >= 400 && response.status < 600 ? response.status : 502,
            `图像生成失败：${await parseErrorMessage(response, secrets)}`,
          );
        }

        const data = await response.json();
        const item = Array.isArray(data?.data) ? data.data[0] : data;
        if (typeof item?.b64_json === "string" && item.b64_json.trim()) {
          imageBuffer = Buffer.from(item.b64_json.trim(), "base64");
          headerContentType = item.mime_type || item.mimeType || "";
        } else if (typeof item?.url === "string" && item.url.trim()) {
          const downloadUrl = validateHttpUrl(item.url.trim(), "图像下载地址");
          const imgRes = await fetch(downloadUrl, {
            method: "GET",
            signal: AbortSignal.any([cancelSignal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]),
          });
          if (!imgRes.ok) {
            throw createHttpError(
              502,
              `下载生成图像失败：${await parseErrorMessage(imgRes, secrets)}`,
            );
          }
          headerContentType = imgRes.headers.get("content-type") || "";
          imageBuffer = await readResponseBuffer(imgRes);
        } else {
          throw createHttpError(
            502,
            "图像生成接口返回格式不支持：缺少 data[0].b64_json 或 data[0].url。",
          );
        }
      }
    } catch (err) {
      if (err?.status) {
        err.message = sanitizeSecret(err.message, secrets);
        throw err;
      }
      const rawMsg =
        err instanceof Error && err.name === "TimeoutError"
          ? "图像生成请求超时（120s），请检查端点连通性。"
          : err instanceof Error
            ? err.message
            : String(err);
      throw createHttpError(502, sanitizeSecret(`图像生成请求异常：${rawMsg}`, secrets));
    }

    if (!imageBuffer || imageBuffer.length === 0) {
      throw createHttpError(502, "生成的图像字节为空。");
    }

    const { mimeType, ext } = detectImageFormat(imageBuffer, headerContentType);
    const id = randomUUID();
    const filePath = path.join(this.imagesDir, `${id}.${ext}`);
    writeFileAtomic(filePath, imageBuffer, 0o600);

    const createdAt = Date.now();
    const result = {
      id,
      filePath,
      dataUrl: `data:${mimeType};base64,${imageBuffer.toString("base64")}`,
      mimeType,
      prompt,
      model,
      provider,
      createdAt,
    };
    if (typeof params.taskId === "string" && params.taskId.trim()) {
      result.taskId = params.taskId.trim();
    }
    if (typeof params.unitIndex === "number" && Number.isFinite(params.unitIndex)) {
      result.unitIndex = params.unitIndex;
    }
    return result;
  }

  async _downloadVideoToFile(jobId, rawVideoUrl, secrets) {
    const validatedUrl = validateHttpUrl(rawVideoUrl, "视频下载地址");
    const response = await fetch(validatedUrl, {
      method: "GET",
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!response.ok) {
      const err = createHttpError(
        502,
        `下载生成视频失败：${await parseErrorMessage(response, secrets)}`,
      );
      err.retryable = response.status >= 500 || [408, 429].includes(response.status);
      throw err;
    }
    const videoBuffer = await readResponseBuffer(response);
    const filePath = path.join(this.videosDir, videoFileName(jobId));
    writeFileAtomic(filePath, videoBuffer, 0o600);
    return filePath;
  }

  /** Fetch the file of a finished job. After a network or server problem, downloadPending asks for another try. */
  async _downloadFinishedVideo(job, secrets) {
    try {
      const filePath = await this._downloadVideoToFile(job.jobId, job.videoUrl, secrets);
      return {
        ...job,
        status: "completed",
        filePath,
        downloadPending: false,
        error: "",
        completedAt: Date.now(),
      };
    } catch (err) {
      // Errors of our own carry a status; a failed or timed out fetch does not
      const retry = !err?.status || Boolean(err.retryable);
      return {
        ...job,
        status: retry ? "processing" : "failed",
        downloadPending: retry,
        error: sanitizeSecret(err instanceof Error ? err.message : String(err), secrets),
      };
    }
  }

  async _resolveJobAuth(job) {
    const cfg = this.authStore.getMediaConfig();
    const apiKey = await this._resolveApiKeyForMedia(cfg.videoKey, job.provider);
    return {
      secrets: [apiKey].filter(Boolean),
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    };
  }

  _buildStatusUrl(endpoint, remoteJobId, explicitStatusUrl) {
    if (typeof explicitStatusUrl === "string" && explicitStatusUrl.trim()) {
      return validateHttpUrl(explicitStatusUrl.trim(), "视频任务状态地址");
    }
    const trimmed = endpoint.replace(/\/+$/, "");
    return `${trimmed}/${encodeURIComponent(remoteJobId)}`;
  }

  async generateVideo(params = {}) {
    const { signal } = this._requestController(params.requestId);
    try {
      const job = await this._generateVideo(params, signal);
      return signal.aborted && job.jobId ? await this._cancelJob(job) : job;
    } finally {
      this.requests.delete(params.requestId);
    }
  }

  async _generateVideo(params, cancelSignal) {
    const prompt = typeof params.prompt === "string" ? params.prompt.trim() : "";
    if (!prompt) {
      throw createHttpError(400, "视频生成 prompt 不能为空。");
    }

    const { provider, model, apiKey, endpoint } =
      await this._resolveVideoConfig(params);
    const secrets = [apiKey].filter(Boolean);

    const payload = {
      model,
      prompt,
    };
    if (
      typeof params.durationSec === "number" &&
      Number.isFinite(params.durationSec) &&
      params.durationSec > 0
    ) {
      payload.duration = Math.round(params.durationSec);
    }
    if (typeof params.aspectRatio === "string" && params.aspectRatio.trim()) {
      payload.aspect_ratio = params.aspectRatio.trim();
    }
    if (typeof params.imageBase64 === "string" && params.imageBase64.trim()) {
      payload.image = params.imageBase64.trim();
    }

    const headers = { "Content-Type": "application/json" };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    if (cancelSignal.aborted) return { status: "cancelled" };

    let data;
    try {
      // Not aborted by a cancel: that would leave a paid job running whose id we never learn
      const response = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(VIDEO_SUBMIT_TIMEOUT_MS),
      });

      if (!response.ok) {
        throw createHttpError(
          response.status >= 400 && response.status < 600 ? response.status : 502,
          `视频生成任务提交失败：${await parseErrorMessage(response, secrets)}`,
        );
      }

      data = await response.json();
    } catch (err) {
      if (err?.status) {
        err.message = sanitizeSecret(err.message, secrets);
        throw err;
      }
      const rawMsg =
        err instanceof Error && err.name === "TimeoutError"
          ? "视频生成任务提交超时（60s），请检查端点连通性。"
          : err instanceof Error
            ? err.message
            : String(err);
      throw createHttpError(
        502,
        sanitizeSecret(`视频生成请求异常：${rawMsg}`, secrets),
      );
    }

    const remoteJobId =
      data?.id ||
      data?.job_id ||
      data?.task_id ||
      data?.data?.id ||
      data?.data?.job_id ||
      data?.data?.task_id ||
      "";
    const videoUrl =
      data?.video_url ||
      data?.url ||
      data?.output_url ||
      data?.data?.video_url ||
      data?.data?.url ||
      "";

    if (!remoteJobId && !videoUrl) {
      throw createHttpError(
        502,
        "视频生成接口响应缺少任务 ID（id / job_id / task_id）或 video_url。",
      );
    }

    const jobId = String(remoteJobId || randomUUID());
    const status = normalizeJobStatus(
      data?.status || data?.data?.status || (videoUrl ? "completed" : "queued"),
    );
    const createdAt = Date.now();
    let job = {
      jobId,
      remoteJobId: String(remoteJobId || jobId),
      provider,
      model,
      prompt,
      status,
      statusUrl: remoteJobId
        ? this._buildStatusUrl(
            endpoint,
            String(remoteJobId),
            data?.status_url || data?.data?.status_url,
          )
        : "",
      videoUrl: typeof videoUrl === "string" ? videoUrl : "",
      filePath: "",
      error: "",
      createdAt,
      updatedAt: createdAt,
    };

    if (typeof params.taskId === "string" && params.taskId.trim()) {
      job.taskId = params.taskId.trim();
    }
    if (typeof params.unitIndex === "number" && Number.isFinite(params.unitIndex)) {
      job.unitIndex = params.unitIndex;
    }

    if (status === "completed" && job.videoUrl && !cancelSignal.aborted) {
      job = await this._downloadFinishedVideo(job, secrets);
    }

    return this._saveJob(job);
  }

  async getVideoStatus(jobId) {
    const cleanId = typeof jobId === "string" ? jobId.trim() : "";
    if (!cleanId) {
      throw createHttpError(400, "jobId 不能为空。");
    }

    const job = this._findJob(cleanId);
    if (!job) {
      return { jobId: cleanId, status: "failed", error: "视频任务记录已丢失" };
    }

    if (job.status === "completed" && job.filePath && existsSync(job.filePath)) {
      return { ...job };
    }
    if (job.status === "failed" || job.status === "cancelled") {
      return { ...job };
    }

    const { secrets, headers } = await this._resolveJobAuth(job);

    if (!job.statusUrl) {
      if (job.status === "completed") return { ...job };
      if (job.downloadPending) {
        return this._saveDownload(await this._downloadFinishedVideo(job, secrets));
      }
      return this._saveProgress({
        ...job,
        status: "failed",
        error: "上游没有返回任务 ID，无法查询这个视频的进度。",
        updatedAt: Date.now(),
      });
    }

    let data;
    try {
      const response = await fetch(validateHttpUrl(job.statusUrl, "视频状态查询地址"), {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(VIDEO_POLL_TIMEOUT_MS),
      });

      if (
        response.status === 410 ||
        (response.status === 404 && Date.now() - job.createdAt > JOB_GONE_AFTER_MS)
      ) {
        return this._saveProgress({
          ...job,
          status: "failed",
          error: "上游已找不到这个视频任务。",
          updatedAt: Date.now(),
        });
      }
      if (!response.ok) {
        throw createHttpError(
          response.status >= 400 && response.status < 600 ? response.status : 502,
          `查询视频任务状态失败：${await parseErrorMessage(response, secrets)}`,
        );
      }

      data = await response.json();
    } catch (err) {
      if (err?.status) {
        err.message = sanitizeSecret(err.message, secrets);
        throw err;
      }
      const rawMsg =
        err instanceof Error && err.name === "TimeoutError"
          ? "查询视频任务状态超时（30s）。"
          : err instanceof Error
            ? err.message
            : String(err);
      throw createHttpError(
        502,
        sanitizeSecret(`视频状态查询异常：${rawMsg}`, secrets),
      );
    }

    const nextStatus = normalizeJobStatus(
      data?.status || data?.data?.status || job.status,
    );
    const nextVideoUrl =
      data?.video_url ||
      data?.url ||
      data?.output_url ||
      data?.data?.video_url ||
      data?.data?.url ||
      job.videoUrl ||
      "";
    const upstreamError =
      data?.error?.message ||
      (typeof data?.error === "string" ? data.error : "") ||
      data?.message ||
      "";

    let updated = {
      ...job,
      status: nextStatus,
      videoUrl: typeof nextVideoUrl === "string" ? nextVideoUrl : "",
      downloadPending: false,
      updatedAt: Date.now(),
    };

    if (nextStatus === "failed") {
      updated.error = sanitizeSecret(
        upstreamError || "上游视频生成任务失败。",
        secrets,
      );
    } else if (nextStatus === "completed" && updated.videoUrl && !updated.filePath) {
      updated = await this._downloadFinishedVideo(updated, secrets);
    }

    return this._saveDownload(updated);
  }

  /**
   * Cancel a request that is still running (requestId) or a submitted video (jobId).
   * The local cancel always holds; remoteCancelled says whether the upstream accepted it too.
   */
  async cancel({ requestId, jobId } = {}) {
    const cleanJobId = typeof jobId === "string" ? jobId.trim() : "";
    if (!cleanJobId) {
      if (typeof requestId !== "string" || !requestId) {
        throw createHttpError(400, "requestId 或 jobId 不能为空。");
      }
      this._requestController(requestId).abort();
      return { requestId, status: "cancelled" };
    }

    const job = this._findJob(cleanJobId);
    if (!job) {
      return { jobId: cleanJobId, status: "cancelled", remoteCancelled: false };
    }
    if (job.status === "completed" || job.status === "failed") {
      return { ...job };
    }
    return this._cancelJob(job);
  }

  async _cancelJob(job) {
    if (job.filePath) rmSync(job.filePath, { force: true });
    const cancelled = this._saveJob({
      ...job,
      status: "cancelled",
      filePath: "",
      downloadPending: false,
      updatedAt: Date.now(),
    });
    // A video the upstream has already made cannot be cancelled there any more
    const finished = job.status === "completed" || job.downloadPending;
    return { ...cancelled, remoteCancelled: !finished && (await this._cancelUpstream(job)) };
  }

  async _cancelUpstream(job) {
    if (!job.statusUrl) return false;
    try {
      const { headers } = await this._resolveJobAuth(job);
      const response = await fetch(validateHttpUrl(job.statusUrl, "视频任务取消地址"), {
        method: "DELETE",
        headers,
        signal: AbortSignal.timeout(VIDEO_CANCEL_TIMEOUT_MS),
      });
      return response.ok;
    } catch {
      return false;
    }
  }
}
