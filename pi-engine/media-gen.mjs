import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  createHttpError,
  resolveApiKey,
  sanitizeSecret,
} from "./providers.mjs";

const IMAGE_TIMEOUT_MS = 120_000;
const VIDEO_SUBMIT_TIMEOUT_MS = 60_000;
const VIDEO_POLL_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_MEDIA_BYTES = 200 * 1024 * 1024;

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
  if (["failed", "error", "cancelled", "canceled", "rejected"].includes(s)) {
    return "failed";
  }
  if (["queued", "pending", "submitted", "created"].includes(s)) {
    return "queued";
  }
  return "processing";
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

export class MediaGenerator {
  constructor(authStore, dataDir = authStore.dataDir) {
    this.authStore = authStore;
    this.mediaRoot = path.join(path.resolve(dataDir), "generated-media");
    this.imagesDir = path.join(this.mediaRoot, "images");
    this.videosDir = path.join(this.mediaRoot, "videos");
    this.jobsFilePath = path.join(this.mediaRoot, "video-jobs.json");
    this.jobs = this._loadJobs();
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
          signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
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
          signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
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
            signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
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
      throw createHttpError(
        502,
        `下载生成视频失败：${await parseErrorMessage(response, secrets)}`,
      );
    }
    const videoBuffer = await readResponseBuffer(response);
    const filePath = path.join(this.videosDir, `${jobId}.mp4`);
    writeFileAtomic(filePath, videoBuffer, 0o600);
    return filePath;
  }

  _buildStatusUrl(endpoint, remoteJobId, explicitStatusUrl) {
    if (typeof explicitStatusUrl === "string" && explicitStatusUrl.trim()) {
      return validateHttpUrl(explicitStatusUrl.trim(), "视频任务状态地址");
    }
    const trimmed = endpoint.replace(/\/+$/, "");
    return `${trimmed}/${encodeURIComponent(remoteJobId)}`;
  }

  async generateVideo(params = {}) {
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

    let data;
    try {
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
    let status = normalizeJobStatus(
      data?.status || data?.data?.status || (videoUrl ? "completed" : "queued"),
    );
    const createdAt = Date.now();
    const job = {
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

    if (status === "completed" && job.videoUrl) {
      try {
        job.filePath = await this._downloadVideoToFile(jobId, job.videoUrl, secrets);
        job.completedAt = Date.now();
      } catch (err) {
        job.status = "failed";
        job.error = sanitizeSecret(
          err instanceof Error ? err.message : String(err),
          secrets,
        );
      }
    }

    return this._saveJob(job);
  }

  async getVideoStatus(jobId) {
    const cleanId = typeof jobId === "string" ? jobId.trim() : "";
    if (!cleanId) {
      throw createHttpError(400, "jobId 不能为空。");
    }

    let job = this.jobs.get(cleanId);
    if (!job) {
      this.jobs = this._loadJobs();
      job = this.jobs.get(cleanId);
    }
    if (!job) {
      throw createHttpError(404, `未找到视频生成任务：${cleanId}`);
    }

    if (job.status === "completed" && job.filePath && existsSync(job.filePath)) {
      return { ...job };
    }
    if (job.status === "failed") {
      return { ...job };
    }

    const cfg = this.authStore.getMediaConfig();
    const apiKey = await this._resolveApiKeyForMedia(cfg.videoKey, job.provider);
    const secrets = [apiKey].filter(Boolean);

    if (!job.statusUrl) {
      return { ...job };
    }

    const headers = {};
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    let data;
    try {
      const response = await fetch(validateHttpUrl(job.statusUrl, "视频状态查询地址"), {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(VIDEO_POLL_TIMEOUT_MS),
      });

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

    const updated = {
      ...job,
      status: nextStatus,
      videoUrl: typeof nextVideoUrl === "string" ? nextVideoUrl : "",
      updatedAt: Date.now(),
    };

    if (nextStatus === "failed") {
      updated.error = sanitizeSecret(
        upstreamError || "上游视频生成任务失败。",
        secrets,
      );
      return this._saveJob(updated);
    }

    if (nextStatus === "completed" && updated.videoUrl && !updated.filePath) {
      try {
        updated.filePath = await this._downloadVideoToFile(
          cleanId,
          updated.videoUrl,
          secrets,
        );
        updated.completedAt = Date.now();
        updated.error = "";
      } catch (err) {
        updated.status = "failed";
        updated.error = sanitizeSecret(
          err instanceof Error ? err.message : String(err),
          secrets,
        );
      }
    }

    return this._saveJob(updated);
  }
}
