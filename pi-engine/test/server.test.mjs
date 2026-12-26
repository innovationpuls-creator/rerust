import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "..", "server.mjs");
const TEST_TOKEN = "test-bearer-token-abcdef123456";

let dataDir;
let child;
let baseUrl;
let handshakeLine;

async function startServer() {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cineforge-pi-test-"));
  child = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...process.env,
      PI_ENGINE_TOKEN: TEST_TOKEN,
      PI_ENGINE_DATA_DIR: dataDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  handshakeLine = await new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for ready line. stderr=${stderr}`));
    }, 10_000);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      const idx = buffer.indexOf("\n");
      if (idx !== -1) {
        clearTimeout(timer);
        resolve(buffer.slice(0, idx));
      }
    });

    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early with code ${code}. stderr=${stderr}`));
    });
  });

  const parsed = JSON.parse(handshakeLine);
  assert.equal(parsed.ready, true);
  assert.equal(typeof parsed.port, "number");
  assert.ok(parsed.port > 0 && parsed.port < 65536);
  baseUrl = `http://127.0.0.1:${parsed.port}`;
}

async function stopServer() {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 3000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
  if (dataDir) {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

function authHeaders(extra = {}) {
  return {
    Authorization: `Bearer ${TEST_TOKEN}`,
    ...extra,
  };
}

async function apiFetch(pathname, options = {}) {
  return fetch(`${baseUrl}${pathname}`, options);
}

before(async () => {
  await startServer();
});

after(async () => {
  await stopServer();
});

test("startup stdout emits exact single JSON handshake without secrets", () => {
  const parsed = JSON.parse(handshakeLine);
  assert.deepEqual(Object.keys(parsed).sort(), ["port", "ready"]);
  assert.equal(parsed.ready, true);
  assert.equal(handshakeLine.includes(TEST_TOKEN), false);
});

test("GET /health succeeds without authorization", async () => {
  const res = await apiFetch("/health");
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.deepEqual(json, { ok: true });
});

test("protected routes reject missing or wrong bearer token with 401", async () => {
  const missing = await apiFetch("/api/providers");
  assert.equal(missing.status, 401);
  assert.deepEqual(await missing.json(), { error: "Unauthorized" });

  const wrong = await apiFetch("/api/providers", {
    headers: { Authorization: "Bearer wrong-token" },
  });
  assert.equal(wrong.status, 401);
  assert.deepEqual(await wrong.json(), { error: "Unauthorized" });
});

test("GET /api/providers returns built-in catalog, OAuth flags, and custom entry", async () => {
  const res = await apiFetch("/api/providers", { headers: authHeaders() });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.ok(Array.isArray(data.providers));
  assert.ok(data.providers.length >= 10);

  const byId = new Map(data.providers.map((p) => [p.id, p]));
  assert.ok(byId.has("anthropic"));
  assert.ok(byId.has("openai"));
  assert.ok(byId.has("openai-codex"));
  assert.ok(byId.has("github-copilot"));
  assert.ok(byId.has("deepseek"));
  assert.ok(byId.has("custom"));

  assert.equal(byId.get("anthropic").supportsOAuth, true);
  assert.equal(byId.get("anthropic").oauthProviderId, "anthropic");
  assert.equal(byId.get("openai-codex").supportsOAuth, true);
  assert.equal(byId.get("github-copilot").supportsOAuth, true);
  assert.equal(byId.get("custom").supportsOAuth, false);
  assert.ok(byId.get("deepseek").modelCount >= 1);
});

test("GET /api/models returns model metadata and rejects missing/unknown providers", async () => {
  const missing = await apiFetch("/api/models", { headers: authHeaders() });
  assert.equal(missing.status, 400);

  const unknown = await apiFetch("/api/models?provider=nonexistent-xyz", {
    headers: authHeaders(),
  });
  assert.equal(unknown.status, 404);

  const res = await apiFetch("/api/models?provider=deepseek", {
    headers: authHeaders(),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.ok(Array.isArray(data.models));
  assert.ok(data.models.length >= 1);
  const first = data.models[0];
  assert.equal(first.provider, "deepseek");
  assert.equal(typeof first.id, "string");
  assert.equal(typeof first.contextWindow, "number");
  assert.equal(typeof first.maxTokens, "number");
  assert.equal(typeof first.cost.input, "number");
  assert.equal(typeof first.cost.output, "number");

  const codexRes = await apiFetch("/api/models?provider=openai-codex", {
    headers: authHeaders(),
  });
  assert.equal(codexRes.status, 200);
  const codexData = await codexRes.json();
  const luna = codexData.models.find((m) => m.id === "gpt-6-luna");
  assert.ok(luna, "openai-codex catalog should include gpt-6-luna");
  assert.equal(codexData.models[0].id, "gpt-6-luna");
  assert.equal(luna.name, "GPT-6 Luna");
  assert.equal(luna.reasoning, true);
});

test("POST /api/auth/apikey saves with 0o600 mode, updates status, and DELETE removes it", async () => {
  const fakeKey = "sk-test-secret-do-not-leak-987654";
  const saveRes = await apiFetch("/api/auth/apikey", {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      provider: "deepseek",
      apiKey: fakeKey,
      baseUrl: "https://api.deepseek.com",
      defaultModel: "deepseek-chat",
    }),
  });
  assert.equal(saveRes.status, 200);
  assert.deepEqual(await saveRes.json(), { ok: true, provider: "deepseek" });

  const authFile = path.join(dataDir, "pi-auth.json");
  assert.equal(fs.existsSync(authFile), true);
  const mode = fs.statSync(authFile).mode & 0o777;
  assert.equal(mode, 0o600);

  const statusRes = await apiFetch("/api/auth/status", {
    headers: authHeaders(),
  });
  assert.equal(statusRes.status, 200);
  const statusText = await statusRes.text();
  assert.equal(statusText.includes(fakeKey), false, "API key must never be returned");
  const status = JSON.parse(statusText);
  const deepseek = status.providers.find((p) => p.id === "deepseek");
  assert.equal(deepseek.connected, true);
  assert.equal(deepseek.authType, "api_key");
  assert.equal(deepseek.baseUrl, "https://api.deepseek.com");
  assert.equal(deepseek.defaultModel, "deepseek-chat");

  const delRes = await apiFetch("/api/auth/deepseek", {
    method: "DELETE",
    headers: authHeaders(),
  });
  assert.equal(delRes.status, 200);
  assert.deepEqual(await delRes.json(), { ok: true, provider: "deepseek" });

  const savedAfterDelete = JSON.parse(fs.readFileSync(authFile, "utf8"));
  assert.equal(savedAfterDelete.credentials.deepseek, undefined);
});

test("POST /api/auth/defaults persists active provider, model, thinkingLevel, and temperature", async () => {
  const bad = await apiFetch("/api/auth/defaults", {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ thinkingLevel: "galaxy-brain" }),
  });
  assert.equal(bad.status, 400);

  const res = await apiFetch("/api/auth/defaults", {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      activeProvider: "anthropic",
      activeModel: "claude-sonnet-4-5",
      thinkingLevel: "high",
      temperature: 0.7,
    }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });

  const statusRes = await apiFetch("/api/auth/status", {
    headers: authHeaders(),
  });
  const status = await statusRes.json();
  assert.equal(status.activeProvider, "anthropic");
  assert.equal(status.activeModel, "claude-sonnet-4-5");
  assert.equal(status.thinkingLevel, "high");
  assert.equal(status.temperature, 0.7);
});

test("POST /api/oauth/start rejects unknown/unsupported provider cleanly", async () => {
  const res = await apiFetch("/api/oauth/start", {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ provider: "unknown-oauth-provider" }),
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(typeof body.error, "string");
  assert.ok(body.error.includes("anthropic"));
});

test("POST /api/abort handles missing requestId and unknown requestId", async () => {
  const missing = await apiFetch("/api/abort", {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({}),
  });
  assert.equal(missing.status, 400);

  const unknown = await apiFetch("/api/abort", {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ requestId: "does-not-exist" }),
  });
  assert.equal(unknown.status, 200);
  assert.deepEqual(await unknown.json(), { ok: true, aborted: false });
});

test("malformed JSON returns crisp 400 without crashing server", async () => {
  const res = await apiFetch("/api/auth/apikey", {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: "{not valid json",
  });
  assert.equal(res.status, 400);
  const json = await res.json();
  assert.equal(typeof json.error, "string");

  // Server remains healthy afterwards
  const health = await apiFetch("/health");
  assert.equal(health.status, 200);
});

test("POST /api/stream streams SSE events against custom OpenAI-compatible mock server", async () => {
  const mockServer = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      });
      const chunks = [
        {
          id: "chatcmpl-1",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "mock-model",
          choices: [{ index: 0, delta: { role: "assistant", content: "Hello " }, finish_reason: null }],
        },
        {
          id: "chatcmpl-1",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "mock-model",
          choices: [{ index: 0, delta: { content: "CineForge" }, finish_reason: null }],
        },
        {
          id: "chatcmpl-1",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "mock-model",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        },
      ];
      for (const chunk of chunks) {
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const { port } = mockServer.address();

  try {
    const saveRes = await apiFetch("/api/auth/apikey", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        provider: "custom",
        apiKey: "",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        defaultModel: "mock-model",
      }),
    });
    assert.equal(saveRes.status, 200);

    const streamRes = await apiFetch("/api/stream", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        requestId: "req-mock-1",
        provider: "custom",
        modelId: "mock-model",
        messages: [{ role: "user", content: "Say hi" }],
      }),
    });
    assert.equal(streamRes.status, 200);
    assert.ok(streamRes.headers.get("content-type")?.includes("text/event-stream"));

    const raw = await streamRes.text();
    const events = raw
      .split("\n\n")
      .map((frame) => frame.trim())
      .filter((frame) => frame.startsWith("data: "))
      .map((frame) => JSON.parse(frame.slice("data: ".length)));

    const types = events.map((e) => e.type);
    assert.ok(types.includes("start"), `expected start event, got ${types}`);
    assert.ok(types.includes("text_delta"), `expected text_delta, got ${types}`);
    assert.equal(types[types.length - 1], "done");

    const done = events[events.length - 1];
    assert.equal(done.requestId, "req-mock-1");
    assert.equal(done.text, "Hello CineForge");
    assert.equal(done.stopReason, "stop");
    assert.equal(done.usage.input, 10);
    assert.equal(done.usage.output, 2);
    assert.equal(done.context.messages.length, 2);
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
  }
});

test("GET/POST /api/media/config persists with 0o600, redacts keys, preserves omitted keys, and clears on empty string", async () => {
  const imageSecret = "sk-img-secret-never-return-112233";
  const videoSecret = "sk-vid-secret-never-return-445566";

  const saveRes = await apiFetch("/api/media/config", {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      imageProvider: "openai",
      imageEndpoint: "http://127.0.0.1:9999/v1",
      imageKey: imageSecret,
      imageModel: "gpt-image-1",
      videoProvider: "openai",
      videoEndpoint: "http://127.0.0.1:9999/v1",
      videoKey: videoSecret,
      videoModel: "sora-2",
    }),
  });
  assert.equal(saveRes.status, 200);
  const saveText = await saveRes.text();
  assert.equal(saveText.includes(imageSecret), false);
  assert.equal(saveText.includes(videoSecret), false);
  const saveJson = JSON.parse(saveText);
  assert.equal(saveJson.ok, true);
  assert.equal(saveJson.config.hasImageKey, true);
  assert.equal(saveJson.config.hasVideoKey, true);

  const authFile = path.join(dataDir, "pi-auth.json");
  assert.equal(fs.statSync(authFile).mode & 0o777, 0o600);

  // Update model without sending keys -> existing keys must be preserved
  const patchRes = await apiFetch("/api/media/config", {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ imageModel: "dall-e-3" }),
  });
  assert.equal(patchRes.status, 200);
  const patchJson = await patchRes.json();
  assert.equal(patchJson.config.imageModel, "dall-e-3");
  assert.equal(patchJson.config.hasImageKey, true);
  assert.equal(patchJson.config.hasVideoKey, true);

  const getRes = await apiFetch("/api/media/config", { headers: authHeaders() });
  assert.equal(getRes.status, 200);
  const getText = await getRes.text();
  assert.equal(getText.includes(imageSecret), false);
  assert.equal(getText.includes(videoSecret), false);
  const getJson = JSON.parse(getText);
  assert.deepEqual(
    Object.keys(getJson).sort(),
    [
      "hasImageKey",
      "hasVideoKey",
      "imageEndpoint",
      "imageModel",
      "imageProvider",
      "videoEndpoint",
      "videoModel",
      "videoProvider",
    ],
  );
  assert.equal(getJson.hasImageKey, true);
  assert.equal(getJson.hasVideoKey, true);

  // Explicit empty string clears only that key
  const clearRes = await apiFetch("/api/media/config", {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ imageKey: "" }),
  });
  assert.equal(clearRes.status, 200);
  const clearJson = await clearRes.json();
  assert.equal(clearJson.config.hasImageKey, false);
  assert.equal(clearJson.config.hasVideoKey, true);
});

test("POST /api/media/generate-image saves b64_json PNG to disk and returns dataUrl", async () => {
  // Minimal valid 1x1 PNG
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const mockImgKey = "sk-img-mock-key-abcxyz";
  let seenAuth = "";

  const mockServer = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/images/generations") {
      seenAuth = req.headers.authorization || "";
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            created: 1700000000,
            data: [{ b64_json: pngBytes.toString("base64") }],
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const { port } = mockServer.address();

  try {
    const cfgRes = await apiFetch("/api/media/config", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        imageProvider: "custom",
        imageEndpoint: `http://127.0.0.1:${port}/v1`,
        imageKey: mockImgKey,
        imageModel: "mock-image-v1",
      }),
    });
    assert.equal(cfgRes.status, 200);

    const genRes = await apiFetch("/api/media/generate-image", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        prompt: "雨夜霓虹街道，电影感广角构图",
        aspectRatio: "16:9",
      }),
    });
    assert.equal(genRes.status, 200);
    const data = await genRes.json();
    assert.equal(seenAuth, `Bearer ${mockImgKey}`);
    assert.equal(data.mimeType, "image/png");
    assert.equal(data.provider, "custom");
    assert.equal(data.model, "mock-image-v1");
    assert.ok(data.dataUrl.startsWith("data:image/png;base64,"));
    assert.equal(typeof data.id, "string");
    assert.equal(typeof data.createdAt, "number");
    assert.ok(fs.existsSync(data.filePath));
    assert.deepEqual(fs.readFileSync(data.filePath), pngBytes);
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
  }
});

test("POST /api/media/generate-video + GET /api/media/video-status/:jobId downloads MP4 on completion", async () => {
  const fakeMp4 = Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
  ]);
  const mockVidKey = "sk-vid-mock-key-xyz123";
  let port = 0;

  const mockServer = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/videos/generations") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "job-mock-42", status: "queued" }));
      return;
    }
    if (req.method === "GET" && req.url === "/v1/videos/generations/job-mock-42") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "job-mock-42",
          status: "completed",
          video_url: `http://127.0.0.1:${port}/files/job-mock-42.mp4`,
        }),
      );
      return;
    }
    if (req.method === "GET" && req.url === "/files/job-mock-42.mp4") {
      res.writeHead(200, { "Content-Type": "video/mp4" });
      res.end(fakeMp4);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  port = mockServer.address().port;

  try {
    await apiFetch("/api/media/config", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        videoProvider: "custom",
        videoEndpoint: `http://127.0.0.1:${port}/v1`,
        videoKey: mockVidKey,
        videoModel: "mock-video-v1",
      }),
    });

    const submitRes = await apiFetch("/api/media/generate-video", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        prompt: "推进镜头穿过雨中霓虹小巷",
        durationSec: 5,
        aspectRatio: "16:9",
      }),
    });
    assert.equal(submitRes.status, 200);
    const job = await submitRes.json();
    assert.equal(job.jobId, "job-mock-42");
    assert.equal(job.status, "queued");

    const statusRes = await apiFetch("/api/media/video-status/job-mock-42", {
      headers: authHeaders(),
    });
    assert.equal(statusRes.status, 200);
    const completed = await statusRes.json();
    assert.equal(completed.jobId, "job-mock-42");
    assert.equal(completed.status, "completed");
    assert.ok(completed.filePath.endsWith("job-mock-42.mp4"));
    assert.ok(fs.existsSync(completed.filePath));
    assert.deepEqual(fs.readFileSync(completed.filePath), fakeMp4);

    const cancelRes = await apiFetch("/api/media/cancel", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ jobId: "job-mock-42" }),
    });
    assert.equal(cancelRes.status, 200);
    assert.deepEqual(await cancelRes.json(), completed);
    const emptyCancelRes = await apiFetch("/api/media/cancel", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: "{}",
    });
    assert.equal(emptyCancelRes.status, 400);

    // An upstream may use slashes in its job ids
    const slashRes = await apiFetch(
      `/api/media/video-status/${encodeURIComponent("operations/job 7")}`,
      { headers: authHeaders() },
    );
    assert.equal(slashRes.status, 200);
    assert.equal((await slashRes.json()).jobId, "operations/job 7");

    // Ensure persisted job map does not leak videoKey
    const jobsFile = path.join(dataDir, "generated-media", "video-jobs.json");
    assert.ok(fs.existsSync(jobsFile));
    assert.equal(fs.readFileSync(jobsFile, "utf8").includes(mockVidKey), false);
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
  }
});

test("POST /api/agent/run executes 5-stage pipeline with auto-rework loop and accumulates usage", async () => {
  let scriptCalls = 0;
  let reviewCalls = 0;

  const sendCompletionSse = (res, contentObj, usage) => {
    const content = JSON.stringify(contentObj);
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
    });
    const chunks = [
      {
        id: "chatcmpl-agent",
        object: "chat.completion.chunk",
        created: 1700000000,
        model: "mock-model",
        choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
      },
      {
        id: "chatcmpl-agent",
        object: "chat.completion.chunk",
        created: 1700000000,
        model: "mock-model",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage,
      },
    ];
    for (const chunk of chunks) {
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    res.write("data: [DONE]\n\n");
    res.end();
  };

  const mockServer = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        const parsed = JSON.parse(body);
        const sysMsg =
          parsed.messages?.find((m) => m.role === "system")?.content || "";

        if (sysMsg.includes("电影编剧")) {
          scriptCalls += 1;
          const scenes = [1, 2].map((sceneNumber) => ({
            sceneNumber,
            heading: "内景 旧书店 夜",
            location: "旧书店",
            timeOfDay: "夜",
            action: `第 ${sceneNumber} 场，第 ${scriptCalls} 稿`,
            dialogue: "这字迹……不可能。",
          }));
          sendCompletionSse(
            res,
            {
              title: `雨夜来信 v${scriptCalls}`,
              logline: "一封来自十年前的信件改变了两个人的命运。",
              synopsis: "雨夜旧书店中，陈默收到神秘信封。",
              // The rework returns only the scene it changed
              scenes: scriptCalls === 1 ? scenes : scenes.slice(1),
            },
            { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
          );
          return;
        }

        if (sysMsg.includes("审片专家")) {
          reviewCalls += 1;
          if (reviewCalls === 1) {
            sendCompletionSse(
              res,
              {
                score: 72,
                summary: "冲突偏弱，需要加强悬念钩子。",
                issues: ["开场节奏偏缓"],
                suggestions: ["增加倒计时压力与环境音效"],
              },
              { prompt_tokens: 5, completion_tokens: 10, total_tokens: 15 },
            );
          } else {
            sendCompletionSse(
              res,
              {
                score: 92,
                summary: "修订后节奏紧凑，视听张力强。",
                issues: [],
                suggestions: [],
              },
              { prompt_tokens: 5, completion_tokens: 10, total_tokens: 15 },
            );
          }
          return;
        }

        if (sysMsg.includes("美术指导")) {
          sendCompletionSse(
            res,
            {
              characters: [
                { name: "陈默", role: "主角", appearance: "旧风衣", personality: "克制" },
              ],
              scenes: [{ name: "旧书店", atmosphere: "潮湿暖黄", visualDetails: "堆满旧书" }],
              props: [{ name: "牛皮纸信封", significance: "线索", description: "泛黄火漆印" }],
            },
            { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
          );
          return;
        }

        if (sysMsg.includes("分镜导演")) {
          sendCompletionSse(
            res,
            {
              shots: [
                {
                  shotNumber: 1,
                  sceneNumber: 1,
                  durationSec: 4,
                  camera: "特写缓慢推进",
                  visual: "雨滴滑落橱窗，信封置于台灯下",
                  dialogue: "",
                  sound: "雨声与钟表滴答",
                },
              ],
            },
            { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
          );
          return;
        }

        sendCompletionSse(
          res,
          {
            prompts: [
              {
                shotNumber: 1,
                imagePrompt: "rainy old bookstore window, warm desk lamp, envelope, cinematic",
                videoPrompt: "slow push-in shot through rain-streaked glass",
                negativePrompt: "blurry, watermark",
                aspectRatio: "16:9",
              },
            ],
          },
          { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const { port } = mockServer.address();

  try {
    await apiFetch("/api/auth/apikey", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        provider: "custom",
        apiKey: "",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        defaultModel: "mock-model",
      }),
    });

    const runRes = await apiFetch("/api/agent/run", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        runId: "run-rework-1",
        provider: "custom",
        modelId: "mock-model",
        brief: "写一部雨夜悬疑短片",
        reviewThreshold: 85,
        maxReworkRounds: 2,
      }),
    });
    assert.equal(runRes.status, 200);
    assert.ok(runRes.headers.get("content-type")?.includes("text/event-stream"));

    const raw = await runRes.text();
    const events = raw
      .split("\n\n")
      .map((f) => f.trim())
      .filter((f) => f.startsWith("data: "))
      .map((f) => JSON.parse(f.slice("data: ".length)));

    const types = events.map((e) => e.type);
    assert.equal(types[0], "run_start");
    assert.ok(types.includes("stage_rework"), `expected stage_rework in ${types}`);
    assert.equal(types[types.length - 1], "run_done");

    const reworkEvt = events.find((e) => e.type === "stage_rework");
    assert.equal(reworkEvt.stage, "script");
    assert.equal(reworkEvt.score, 72);
    assert.equal(reworkEvt.threshold, 85);
    assert.equal(reworkEvt.attempt, 2);

    const doneEvt = events[events.length - 1];
    assert.equal(scriptCalls, 2);
    assert.equal(reviewCalls, 2);
    assert.equal(doneEvt.artifacts.script.title, "雨夜来信 v2");
    assert.deepEqual(
      doneEvt.artifacts.script.scenes.map((s) => s.action),
      ["第 1 场，第 1 稿", "第 2 场，第 2 稿"],
    );
    assert.equal(doneEvt.artifacts.review.score, 92);
    assert.ok(doneEvt.artifacts.assets);
    assert.ok(doneEvt.artifacts.storyboard);
    assert.ok(doneEvt.artifacts.mediaPrompts);
    // 2 script (30*2=60) + 2 review (15*2=30) + assets (20) + storyboard (20) + media_prompts (20) = 150
    assert.equal(doneEvt.totalUsage.totalTokens, 150);
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
  }
});

test("POST /api/agent/run composes the brief from title, concept, duration and genres", async () => {
  const userPrompts = [];
  const mockServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      userPrompts.push(
        JSON.stringify(JSON.parse(body).messages.find((m) => m.role === "user").content),
      );
      const chunk = (choice) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-brief",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "mock-model",
          choices: [{ index: 0, ...choice }],
        })}\n\n`;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(chunk({ delta: { role: "assistant", content: '{"score":90}' }, finish_reason: null }));
      res.write(chunk({ delta: {}, finish_reason: "stop" }));
      res.end("data: [DONE]\n\n");
    });
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const { port } = mockServer.address();

  try {
    await apiFetch("/api/auth/apikey", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        provider: "custom",
        apiKey: "",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        defaultModel: "mock-model",
      }),
    });

    const run = async (overrides) => {
      const res = await apiFetch("/api/agent/run", {
        method: "POST",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          provider: "custom",
          modelId: "mock-model",
          title: "末班地铁",
          concept: "夜班站务员捡到一块倒走的怀表",
          duration: "5分钟",
          genres: ["悬疑", "温情"],
          ...overrides,
        }),
      });
      assert.equal(res.status, 200);
      await res.text();
    };

    await run({ stages: ["script", "review"] });
    assert.equal(userPrompts.length, 2);
    for (const prompt of userPrompts) {
      for (const field of ["末班地铁", "夜班站务员捡到一块倒走的怀表", "5分钟", "悬疑、温情"]) {
        assert.ok(prompt.includes(field), `expected "${field}" in ${prompt}`);
      }
    }

    await run({ stages: ["script"], brief: "写一部公路喜剧" });
    assert.ok(userPrompts[2].includes("写一部公路喜剧"));
    assert.ok(!userPrompts[2].includes("末班地铁"));
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
  }
});

test("POST /api/agent/run supports pauseForApproval + approve + abort", async () => {
  const mockServer = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      });
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-approve",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "mock-model",
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                content: JSON.stringify({
                  title: "测试剧本",
                  logline: "l",
                  synopsis: "s",
                  scenes: [],
                }),
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-approve",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "mock-model",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const { port } = mockServer.address();

  try {
    await apiFetch("/api/auth/apikey", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        provider: "custom",
        apiKey: "",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        defaultModel: "mock-model",
      }),
    });

    const runRes = await apiFetch("/api/agent/run", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        runId: "run-abort-1",
        provider: "custom",
        modelId: "mock-model",
        stages: ["script", "assets"],
        pauseForApproval: true,
      }),
    });
    assert.equal(runRes.status, 200);

    const reader = runRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const events = [];
    let abortedSent = false;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split("\n\n");
      buffer = frames.pop() || "";
      for (const frame of frames) {
        const trimmed = frame.trim();
        if (!trimmed.startsWith("data: ")) continue;
        const evt = JSON.parse(trimmed.slice("data: ".length));
        events.push(evt);
        if (evt.type === "stage_awaiting_approval" && !abortedSent) {
          abortedSent = true;
          const abortRes = await apiFetch("/api/agent/abort/run-abort-1", {
            method: "POST",
            headers: authHeaders(),
          });
          assert.equal(abortRes.status, 200);
          assert.deepEqual(await abortRes.json(), { ok: true, aborted: true });
        }
      }
    }

    assert.equal(abortedSent, true);
    const last = events[events.length - 1];
    assert.equal(last.type, "run_aborted");
    assert.equal(last.stage, "script");
    assert.equal(last.partialArtifacts.script.title, "测试剧本");

    // Also test unknown abort returns aborted: false
    const unknownAbort = await apiFetch("/api/agent/abort/does-not-exist", {
      method: "POST",
      headers: authHeaders(),
    });
    assert.equal(unknownAbort.status, 200);
    assert.deepEqual(await unknownAbort.json(), { ok: true, aborted: false });
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
  }
});

test("POST /api/agent/approve/:runId rejects with feedback to rerun stage then approves to finish", async () => {
  let scriptAttempts = 0;
  let lastUserPrompt = "";

  const mockServer = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        const parsed = JSON.parse(body);
        const userMsg = parsed.messages?.find((m) => m.role === "user")?.content || "";
        lastUserPrompt = typeof userMsg === "string" ? userMsg : JSON.stringify(userMsg);
        scriptAttempts += 1;
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
        });
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-approve-2",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "mock-model",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  content: JSON.stringify({
                    title: `修订版 v${scriptAttempts}`,
                    logline: "l",
                    synopsis: "s",
                    // The rework returns only the scene it changed
                    scenes: (scriptAttempts === 1 ? [1, 2] : [2]).map(
                      (sceneNumber) => ({ sceneNumber, draft: scriptAttempts }),
                    ),
                  }),
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-approve-2",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "mock-model",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const { port } = mockServer.address();

  try {
    await apiFetch("/api/auth/apikey", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        provider: "custom",
        apiKey: "",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        defaultModel: "mock-model",
      }),
    });

    const runRes = await apiFetch("/api/agent/run", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        runId: "run-approve-1",
        provider: "custom",
        modelId: "mock-model",
        stages: ["script"],
        pauseForApproval: true,
      }),
    });
    assert.equal(runRes.status, 200);

    const reader = runRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const events = [];
    let awaitingCount = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split("\n\n");
      buffer = frames.pop() || "";
      for (const frame of frames) {
        const trimmed = frame.trim();
        if (!trimmed.startsWith("data: ")) continue;
        const evt = JSON.parse(trimmed.slice("data: ".length));
        events.push(evt);
        if (evt.type === "stage_awaiting_approval") {
          awaitingCount += 1;
          const approveRes = await apiFetch("/api/agent/approve/run-approve-1", {
            method: "POST",
            headers: authHeaders({ "Content-Type": "application/json" }),
            body: JSON.stringify(
              awaitingCount === 1
                ? { approved: false, feedback: "加强结尾反转" }
                : { approved: true },
            ),
          });
          assert.equal(approveRes.status, 200);
          assert.deepEqual(await approveRes.json(), { ok: true });
        }
      }
    }

    assert.equal(awaitingCount, 2);
    assert.equal(scriptAttempts, 2);
    assert.ok(lastUserPrompt.includes("加强结尾反转"));
    const last = events[events.length - 1];
    assert.equal(last.type, "run_done");
    assert.equal(last.artifacts.script.title, "修订版 v2");
    assert.deepEqual(last.artifacts.script.scenes, [
      { sceneNumber: 1, draft: 1 },
      { sceneNumber: 2, draft: 2 },
    ]);
    assert.equal(last.totalUsage.totalTokens, 20);
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
  }
});

test("POST /api/media/generate-image returns clear Chinese error when unconfigured", async () => {
  await apiFetch("/api/media/config", {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      imageProvider: "openai",
      imageEndpoint: "",
      imageKey: "",
    }),
  });
  const res = await apiFetch("/api/media/generate-image", {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ prompt: "海边灯塔" }),
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.ok(body.error.includes("尚未配置图像生成"));
});

test("providers helpers handle temperature support, preferred transport, and saved defaultModel", async () => {
  const { resolveModel, resolvePreferredTransport, supportsTemperature } =
    await import("../providers.mjs");

  assert.equal(
    supportsTemperature({ api: "openai-codex-responses", reasoning: true }),
    false,
  );
  assert.equal(
    supportsTemperature({ api: "openai-codex-responses", reasoning: false }),
    false,
  );
  assert.equal(
    supportsTemperature({ api: "openai-responses", reasoning: true }),
    false,
  );
  assert.equal(
    supportsTemperature({ api: "openai-responses", reasoning: false }),
    true,
  );
  assert.equal(
    supportsTemperature({ api: "openai-completions", reasoning: true }),
    true,
  );

  assert.equal(
    resolvePreferredTransport({ api: "openai-codex-responses" }),
    "sse",
  );
  assert.equal(
    resolvePreferredTransport({ api: "openai-codex-responses" }, "websocket"),
    "websocket",
  );
  assert.equal(
    resolvePreferredTransport({ api: "openai-completions" }),
    undefined,
  );

  const resolvedLegacy = resolveModel("deepseek", "deepseek-reasoner", {
    type: "api_key",
    apiKey: "dummy",
    defaultModel: "deepseek-reasoner",
  });
  assert.equal(resolvedLegacy.id, "deepseek-reasoner");
  assert.equal(resolvedLegacy.provider, "deepseek");

  assert.throws(
    () =>
      resolveModel("deepseek", "nonexistent-model-xyz", {
        type: "api_key",
        apiKey: "dummy",
        defaultModel: "deepseek-reasoner",
      }),
    /Unknown model/,
  );
});

test("POST /api/stream and /api/agent/run with openai-codex gpt-6-luna use SSE, omit temperature, and emit provider/model", async () => {
  const capturedBodies = [];
  const sseChunks = (text) =>
    [
      { type: "response.created", response: { id: "resp_test_1" } },
      {
        type: "response.output_item.added",
        item: { type: "message", id: "msg_1", role: "assistant", content: [] },
      },
      {
        type: "response.content_part.added",
        part: { type: "output_text", text: "" },
      },
      { type: "response.output_text.delta", delta: text.slice(0, 6) },
      { type: "response.output_text.delta", delta: text.slice(6) },
      {
        type: "response.output_item.done",
        item: {
          type: "message",
          id: "msg_1",
          role: "assistant",
          content: [{ type: "output_text", text }],
        },
      },
      {
        type: "response.completed",
        response: {
          id: "resp_test_1",
          status: "completed",
          usage: {
            input_tokens: 12,
            output_tokens: 18,
            total_tokens: 30,
          },
        },
      },
    ]
      .map((evt) => `data: ${JSON.stringify(evt)}\n\n`)
      .join("");

  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      capturedBodies.push({ url: req.url, body: parsed });
      if (parsed.temperature !== undefined) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: "Unsupported parameter: temperature",
              code: "unsupported_parameter",
            },
          }),
        );
        return;
      }
      const isAgent = String(parsed.instructions || "").includes("JSON Schema");
      const outText = isAgent
        ? JSON.stringify({
            title: "末班地铁",
            logline: "两人在失物招领处重逢",
            synopsis: "克制温热的深夜对话",
            scenes: [
              {
                sceneNumber: 1,
                heading: "第一场 · 失物招领处 · 夜 · 内",
                location: "失物招领处",
                timeOfDay: "夜",
                action: "陈叔擦拭铁皮饭盒。",
                dialogue: "陈叔：这是你落下的？",
              },
            ],
          })
        : "第一场 · 失物招领处 · 夜 · 内\n陈叔打开铁皮饭盒。";
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      res.end(sseChunks(outText));
    });
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const mockPort = mockServer.address().port;
  const mockBaseUrl = `http://127.0.0.1:${mockPort}/backend-api`;

  const codexTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cineforge-codex-test-"));
  const headerB64 = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64");
  const payloadB64 = Buffer.from(
    JSON.stringify({
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_test_123" },
    }),
  ).toString("base64");
  const fakeJwt = `${headerB64}.${payloadB64}.sig`;

  fs.writeFileSync(
    path.join(codexTmpDir, "pi-auth.json"),
    JSON.stringify({
      activeProvider: "openai-codex",
      activeModel: "gpt-6-luna",
      thinkingLevel: "medium",
      temperature: 0.7,
      credentials: {
        "openai-codex": {
          type: "oauth",
          access: fakeJwt,
          refresh: "refresh_test",
          expires: Date.now() + 3_600_000,
          accountId: "acct_test_123",
        },
      },
    }),
    { mode: 0o600 },
  );

  const codexToken = "codex-test-bearer-token";
  const codexChild = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...process.env,
      PI_ENGINE_TOKEN: codexToken,
      PI_ENGINE_DATA_DIR: codexTmpDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const parseSseResponse = async (res) => {
    const text = await res.text();
    const events = [];
    for (const frame of text.split("\n\n")) {
      const line = frame
        .split("\n")
        .find((l) => l.startsWith("data: "));
      if (line) events.push(JSON.parse(line.slice("data: ".length)));
    }
    return events;
  };

  try {
    const line = await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("codex server timeout")), 10_000);
      codexChild.stdout.setEncoding("utf8");
      codexChild.stdout.on("data", (d) => {
        buf += d;
        const idx = buf.indexOf("\n");
        if (idx !== -1) {
          clearTimeout(timer);
          resolve(buf.slice(0, idx));
        }
      });
      codexChild.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`codex server exited ${code}`));
      });
    });
    const { port } = JSON.parse(line);
    const codexUrl = `http://127.0.0.1:${port}`;
    const headers = {
      Authorization: `Bearer ${codexToken}`,
      "Content-Type": "application/json",
    };

    const statusRes = await fetch(`${codexUrl}/api/auth/status`, { headers });
    assert.equal(statusRes.status, 200);
    const status = await statusRes.json();
    assert.equal(status.activeProvider, "openai-codex");
    assert.equal(status.activeModel, "gpt-6-luna");
    const codexEntry = status.providers.find((p) => p.id === "openai-codex");
    assert.equal(codexEntry.connected, true);
    assert.equal(codexEntry.authType, "oauth");

    const streamRes = await fetch(`${codexUrl}/api/stream`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        requestId: "codex-stream-1",
        provider: "openai-codex",
        modelId: "gpt-6-luna",
        baseUrl: mockBaseUrl,
        thinkingLevel: "medium",
        temperature: 0.7,
        systemPrompt: "你是资深华语电影编剧。",
        messages: [
          {
            role: "user",
            content: "写一段末班地铁失物招领处的开场。",
            timestamp: Date.now(),
          },
        ],
      }),
    });
    assert.equal(streamRes.status, 200);
    const streamEvents = await parseSseResponse(streamRes);
    const doneEvt = streamEvents.find((e) => e.type === "done");
    assert.ok(doneEvt, `expected done event, got ${JSON.stringify(streamEvents)}`);
    assert.equal(doneEvt.provider, "openai-codex");
    assert.equal(doneEvt.model, "gpt-6-luna");
    assert.equal(doneEvt.text, "第一场 · 失物招领处 · 夜 · 内\n陈叔打开铁皮饭盒。");

    const agentRes = await fetch(`${codexUrl}/api/agent/run`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        runId: "codex-agent-1",
        provider: "openai-codex",
        modelId: "gpt-6-luna",
        baseUrl: mockBaseUrl,
        thinkingLevel: "medium",
        temperature: 0.7,
        stages: ["script"],
        brief: "末班地铁的失物招领",
      }),
    });
    assert.equal(agentRes.status, 200);
    const agentEvents = await parseSseResponse(agentRes);
    const runDone = agentEvents.find((e) => e.type === "run_done");
    assert.ok(runDone, `expected run_done event, got ${JSON.stringify(agentEvents)}`);
    assert.equal(runDone.provider, "openai-codex");
    assert.equal(runDone.model, "gpt-6-luna");
    assert.equal(runDone.artifacts.script.title, "末班地铁");

    assert.equal(capturedBodies.length, 2);
    for (const req of capturedBodies) {
      assert.equal(req.url, "/backend-api/codex/responses");
      assert.equal(req.body.model, "gpt-6-luna");
      assert.equal(req.body.temperature, undefined);
      assert.equal(req.body.reasoning?.effort, "medium");
    }
  } finally {
    await new Promise((resolve) => {
      codexChild.once("exit", resolve);
      codexChild.kill("SIGTERM");
    });
    await new Promise((resolve) => mockServer.close(resolve));
    fs.rmSync(codexTmpDir, { recursive: true, force: true });
  }
});

test("OAuth completion auto-switches activeProvider and activeModel, overriding stale provider and preserving thinkingLevel", async () => {
  const { registerOAuthProvider, resetOAuthProviders } = await import(
    "@mariozechner/pi-ai/oauth"
  );
  const { AuthStore } = await import("../auth-store.mjs");
  const { OAuthSessionManager } = await import("../oauth.mjs");
  const { listModels } = await import("../providers.mjs");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cineforge-oauth-activate-"));
  const store = new AuthStore(tmpDir);
  const manager = new OAuthSessionManager(store);

  const waitForCompletion = async (mgr, sessionId) => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const snap = mgr.getSession(sessionId);
      if (snap.status === "completed" || snap.status === "error") {
        return snap;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for OAuth session ${sessionId}`);
  };

  try {
    // Seed a stale active deepseek credential & non-default thinkingLevel
    store.setApiKey("deepseek", {
      apiKey: "sk-stale-deepseek-key",
      defaultModel: "deepseek-chat",
    });
    store.setDefaults({
      activeProvider: "deepseek",
      activeModel: "deepseek-chat",
      thinkingLevel: "high",
    });

    registerOAuthProvider({
      id: "openai-codex",
      name: "Mock ChatGPT Codex",
      login: async () => ({
        access: "mock-codex-access",
        refresh: "mock-codex-refresh",
        expires: Date.now() + 3_600_000,
        accountId: "acct_mock",
      }),
      refreshToken: async (c) => c,
      getApiKey: (c) => c.access,
    });

    const codexStart = await manager.startSession("openai-codex");
    const codexDone = await waitForCompletion(manager, codexStart.sessionId);
    assert.equal(codexDone.status, "completed");

    const afterCodex = store.getState();
    assert.equal(afterCodex.activeProvider, "openai-codex");
    assert.equal(afterCodex.activeModel, "gpt-6-luna");
    assert.equal(afterCodex.thinkingLevel, "high");
    assert.equal(afterCodex.credentials["openai-codex"].type, "oauth");

    // Verify anthropic OAuth switches to its first catalog model and keeps default "medium" when unset
    const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), "cineforge-oauth-anthropic-"));
    try {
      const freshStore = new AuthStore(freshDir);
      const freshManager = new OAuthSessionManager(freshStore);
      registerOAuthProvider({
        id: "anthropic",
        name: "Mock Anthropic",
        login: async () => ({
          access: "mock-anthropic-access",
          refresh: "mock-anthropic-refresh",
          expires: Date.now() + 3_600_000,
        }),
        refreshToken: async (c) => c,
        getApiKey: (c) => c.access,
      });

      const anthropicStart = await freshManager.startSession("anthropic");
      const anthropicDone = await waitForCompletion(freshManager, anthropicStart.sessionId);
      assert.equal(anthropicDone.status, "completed");

      const afterAnthropic = freshStore.getState();
      const expectedFirstAnthropic = listModels("anthropic", freshStore)?.[0]?.id;
      assert.ok(expectedFirstAnthropic);
      assert.equal(afterAnthropic.activeProvider, "anthropic");
      assert.equal(afterAnthropic.activeModel, expectedFirstAnthropic);
      assert.equal(afterAnthropic.thinkingLevel, "medium");
    } finally {
      fs.rmSync(freshDir, { recursive: true, force: true });
    }
  } finally {
    resetOAuthProviders();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("POST /api/auth/apikey auto-activates provider and model when unset, matching, or defaultModel is passed", async () => {
  const isoDir = fs.mkdtempSync(path.join(os.tmpdir(), "cineforge-apikey-activate-"));
  const isoToken = "iso-apikey-test-token";
  const isoChild = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...process.env,
      PI_ENGINE_TOKEN: isoToken,
      PI_ENGINE_DATA_DIR: isoDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    const line = await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("iso server timeout")), 10_000);
      isoChild.stdout.setEncoding("utf8");
      isoChild.stdout.on("data", (d) => {
        buf += d;
        const idx = buf.indexOf("\n");
        if (idx !== -1) {
          clearTimeout(timer);
          resolve(buf.slice(0, idx));
        }
      });
      isoChild.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`iso server exited ${code}`));
      });
    });
    const { port } = JSON.parse(line);
    const isoUrl = `http://127.0.0.1:${port}`;
    const headers = {
      Authorization: `Bearer ${isoToken}`,
      "Content-Type": "application/json",
    };

    const getStatus = async () => (await fetch(`${isoUrl}/api/auth/status`, { headers })).json();
    const getFirstModel = async (provider) => {
      const json = await (
        await fetch(`${isoUrl}/api/models?provider=${encodeURIComponent(provider)}`, { headers })
      ).json();
      return json.models[0]?.id;
    };

    // Initial state has no activeProvider
    const initial = await getStatus();
    assert.equal(initial.activeProvider, null);
    assert.equal(initial.activeModel, null);

    // 1. activeProvider is null -> auto-activates deepseek + first catalog model
    const firstDeepseekModel = await getFirstModel("deepseek");
    const r1 = await fetch(`${isoUrl}/api/auth/apikey`, {
      method: "POST",
      headers,
      body: JSON.stringify({ provider: "deepseek", apiKey: "sk-ds-1" }),
    });
    assert.equal(r1.status, 200);
    const s1 = await getStatus();
    assert.equal(s1.activeProvider, "deepseek");
    assert.equal(s1.activeModel, firstDeepseekModel);

    // 2. Saving a different provider without defaultModel preserves current activeProvider
    const r2 = await fetch(`${isoUrl}/api/auth/apikey`, {
      method: "POST",
      headers,
      body: JSON.stringify({ provider: "openai", apiKey: "sk-oai-1" }),
    });
    assert.equal(r2.status, 200);
    const s2 = await getStatus();
    assert.equal(s2.activeProvider, "deepseek");
    assert.equal(s2.activeModel, firstDeepseekModel);

    // 3. Saving a different provider WITH explicit defaultModel switches activeProvider + activeModel
    const r3 = await fetch(`${isoUrl}/api/auth/apikey`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        provider: "anthropic",
        apiKey: "sk-ant-1",
        defaultModel: "claude-sonnet-4-5",
      }),
    });
    assert.equal(r3.status, 200);
    const s3 = await getStatus();
    assert.equal(s3.activeProvider, "anthropic");
    assert.equal(s3.activeModel, "claude-sonnet-4-5");

    // 4. Re-saving the currently active provider without defaultModel resets activeModel to first catalog model
    const firstAnthropicModel = await getFirstModel("anthropic");
    const r4 = await fetch(`${isoUrl}/api/auth/apikey`, {
      method: "POST",
      headers,
      body: JSON.stringify({ provider: "anthropic", apiKey: "sk-ant-2" }),
    });
    assert.equal(r4.status, 200);
    const s4 = await getStatus();
    assert.equal(s4.activeProvider, "anthropic");
    assert.equal(s4.activeModel, firstAnthropicModel);
  } finally {
    await new Promise((resolve) => {
      isoChild.once("exit", resolve);
      isoChild.kill("SIGTERM");
    });
    fs.rmSync(isoDir, { recursive: true, force: true });
  }
});

test("restoreMissingScenes completes a partial rework and leaves every other one alone", async () => {
  const { restoreMissingScenes } = await import("../agent-pipeline.mjs");
  const draft = (name, numbers) => ({
    scenes: numbers.map((sceneNumber) => ({ sceneNumber, name })),
  });

  for (const [before, after, expected] of [
    [[1, 2], [2], ["old", "new"]],
    [[1, 2, 3], ["3", 1], ["new", "old", "new"]],
    [[1, 2], [], ["old", "old"]],
  ]) {
    const { scenes } = restoreMissingScenes(draft("new", after), draft("old", before));
    assert.deepEqual(
      scenes.map((s) => s.name),
      expected,
      `[${after}] after [${before}]`,
    );
  }

  for (const [before, after] of [
    [[1, 2, 3], [1, 2]],
    [[1, 2, 3], [1, 2, 2]],
    [[1, 2, 3], [2, 2]],
    [[1, 2], [2, 1]],
    [[1, 2, 3], [0, 1]],
    [[1, 2, 3], [101, 102]],
    [["一", "二"], [2]],
    [["一", "二"], ["二"]],
  ]) {
    const script = draft("new", after);
    assert.equal(
      restoreMissingScenes(script, draft("old", before)),
      script,
      `[${after}] after [${before}]`,
    );
  }
});

test("prompt-engine v4.0 exports compact high-density stage prompts and injects asset anchors", async () => {
  const {
    PROMPT_ENGINE_VERSION,
    buildAgentStageUserPrompt,
    formatAssetAnchorsForStoryboard,
    getAgentStageSystemPrompt,
  } = await import("../prompt-engine.mjs");

  assert.equal(PROMPT_ENGINE_VERSION, "4.0");

  const stages = ["script", "review", "assets", "storyboard", "media_prompts"];
  for (const stage of stages) {
    const sys = getAgentStageSystemPrompt(stage);
    assert.equal(typeof sys, "string");
    assert.ok(sys.length >= 1000, `stage ${stage} prompt too short: ${sys.length}`);
    assert.ok(sys.length <= 3800, `stage ${stage} prompt too bloated: ${sys.length}`);
  }

  const scriptSys = getAgentStageSystemPrompt("script");
  for (const token of [
    "1400–2000",
    "2400–3200",
    "3600–4800",
    "6000+",
    "淡淡的微笑",
    "眼里闪过一丝复杂",
    "空气仿佛凝固",
    "心头一震",
    "嘴角勾起一抹弧度",
    "空间推进",
    "McKee",
  ]) {
    assert.ok(scriptSys.includes(token), `script prompt missing: ${token}`);
  }

  const reviewSys = getAgentStageSystemPrompt("review");
  for (const token of ["20 分", "15 分", "10 分", "≤ 75 分", "去 AI 味", "角色声纹"]) {
    assert.ok(reviewSys.includes(token), `review prompt missing: ${token}`);
  }

  const assetsSys = getAgentStageSystemPrompt("assets");
  for (const token of ["四宫格", "空镜，无人物", "1–4 件", "纯静物"]) {
    assert.ok(assetsSys.includes(token), `assets prompt missing: ${token}`);
  }

  const storyboardSys = getAgentStageSystemPrompt("storyboard");
  for (const token of ["Seedance 2.0", "8–15 秒", "≤ 60 字", "180°", "落幅末状态"]) {
    assert.ok(storyboardSys.includes(token), `storyboard prompt missing: ${token}`);
  }

  const mediaSys = getAgentStageSystemPrompt("media_prompts");
  for (const token of ["imagePrompt", "videoPrompt", "negativePrompt", "焦段", "落幅定格"]) {
    assert.ok(mediaSys.includes(token), `media_prompts prompt missing: ${token}`);
  }

  assert.equal(formatAssetAnchorsForStoryboard(null), "");
  assert.equal(formatAssetAnchorsForStoryboard({}), "");

  const sampleAssets = {
    characters: [
      {
        name: "林晚",
        role: "主角｜刑警",
        appearance: "窄长脸，左眉尾浅疤，黑色高马尾，深灰防水风衣",
        personality: "外冷内急",
      },
    ],
    scenes: [
      {
        name: "雨夜旧书店",
        atmosphere: "冷青暗光配暖黄台灯",
        visualDetails: "潮湿青砖地面与发霉原木书架，空镜，无人物",
      },
    ],
    props: [
      {
        name: "火漆牛皮信封",
        significance: "触发全片悬疑的关键证物",
        description: "泛黄牛皮纸封口带裂纹暗红火漆印，纯静物无人手",
      },
    ],
  };

  const formatted = formatAssetAnchorsForStoryboard(sampleAssets);
  assert.ok(formatted.includes("林晚"));
  assert.ok(formatted.includes("左眉尾浅疤"));
  assert.ok(formatted.includes("雨夜旧书店"));
  assert.ok(formatted.includes("火漆牛皮信封"));

  const scriptUser = (attempt) =>
    buildAgentStageUserPrompt("script", {
      artifacts: { script: { title: "雨夜来信" } },
      attempt,
    });
  assert.ok(scriptUser(2).includes("必须返回完整剧本"));
  assert.ok(!scriptUser(1).includes("必须返回完整剧本"));

  const storyboardUser = buildAgentStageUserPrompt("storyboard", {
    artifacts: { script: { title: "雨夜来信" }, assets: sampleAssets },
    schema: { type: "object" },
  });
  assert.ok(storyboardUser.includes("左眉尾浅疤"));
  assert.ok(storyboardUser.includes("火漆牛皮信封"));
  assert.ok(storyboardUser.includes("JSON Schema"));

  const mediaUser = buildAgentStageUserPrompt("media_prompts", {
    artifacts: { storyboard: { shots: [] }, assets: sampleAssets },
    schema: { type: "object" },
  });
  assert.ok(mediaUser.includes("雨夜旧书店"));
  assert.ok(mediaUser.includes("JSON Schema"));
});

test("POST /api/media/models lists image/video models, strips suffixes, falls back to /v1 and saved key, sorts recommended first, and redacts secrets", async () => {
  const savedImageSecret = "sk-saved-img-secret-998877";
  const savedVideoSecret = "sk-saved-vid-secret-665544";
  const explicitBadSecret = "sk-explicit-bad-secret-112233";
  const seenAuths = [];
  const seenPaths = [];

  const mockServer = http.createServer((req, res) => {
    seenPaths.push(req.url || "");
    seenAuths.push(req.headers.authorization || "");

    if (req.headers.authorization === `Bearer ${explicitBadSecret}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            message: `Invalid API key: ${explicitBadSecret}`,
          },
        }),
      );
      return;
    }

    // OpenAI-compatible { data: [...] } on /v1/models
    if (req.method === "GET" && req.url === "/v1/models") {
      if (req.headers.authorization === `Bearer ${savedImageSecret}`) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "gpt-4o-mini", owned_by: "openai" },
              { id: "flux-1.1-pro", owned_by: "bfl" },
              { id: "text-embedding-3-small", owned_by: "openai" },
              { id: "gpt-image-1", owned_by: "openai" },
              { id: "veo-2", owned_by: "google" },
              { id: "kling-v1.6", owned_by: "kling" },
            ],
          }),
        );
        return;
      }
      if (req.headers.authorization === `Bearer ${savedVideoSecret}`) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            models: [
              { id: "gpt-4o-mini", owned_by: "openai" },
              { id: "seedance-2.0", name: "Seedance 2.0", owned_by: "bytedance" },
              { id: "sora-2", owned_by: "openai" },
              { id: "dall-e-3", owned_by: "openai" },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([{ id: "local-flux-dev" }, { id: "llama3" }]));
      return;
    }

    // Root /models returns 404 to trigger /v1/models retry
    if (req.method === "GET" && req.url === "/models") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }

    if (req.method === "GET" && req.url === "/error-keyless") {
      res.writeHead(401);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const { port } = mockServer.address();

  try {
    // Save media keys for fallback testing
    const cfgRes = await apiFetch("/api/media/config", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        imageProvider: "custom",
        imageEndpoint: `http://127.0.0.1:${port}/v1/images/generations`,
        imageKey: savedImageSecret,
        videoProvider: "custom",
        videoEndpoint: `http://127.0.0.1:${port}/v1/videos/generations`,
        videoKey: savedVideoSecret,
      }),
    });
    assert.equal(cfgRes.status, 200);

    // 1. Image models: strips /images/generations, uses saved imageKey fallback, sorts recommended first
    const imgRes = await apiFetch("/api/media/models", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        kind: "image",
        provider: "custom",
        endpoint: `http://127.0.0.1:${port}/v1/images/generations/`,
        apiKey: "",
      }),
    });
    assert.equal(imgRes.status, 200);
    const imgData = await imgRes.json();
    assert.equal(imgData.ok, true);
    assert.equal(imgData.endpointUsed, `http://127.0.0.1:${port}/v1/models`);
    assert.equal(imgData.totalCount, 6);
    assert.equal(imgData.models[0].recommended, true);
    assert.equal(imgData.models[1].recommended, true);
    const recommendedIds = imgData.models.filter((m) => m.recommended).map((m) => m.id);
    assert.deepEqual(recommendedIds, ["flux-1.1-pro", "gpt-image-1"]);
    // All non-recommended models remain selectable after recommended ones
    const firstNonRecIdx = imgData.models.findIndex((m) => !m.recommended);
    assert.equal(firstNonRecIdx, 2);
    assert.ok(imgData.models.slice(firstNonRecIdx).every((m) => !m.recommended));

    // 2. Video models: strips /videos, retries /v1/models on 404, parses { models: [...] }, uses saved videoKey
    const vidRes = await apiFetch("/api/media/models", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        kind: "video",
        provider: "custom",
        endpoint: `http://127.0.0.1:${port}/videos`,
      }),
    });
    assert.equal(vidRes.status, 200);
    const vidData = await vidRes.json();
    assert.equal(vidData.ok, true);
    assert.equal(vidData.endpointUsed, `http://127.0.0.1:${port}/v1/models`);
    assert.equal(vidData.totalCount, 4);
    assert.deepEqual(
      vidData.models.filter((m) => m.recommended).map((m) => m.id),
      ["seedance-2.0", "sora-2"],
    );
    assert.ok(seenPaths.includes("/models"));

    // 3. Strips /chat/completions and /models cleanly, parses plain array for keyless custom localhost
    await apiFetch("/api/media/config", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ imageKey: "" }),
    });
    const localRes = await apiFetch("/api/media/models", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        kind: "image",
        provider: "custom",
        endpoint: `http://127.0.0.1:${port}/v1/chat/completions`,
      }),
    });
    assert.equal(localRes.status, 200);
    const localData = await localRes.json();
    assert.equal(localData.endpointUsed, `http://127.0.0.1:${port}/v1/models`);
    assert.equal(localData.models[0].id, "local-flux-dev");
    assert.equal(localData.models[0].recommended, true);
    assert.equal(localData.models[1].id, "llama3");
    assert.equal(localData.models[1].recommended, false);

    // 4. Secret redaction on 401 error with explicit apiKey
    const errRes = await apiFetch("/api/media/models", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        kind: "image",
        provider: "custom",
        endpoint: `http://127.0.0.1:${port}/v1/models`,
        apiKey: explicitBadSecret,
      }),
    });
    assert.equal(errRes.status, 401);
    const errText = await errRes.text();
    assert.equal(errText.includes(explicitBadSecret), false, "API key must be redacted");
    const errJson = JSON.parse(errText);
    assert.ok(errJson.error.includes("鉴权失败"));
    assert.ok(errJson.error.includes("[REDACTED]"));

    assert.ok(seenAuths.includes(`Bearer ${savedImageSecret}`));
    assert.ok(seenAuths.includes(`Bearer ${savedVideoSecret}`));
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
  }
});
