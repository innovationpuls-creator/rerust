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
import os from "node:os";
import path from "node:path";

const VALID_THINKING_LEVELS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

function defaultDataDir() {
  return path.join(os.homedir(), ".cineforge", "pi-engine");
}

function defaultMediaConfig() {
  return {
    imageProvider: "openai",
    imageEndpoint: "",
    imageKey: "",
    imageModel: "",
    videoProvider: "openai",
    videoEndpoint: "",
    videoKey: "",
    videoModel: "",
  };
}

function normalizeMediaConfig(raw) {
  const base = defaultMediaConfig();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return base;
  }
  const fields = [
    "imageProvider",
    "imageEndpoint",
    "imageKey",
    "imageModel",
    "videoProvider",
    "videoEndpoint",
    "videoKey",
    "videoModel",
  ];
  for (const field of fields) {
    if (typeof raw[field] === "string") {
      base[field] = raw[field].trim();
    }
  }
  if (!base.imageProvider) base.imageProvider = "openai";
  if (!base.videoProvider) base.videoProvider = "openai";
  return base;
}

function defaultState() {
  return {
    activeProvider: null,
    activeModel: null,
    thinkingLevel: "medium",
    temperature: null,
    credentials: {},
    mediaConfig: defaultMediaConfig(),
  };
}

function normalizeState(raw) {
  const base = defaultState();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return base;
  }
  if (typeof raw.activeProvider === "string" && raw.activeProvider.trim()) {
    base.activeProvider = raw.activeProvider.trim();
  }
  if (typeof raw.activeModel === "string" && raw.activeModel.trim()) {
    base.activeModel = raw.activeModel.trim();
  }
  if (
    typeof raw.thinkingLevel === "string" &&
    VALID_THINKING_LEVELS.has(raw.thinkingLevel)
  ) {
    base.thinkingLevel = raw.thinkingLevel;
  }
  if (
    typeof raw.temperature === "number" &&
    Number.isFinite(raw.temperature)
  ) {
    base.temperature = raw.temperature;
  }
  if (
    raw.credentials &&
    typeof raw.credentials === "object" &&
    !Array.isArray(raw.credentials)
  ) {
    for (const [provider, cred] of Object.entries(raw.credentials)) {
      if (!provider || !cred || typeof cred !== "object" || Array.isArray(cred)) {
        continue;
      }
      if (cred.type === "api_key" || cred.type === "oauth") {
        base.credentials[provider] = { ...cred };
      }
    }
  }
  base.mediaConfig = normalizeMediaConfig(raw.mediaConfig);
  return base;
}

export function isValidThinkingLevel(level) {
  return typeof level === "string" && VALID_THINKING_LEVELS.has(level);
}

export class AuthStore {
  constructor(dataDir = process.env.PI_ENGINE_DATA_DIR || defaultDataDir()) {
    this.dataDir = path.resolve(dataDir);
    this.filePath = path.join(this.dataDir, "pi-auth.json");
    this.state = this._load();
  }

  _load() {
    if (!existsSync(this.filePath)) {
      return defaultState();
    }
    try {
      const content = readFileSync(this.filePath, "utf8");
      return normalizeState(JSON.parse(content));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `[auth-store] Failed to load pi-auth.json (${reason}); using default state\n`,
      );
      return defaultState();
    }
  }

  _save(nextState) {
    const normalized = normalizeState(nextState);
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const tmpPath = path.join(
      this.dataDir,
      `pi-auth.json.${process.pid}.${randomUUID()}.tmp`,
    );
    const payload = `${JSON.stringify(normalized, null, 2)}\n`;
    try {
      writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
      chmodSync(tmpPath, 0o600);
      renameSync(tmpPath, this.filePath);
      chmodSync(this.filePath, 0o600);
    } catch (err) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failures
      }
      throw err;
    }
    this.state = normalized;
    return this.getState();
  }

  getState() {
    return {
      activeProvider: this.state.activeProvider,
      activeModel: this.state.activeModel,
      thinkingLevel: this.state.thinkingLevel,
      temperature: this.state.temperature,
      credentials: Object.fromEntries(
        Object.entries(this.state.credentials).map(([k, v]) => [k, { ...v }]),
      ),
      mediaConfig: { ...this.state.mediaConfig },
    };
  }

  getMediaConfig() {
    return { ...normalizeMediaConfig(this.state.mediaConfig) };
  }

  getMediaConfigPublic() {
    const cfg = normalizeMediaConfig(this.state.mediaConfig);
    return {
      imageProvider: cfg.imageProvider,
      imageEndpoint: cfg.imageEndpoint,
      imageModel: cfg.imageModel,
      hasImageKey: Boolean(cfg.imageKey),
      videoProvider: cfg.videoProvider,
      videoEndpoint: cfg.videoEndpoint,
      videoModel: cfg.videoModel,
      hasVideoKey: Boolean(cfg.videoKey),
    };
  }

  saveMediaConfig(patch = {}) {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      return this.getMediaConfigPublic();
    }
    const next = this.getState();
    const current = normalizeMediaConfig(next.mediaConfig);
    const updated = { ...current };

    for (const field of [
      "imageProvider",
      "imageEndpoint",
      "imageModel",
      "videoProvider",
      "videoEndpoint",
      "videoModel",
    ]) {
      if (patch[field] !== undefined && typeof patch[field] === "string") {
        updated[field] = patch[field].trim();
      }
    }

    // Preserve existing keys when omitted/undefined; clear only on explicit ""
    if (patch.imageKey !== undefined && typeof patch.imageKey === "string") {
      updated.imageKey = patch.imageKey.trim();
    }
    if (patch.videoKey !== undefined && typeof patch.videoKey === "string") {
      updated.videoKey = patch.videoKey.trim();
    }

    next.mediaConfig = normalizeMediaConfig(updated);
    this._save(next);
    return this.getMediaConfigPublic();
  }

  getCredential(provider) {
    const cred = this.state.credentials[provider];
    return cred ? { ...cred } : null;
  }

  getOAuthCredentialsMap() {
    const map = {};
    for (const [provider, cred] of Object.entries(this.state.credentials)) {
      if (cred && cred.type === "oauth") {
        const { type: _type, ...oauthCreds } = cred;
        map[provider] = oauthCreds;
      }
    }
    return map;
  }

  setApiKey(provider, { apiKey, baseUrl, defaultModel }) {
    const entry = {
      type: "api_key",
      apiKey: typeof apiKey === "string" ? apiKey : "",
    };
    if (typeof baseUrl === "string" && baseUrl.trim()) {
      entry.baseUrl = baseUrl.trim();
    }
    if (typeof defaultModel === "string" && defaultModel.trim()) {
      entry.defaultModel = defaultModel.trim();
    }
    const next = this.getState();
    next.credentials[provider] = entry;
    return this._save(next);
  }

  setOAuth(provider, oauthCreds) {
    const next = this.getState();
    next.credentials[provider] = {
      ...oauthCreds,
      type: "oauth",
    };
    return this._save(next);
  }

  removeProvider(provider) {
    const next = this.getState();
    delete next.credentials[provider];
    if (next.activeProvider === provider) {
      next.activeProvider = null;
      next.activeModel = null;
    }
    return this._save(next);
  }

  setDefaults({ activeProvider, activeModel, thinkingLevel, temperature }) {
    const next = this.getState();
    if (activeProvider !== undefined) {
      next.activeProvider =
        typeof activeProvider === "string" && activeProvider.trim()
          ? activeProvider.trim()
          : null;
    }
    if (activeModel !== undefined) {
      next.activeModel =
        typeof activeModel === "string" && activeModel.trim()
          ? activeModel.trim()
          : null;
    }
    if (thinkingLevel !== undefined) {
      next.thinkingLevel = thinkingLevel;
    }
    if (temperature !== undefined) {
      next.temperature = temperature;
    }
    return this._save(next);
  }
}
