import http from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  clampThinkingLevel,
  completeSimple,
  streamSimple,
} from "@mariozechner/pi-ai";
import { AuthStore, isValidThinkingLevel } from "./auth-store.mjs";
import { AgentPipelineManager } from "./agent-pipeline.mjs";
import { MediaGenerator, listMediaModels } from "./media-gen.mjs";
import { OAuthSessionManager } from "./oauth.mjs";
import {
  CUSTOM_PROVIDER_ID,
  createHttpError,
  listModels,
  listProviders,
  resolveApiKey,
  resolveModel,
  resolvePreferredTransport,
  sanitizeSecret,
  supportsTemperature,
} from "./providers.mjs";

const MAX_BODY_BYTES = 20 * 1024 * 1024;
const AUTH_TEST_TIMEOUT_MS = 20_000;

const TOKEN = process.env.PI_ENGINE_TOKEN || "";
if (!TOKEN) {
  process.stderr.write("Missing required PI_ENGINE_TOKEN environment variable\n");
  process.exit(1);
}

const TOKEN_DIGEST = createHash("sha256").update(TOKEN, "utf8").digest();

const authStore = new AuthStore();
const oauthManager = new OAuthSessionManager(authStore);
const mediaGenerator = new MediaGenerator(authStore);
const agentPipeline = new AgentPipelineManager(authStore);
const activeStreams = new Map();

function isAuthorized(req) {
  const header = req.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) {
    return false;
  }
  const provided = header.slice("Bearer ".length);
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  return timingSafeEqual(TOKEN_DIGEST, providedDigest);
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;

    req.on("data", (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        req.destroy();
        reject(createHttpError(413, "Request body too large"));
        return;
      }
      chunks.push(chunk);
    });

    req.on("error", (err) => {
      reject(createHttpError(400, err.message || "Failed to read request body"));
    });

    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(createHttpError(400, "JSON body must be an object"));
          return;
        }
        resolve(parsed);
      } catch {
        reject(createHttpError(400, "Invalid JSON body"));
      }
    });
  });
}

function normalizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw createHttpError(400, "messages must be a non-empty array");
  }
  return messages.map((msg, idx) => {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      throw createHttpError(400, `Invalid message at index ${idx}`);
    }
    const timestamp =
      typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp)
        ? msg.timestamp
        : Date.now();
    if (msg.role === "user") {
      return {
        role: "user",
        content: msg.content ?? "",
        timestamp,
      };
    }
    if (msg.role === "assistant" || msg.role === "toolResult") {
      return { ...msg, timestamp };
    }
    throw createHttpError(
      400,
      `Unsupported message role "${String(msg.role)}" at index ${idx}`,
    );
  });
}

function extractTextAndThinking(message) {
  let text = "";
  let thinking = "";
  if (message && Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part?.type === "text" && typeof part.text === "string") {
        text += part.text;
      } else if (part?.type === "thinking" && typeof part.thinking === "string") {
        thinking += part.thinking;
      }
    }
  }
  return { text, thinking };
}

function normalizeUsage(usage) {
  return {
    input: usage?.input ?? 0,
    output: usage?.output ?? 0,
    cacheRead: usage?.cacheRead ?? 0,
    cacheWrite: usage?.cacheWrite ?? 0,
    totalTokens: usage?.totalTokens ?? 0,
    cost: {
      input: usage?.cost?.input ?? 0,
      output: usage?.cost?.output ?? 0,
      cacheRead: usage?.cost?.cacheRead ?? 0,
      cacheWrite: usage?.cost?.cacheWrite ?? 0,
      total: usage?.cost?.total ?? 0,
    },
  };
}

function resolveReasoningOption(model, requestedLevel) {
  const level =
    typeof requestedLevel === "string" && isValidThinkingLevel(requestedLevel)
      ? requestedLevel
      : authStore.getState().thinkingLevel;

  if (!level || level === "off") {
    return undefined;
  }
  const clamped = clampThinkingLevel(model, level);
  return clamped === "off" ? undefined : clamped;
}

function writeSse(res, event) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

async function handleStream(req, res) {
  const body = await readJsonBody(req);
  const requestId =
    typeof body.requestId === "string" && body.requestId.trim()
      ? body.requestId.trim()
      : randomUUID();
  const state = authStore.getState();
  const provider =
    typeof body.provider === "string" && body.provider.trim()
      ? body.provider.trim()
      : state.activeProvider;
  const modelId =
    typeof body.modelId === "string" && body.modelId.trim()
      ? body.modelId.trim()
      : state.activeModel;

  if (!provider) {
    throw createHttpError(400, "provider is required");
  }

  const cred = authStore.getCredential(provider);
  const model = resolveModel(provider, modelId, cred, {
    baseUrl: body.baseUrl,
    customModel: body.customModel,
  });
  const messages = normalizeMessages(body.messages);
  const apiKey = await resolveApiKey(provider, authStore);
  const secretsToRedact = [TOKEN, apiKey];

  const context = {
    messages,
  };
  if (typeof body.systemPrompt === "string" && body.systemPrompt.length > 0) {
    context.systemPrompt = body.systemPrompt;
  }
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    context.tools = body.tools;
  }

  if (body.thinkingLevel !== undefined && !isValidThinkingLevel(body.thinkingLevel)) {
    throw createHttpError(
      400,
      `Invalid thinkingLevel: ${String(body.thinkingLevel)}`,
    );
  }

  const existing = activeStreams.get(requestId);
  if (existing) {
    existing.abort();
    activeStreams.delete(requestId);
  }

  const controller = new AbortController();
  activeStreams.set(requestId, controller);

  const options = {
    apiKey,
    signal: controller.signal,
  };
  const preferredTransport = resolvePreferredTransport(model, body.transport);
  if (preferredTransport) {
    options.transport = preferredTransport;
  }
  const reasoning = resolveReasoningOption(model, body.thinkingLevel);
  if (reasoning) {
    options.reasoning = reasoning;
  }
  if (supportsTemperature(model)) {
    if (typeof body.temperature === "number" && Number.isFinite(body.temperature)) {
      options.temperature = body.temperature;
    } else if (
      body.temperature === undefined &&
      typeof state.temperature === "number" &&
      Number.isFinite(state.temperature)
    ) {
      options.temperature = state.temperature;
    }
  }
  if (
    typeof body.maxTokens === "number" &&
    Number.isFinite(body.maxTokens) &&
    body.maxTokens > 0
  ) {
    options.maxTokens = Math.floor(body.maxTokens);
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders?.();

  let finished = false;
  let textAcc = "";
  let thinkingAcc = "";
  let emittedTerminal = false;

  const onClose = () => {
    if (!res.writableEnded && !finished) {
      controller.abort();
    }
  };
  res.on("close", onClose);

  try {
    const eventStream = streamSimple(model, context, options);

    for await (const event of eventStream) {
      if (event.type === "start") {
        writeSse(res, {
          type: "start",
          requestId,
          provider: model.provider,
          model: model.id,
        });
      } else if (event.type === "thinking_delta") {
        thinkingAcc += event.delta;
        writeSse(res, {
          type: "thinking_delta",
          requestId,
          delta: event.delta,
        });
      } else if (event.type === "text_delta") {
        textAcc += event.delta;
        writeSse(res, {
          type: "text_delta",
          requestId,
          delta: event.delta,
        });
      } else if (event.type === "toolcall_delta") {
        const block = event.partial?.content?.[event.contentIndex];
        const toolName =
          block && typeof block.name === "string" ? block.name : "";
        writeSse(res, {
          type: "toolcall_delta",
          requestId,
          toolName,
          partialArgs: event.delta,
        });
      } else if (event.type === "done") {
        const extracted = extractTextAndThinking(event.message);
        const finalText = extracted.text || textAcc;
        const finalThinking = extracted.thinking || thinkingAcc;
        const nextContext = {
          ...context,
          messages: [...context.messages, event.message],
        };
        writeSse(res, {
          type: "done",
          requestId,
          provider: model.provider,
          model: model.id,
          text: finalText,
          thinking: finalThinking,
          stopReason: event.reason,
          usage: normalizeUsage(event.message?.usage),
          context: nextContext,
        });
        emittedTerminal = true;
      } else if (event.type === "error") {
        if (event.reason === "aborted" || controller.signal.aborted) {
          const nextContext = event.error
            ? { ...context, messages: [...context.messages, event.error] }
            : context;
          writeSse(res, {
            type: "aborted",
            requestId,
            provider: model.provider,
            model: model.id,
            text: textAcc,
            thinking: thinkingAcc,
            context: nextContext,
          });
        } else {
          const errMessage =
            event.error?.errorMessage || "Stream failed with provider error";
          writeSse(res, {
            type: "error",
            requestId,
            error: sanitizeSecret(errMessage, secretsToRedact),
          });
        }
        emittedTerminal = true;
      }
    }

    if (!emittedTerminal) {
      if (controller.signal.aborted) {
        writeSse(res, {
          type: "aborted",
          requestId,
          provider: model.provider,
          model: model.id,
          text: textAcc,
          thinking: thinkingAcc,
          context,
        });
      } else {
        writeSse(res, {
          type: "error",
          requestId,
          error: "Stream ended unexpectedly without a terminal event",
        });
      }
    }
  } catch (err) {
    if (controller.signal.aborted) {
      writeSse(res, {
        type: "aborted",
        requestId,
        provider: model.provider,
        model: model.id,
        text: textAcc,
        thinking: thinkingAcc,
        context,
      });
    } else {
      writeSse(res, {
        type: "error",
        requestId,
        error: sanitizeSecret(
          err instanceof Error ? err.message : String(err),
          secretsToRedact,
        ),
      });
    }
  } finally {
    finished = true;
    res.off("close", onClose);
    if (activeStreams.get(requestId) === controller) {
      activeStreams.delete(requestId);
    }
    if (!res.writableEnded) {
      res.end();
    }
  }
}

async function handleAuthTest(body) {
  const startedAt = Date.now();
  const provider =
    typeof body.provider === "string" && body.provider.trim()
      ? body.provider.trim()
      : null;

  if (!provider) {
    throw createHttpError(400, "provider is required");
  }

  const overrideApiKey =
    typeof body.apiKey === "string" && body.apiKey.trim()
      ? body.apiKey.trim()
      : undefined;
  const secretsToRedact = [TOKEN];
  if (overrideApiKey) secretsToRedact.push(overrideApiKey);

  try {
    const cred = authStore.getCredential(provider);
    const model = resolveModel(provider, body.modelId, cred, {
      baseUrl: body.baseUrl,
      customModel: true,
    });
    const apiKey = await resolveApiKey(provider, authStore, overrideApiKey);
    secretsToRedact.push(apiKey);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), AUTH_TEST_TIMEOUT_MS);
    timeout.unref?.();

    const testOptions = {
      apiKey,
      maxTokens: 64,
      signal: controller.signal,
    };
    const preferredTransport = resolvePreferredTransport(model);
    if (preferredTransport) {
      testOptions.transport = preferredTransport;
    }

    let result;
    try {
      result = await completeSimple(
        model,
        {
          messages: [
            {
              role: "user",
              content: "Reply with OK.",
              timestamp: Date.now(),
            },
          ],
        },
        testOptions,
      );
    } finally {
      clearTimeout(timeout);
    }

    const latencyMs = Date.now() - startedAt;
    if (result.stopReason === "error" || result.stopReason === "aborted") {
      return {
        ok: false,
        latencyMs,
        model: model.id,
        error: sanitizeSecret(
          result.errorMessage || `Provider returned ${result.stopReason}`,
          secretsToRedact,
        ),
      };
    }

    return {
      ok: true,
      latencyMs,
      model: model.id,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const message =
      err instanceof Error && err.name === "AbortError"
        ? "Connection test timed out after 20s"
        : err instanceof Error
          ? err.message
          : String(err);
    return {
      ok: false,
      latencyMs,
      error: sanitizeSecret(message, secretsToRedact),
    };
  }
}

async function handleSaveApiKey(req, res) {
  const body = await readJsonBody(req);
  const provider =
    typeof body.provider === "string" ? body.provider.trim() : "";
  if (!provider) {
    return sendJson(res, 400, { error: "provider is required" });
  }
  const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
  if (provider !== CUSTOM_PROVIDER_ID && !apiKey) {
    return sendJson(res, 400, { error: "apiKey is required" });
  }
  if (provider === CUSTOM_PROVIDER_ID && !apiKey && !baseUrl) {
    return sendJson(res, 400, {
      error: "apiKey or baseUrl is required for custom provider",
    });
  }
  const defaultModel =
    typeof body.defaultModel === "string" && body.defaultModel.trim()
      ? body.defaultModel.trim()
      : undefined;
  const currentState = authStore.getState();
  authStore.setApiKey(provider, {
    apiKey,
    baseUrl: baseUrl || undefined,
    defaultModel,
  });
  if (
    !currentState.activeProvider ||
    currentState.activeProvider === provider ||
    defaultModel !== undefined
  ) {
    const firstModelId = listModels(provider, authStore)?.[0]?.id ?? null;
    authStore.setDefaults({
      activeProvider: provider,
      activeModel: defaultModel || firstModelId,
    });
  }
  return sendJson(res, 200, { ok: true, provider });
}

async function route(req, res) {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const pathname = url.pathname;
  const method = req.method || "GET";

  if (method === "GET" && pathname === "/health") {
    return sendJson(res, 200, { ok: true });
  }

  if (!isAuthorized(req)) {
    return sendJson(res, 401, { error: "Unauthorized" });
  }

  if (method === "GET" && pathname === "/api/providers") {
    return sendJson(res, 200, { providers: listProviders(authStore) });
  }

  if (method === "GET" && pathname === "/api/models") {
    const provider = url.searchParams.get("provider");
    if (!provider || !provider.trim()) {
      return sendJson(res, 400, { error: "provider query parameter is required" });
    }
    const models = listModels(provider.trim(), authStore);
    if (models === null) {
      return sendJson(res, 404, { error: `Unknown provider: ${provider.trim()}` });
    }
    return sendJson(res, 200, { models });
  }

  if (method === "GET" && pathname === "/api/auth/status") {
    const state = authStore.getState();
    return sendJson(res, 200, {
      activeProvider: state.activeProvider,
      activeModel: state.activeModel,
      thinkingLevel: state.thinkingLevel,
      temperature: state.temperature,
      providers: listProviders(authStore),
    });
  }

  if (method === "POST" && pathname === "/api/auth/apikey") {
    return handleSaveApiKey(req, res);
  }

  if (method === "DELETE" && pathname.startsWith("/api/auth/")) {
    const rawProvider = pathname.slice("/api/auth/".length);
    const provider = decodeURIComponent(rawProvider).trim();
    if (
      !provider ||
      provider.includes("/") ||
      provider === "status" ||
      provider === "apikey" ||
      provider === "defaults" ||
      provider === "test"
    ) {
      return sendJson(res, 400, { error: "Invalid provider id" });
    }
    authStore.removeProvider(provider);
    return sendJson(res, 200, { ok: true, provider });
  }

  if (method === "POST" && pathname === "/api/auth/defaults") {
    const body = await readJsonBody(req);
    if (body.thinkingLevel !== undefined && !isValidThinkingLevel(body.thinkingLevel)) {
      return sendJson(res, 400, {
        error: `Invalid thinkingLevel: ${String(body.thinkingLevel)}`,
      });
    }
    if (
      body.temperature !== undefined &&
      body.temperature !== null &&
      (typeof body.temperature !== "number" || !Number.isFinite(body.temperature))
    ) {
      return sendJson(res, 400, {
        error: "temperature must be a finite number or null",
      });
    }
    authStore.setDefaults({
      activeProvider: body.activeProvider,
      activeModel: body.activeModel,
      thinkingLevel: body.thinkingLevel,
      temperature: body.temperature,
    });
    return sendJson(res, 200, { ok: true });
  }

  if (method === "POST" && pathname === "/api/auth/test") {
    const body = await readJsonBody(req);
    const result = await handleAuthTest(body);
    return sendJson(res, 200, result);
  }

  if (method === "POST" && pathname === "/api/oauth/start") {
    const body = await readJsonBody(req);
    const provider =
      typeof body.provider === "string" ? body.provider.trim() : "";
    if (!provider) {
      return sendJson(res, 400, { error: "provider is required" });
    }
    const snapshot = await oauthManager.startSession(provider);
    return sendJson(res, 200, snapshot);
  }

  if (method === "GET" && pathname.startsWith("/api/oauth/status/")) {
    const sessionId = decodeURIComponent(
      pathname.slice("/api/oauth/status/".length),
    ).trim();
    if (!sessionId || sessionId.includes("/")) {
      return sendJson(res, 400, { error: "Invalid sessionId" });
    }
    const snapshot = oauthManager.getSession(sessionId);
    return sendJson(res, 200, snapshot);
  }

  if (method === "POST" && pathname.startsWith("/api/oauth/submit/")) {
    const sessionId = decodeURIComponent(
      pathname.slice("/api/oauth/submit/".length),
    ).trim();
    if (!sessionId || sessionId.includes("/")) {
      return sendJson(res, 400, { error: "Invalid sessionId" });
    }
    const body = await readJsonBody(req);
    const result = oauthManager.submitInput(sessionId, body.input);
    return sendJson(res, 200, result);
  }

  if (method === "POST" && pathname === "/api/stream") {
    return handleStream(req, res);
  }

  if (method === "POST" && pathname === "/api/abort") {
    const body = await readJsonBody(req);
    const requestId =
      typeof body.requestId === "string" ? body.requestId.trim() : "";
    if (!requestId) {
      return sendJson(res, 400, { error: "requestId is required" });
    }
    const controller = activeStreams.get(requestId);
    if (!controller) {
      return sendJson(res, 200, { ok: true, aborted: false });
    }
    controller.abort();
    activeStreams.delete(requestId);
    return sendJson(res, 200, { ok: true, aborted: true });
  }

  // --- Media configuration & real generation endpoints ---
  if (method === "GET" && pathname === "/api/media/config") {
    return sendJson(res, 200, authStore.getMediaConfigPublic());
  }

  if (method === "POST" && pathname === "/api/media/config") {
    const body = await readJsonBody(req);
    const config = authStore.saveMediaConfig(body);
    return sendJson(res, 200, { ok: true, config });
  }

  if (method === "POST" && pathname === "/api/media/models") {
    const body = await readJsonBody(req);
    try {
      const result = await listMediaModels(authStore, body);
      return sendJson(res, 200, result);
    } catch (err) {
      const status =
        typeof err?.status === "number" && err.status >= 400 && err.status < 600
          ? err.status
          : 502;
      const mediaCfg = authStore.getMediaConfig();
      const secrets = [
        TOKEN,
        typeof body?.apiKey === "string" ? body.apiKey.trim() : "",
        mediaCfg.imageKey,
        mediaCfg.videoKey,
      ].filter(Boolean);
      const message = sanitizeSecret(
        err instanceof Error ? err.message : String(err),
        secrets,
      );
      return sendJson(res, status, { error: message });
    }
  }

  if (method === "POST" && pathname === "/api/media/generate-image") {
    const body = await readJsonBody(req);
    const result = await mediaGenerator.generateImage(body);
    return sendJson(res, 200, result);
  }

  if (method === "POST" && pathname === "/api/media/generate-video") {
    const body = await readJsonBody(req);
    const result = await mediaGenerator.generateVideo(body);
    return sendJson(res, 200, result);
  }

  if (method === "POST" && pathname === "/api/media/cancel") {
    const body = await readJsonBody(req);
    return sendJson(res, 200, await mediaGenerator.cancel(body));
  }

  if (method === "GET" && pathname.startsWith("/api/media/video-status/")) {
    const jobId = decodeURIComponent(
      pathname.slice("/api/media/video-status/".length),
    ).trim();
    if (!jobId || jobId.includes("/")) {
      return sendJson(res, 400, { error: "Invalid jobId" });
    }
    const status = await mediaGenerator.getVideoStatus(jobId);
    return sendJson(res, 200, status);
  }

  // --- Pi Agentic Film Director Pipeline endpoints ---
  if (method === "POST" && pathname === "/api/agent/run") {
    const body = await readJsonBody(req);
    const state = authStore.getState();
    const provider =
      typeof body.provider === "string" && body.provider.trim()
        ? body.provider.trim()
        : state.activeProvider;
    const modelId =
      typeof body.modelId === "string" && body.modelId.trim()
        ? body.modelId.trim()
        : state.activeModel;
    if (!provider) {
      return sendJson(res, 400, { error: "provider is required" });
    }
    // Validate model & credentials before switching response to SSE
    const cred = authStore.getCredential(provider);
    resolveModel(provider, modelId, cred, {
      baseUrl: body.baseUrl,
      customModel: body.customModel,
    });
    await resolveApiKey(provider, authStore);

    const disconnectController = new AbortController();
    let finished = false;
    const onClose = () => {
      if (!res.writableEnded && !finished) {
        disconnectController.abort();
      }
    };

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    res.on("close", onClose);

    try {
      await agentPipeline.runPipeline(
        body,
        (event) => writeSse(res, event),
        disconnectController.signal,
        [TOKEN],
      );
    } finally {
      finished = true;
      res.off("close", onClose);
      if (!res.writableEnded) {
        res.end();
      }
    }
    return;
  }

  if (method === "POST" && pathname.startsWith("/api/agent/approve/")) {
    const runId = decodeURIComponent(
      pathname.slice("/api/agent/approve/".length),
    ).trim();
    if (!runId || runId.includes("/")) {
      return sendJson(res, 400, { error: "Invalid runId" });
    }
    const body = await readJsonBody(req);
    if (typeof body.approved !== "boolean") {
      return sendJson(res, 400, { error: "approved boolean is required" });
    }
    const result = agentPipeline.approve(runId, body.approved, body.feedback);
    return sendJson(res, 200, result);
  }

  if (method === "POST" && pathname.startsWith("/api/agent/abort/")) {
    const runId = decodeURIComponent(
      pathname.slice("/api/agent/abort/".length),
    ).trim();
    if (!runId || runId.includes("/")) {
      return sendJson(res, 400, { error: "Invalid runId" });
    }
    const result = agentPipeline.abort(runId);
    return sendJson(res, 200, result);
  }

  return sendJson(res, 404, { error: "Not found" });
}

const server = http.createServer((req, res) => {
  route(req, res).catch((err) => {
    const status =
      typeof err?.status === "number" && err.status >= 400 && err.status < 600
        ? err.status
        : 500;
    const mediaCfg = authStore.getMediaConfig();
    const message = sanitizeSecret(
      err instanceof Error ? err.message : String(err),
      [TOKEN, mediaCfg.imageKey, mediaCfg.videoKey].filter(Boolean),
    );
    if (res.headersSent) {
      if (!res.writableEnded) {
        writeSse(res, { type: "error", requestId: null, error: message });
        res.end();
      }
      return;
    }
    sendJson(res, status, { error: message });
  });
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;

  for (const controller of activeStreams.values()) {
    controller.abort();
  }
  activeStreams.clear();
  agentPipeline.abortAll();
  oauthManager.abortAll();

  const forceExit = setTimeout(() => process.exit(0), 2000);
  forceExit.unref?.();

  server.close(() => {
    clearTimeout(forceExit);
    process.exit(0);
  });
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  process.stdout.write(`${JSON.stringify({ ready: true, port })}\n`);
});
