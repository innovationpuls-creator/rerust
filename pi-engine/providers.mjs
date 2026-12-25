import {
  findEnvKeys,
  getEnvApiKey,
  getModels,
  getProviders,
} from "@mariozechner/pi-ai";
import {
  getOAuthApiKey,
  getOAuthProvider,
  getOAuthProviders,
} from "@mariozechner/pi-ai/oauth";

export const CUSTOM_PROVIDER_ID = "custom";

const PROVIDER_DISPLAY_NAMES = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  "openai-codex": "ChatGPT Plus/Pro (Codex)",
  "github-copilot": "GitHub Copilot",
  deepseek: "DeepSeek",
  google: "Google Gemini",
  "google-vertex": "Google Vertex AI",
  openrouter: "OpenRouter",
  moonshotai: "Moonshot AI (Kimi)",
  "moonshotai-cn": "Moonshot AI China (Kimi)",
  "kimi-coding": "Kimi Coding",
  minimax: "MiniMax",
  "minimax-cn": "MiniMax China",
  zai: "Z.AI (GLM)",
  xiaomi: "Xiaomi MiMo",
  "xiaomi-token-plan-cn": "Xiaomi Token Plan (CN)",
  "xiaomi-token-plan-ams": "Xiaomi Token Plan (AMS)",
  "xiaomi-token-plan-sgp": "Xiaomi Token Plan (SGP)",
  xai: "xAI (Grok)",
  groq: "Groq",
  cerebras: "Cerebras",
  mistral: "Mistral",
  fireworks: "Fireworks AI",
  huggingface: "Hugging Face",
  "azure-openai-responses": "Azure OpenAI",
  "amazon-bedrock": "Amazon Bedrock",
  "cloudflare-workers-ai": "Cloudflare Workers AI",
  "cloudflare-ai-gateway": "Cloudflare AI Gateway",
  "vercel-ai-gateway": "Vercel AI Gateway",
  opencode: "OpenCode",
  "opencode-go": "OpenCode Go",
  [CUSTOM_PROVIDER_ID]: "Custom OpenAI-Compatible",
};

const PROVIDER_PRIORITY = [
  "anthropic",
  "openai-codex",
  "github-copilot",
  "openai",
  "deepseek",
  "google",
  "openrouter",
  "moonshotai-cn",
  "moonshotai",
  "minimax-cn",
  "minimax",
  "zai",
  "xai",
  "groq",
  "mistral",
];

function formatProviderName(id) {
  if (PROVIDER_DISPLAY_NAMES[id]) {
    return PROVIDER_DISPLAY_NAMES[id];
  }
  return id
    .split("-")
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : part))
    .join(" ");
}

function knownProviderSet() {
  return new Set(getProviders());
}

export function isKnownProvider(provider) {
  return provider === CUSTOM_PROVIDER_ID || knownProviderSet().has(provider);
}

export function getSortedProviderIds() {
  const all = getProviders();
  const priorityIndex = new Map(PROVIDER_PRIORITY.map((id, i) => [id, i]));
  const sorted = [...all].sort((a, b) => {
    const pa = priorityIndex.has(a) ? priorityIndex.get(a) : Number.MAX_SAFE_INTEGER;
    const pb = priorityIndex.has(b) ? priorityIndex.get(b) : Number.MAX_SAFE_INTEGER;
    if (pa !== pb) return pa - pb;
    return a.localeCompare(b);
  });
  sorted.push(CUSTOM_PROVIDER_ID);
  return sorted;
}

function serializeModel(model) {
  return {
    id: model.id,
    name: model.name,
    provider: model.provider,
    api: model.api,
    reasoning: Boolean(model.reasoning),
    input: Array.isArray(model.input) ? [...model.input] : ["text"],
    contextWindow: model.contextWindow ?? 0,
    maxTokens: model.maxTokens ?? 0,
    cost: {
      input: model.cost?.input ?? 0,
      output: model.cost?.output ?? 0,
      cacheRead: model.cost?.cacheRead ?? 0,
      cacheWrite: model.cost?.cacheWrite ?? 0,
    },
  };
}

function buildCustomModelObject(modelId, baseUrl) {
  return {
    id: modelId,
    name: modelId,
    api: "openai-completions",
    provider: CUSTOM_PROVIDER_ID,
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
    contextWindow: 128000,
    maxTokens: 8192,
  };
}

function getOAuthProviderMap() {
  const map = new Map();
  for (const oauthProvider of getOAuthProviders()) {
    map.set(oauthProvider.id, oauthProvider);
  }
  return map;
}

function getCatalogModels(provider) {
  const models = getModels(provider);
  if (
    provider === "openai-codex" &&
    !models.some((m) => m.id === "gpt-6-luna") &&
    models.length > 0
  ) {
    const template = models[0];
    return [
      {
        ...template,
        id: "gpt-6-luna",
        name: "GPT-6 Luna",
        reasoning: true,
        input: ["text", "image"],
      },
      ...models,
    ];
  }
  return models;
}

export function listProviders(authStore) {
  const oauthMap = getOAuthProviderMap();
  const ids = getSortedProviderIds();

  return ids.map((id) => {
    const cred = authStore.getCredential(id);
    const oauthProvider = oauthMap.get(id);
    const envKeys = id === CUSTOM_PROVIDER_ID ? undefined : findEnvKeys(id);
    const envApiKey = id === CUSTOM_PROVIDER_ID ? undefined : getEnvApiKey(id);

    let connected = false;
    let authType = null;
    let expiresAt;
    let baseUrl;
    let defaultModel;
    let modelCount = 0;

    if (id === CUSTOM_PROVIDER_ID) {
      baseUrl = cred?.baseUrl;
      defaultModel = cred?.defaultModel;
      modelCount = defaultModel ? 1 : 0;
      if (cred?.type === "api_key" && (cred.apiKey || cred.baseUrl)) {
        connected = true;
        authType = "api_key";
      }
    } else {
      modelCount = getCatalogModels(id).length;
      if (cred?.type === "oauth") {
        connected = true;
        authType = "oauth";
        if (typeof cred.expires === "number" && Number.isFinite(cred.expires)) {
          expiresAt = cred.expires;
        }
      } else if (cred?.type === "api_key" && cred.apiKey) {
        connected = true;
        authType = "api_key";
        baseUrl = cred.baseUrl;
        defaultModel = cred.defaultModel;
      } else if (envApiKey) {
        connected = true;
        authType = "env";
      }
    }

    const entry = {
      id,
      name: formatProviderName(id),
      supportsOAuth: Boolean(oauthProvider),
      connected,
      authType,
      modelCount,
    };

    if (oauthProvider) {
      entry.oauthProviderId = oauthProvider.id;
    }
    if (envKeys?.[0]) {
      entry.envKey = envKeys[0];
    }
    if (expiresAt !== undefined) {
      entry.expiresAt = expiresAt;
    }
    if (baseUrl !== undefined) {
      entry.baseUrl = baseUrl;
    }
    if (defaultModel !== undefined) {
      entry.defaultModel = defaultModel;
    }

    return entry;
  });
}

export function listModels(provider, authStore) {
  if (!isKnownProvider(provider)) {
    return null;
  }

  const cred = authStore.getCredential(provider);
  if (provider === CUSTOM_PROVIDER_ID) {
    if (cred?.defaultModel) {
      return [
        serializeModel(
          buildCustomModelObject(cred.defaultModel, cred.baseUrl || ""),
        ),
      ];
    }
    return [];
  }

  let models = getCatalogModels(provider);
  if (cred?.type === "oauth") {
    const oauthProvider = getOAuthProvider(provider);
    if (oauthProvider?.modifyModels) {
      const { type: _type, ...oauthCreds } = cred;
      try {
        models = oauthProvider.modifyModels(models, oauthCreds);
      } catch {
        // Fall back to unmodified catalog models if modifyModels fails
      }
    }
  }

  return models.map(serializeModel);
}

export function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export function supportsTemperature(model) {
  if (!model || typeof model !== "object") {
    return true;
  }
  if (model.api === "openai-codex-responses") {
    return false;
  }
  if (model.api === "openai-responses" && model.reasoning) {
    return false;
  }
  return true;
}

export function resolvePreferredTransport(model, requestedTransport) {
  if (typeof requestedTransport === "string" && requestedTransport.trim()) {
    return requestedTransport.trim();
  }
  // OpenAI Codex Responses defaults to WebSocket-first ("auto") which has no
  // SSE fallback once the first event arrives; prefer SSE POST with retries.
  if (model?.api === "openai-codex-responses") {
    return "sse";
  }
  return undefined;
}

export function resolveModel(provider, modelId, cred, overrides = {}) {
  const overrideBaseUrl =
    typeof overrides.baseUrl === "string" && overrides.baseUrl.trim()
      ? overrides.baseUrl.trim()
      : undefined;

  if (provider === CUSTOM_PROVIDER_ID) {
    const effectiveModelId =
      (typeof modelId === "string" && modelId.trim()) || cred?.defaultModel;
    const effectiveBaseUrl = overrideBaseUrl || cred?.baseUrl;
    if (!effectiveModelId) {
      throw createHttpError(400, "modelId is required for custom provider");
    }
    if (!effectiveBaseUrl) {
      throw createHttpError(400, "baseUrl is required for custom provider");
    }
    return buildCustomModelObject(effectiveModelId, effectiveBaseUrl);
  }

  if (!knownProviderSet().has(provider)) {
    throw createHttpError(404, `Unknown provider: ${provider}`);
  }

  const models = getCatalogModels(provider);
  const requestedId =
    (typeof modelId === "string" && modelId.trim()) ||
    cred?.defaultModel ||
    models[0]?.id;

  if (!requestedId) {
    throw createHttpError(404, `No models available for provider: ${provider}`);
  }

  let model = models.find((m) => m.id === requestedId);

  if (!model) {
    const matchesSavedDefault =
      Boolean(cred?.defaultModel) && requestedId === cred.defaultModel;
    if (
      overrides.customModel ||
      overrideBaseUrl ||
      cred?.baseUrl ||
      matchesSavedDefault
    ) {
      const template = models[0];
      if (template) {
        model = {
          ...template,
          id: requestedId,
          name: requestedId,
          baseUrl: overrideBaseUrl || cred?.baseUrl || template.baseUrl,
        };
      } else {
        model = {
          ...buildCustomModelObject(
            requestedId,
            overrideBaseUrl || cred?.baseUrl || "",
          ),
          provider,
        };
      }
    } else {
      throw createHttpError(
        404,
        `Unknown model "${requestedId}" for provider "${provider}"`,
      );
    }
  } else {
    model = { ...model };
  }

  if (cred?.type === "oauth") {
    const oauthProvider = getOAuthProvider(provider);
    if (oauthProvider?.modifyModels) {
      const { type: _type, ...oauthCreds } = cred;
      const modified = oauthProvider.modifyModels([model], oauthCreds);
      if (modified[0]) {
        model = modified[0];
      }
    }
  }

  if (overrideBaseUrl) {
    model.baseUrl = overrideBaseUrl;
  } else if (cred?.type === "api_key" && cred.baseUrl) {
    model.baseUrl = cred.baseUrl;
  }

  return model;
}

export async function resolveApiKey(provider, authStore, overrideApiKey) {
  if (typeof overrideApiKey === "string" && overrideApiKey.trim()) {
    return overrideApiKey.trim();
  }

  const cred = authStore.getCredential(provider);
  if (cred?.type === "oauth") {
    const oauthMap = authStore.getOAuthCredentialsMap();
    const result = await getOAuthApiKey(provider, oauthMap);
    if (!result) {
      throw createHttpError(
        401,
        `No OAuth credentials stored for provider "${provider}"`,
      );
    }
    const prev = oauthMap[provider];
    if (
      !prev ||
      prev.access !== result.newCredentials.access ||
      prev.refresh !== result.newCredentials.refresh ||
      prev.expires !== result.newCredentials.expires
    ) {
      authStore.setOAuth(provider, result.newCredentials);
    }
    return result.apiKey;
  }

  if (cred?.type === "api_key" && cred.apiKey) {
    return cred.apiKey;
  }

  if (provider !== CUSTOM_PROVIDER_ID) {
    const envKey = getEnvApiKey(provider);
    if (envKey) {
      return envKey;
    }
    throw createHttpError(
      401,
      `No API key or OAuth session configured for provider "${provider}"`,
    );
  }

  // Local OpenAI-compatible servers (Ollama/vLLM) often ignore bearer auth,
  // but pi-ai's openai-completions streamSimple requires a non-empty apiKey.
  return "no-key";
}

export function sanitizeSecret(text, secrets = []) {
  let out = typeof text === "string" ? text : String(text ?? "Unknown error");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 6) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}
