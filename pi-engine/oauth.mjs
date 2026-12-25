import { randomUUID } from "node:crypto";
import { getOAuthProvider, getOAuthProviders } from "@mariozechner/pi-ai/oauth";
import { createHttpError, listModels, sanitizeSecret } from "./providers.mjs";

const SESSION_TTL_MS = 15 * 60 * 1000;
const MAX_SESSIONS = 50;
const START_SETTLE_TIMEOUT_MS = 150;

function snapshotSession(session) {
  const snap = {
    sessionId: session.sessionId,
    provider: session.provider,
    status: session.status,
    authUrl: session.authUrl,
    instructions: session.instructions,
    awaitingPrompt: session.awaitingPrompt,
    promptMessage: session.promptMessage,
    progress: session.progress,
    error: session.error,
  };
  return snap;
}

export class OAuthSessionManager {
  constructor(authStore) {
    this.authStore = authStore;
    this.sessions = new Map();
  }

  _cleanup() {
    const now = Date.now();
    for (const [id, session] of this.sessions.entries()) {
      const terminal =
        session.status === "completed" || session.status === "error";
      if (terminal && session.finishedAt && now - session.finishedAt > SESSION_TTL_MS) {
        this.sessions.delete(id);
      }
    }
    if (this.sessions.size <= MAX_SESSIONS) {
      return;
    }
    // Drop oldest terminal sessions first
    const terminalEntries = [...this.sessions.entries()]
      .filter(([, s]) => s.status === "completed" || s.status === "error")
      .sort((a, b) => a[1].createdAt - b[1].createdAt);
    for (const [id] of terminalEntries) {
      if (this.sessions.size <= MAX_SESSIONS) break;
      this.sessions.delete(id);
    }
  }

  listSupportedProviders() {
    return getOAuthProviders().map((p) => p.id);
  }

  async startSession(providerId) {
    this._cleanup();
    const provider =
      typeof providerId === "string" && providerId.trim()
        ? getOAuthProvider(providerId.trim())
        : undefined;

    if (!provider) {
      const supported = this.listSupportedProviders().join(", ");
      throw createHttpError(
        400,
        `OAuth is not supported for provider "${providerId}". Supported: ${supported}`,
      );
    }

    const sessionId = randomUUID();
    const abortController = new AbortController();
    let notifyUpdate = null;

    const session = {
      sessionId,
      provider: provider.id,
      status: "starting",
      authUrl: null,
      instructions: null,
      awaitingPrompt: false,
      promptMessage: null,
      progress: null,
      error: null,
      createdAt: Date.now(),
      finishedAt: null,
      abortController,
      pendingPrompt: null,
      pendingManualCode: null,
    };

    this.sessions.set(sessionId, session);

    const signalReady = () => {
      if (notifyUpdate) {
        const fn = notifyUpdate;
        notifyUpdate = null;
        fn();
      }
    };

    const readyPromise = new Promise((resolve) => {
      notifyUpdate = resolve;
      const timer = setTimeout(signalReady, START_SETTLE_TIMEOUT_MS);
      timer.unref?.();
    });

    const callbacks = {
      onAuth: (info) => {
        session.authUrl = info?.url ?? null;
        session.instructions = info?.instructions ?? null;
        if (!session.awaitingPrompt && session.status !== "completed" && session.status !== "error") {
          session.status = "pending_auth";
        }
        signalReady();
      },
      onPrompt: (prompt) => {
        return new Promise((resolve, reject) => {
          session.awaitingPrompt = true;
          session.promptMessage = prompt?.message ?? "Input required";
          session.status = "awaiting_code";
          session.pendingPrompt = { resolve, reject };
          signalReady();
        });
      },
      onProgress: (message) => {
        if (typeof message === "string") {
          session.progress = message;
        }
      },
      onManualCodeInput: () => {
        return new Promise((resolve, reject) => {
          session.pendingManualCode = { resolve, reject };
          // Keep status as pending_auth if authUrl is already present so UI shows browser flow + optional paste box
          signalReady();
        });
      },
      signal: abortController.signal,
    };

    Promise.resolve()
      .then(() => provider.login(callbacks))
      .then((creds) => {
        this.authStore.setOAuth(provider.id, creds);
        const models = listModels(provider.id, this.authStore);
        const activeModel = models?.[0]?.id ?? null;
        const currentState = this.authStore.getState();
        this.authStore.setDefaults({
          activeProvider: provider.id,
          activeModel,
          thinkingLevel: currentState.thinkingLevel || "medium",
        });
        session.awaitingPrompt = false;
        session.promptMessage = null;
        session.pendingPrompt = null;
        session.pendingManualCode = null;
        session.progress = "Connected";
        session.status = "completed";
        session.finishedAt = Date.now();
        signalReady();
      })
      .catch((err) => {
        session.awaitingPrompt = false;
        session.promptMessage = null;
        session.pendingPrompt = null;
        session.pendingManualCode = null;
        session.status = "error";
        session.error = sanitizeSecret(
          err instanceof Error ? err.message : String(err),
        );
        session.finishedAt = Date.now();
        signalReady();
      });

    await readyPromise;
    return snapshotSession(session);
  }

  getSession(sessionId) {
    this._cleanup();
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw createHttpError(404, `OAuth session not found: ${sessionId}`);
    }
    return snapshotSession(session);
  }

  submitInput(sessionId, input) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw createHttpError(404, `OAuth session not found: ${sessionId}`);
    }
    if (session.status === "completed" || session.status === "error") {
      throw createHttpError(409, `OAuth session is already ${session.status}`);
    }

    const value = typeof input === "string" ? input : String(input ?? "");

    if (session.pendingPrompt) {
      const { resolve } = session.pendingPrompt;
      session.pendingPrompt = null;
      session.awaitingPrompt = false;
      session.promptMessage = null;
      session.status = "pending_auth";
      session.progress = "Input received";
      resolve(value);
      return { ok: true };
    }

    if (session.pendingManualCode) {
      const { resolve } = session.pendingManualCode;
      session.pendingManualCode = null;
      session.progress = "Authorization code submitted";
      resolve(value);
      return { ok: true };
    }

    throw createHttpError(409, "OAuth session is not currently awaiting input");
  }

  abortAll() {
    for (const session of this.sessions.values()) {
      if (session.status !== "completed" && session.status !== "error") {
        session.abortController.abort();
        if (session.pendingPrompt) {
          session.pendingPrompt.reject(new Error("Server shutting down"));
          session.pendingPrompt = null;
        }
        if (session.pendingManualCode) {
          session.pendingManualCode.reject(new Error("Server shutting down"));
          session.pendingManualCode = null;
        }
      }
    }
  }
}
