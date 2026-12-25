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
const TEST_TOKEN = "e2e-screenplay-bearer-token-9f8e7d6c";
const CUSTOM_API_KEY = "sk-e2e-local-mock-secret-2026";
const MODEL_ID = "cineforge-mock-reasoner-v1";

const TITLE = "《末班地铁的失物招领》";

const STEP1_THINKING =
  "先确立情感核心：陈叔在末班站台守着失物招领窗口十年，林岚在雨夜寻回的不是一把伞，而是母亲当年留下的未寄出的车票与告别。";
const STEP1_CONTENT = [
  `项目片名：${TITLE}`,
  "【核心概念】一个即将关闭的地铁失物招领处，在末班车停运前的二十分钟里，让两个彼此错过的人重新接通时间。",
  "【主题表达】遗失之物往往藏着未说完的话；真正需要被认领的，是被日常磨平的思念。",
  "【人物小传】",
  "- 陈叔：五十八岁，末班站台失物招领管理员，沉默细心，随身带着磨损的蓝皮登记簿。",
  "- 林岚：二十七岁，建筑插画师，性格克制急促，在雨夜赶往最后一班地铁寻找旧帆布包。",
].join("\n");

const STEP5_THINKING =
  "承接故事核，开篇用地铁刹车声与荧光灯微闪建立孤寂空间感，先落陈叔的蓝皮登记簿，再让林岚闯入末班车厢与失物招领处形成两场戏的对照。";
const STEP5_PART_1 = [
  `# ${TITLE}`,
  "",
  "【场景一：地铁末班车厢】",
  "时间：深夜 23:42 / 雨夜 / 内景",
  "金属拉手随进站轻晃，冷白灯管微微频闪。林岚抱着湿透的速写本急步穿行，低头翻找座椅下方。",
  "林岚（压低声音，焦急）：师傅，刚才三号车厢靠门那个旧帆布包……您看见了吗？",
  "陈叔（收起拖把，抬头看了她一眼）：末班车到终点才清厢。你要真丢了东西，跟紧我，去站台窗口。",
  "",
].join("\n");

const STEP5_PART_2 = [
  "【场景二：站台失物招领处】",
  "时间：深夜 23:51 / 雨夜 / 内景",
  "卷帘门半拉，窗台摆着一盏暖黄台灯与一本翻毛边的蓝皮登记簿。陈叔从铁架最上层取下褪色帆布包，推到窗口前。",
  "陈叔：里面除了水彩盒，还有一张十年前的纸质单程票。夹层里的字，是你妈妈写的吧？",
  "林岚（呼吸一滞，指尖轻触票面）：……您怎么一直留着它？",
  "陈叔（合上登记簿，淡淡一笑）：失物招领的规矩，没人来认，就不能算丢。你赶上了最后一班。",
  "林岚握紧车票，站外最后一阵雨声渐歇，广播响起清脆的关站提示音。",
].join("\n");

const FULL_STEP5_SCRIPT = STEP5_PART_1 + STEP5_PART_2;

const ABORT_PART_1 = "【场景一：地铁末班车厢】\n林岚冲进即将关门的末班车厢，雨伞滴落的水珠在不锈钢地板上拉出反光。";
const ABORT_SLOW_CHUNKS = [
  "陈叔在车厢尽头默默整理着一只泛黄的帆布包，",
  "他抬眼看见林岚焦急的神情，",
  "没有立刻开口，只是轻轻把包放到脚边。",
  "窗外隧道灯一盏盏掠过，空气安静得能听见心跳。",
];
const CONTINUE_THINKING = "承接中断前的画面与人物位置，自然衔接站台失物招领处的收束。";
const CONTINUE_CONTENT =
  "\n\n【场景二：站台失物招领处】\n林岚接过帆布包，指腹拂过夹层里那张旧车票。\n林岚：谢谢您，陈叔。\n陈叔：雨快停了，快回家吧。";

const AGENT_SCRIPT_V1 = {
  title: "末班地铁的失物招领",
  logline: "末班车停运前的雨夜，插画师林岚在站台失物招领处找回亡母留下的十年前车票。",
  synopsis: "林岚在末班地铁寻包，管理员陈叔将她带到即将关闭的失物招领处，递回夹着旧车票的帆布包，两人完成一次跨越十年的无声告别。",
  scenes: [
    {
      sceneNumber: 1,
      heading: "内景 地铁末班车厢 夜",
      location: "地铁末班车厢",
      timeOfDay: "夜",
      action: "空旷车厢随刹车轻晃，林岚在座椅下焦急翻找，陈叔提着拖把走近。",
      dialogue: "林岚：师傅，您看见一个褪色的旧帆布包了吗？陈叔：跟我去站台失物招领处。",
    },
    {
      sceneNumber: 2,
      heading: "内景 站台失物招领处 夜",
      location: "站台失物招领处",
      timeOfDay: "夜",
      action: "暖黄台灯下，陈叔从铁架取下帆布包，林岚发现夹层中的旧车票与字迹。",
      dialogue: "陈叔：没人来认，就不能算丢。林岚：谢谢您，陈叔。",
    },
  ],
};

const AGENT_SCRIPT_V2 = {
  ...AGENT_SCRIPT_V1,
  title: "末班地铁的失物招领（修订稿）",
  synopsis:
    "在停运倒计时十分钟的广播催促下，林岚穿过雨夜末班车厢来到即将拉下卷帘门的失物招领处。陈叔不仅归还帆布包，还揭示自己十年间为何将旧车票单独夹在登记簿里，戏剧冲突与情感余韵全面升级。",
  scenes: [
    {
      sceneNumber: 1,
      heading: "内景 地铁末班车厢 夜",
      location: "地铁末班车厢",
      timeOfDay: "夜",
      action: "关站倒计时广播响起，冷白灯管频闪。林岚抱着湿透的速写本冲入车厢翻找，陈叔收起拖把目光停在她手腕的旧红绳上。",
      dialogue: "林岚：还有八分钟末班车就要回库了！您看见旧帆布包了吗？陈叔：包上有颗松掉的铜扣？跟我走。",
    },
    {
      sceneNumber: 2,
      heading: "内景 站台失物招领处 夜",
      location: "站台失物招领处",
      timeOfDay: "夜",
      action: "卷帘门缓缓下压至半腰。陈叔在蓝皮登记簿夹页里抽出保存完好的十年前单程票，暖黄台灯映出两人眼眶的微光。",
      dialogue: "陈叔：当年她说等女儿长大了会回来认领。没人来认，就不能算丢。林岚（哽咽）：我赶上了最后一班。",
    },
  ],
};

const AGENT_REVIEW_V1 = {
  score: 72,
  summary: "情感底色温暖真挚，但末班车停运的紧迫感不足，陈叔守护车票十年的动机需要更具体的前置细节。",
  issues: [
    "场景一缺少时间倒计时压力，开场冲突偏平。",
    "帆布包与十年前旧车票之间的辨识线索铺垫不够。",
  ],
  suggestions: [
    "加入关站广播倒计时与半拉卷帘门的视觉紧迫感。",
    "补充铜扣、红绳与蓝皮登记簿夹页等细节呼应。",
  ],
};

const AGENT_REVIEW_V2 = {
  score: 91,
  summary: "修订后开场倒计时紧迫感鲜明，红绳与铜扣前后呼应自然，结尾情感克制而有余韵，达到拍摄定稿标准。",
  issues: [],
  suggestions: ["拍摄时可适当拉长卷帘门停顿与广播收尾的环境音留白。"],
};

const AGENT_ASSETS = {
  characters: [
    {
      name: "陈叔",
      role: "站台失物招领管理员",
      appearance: "五十八岁，深蓝旧制服袖口微磨，佩戴老花镜，随身携带蓝皮登记簿",
      personality: "沉默克制、细心守信、温和内敛",
    },
    {
      name: "林岚",
      role: "建筑插画师",
      appearance: "二十七岁，卡其色雨衣肩头微湿，手腕系着褪色红绳，抱速写本",
      personality: "敏感急切、外冷内热、重情念旧",
    },
  ],
  scenes: [
    {
      name: "地铁末班车厢",
      atmosphere: "冷白荧光与雨夜幽蓝对比，金属反光与轻微晃动",
      visualDetails: "空排座椅、微湿不锈钢地板、频闪顶灯、倒映人脸的暗窗",
    },
    {
      name: "站台失物招领处",
      atmosphere: "孤立的暖黄台灯光晕包裹着半拉卷帘门",
      visualDetails: "编号木质货架、蓝皮登记簿、老式挂钟、玻璃窗口水汽",
    },
  ],
  props: [
    {
      name: "褪色帆布包",
      significance: "连接母女记忆与十年等待的核心载体",
      description: "米白泛黄帆布，右下角一枚松动氧化的旧铜扣",
    },
    {
      name: "十年前的纸质单程票",
      significance: "全片情感爆点与未说完的告别",
      description: "边缘微卷的老式地铁纸票，背面写有淡蓝色钢笔留言",
    },
  ],
};

const AGENT_STORYBOARD = {
  shots: [
    {
      shotNumber: 1,
      sceneNumber: 1,
      durationSec: 5,
      camera: "广角低机位缓推",
      visual: "末班车厢冷白灯管频闪，林岚抱着湿透的速写本匆忙掠过空座椅",
      dialogue: "广播：末班列车即将清客，请乘客注意安全。",
      sound: "轨道摩擦声与雨点敲打隧道入口",
    },
    {
      shotNumber: 2,
      sceneNumber: 1,
      durationSec: 4,
      camera: "近景反打",
      visual: "陈叔扶住拖把停步，目光落在林岚手腕褪色红绳上",
      dialogue: "陈叔：包上有颗松掉的铜扣？跟我走。",
      sound: "拖把落地轻响与远处回荡的关站提示音",
    },
    {
      shotNumber: 3,
      sceneNumber: 2,
      durationSec: 6,
      camera: "特写缓慢下移",
      visual: "暖黄台灯下，陈叔从蓝皮登记簿夹页抽出十年前的纸质单程票推向窗口",
      dialogue: "陈叔：没人来认，就不能算丢。",
      sound: "纸页翻动声、挂钟滴答与渐歇雨声",
    },
    {
      shotNumber: 4,
      sceneNumber: 2,
      durationSec: 5,
      camera: "双人中景静止",
      visual: "半拉卷帘门外站台渐暗，林岚双手握紧车票望向灯下的陈叔",
      dialogue: "林岚：我赶上了最后一班。",
      sound: "清脆的终班提示音淡出至温柔环境白噪音",
    },
  ],
};

const AGENT_MEDIA_PROMPTS = {
  prompts: [
    {
      shotNumber: 1,
      imagePrompt:
        "empty late-night subway car, flickering cool white fluorescent lights, young Chinese woman clutching wet sketchbook, rainy window reflections, cinematic 35mm film grain",
      videoPrompt: "slow wide low-angle push-in down empty subway aisle as lights softly flicker",
      negativePrompt: "crowded, oversaturated, cartoon, blurry, watermark",
      aspectRatio: "16:9",
    },
    {
      shotNumber: 2,
      imagePrompt:
        "58-year-old Chinese subway station attendant in worn navy uniform looking at a faded red cord on a woman's wrist, moody teal and slate lighting, shallow depth of field",
      videoPrompt: "subtle handheld close-up reverse shot, calm breathing motion",
      negativePrompt: "harsh flash, deformed hands, watermark, lowres",
      aspectRatio: "16:9",
    },
    {
      shotNumber: 3,
      imagePrompt:
        "warm desk lamp glowing inside a small subway lost-and-found booth at midnight, weathered hands sliding a vintage paper subway ticket out of a blue ledger book, cinematic close-up",
      videoPrompt: "smooth slow tilt down to the vintage ticket under warm tungsten light",
      negativePrompt: "modern QR code, neon clutter, blurry text, watermark",
      aspectRatio: "16:9",
    },
    {
      shotNumber: 4,
      imagePrompt:
        "half-closed rolling shutter of subway lost-and-found window, warm interior vs cool rainy platform, young woman holding an old ticket smiling softly at the elderly attendant, film still",
      videoPrompt: "locked-off meditative two-shot with faint rain mist drifting outside",
      negativePrompt: "extra people, harsh shadows, watermark, distorted faces",
      aspectRatio: "16:9",
    },
  ],
};

let dataDir;
let child;
let engineBaseUrl;
let mockServer;
let mockPort;

const mockStats = {
  authTestCalls: 0,
  step1Calls: 0,
  step5Calls: 0,
  abortStreamCalls: 0,
  continueStreamCalls: 0,
  agentScriptCalls: 0,
  agentReviewCalls: 0,
  agentAssetsCalls: 0,
  agentStoryboardCalls: 0,
  agentMediaPromptCalls: 0,
  receivedStep5Messages: null,
  receivedContinueMessages: null,
  receivedReworkFeedback: "",
};

function authHeaders(extra = {}) {
  return {
    Authorization: `Bearer ${TEST_TOKEN}`,
    ...extra,
  };
}

async function apiFetch(pathname, options = {}) {
  return fetch(`${engineBaseUrl}${pathname}`, options);
}

function parseSseFrames(raw) {
  return raw
    .split("\n\n")
    .map((frame) => frame.trim())
    .filter((frame) => frame.startsWith("data: "))
    .map((frame) => JSON.parse(frame.slice("data: ".length)));
}

function serializeMsgText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part?.text === "string" ? part.text : JSON.stringify(part)))
      .join("\n");
  }
  return JSON.stringify(content ?? "");
}

function writeOpenAiChunk(res, payload) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function sendSseCompletion(res, { id, thinking = "", textChunks = [], usage }) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  if (thinking) {
    const mid = Math.max(1, Math.floor(thinking.length / 2));
    writeOpenAiChunk(res, {
      id,
      object: "chat.completion.chunk",
      created: 1735000000,
      model: MODEL_ID,
      choices: [
        {
          index: 0,
          delta: { role: "assistant", reasoning_content: thinking.slice(0, mid) },
          finish_reason: null,
        },
      ],
    });
    writeOpenAiChunk(res, {
      id,
      object: "chat.completion.chunk",
      created: 1735000000,
      model: MODEL_ID,
      choices: [
        {
          index: 0,
          delta: { reasoning_content: thinking.slice(mid) },
          finish_reason: null,
        },
      ],
    });
  }

  let sentRole = Boolean(thinking);
  for (const chunk of textChunks) {
    const delta = sentRole ? { content: chunk } : { role: "assistant", content: chunk };
    sentRole = true;
    writeOpenAiChunk(res, {
      id,
      object: "chat.completion.chunk",
      created: 1735000000,
      model: MODEL_ID,
      choices: [{ index: 0, delta, finish_reason: null }],
    });
  }

  writeOpenAiChunk(res, {
    id,
    object: "chat.completion.chunk",
    created: 1735000000,
    model: MODEL_ID,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage,
  });
  res.write("data: [DONE]\n\n");
  res.end();
}

function sendSlowAbortableStream(req, res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.flushHeaders?.();

  writeOpenAiChunk(res, {
    id: "chatcmpl-abort-sim",
    object: "chat.completion.chunk",
    created: 1735000000,
    model: MODEL_ID,
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          reasoning_content: "先构思雨夜进站瞬间，准备展开慢镜氛围描写。",
        },
        finish_reason: null,
      },
    ],
  });

  writeOpenAiChunk(res, {
    id: "chatcmpl-abort-sim",
    object: "chat.completion.chunk",
    created: 1735000000,
    model: MODEL_ID,
    choices: [
      {
        index: 0,
        delta: { content: ABORT_PART_1 },
        finish_reason: null,
      },
    ],
  });

  let idx = 0;
  const timer = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      clearInterval(timer);
      return;
    }
    if (idx < ABORT_SLOW_CHUNKS.length) {
      writeOpenAiChunk(res, {
        id: "chatcmpl-abort-sim",
        object: "chat.completion.chunk",
        created: 1735000000,
        model: MODEL_ID,
        choices: [
          {
            index: 0,
            delta: { content: ABORT_SLOW_CHUNKS[idx] },
            finish_reason: null,
          },
        ],
      });
      idx += 1;
    } else {
      clearInterval(timer);
      writeOpenAiChunk(res, {
        id: "chatcmpl-abort-sim",
        object: "chat.completion.chunk",
        created: 1735000000,
        model: MODEL_ID,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 40, completion_tokens: 80, total_tokens: 120 },
      });
      res.write("data: [DONE]\n\n");
      res.end();
    }
  }, 250);

  req.on("close", () => {
    clearInterval(timer);
  });
}

function startMockOpenAiServer() {
  return new Promise((resolve) => {
    mockServer = http.createServer((req, res) => {
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }

      let rawBody = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        rawBody += chunk;
      });
      req.on("end", () => {
        const parsed = JSON.parse(rawBody || "{}");
        const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
        const sysMsg = serializeMsgText(
          messages.find((m) => m.role === "system")?.content || "",
        );
        const lastUserMsg = serializeMsgText(
          [...messages].reverse().find((m) => m.role === "user")?.content || "",
        );

        // 1. Auth connectivity test
        if (lastUserMsg.includes("Reply with OK.")) {
          mockStats.authTestCalls += 1;
          if (parsed.stream === false) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                id: "chatcmpl-auth-test",
                object: "chat.completion",
                created: 1735000000,
                model: MODEL_ID,
                choices: [
                  {
                    index: 0,
                    message: { role: "assistant", content: "OK." },
                    finish_reason: "stop",
                  },
                ],
                usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
              }),
            );
            return;
          }
          sendSseCompletion(res, {
            id: "chatcmpl-auth-test",
            textChunks: ["OK."],
            usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
          });
          return;
        }

        // 2. Agent pipeline stages (matched by exact pipeline system prompt contract)
        const isAgentPipeline = sysMsg.includes("严格输出符合 JSON Schema");
        if (isAgentPipeline && sysMsg.includes("电影编剧")) {
          mockStats.agentScriptCalls += 1;
          const isRework = mockStats.agentScriptCalls >= 2;
          if (isRework) {
            mockStats.receivedReworkFeedback = lastUserMsg;
          }
          const payload = isRework ? AGENT_SCRIPT_V2 : AGENT_SCRIPT_V1;
          sendSseCompletion(res, {
            id: `chatcmpl-agent-script-${mockStats.agentScriptCalls}`,
            thinking: isRework
              ? "依据审片意见补充关站倒计时、红绳与铜扣线索，强化情感张力。"
              : "搭建双场结构：末班车厢与站台失物招领处。",
            textChunks: [JSON.stringify(payload)],
            usage: isRework
              ? { prompt_tokens: 180, completion_tokens: 220, total_tokens: 400 }
              : { prompt_tokens: 120, completion_tokens: 180, total_tokens: 300 },
          });
          return;
        }

        if (isAgentPipeline && sysMsg.includes("审片专家")) {
          mockStats.agentReviewCalls += 1;
          const isSecond = mockStats.agentReviewCalls >= 2;
          sendSseCompletion(res, {
            id: `chatcmpl-agent-review-${mockStats.agentReviewCalls}`,
            thinking: isSecond
              ? "核验倒计时压力与道具呼应已落地，可以给出高分通过。"
              : "第一稿情感成立但紧迫感弱，打回至 72 分触发自动返工。",
            textChunks: [JSON.stringify(isSecond ? AGENT_REVIEW_V2 : AGENT_REVIEW_V1)],
            usage: isSecond
              ? { prompt_tokens: 150, completion_tokens: 60, total_tokens: 210 }
              : { prompt_tokens: 140, completion_tokens: 70, total_tokens: 210 },
          });
          return;
        }

        if (isAgentPipeline && sysMsg.includes("美术指导")) {
          mockStats.agentAssetsCalls += 1;
          sendSseCompletion(res, {
            id: "chatcmpl-agent-assets",
            thinking: "从定稿剧本提取两位主角、两处核心场景与两件线索道具。",
            textChunks: [JSON.stringify(AGENT_ASSETS)],
            usage: { prompt_tokens: 160, completion_tokens: 190, total_tokens: 350 },
          });
          return;
        }

        if (isAgentPipeline && sysMsg.includes("分镜导演")) {
          mockStats.agentStoryboardCalls += 1;
          sendSseCompletion(res, {
            id: "chatcmpl-agent-storyboard",
            thinking: "按冷暖光影转换拆解为四组可执行镜头。",
            textChunks: [JSON.stringify(AGENT_STORYBOARD)],
            usage: { prompt_tokens: 170, completion_tokens: 200, total_tokens: 370 },
          });
          return;
        }

        if (isAgentPipeline && sysMsg.includes("视觉提示词导演")) {
          mockStats.agentMediaPromptCalls += 1;
          sendSseCompletion(res, {
            id: "chatcmpl-agent-media",
            thinking: "将四个分镜转为含构图、光影、运镜与负面词的生成提示词。",
            textChunks: [JSON.stringify(AGENT_MEDIA_PROMPTS)],
            usage: { prompt_tokens: 190, completion_tokens: 210, total_tokens: 400 },
          });
          return;
        }

        // 3. Direct /api/stream workflows
        if (lastUserMsg.includes("故事核与主题")) {
          mockStats.step1Calls += 1;
          sendSseCompletion(res, {
            id: "chatcmpl-step1",
            thinking: STEP1_THINKING,
            textChunks: [
              STEP1_CONTENT.slice(0, Math.floor(STEP1_CONTENT.length / 2)),
              STEP1_CONTENT.slice(Math.floor(STEP1_CONTENT.length / 2)),
            ],
            usage: { prompt_tokens: 68, completion_tokens: 142, total_tokens: 210 },
          });
          return;
        }

        if (lastUserMsg.includes("剧本初稿正文")) {
          mockStats.step5Calls += 1;
          mockStats.receivedStep5Messages = messages;
          sendSseCompletion(res, {
            id: "chatcmpl-step5",
            thinking: STEP5_THINKING,
            textChunks: [STEP5_PART_1, STEP5_PART_2],
            usage: { prompt_tokens: 195, completion_tokens: 265, total_tokens: 460 },
          });
          return;
        }

        if (lastUserMsg.includes("慢节奏展开开场")) {
          mockStats.abortStreamCalls += 1;
          sendSlowAbortableStream(req, res);
          return;
        }

        if (lastUserMsg.includes("继续完成刚才中断")) {
          mockStats.continueStreamCalls += 1;
          mockStats.receivedContinueMessages = messages;
          sendSseCompletion(res, {
            id: "chatcmpl-continue",
            thinking: CONTINUE_THINKING,
            textChunks: [CONTINUE_CONTENT],
            usage: { prompt_tokens: 112, completion_tokens: 68, total_tokens: 180 },
          });
          return;
        }

        // Fallback
        sendSseCompletion(res, {
          id: "chatcmpl-fallback",
          textChunks: ["收到请求。"],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
      });
    });

    mockServer.listen(0, "127.0.0.1", () => {
      mockPort = mockServer.address().port;
      resolve();
    });
  });
}

async function startPiEngine() {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cineforge-e2e-screenplay-"));
  assert.deepEqual(
    fs.readdirSync(dataDir),
    [],
    "PI_ENGINE_DATA_DIR must start completely empty",
  );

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

  const handshakeLine = await new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for ready handshake. stderr=${stderr}`));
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
      reject(new Error(`pi-engine exited early with code ${code}. stderr=${stderr}`));
    });
  });

  const handshake = JSON.parse(handshakeLine);
  assert.equal(handshake.ready, true);
  assert.equal(typeof handshake.port, "number");
  engineBaseUrl = `http://127.0.0.1:${handshake.port}`;
}

async function stopAll() {
  if (child && child.exitCode === null) {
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
  }
  if (mockServer) {
    await new Promise((resolve) => mockServer.close(resolve));
  }
  if (dataDir) {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

before(async () => {
  await startMockOpenAiServer();
  await startPiEngine();
});

after(async () => {
  await stopAll();
});

test("E2E-1: configures custom provider from scratch on empty data dir and passes auth test", async () => {
  const initialStatusRes = await apiFetch("/api/auth/status", {
    headers: authHeaders(),
  });
  assert.equal(initialStatusRes.status, 200);
  const initialStatus = await initialStatusRes.json();
  const initialCustom = initialStatus.providers.find((p) => p.id === "custom");
  assert.equal(initialCustom.connected, false);

  const saveRes = await apiFetch("/api/auth/apikey", {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      provider: "custom",
      apiKey: CUSTOM_API_KEY,
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      defaultModel: MODEL_ID,
    }),
  });
  assert.equal(saveRes.status, 200);
  assert.deepEqual(await saveRes.json(), { ok: true, provider: "custom" });

  const defaultsRes = await apiFetch("/api/auth/defaults", {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      activeProvider: "custom",
      activeModel: MODEL_ID,
      thinkingLevel: "high",
      temperature: 0.7,
    }),
  });
  assert.equal(defaultsRes.status, 200);
  assert.deepEqual(await defaultsRes.json(), { ok: true });

  const testRes = await apiFetch("/api/auth/test", {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ provider: "custom", modelId: MODEL_ID }),
  });
  assert.equal(testRes.status, 200);
  const testJson = await testRes.json();
  assert.equal(testJson.ok, true);
  assert.equal(testJson.model, MODEL_ID);
  assert.equal(typeof testJson.latencyMs, "number");
  assert.ok(mockStats.authTestCalls >= 1);

  const statusRes = await apiFetch("/api/auth/status", {
    headers: authHeaders(),
  });
  assert.equal(statusRes.status, 200);
  const statusRaw = await statusRes.text();
  assert.equal(
    statusRaw.includes(CUSTOM_API_KEY),
    false,
    "auth status must never leak raw apiKey",
  );
  const status = JSON.parse(statusRaw);
  assert.equal(status.activeProvider, "custom");
  assert.equal(status.activeModel, MODEL_ID);
  assert.equal(status.thinkingLevel, "high");
  assert.equal(status.temperature, 0.7);
  const customProvider = status.providers.find((p) => p.id === "custom");
  assert.equal(customProvider.connected, true);
  assert.equal(customProvider.authType, "api_key");
  assert.equal(customProvider.baseUrl, `http://127.0.0.1:${mockPort}/v1`);
  assert.equal(customProvider.defaultModel, MODEL_ID);

  const authFile = path.join(dataDir, "pi-auth.json");
  assert.equal(fs.existsSync(authFile), true);
  assert.equal(fs.statSync(authFile).mode & 0o777, 0o600);
});

test("E2E-2: Step 1 (故事核与主题) -> Step 5 (剧本初稿正文) streaming with thinking_delta and context continuity", async () => {
  // Step 1: 故事核与主题
  const step1Res = await apiFetch("/api/stream", {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      requestId: "e2e-step1-story-core",
      systemPrompt: "你是电影编剧策划顾问，请用中文输出。",
      messages: [
        {
          role: "user",
          content: `请完成 Step 1【故事核与主题】：为短片${TITLE}提炼核心概念、主题表达与陈叔、林岚人物小传。`,
        },
      ],
    }),
  });
  assert.equal(step1Res.status, 200);
  assert.ok(step1Res.headers.get("content-type")?.includes("text/event-stream"));

  const step1Events = parseSseFrames(await step1Res.text());
  const step1Types = step1Events.map((e) => e.type);
  assert.ok(step1Types.includes("start"), `missing start in ${step1Types}`);
  assert.ok(
    step1Types.includes("thinking_delta"),
    `missing thinking_delta in ${step1Types}`,
  );
  assert.ok(step1Types.includes("text_delta"), `missing text_delta in ${step1Types}`);
  assert.equal(step1Types[step1Types.length - 1], "done");

  const step1Thinking = step1Events
    .filter((e) => e.type === "thinking_delta")
    .map((e) => e.delta)
    .join("");
  assert.ok(step1Thinking.includes("失物招领"));

  const step1Done = step1Events[step1Events.length - 1];
  assert.equal(step1Done.requestId, "e2e-step1-story-core");
  assert.ok(step1Done.text.includes(TITLE));
  assert.ok(step1Done.text.includes("陈叔"));
  assert.ok(step1Done.text.includes("林岚"));
  assert.equal(step1Done.thinking, STEP1_THINKING);
  assert.equal(step1Done.usage.input, 68);
  assert.equal(step1Done.usage.output, 142);
  assert.equal(step1Done.usage.totalTokens, 210);
  assert.ok(step1Done.context);
  assert.ok(Array.isArray(step1Done.context.messages));
  assert.equal(step1Done.context.messages.length, 2);

  // Step 5: 剧本初稿正文 using Step 1's returned context.messages
  const step5Messages = [
    ...step1Done.context.messages,
    {
      role: "user",
      content: `请基于上述故事核完成 Step 5【剧本初稿正文】：写出${TITLE}的两场完整中文剧本。`,
    },
  ];
  const step5Res = await apiFetch("/api/stream", {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      requestId: "e2e-step5-draft",
      systemPrompt: step1Done.context.systemPrompt,
      messages: step5Messages,
    }),
  });
  assert.equal(step5Res.status, 200);

  const step5Events = parseSseFrames(await step5Res.text());
  const step5Types = step5Events.map((e) => e.type);
  assert.ok(step5Types.includes("start"));
  assert.ok(step5Types.includes("thinking_delta"));
  assert.ok(step5Types.includes("text_delta"));
  assert.equal(step5Types[step5Types.length - 1], "done");

  const step5Done = step5Events[step5Events.length - 1];
  assert.equal(step5Done.text, FULL_STEP5_SCRIPT);
  assert.ok(step5Done.text.includes("【场景一：地铁末班车厢】"));
  assert.ok(step5Done.text.includes("【场景二：站台失物招领处】"));
  assert.ok(step5Done.text.includes("陈叔"));
  assert.ok(step5Done.text.includes("林岚"));
  assert.equal(step5Done.usage.totalTokens, 460);
  assert.equal(step5Done.context.messages.length, 4);

  // Confirm mock server actually received Step 1's assistant message in Step 5
  assert.ok(Array.isArray(mockStats.receivedStep5Messages));
  assert.ok(
    mockStats.receivedStep5Messages.some(
      (m) => m.role === "assistant" && serializeMsgText(m.content).includes("核心概念"),
    ),
    "Step 5 request should carry Step 1 assistant output in messages",
  );
});

test("E2E-3: mid-stream POST /api/abort preserves partial output and continues cleanly with context", async () => {
  const abortReqId = "e2e-abort-stream-1";
  const streamRes = await apiFetch("/api/stream", {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      requestId: abortReqId,
      messages: [
        {
          role: "user",
          content: `请慢节奏展开开场描写：${TITLE}`,
        },
      ],
    }),
  });
  assert.equal(streamRes.status, 200);

  const reader = streamRes.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events = [];
  let abortCalled = false;
  let partialDeltaText = "";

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
      if (evt.type === "text_delta") {
        partialDeltaText += evt.delta;
        if (!abortCalled) {
          abortCalled = true;
          const abortRes = await apiFetch("/api/abort", {
            method: "POST",
            headers: authHeaders({ "Content-Type": "application/json" }),
            body: JSON.stringify({ requestId: abortReqId }),
          });
          assert.equal(abortRes.status, 200);
          assert.deepEqual(await abortRes.json(), { ok: true, aborted: true });
        }
      }
    }
  }

  assert.equal(abortCalled, true, "abort should have been triggered mid-stream");
  const abortedEvent = events[events.length - 1];
  assert.equal(abortedEvent.type, "aborted");
  assert.equal(abortedEvent.requestId, abortReqId);
  assert.ok(
    abortedEvent.text.includes("【场景一：地铁末班车厢】"),
    `expected partial text in aborted event, got: ${abortedEvent.text}`,
  );
  assert.equal(abortedEvent.text, partialDeltaText);
  assert.ok(
    abortedEvent.text.length < (ABORT_PART_1 + ABORT_SLOW_CHUNKS.join("")).length,
    "aborted stream must stop before emitting all chunks",
  );
  assert.ok(abortedEvent.context);
  assert.ok(Array.isArray(abortedEvent.context.messages));
  assert.ok(
    abortedEvent.context.messages.some(
      (m) =>
        m.role === "assistant" &&
        m.stopReason === "aborted" &&
        serializeMsgText(m.content).includes("【场景一：地铁末班车厢】"),
    ),
    "aborted event context should preserve partial assistant message",
  );

  // Continue via /api/stream passing the aborted context plus follow-up user turn
  // referencing the partial text (pi-ai intentionally drops raw stopReason="aborted"
  // assistant turns on the wire to satisfy provider invariants).
  const continueMessages = [
    ...abortedEvent.context.messages,
    {
      role: "user",
      content: `请继续完成刚才中断的场景二正文。\n\n已生成部分：\n${abortedEvent.text}`,
    },
  ];
  const continueRes = await apiFetch("/api/stream", {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      requestId: "e2e-continue-stream-1",
      messages: continueMessages,
    }),
  });
  assert.equal(continueRes.status, 200);

  const continueEvents = parseSseFrames(await continueRes.text());
  const continueTypes = continueEvents.map((e) => e.type);
  assert.ok(continueTypes.includes("start"));
  assert.ok(continueTypes.includes("thinking_delta"));
  assert.ok(continueTypes.includes("text_delta"));
  assert.equal(continueTypes[continueTypes.length - 1], "done");

  const continueDone = continueEvents[continueEvents.length - 1];
  assert.equal(continueDone.stopReason, "stop");
  assert.ok(continueDone.text.includes("【场景二：站台失物招领处】"));
  assert.ok(continueDone.text.includes("陈叔"));
  assert.ok(continueDone.text.includes("林岚"));
  assert.equal(continueDone.usage.totalTokens, 180);

  // Confirm the continuation request preserved the initial user message and partial text
  assert.ok(Array.isArray(mockStats.receivedContinueMessages));
  assert.ok(
    mockStats.receivedContinueMessages.some((m) =>
      serializeMsgText(m.content).includes("慢节奏展开开场"),
    ),
    "continuation must preserve initial user message",
  );
  assert.ok(
    mockStats.receivedContinueMessages.some((m) =>
      serializeMsgText(m.content).includes("【场景一：地铁末班车厢】"),
    ),
    "continuation must carry partial text from aborted stream",
  );
  assert.equal(
    mockStats.receivedContinueMessages.some((m) => m.role === "assistant"),
    false,
    "pi-ai should strip incomplete stopReason=aborted assistant turn on the wire",
  );
});

test("E2E-4: full 5-stage /api/agent/run with pauseForApproval and auto-rework (72 -> 91)", async () => {
  const runId = "e2e-agent-screenplay-1";
  const runRes = await apiFetch("/api/agent/run", {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      runId,
      brief: `创作治愈系悬疑短片${TITLE}，主角为陈叔和林岚。`,
      reviewThreshold: 85,
      maxReworkRounds: 2,
      pauseForApproval: true,
    }),
  });
  assert.equal(runRes.status, 200);
  assert.ok(runRes.headers.get("content-type")?.includes("text/event-stream"));

  const reader = runRes.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events = [];
  const approvals = [];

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
        approvals.push({
          stage: evt.stage,
          attempt: evt.attempt,
          score: evt.review?.score,
        });
        const approveRes = await apiFetch(`/api/agent/approve/${runId}`, {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ approved: true }),
        });
        assert.equal(approveRes.status, 200);
        assert.deepEqual(await approveRes.json(), { ok: true });
      }
    }
  }

  // Verify lifecycle events and auto-rework before human approval of review
  assert.equal(events[0].type, "run_start");
  assert.deepEqual(events[0].stages, [
    "script",
    "review",
    "assets",
    "storyboard",
    "media_prompts",
  ]);
  assert.ok(
    events.some((e) => e.type === "thinking_delta"),
    "expected thinking_delta events during agent pipeline",
  );

  const reworkEvt = events.find((e) => e.type === "stage_rework");
  assert.ok(reworkEvt, "expected automatic stage_rework event");
  assert.equal(reworkEvt.stage, "script");
  assert.equal(reworkEvt.attempt, 2);
  assert.equal(reworkEvt.score, 72);
  assert.equal(reworkEvt.threshold, 85);
  assert.ok(mockStats.receivedReworkFeedback.includes("时间倒计时压力"));

  // Review score 72 auto-reworked without blocking on approval; 6 total approval gates
  assert.deepEqual(approvals, [
    { stage: "script", attempt: 1, score: undefined },
    { stage: "script", attempt: 2, score: undefined },
    { stage: "review", attempt: 2, score: 91 },
    { stage: "assets", attempt: 1, score: undefined },
    { stage: "storyboard", attempt: 1, score: undefined },
    { stage: "media_prompts", attempt: 1, score: undefined },
  ]);

  const doneEvt = events[events.length - 1];
  assert.equal(doneEvt.type, "run_done");
  assert.equal(doneEvt.runId, runId);

  // Validate complete artifacts
  assert.equal(mockStats.agentScriptCalls, 2);
  assert.equal(mockStats.agentReviewCalls, 2);
  assert.equal(mockStats.agentAssetsCalls, 1);
  assert.equal(mockStats.agentStoryboardCalls, 1);
  assert.equal(mockStats.agentMediaPromptCalls, 1);

  const { artifacts, totalUsage } = doneEvt;
  assert.equal(artifacts.script.title, AGENT_SCRIPT_V2.title);
  assert.equal(artifacts.script.scenes.length, 2);
  assert.equal(artifacts.review.score, 91);
  assert.equal(artifacts.assets.characters.length, 2);
  assert.equal(artifacts.assets.scenes.length, 2);
  assert.equal(artifacts.assets.props.length, 2);
  assert.equal(artifacts.storyboard.shots.length, 4);
  assert.equal(artifacts.mediaPrompts.prompts.length, 4);

  // Cumulative usage:
  // script v1 (120+180=300) + review v1 (140+70=210) + script v2 (180+220=400)
  // + review v2 (150+60=210) + assets (160+190=350) + storyboard (170+200=370)
  // + media_prompts (190+210=400) => input 1110, output 1130, total 2240
  assert.equal(totalUsage.input, 1110);
  assert.equal(totalUsage.output, 1130);
  assert.equal(totalUsage.totalTokens, 2240);
});
