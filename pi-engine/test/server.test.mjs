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
