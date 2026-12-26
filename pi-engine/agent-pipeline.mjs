import { randomUUID } from "node:crypto";
import { Agent } from "@mariozechner/pi-agent-core";
import { Type, clampThinkingLevel, streamSimple } from "@mariozechner/pi-ai";
import { isValidThinkingLevel } from "./auth-store.mjs";
import {
  buildAgentStageUserPrompt,
  getAgentStageSystemPrompt,
  resolveAgentBrief,
} from "./prompt-engine.mjs";
import {
  createHttpError,
  resolveApiKey,
  resolveModel,
  resolvePreferredTransport,
  sanitizeSecret,
  supportsTemperature,
} from "./providers.mjs";

export const PIPELINE_STAGES = [
  "script",
  "review",
  "assets",
  "storyboard",
  "media_prompts",
];

const STAGE_TO_ARTIFACT_KEY = {
  script: "script",
  review: "review",
  assets: "assets",
  storyboard: "storyboard",
  media_prompts: "mediaPrompts",
};

export const StageSchemas = {
  script: Type.Object({
    title: Type.String(),
    logline: Type.String(),
    synopsis: Type.String(),
    scenes: Type.Array(
      Type.Object({
        sceneNumber: Type.Number(),
        heading: Type.String(),
        location: Type.String(),
        timeOfDay: Type.String(),
        action: Type.String(),
        dialogue: Type.String(),
      }),
    ),
  }),
  review: Type.Object({
    score: Type.Number({ minimum: 0, maximum: 100 }),
    summary: Type.String(),
    issues: Type.Array(Type.String()),
    suggestions: Type.Array(Type.String()),
  }),
  assets: Type.Object({
    characters: Type.Array(
      Type.Object({
        name: Type.String(),
        role: Type.String(),
        appearance: Type.String(),
        personality: Type.String(),
      }),
    ),
    scenes: Type.Array(
      Type.Object({
        name: Type.String(),
        atmosphere: Type.String(),
        visualDetails: Type.String(),
      }),
    ),
    props: Type.Array(
      Type.Object({
        name: Type.String(),
        significance: Type.String(),
        description: Type.String(),
      }),
    ),
  }),
  storyboard: Type.Object({
    shots: Type.Array(
      Type.Object({
        shotNumber: Type.Number(),
        sceneNumber: Type.Number(),
        durationSec: Type.Number(),
        camera: Type.String(),
        visual: Type.String(),
        dialogue: Type.String(),
        sound: Type.String(),
      }),
    ),
  }),
  media_prompts: Type.Object({
    prompts: Type.Array(
      Type.Object({
        shotNumber: Type.Number(),
        imagePrompt: Type.String(),
        videoPrompt: Type.String(),
        negativePrompt: Type.String(),
        aspectRatio: Type.String(),
      }),
    ),
  }),
};

function createEmptyUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  };
}

function addUsage(target, delta) {
  if (!delta) return;
  target.input += delta.input ?? 0;
  target.output += delta.output ?? 0;
  target.cacheRead += delta.cacheRead ?? 0;
  target.cacheWrite += delta.cacheWrite ?? 0;
  target.totalTokens += delta.totalTokens ?? 0;
  target.cost.input += delta.cost?.input ?? 0;
  target.cost.output += delta.cost?.output ?? 0;
  target.cost.cacheRead += delta.cost?.cacheRead ?? 0;
  target.cost.cacheWrite += delta.cost?.cacheWrite ?? 0;
  target.cost.total += delta.cost?.total ?? 0;
}

function extractTextFromMessage(message) {
  let text = "";
  if (message && Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part?.type === "text" && typeof part.text === "string") {
        text += part.text;
      }
    }
  }
  return text;
}

function tryParseJson(rawText) {
  if (typeof rawText !== "string") return null;
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const candidates = [trimmed];
  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fencedMatch?.[1]) {
    candidates.unshift(fencedMatch[1].trim());
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

function parseReviewOutput(rawText) {
  const parsed = tryParseJson(rawText);
  if (parsed) {
    const numScore = Number(parsed.score);
    const score = Number.isFinite(numScore)
      ? Math.max(0, Math.min(100, Math.round(numScore)))
      : 0;
    return {
      score,
      summary: typeof parsed.summary === "string" ? parsed.summary : "",
      issues: Array.isArray(parsed.issues)
        ? parsed.issues.map((item) => String(item))
        : [],
      suggestions: Array.isArray(parsed.suggestions)
        ? parsed.suggestions.map((item) => String(item))
        : [],
    };
  }

  const scoreMatch = String(rawText || "").match(
    /(?:score|评分|分数)\s*[:：=]\s*(\d{1,3})/i,
  );
  const fallbackScore = scoreMatch
    ? Math.max(0, Math.min(100, Number(scoreMatch[1])))
    : 0;
  return {
    score: fallbackScore,
    summary: String(rawText || "").trim().slice(0, 500),
    issues: [],
    suggestions: [],
  };
}

function parseStageOutput(stage, rawText) {
  if (stage === "review") {
    return parseReviewOutput(rawText);
  }
  const parsed = tryParseJson(rawText);
  return parsed ?? String(rawText || "").trim();
}

/**
 * A rework can come back with only the scenes it changed, or with none. Put those into the previous version
 * instead of losing the others. A shorter script that is numbered 1..n is an intended cut.
 */
export function restoreMissingScenes(script, previous) {
  if (!Array.isArray(script?.scenes) || !Array.isArray(previous?.scenes)) {
    return script;
  }
  // Missing numbers parse to NaN, which indexOf never matches
  const numberOf = (scene) => parseInt(scene?.sceneNumber, 10);
  const numbers = script.scenes.map(numberOf);
  const previousNumbers = previous.scenes.map(numberOf);
  const isPart =
    numbers.length < previousNumbers.length &&
    new Set(numbers).size === numbers.length &&
    numbers.every((n) => previousNumbers.indexOf(n) >= 0) &&
    (numbers.length === 0 || numbers.some((n, idx) => n !== idx + 1));
  if (!isPart) return script;
  return {
    ...script,
    scenes: previous.scenes.map(
      (scene, idx) =>
        script.scenes[numbers.indexOf(previousNumbers[idx])] ?? scene,
    ),
  };
}

function buildStagePrompt(stage, context) {
  return buildAgentStageUserPrompt(stage, {
    ...context,
    schema: StageSchemas[stage],
  });
}

function formatReworkFeedback(review) {
  const lines = [];
  if (review.summary) {
    lines.push(`总体评价：${review.summary}`);
  }
  if (review.issues?.length) {
    lines.push(`存在问题：\n${review.issues.map((item, i) => `${i + 1}. ${item}`).join("\n")}`);
  }
  if (review.suggestions?.length) {
    lines.push(`修改建议：\n${review.suggestions.map((item, i) => `${i + 1}. ${item}`).join("\n")}`);
  }
  return lines.join("\n") || "请强化戏剧冲突、节奏张力与画面细节。";
}

function resolveEffectiveThinkingLevel(model, requestedLevel, fallbackLevel) {
  const level =
    typeof requestedLevel === "string" && isValidThinkingLevel(requestedLevel)
      ? requestedLevel
      : fallbackLevel;
  if (!level || level === "off") return "off";
  return clampThinkingLevel(model, level);
}

function createAbortError() {
  const err = new Error("Pipeline run aborted");
  err.name = "AbortError";
  return err;
}

export class AgentPipelineManager {
  constructor(authStore) {
    this.authStore = authStore;
    this.activeRuns = new Map();
  }

  approve(runId, approved, feedback = "") {
    const cleanId = typeof runId === "string" ? runId.trim() : "";
    const run = this.activeRuns.get(cleanId);
    if (!run) {
      throw createHttpError(404, `No active agent run found: ${cleanId}`);
    }
    if (!run.pendingApproval) {
      throw createHttpError(409, `Run ${cleanId} is not awaiting approval`);
    }
    const { resolve } = run.pendingApproval;
    run.pendingApproval = null;
    resolve({
      approved: Boolean(approved),
      feedback: typeof feedback === "string" ? feedback.trim() : "",
    });
    return { ok: true };
  }

  abort(runId) {
    const cleanId = typeof runId === "string" ? runId.trim() : "";
    const run = this.activeRuns.get(cleanId);
    if (!run) {
      return { ok: true, aborted: false };
    }
    run.abortController.abort();
    if (run.currentAgent) {
      run.currentAgent.abort();
    }
    if (run.pendingApproval) {
      const { reject } = run.pendingApproval;
      run.pendingApproval = null;
      reject(createAbortError());
    }
    return { ok: true, aborted: true };
  }

  abortAll() {
    for (const runId of this.activeRuns.keys()) {
      this.abort(runId);
    }
  }

  async _waitForApproval(run, stage, attempt, output, review, emit) {
    if (run.abortController.signal.aborted) {
      throw createAbortError();
    }
    const event = {
      type: "stage_awaiting_approval",
      runId: run.runId,
      stage,
      attempt,
      output,
    };
    if (review !== undefined) {
      event.review = review;
    }
    emit(event);

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (run.pendingApproval?.reject === reject) {
          run.pendingApproval = null;
        }
        reject(createAbortError());
      };

      run.abortController.signal.addEventListener("abort", onAbort, { once: true });
      run.pendingApproval = {
        resolve: (decision) => {
          run.abortController.signal.removeEventListener("abort", onAbort);
          resolve(decision);
        },
        reject: (err) => {
          run.abortController.signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      };
    });
  }

  async _runSingleStage(run, config, stage, attempt, promptText, emit) {
    if (run.abortController.signal.aborted) {
      throw createAbortError();
    }

    emit({
      type: "stage_start",
      runId: run.runId,
      stage,
      attempt,
    });

    const stageUsage = createEmptyUsage();
    let textAcc = "";
    let lastError = "";
    let lastStopReason = "";

    const agent = new Agent({
      initialState: {
        systemPrompt: getAgentStageSystemPrompt(stage),
        model: config.model,
        thinkingLevel: config.thinkingLevel,
        tools: [],
      },
      getApiKey: async () => config.apiKey,
      streamFn: (model, context, options) => {
        const merged = {
          ...options,
          apiKey: config.apiKey,
          signal: options?.signal ?? run.abortController.signal,
        };
        const preferredTransport = resolvePreferredTransport(
          model,
          config.transport,
        );
        if (preferredTransport) {
          merged.transport = preferredTransport;
        }
        if (
          supportsTemperature(model) &&
          typeof config.temperature === "number" &&
          Number.isFinite(config.temperature)
        ) {
          merged.temperature = config.temperature;
        }
        if (
          typeof config.maxTokens === "number" &&
          Number.isFinite(config.maxTokens) &&
          config.maxTokens > 0
        ) {
          merged.maxTokens = Math.floor(config.maxTokens);
        }
        return streamSimple(model, context, merged);
      },
    });

    run.currentAgent = agent;
    const onAbort = () => agent.abort();
    run.abortController.signal.addEventListener("abort", onAbort, { once: true });

    const unsubscribe = agent.subscribe((event) => {
      if (event.type === "message_update") {
        const ame = event.assistantMessageEvent;
        if (ame?.type === "thinking_delta" && typeof ame.delta === "string") {
          emit({
            type: "thinking_delta",
            runId: run.runId,
            stage,
            delta: ame.delta,
          });
        } else if (ame?.type === "text_delta" && typeof ame.delta === "string") {
          textAcc += ame.delta;
          emit({
            type: "text_delta",
            runId: run.runId,
            stage,
            delta: ame.delta,
          });
        }
      } else if (event.type === "message_end" && event.message?.role === "assistant") {
        addUsage(stageUsage, event.message.usage);
        addUsage(run.totalUsage, event.message.usage);
        const extracted = extractTextFromMessage(event.message);
        if (extracted && !textAcc) {
          textAcc = extracted;
        } else if (extracted && extracted.length > textAcc.length) {
          textAcc = extracted;
        }
        lastStopReason = event.message.stopReason || "";
        if (event.message.errorMessage) {
          lastError = event.message.errorMessage;
        }
      }
    });

    try {
      await agent.prompt(promptText);
      await agent.waitForIdle();
    } finally {
      unsubscribe();
      run.abortController.signal.removeEventListener("abort", onAbort);
      if (run.currentAgent === agent) {
        run.currentAgent = null;
      }
    }

    if (run.abortController.signal.aborted || lastStopReason === "aborted") {
      throw createAbortError();
    }

    if (lastStopReason === "error" || agent.state.errorMessage) {
      const rawErr =
        lastError || agent.state.errorMessage || `Stage "${stage}" failed`;
      throw new Error(sanitizeSecret(rawErr, config.secretsToRedact));
    }

    const output = parseStageOutput(stage, textAcc);
    return { output, usage: stageUsage };
  }

  async runPipeline(body, emit, externalSignal, extraSecrets = []) {
    const runId =
      typeof body.runId === "string" && body.runId.trim()
        ? body.runId.trim()
        : randomUUID();
    const state = this.authStore.getState();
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

    const cred = this.authStore.getCredential(provider);
    const model = resolveModel(provider, modelId, cred, {
      baseUrl: body.baseUrl,
      customModel: body.customModel,
    });
    const apiKey = await resolveApiKey(provider, this.authStore);
    const thinkingLevel = resolveEffectiveThinkingLevel(
      model,
      body.thinkingLevel,
      state.thinkingLevel,
    );
    const temperature =
      typeof body.temperature === "number" && Number.isFinite(body.temperature)
        ? body.temperature
        : state.temperature;
    const maxTokens =
      typeof body.maxTokens === "number" &&
      Number.isFinite(body.maxTokens) &&
      body.maxTokens > 0
        ? Math.floor(body.maxTokens)
        : undefined;

    const requestedStages =
      Array.isArray(body.stages) && body.stages.length > 0
        ? body.stages.filter((s) => PIPELINE_STAGES.includes(s))
        : [...PIPELINE_STAGES];
    if (requestedStages.length === 0) {
      throw createHttpError(400, "stages must contain at least one valid stage");
    }

    const reviewThreshold =
      typeof body.reviewThreshold === "number" &&
      Number.isFinite(body.reviewThreshold)
        ? Math.max(0, Math.min(100, body.reviewThreshold))
        : 85;
    const maxReworkRounds =
      typeof body.maxReworkRounds === "number" &&
      Number.isFinite(body.maxReworkRounds)
        ? Math.max(0, Math.min(5, Math.floor(body.maxReworkRounds)))
        : 2;
    const pauseForApproval = Boolean(body.pauseForApproval);
    const brief = resolveAgentBrief(body);
    const existingScript =
      typeof body.script === "string" ? body.script.trim() : "";

    const existing = this.activeRuns.get(runId);
    if (existing) {
      this.abort(runId);
    }

    const abortController = new AbortController();
    const run = {
      runId,
      abortController,
      currentAgent: null,
      pendingApproval: null,
      totalUsage: createEmptyUsage(),
      artifacts: {
        script: null,
        review: null,
        assets: null,
        storyboard: null,
        mediaPrompts: null,
      },
      currentStage: null,
    };

    const onExternalAbort = () => this.abort(runId);
    if (externalSignal) {
      if (externalSignal.aborted) {
        this.abort(runId);
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    this.activeRuns.set(runId, run);
    const config = {
      model,
      apiKey,
      thinkingLevel,
      temperature,
      maxTokens,
      transport: body.transport,
      secretsToRedact: [...extraSecrets, apiKey].filter(Boolean),
    };

    emit({
      type: "run_start",
      runId,
      stages: requestedStages,
    });

    const executeStageWithApproval = async (
      stage,
      baseAttempt,
      reworkFeedback = "",
    ) => {
      let attempt = baseAttempt;
      let humanFeedback = "";

      while (true) {
        run.currentStage = stage;
        const promptText = buildStagePrompt(stage, {
          brief,
          existingScript,
          artifacts: run.artifacts,
          reworkFeedback,
          humanFeedback,
          attempt,
        });

        const { output: rawOutput, usage } = await this._runSingleStage(
          run,
          config,
          stage,
          attempt,
          promptText,
          emit,
        );

        const key = STAGE_TO_ARTIFACT_KEY[stage];
        const output =
          stage === "script"
            ? restoreMissingScenes(rawOutput, run.artifacts.script)
            : rawOutput;
        run.artifacts[key] = output;

        emit({
          type: "stage_done",
          runId,
          stage,
          output,
          usage,
        });

        if (!pauseForApproval) {
          return output;
        }

        // Let the review auto-rework loop trigger automatically before pausing
        if (
          stage === "review" &&
          requestedStages.includes("script") &&
          output.score < reviewThreshold &&
          baseAttempt <= maxReworkRounds
        ) {
          return output;
        }

        const decision = await this._waitForApproval(
          run,
          stage,
          attempt,
          output,
          stage === "review" ? output : undefined,
          emit,
        );
        if (decision.approved) {
          return output;
        }
        attempt += 1;
        humanFeedback = decision.feedback || "请根据需要优化并重新生成当前阶段内容。";
      }
    };

    try {
      let scriptAttempt = 1;
      let i = 0;

      while (i < requestedStages.length) {
        const stage = requestedStages[i];

        if (stage === "script") {
          await executeStageWithApproval("script", scriptAttempt);
          i += 1;
          continue;
        }

        if (stage === "review") {
          const review = await executeStageWithApproval("review", scriptAttempt);
          if (
            requestedStages.includes("script") &&
            review.score < reviewThreshold &&
            scriptAttempt <= maxReworkRounds
          ) {
            const feedback = formatReworkFeedback(review);
            scriptAttempt += 1;
            emit({
              type: "stage_rework",
              runId,
              stage: "script",
              attempt: scriptAttempt,
              score: review.score,
              threshold: reviewThreshold,
              feedback,
            });
            await executeStageWithApproval("script", scriptAttempt, feedback);
            // Re-run review stage after reworking script
            continue;
          }
          i += 1;
          continue;
        }

        await executeStageWithApproval(stage, 1);
        i += 1;
      }

      emit({
        type: "run_done",
        runId,
        provider: model.provider,
        model: model.id,
        artifacts: { ...run.artifacts },
        totalUsage: run.totalUsage,
      });
    } catch (err) {
      if (abortController.signal.aborted || err?.name === "AbortError") {
        emit({
          type: "run_aborted",
          runId,
          stage: run.currentStage,
          partialArtifacts: { ...run.artifacts },
        });
      } else {
        emit({
          type: "run_error",
          runId,
          stage: run.currentStage,
          error: sanitizeSecret(
            err instanceof Error ? err.message : String(err),
            config.secretsToRedact,
          ),
        });
      }
    } finally {
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
      if (this.activeRuns.get(runId) === run) {
        this.activeRuns.delete(runId);
      }
    }
  }
}
