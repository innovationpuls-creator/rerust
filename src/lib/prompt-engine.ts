import type {
  AssetBibleState,
  AssetItem,
  ParsedScene,
  ScreenplayProject,
  ShotCardData,
} from '../types/cineforge';

export const PROMPT_ENGINE_VERSION = '4.0';

export interface PromptPair {
  systemPrompt: string;
  userPrompt: string;
}

export interface ScreenplayDraftPromptInput {
  title: string;
  duration: string;
  genres: string[];
  concept: string;
}

export interface DirectorRefinePromptInput {
  projectTitle: string;
  scenes: ParsedScene[];
  activeSceneIndex: number;
  instruction: string;
  assetBible?: AssetBibleState | null;
}

export interface AssetExtractionPromptInput {
  scriptText: string;
}

export interface SeedanceStoryboardPromptInput {
  scriptText: string;
  targetScene?: ParsedScene | null;
  assetBible?: AssetBibleState | null;
  existingShotCount?: number;
}

export interface SingleShotRewritePromptInput {
  shot: ShotCardData;
  scene?: ParsedScene | null;
  assetBible?: AssetBibleState | null;
}

export interface StepWorkshopPromptInput {
  stepNumber: number;
  stepLabel: string;
  promptHint: string;
  project: ScreenplayProject;
  prevContext: string;
  mode: 'fresh' | 'continue' | 'instruct';
  currentDraft: string;
  instruction: string;
}

interface DurationSpec {
  label: string;
  wordRange: string;
  sceneRange: string;
  pacingHint: string;
}

const ANTI_AI_SLOP_BLOCK = [
  '【去 AI 味红线（见即删除/改写）】',
  '- 禁用高频陈词滥调：「淡淡的微笑」「眼里闪过一丝复杂」「空气仿佛凝固」「心头一震」「嘴角勾起一抹弧度」「内心独白倾倒」。',
  '- 禁用零信息填充与报告腔：「值得注意的是」「总而言之」「综上所述」「赋能」「闭环」「降本增效」「保姆级」「然而/此外」连续开段。',
  '- 禁止直接命名抽象情绪（如“他很愤怒/她感到难过”），一律用动作、呼吸、视线、物件交互等可见物理反应呈现（Show, Don’t Tell）。',
  '- 禁止空泛形容词堆砌（如“帅气/温和/精美/华丽”），改用具体名词、精确动词与至少 2 种可拍感官细节。',
].join('\n');

const SCENE_GLOBAL_SUFFIX =
  '空镜，无人物，没有任何人影或人形轮廓；全场景色彩统一协调，禁止高饱和紫色、荧光色或刺眼跳色（赛博朋克等强霓虹设定除外）；真人写实电影画质，物理准确光照与阴影，真实材质纹理清晰可触。';

function parseDurationMinutes(raw: string): number {
  const text = (raw || '').trim();
  if (!text) return 8;
  const secMatch = text.match(/(\d+(?:\.\d+)?)\s*秒/);
  if (secMatch) {
    return Math.max(0.5, Number(secMatch[1]) / 60);
  }
  const minMatch = text.match(/(\d+(?:\.\d+)?)\s*分/);
  if (minMatch) {
    return Math.max(0.5, Number(minMatch[1]));
  }
  const numMatch = text.match(/(\d+(?:\.\d+)?)/);
  if (numMatch) {
    const val = Number(numMatch[1]);
    return val > 25 ? val / 60 : Math.max(0.5, val);
  }
  return 8;
}

function resolveDurationSpec(duration: string): DurationSpec {
  const mins = parseDurationMinutes(duration);
  if (mins <= 1.5) {
    return {
      label: duration || '1分钟',
      wordRange: '500–800字',
      sceneRange: '2–3场',
      pacingHint: '开场即入冲突，至少跨越 2 个不同空间/子空间，结尾留强钩子或余韵。',
    };
  }
  if (mins <= 3.5) {
    return {
      label: duration || '3分钟',
      wordRange: '1400–2000字',
      sceneRange: '3–5场',
      pacingHint: '节奏紧凑，每场推进一个价值转变，至少切换 2–3 个真实空间。',
    };
  }
  if (mins <= 6) {
    return {
      label: duration || '5分钟',
      wordRange: '2400–3200字',
      sceneRange: '5–7场',
      pacingHint: '起承转合完整，允许中段一次反转与一次短暂静默蓄力，空间递进明显。',
    };
  }
  if (mins <= 10.5) {
    return {
      label: duration || '8分钟',
      wordRange: '3600–4800字',
      sceneRange: '7–10场',
      pacingHint: '三幕弧光扎实，确保 3 个以上物理空间递进与一次不可逆的关键抉择。',
    };
  }
  return {
    label: duration || '15分钟',
    wordRange: '6000字以上',
    sceneRange: '10–14场',
    pacingHint: '电影级短片容量，双线或升级冲突层次分明，空间调度与光影时段随情绪演变。',
  };
}

function trimTail(text: string, maxChars: number): string {
  const clean = (text || '').trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  return `……${clean.slice(-maxChars)}`;
}

function trimHead(text: string, maxChars: number): string {
  const clean = (text || '').trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}……`;
}

function compactAnchorText(item: AssetItem, maxLen = 96): string {
  const parts: string[] = [];
  if (item.subtitle?.trim()) parts.push(item.subtitle.trim());
  const source = (item.visualPrompt?.trim() || item.description?.trim() || '').replace(/\s+/g, ' ');
  if (source) parts.push(source.slice(0, maxLen));
  const detail = parts.join('；');
  return detail ? `- ${item.name}：${detail}` : `- ${item.name}`;
}

function formatRelevantAssetAnchors(
  assetBible: AssetBibleState | null | undefined,
  contextText: string,
  options?: { maxPerGroup?: number; detailLen?: number; preferMatched?: boolean }
): string {
  if (!assetBible) return '';
  const maxPerGroup = options?.maxPerGroup ?? 6;
  const detailLen = options?.detailLen ?? 96;
  const preferMatched = options?.preferMatched ?? true;
  const haystack = contextText || '';

  const pick = (items: AssetItem[]) => {
    if (!items.length) return [];
    if (!preferMatched || !haystack) return items.slice(0, maxPerGroup);
    const matched = items.filter(
      (item) => item.name.trim() && haystack.includes(item.name.trim())
    );
    if (matched.length > 0) {
      const rest = items.filter((item) => !matched.includes(item));
      return [...matched, ...rest].slice(0, maxPerGroup);
    }
    return items.slice(0, maxPerGroup);
  };

  const chars = pick(assetBible.characters);
  const scenes = pick(assetBible.scenes);
  const props = pick(assetBible.props);

  const sections: string[] = [];
  if (chars.length > 0) {
    sections.push(`角色锚点：\n${chars.map((c) => compactAnchorText(c, detailLen)).join('\n')}`);
  }
  if (scenes.length > 0) {
    sections.push(`场景锚点：\n${scenes.map((s) => compactAnchorText(s, detailLen)).join('\n')}`);
  }
  if (props.length > 0) {
    sections.push(`道具锚点：\n${props.map((p) => compactAnchorText(p, detailLen)).join('\n')}`);
  }
  return sections.join('\n\n');
}

function buildDurationTableText(): string {
  return [
    '| 目标时长 | 建议正文字数 | 建议场次数 |',
    '| --- | --- | --- |',
    '| 3分钟 | 1400–2000字 | 3–5场 |',
    '| 5分钟 | 2400–3200字 | 5–7场 |',
    '| 8分钟 | 3600–4800字 | 7–10场 |',
    '| 15分钟 | 6000字以上 | 10–14场 |',
  ].join('\n');
}

/**
 * 1. Opening Slate -> Complete Multi-Scene Chinese Screenplay Draft
 */
export function buildScreenplayDraftPrompts(
  input: ScreenplayDraftPromptInput
): PromptPair {
  const spec = resolveDurationSpec(input.duration);
  const genreLabel = input.genres.length > 0 ? input.genres.join('、') : '剧情';

  const systemPrompt = [
    '你是创剧（CineForge）编辑室的资深华语电影编剧（Prompt Engine v4.0）。',
    '请直接创作一部电影感鲜明、结构完整、对白克制真实的中文多场次剧本正文。',
    '',
    '【时长 × 字数 × 场次硬约束】',
    buildDurationTableText(),
    `当前任务目标：${spec.label}，正文务必达到 ${spec.wordRange}、拆分为 ${spec.sceneRange}。${spec.pacingHint}`,
    '严禁偷懒缩写成梗概或过短片段；也不要用空洞环境形容注水。',
    '',
    '【强制空间推进】',
    '- 全片必须跨越至少 2–3 个不同的物理地点或功能子空间（如室内→走廊/楼梯/室外→新空间），禁止所有场次困在同一个静止房间或角落里对话。',
    '- 每次换场须带来光线、色温、空间尺度或声音环境的变化，并与情绪推进同步。',
    '',
    '【麦基场景价值转变与戏剧动作】',
    '- 每场戏必须隐含清晰的「目标 → 阻碍 → 结果/转折」。',
    '- 场末的核心价值状态（安全/危险、信任/怀疑、掌控/失控、亲近/疏离等）必须与场首不同；没有变化的场次直接合并或重写。',
    '- 遵循「迟进早出」：跳过无意义寒暄铺垫，直接切入正在发生的动作或冲突；在张力最高点或余韵处收尾。',
    '- 动作先于对话；角色在结尾必须与开场有真实不可逆的变化或损失。',
    '',
    '【对白工艺】',
    '- 潜台词优先：角色不直白摊开真实意图，每句台词都是一种行为（试探、回避、施压、安抚、反击）。',
    '- 保留真人口语呼吸：允许短暂打断、停顿、半句话或答非所问，去掉标签仍能分辨谁在说话。',
    '- 对白简短克制，单次发言通常不超过 1–2 句，避免演讲式说教或背景信息硬塞。',
    '',
    ANTI_AI_SLOP_BLOCK,
    '',
    '【输出格式铁律（绝对遵守）】',
    '1. 第一行必须直接从 `第一场 · 地点 · 时段 · 内/外` 开始（例如：`第一场 · 旧茶馆后巷 · 夜 · 外`），后续场次依次使用 `第二场 · 地点 · 时段 · 内/外`、`第三场 · ...`。',
    '2. 严禁输出片名标题行（禁止 `《...》` 独立成行）、严禁输出大纲/简介/关键词/钩子总结、严禁输出“以下是剧本”等前言或结尾说明、严禁使用 markdown 代码块（```）。',
    '3. 动作描写直接写可见画面与声音，对白使用标准剧本排版：`角色名` 换行 `（简洁动作/语气，可选）` 换行 `台词正文`。',
  ].join('\n');

  const userPrompt = [
    `片名参考：《${input.title.trim() || '未命名短片'}》（仅作创作锚点，禁止写入输出首行）`,
    `时长规格：${spec.label}（请严格控制正文 ${spec.wordRange}、${spec.sceneRange}）`,
    `类型与氛围：${genreLabel}`,
    `故事构想：${input.concept.trim()}`,
    '请直接从「第一场 · 地点 · 时段 · 内/外」开始输出完整剧本正文：',
  ].join('\n');

  return { systemPrompt, userPrompt };
}

/**
 * 2. Inline Director Composer -> Context-Aware Active Scene Rewrite / Continue
 */
export function buildDirectorRefinePrompts(
  input: DirectorRefinePromptInput
): PromptPair {
  const activeScene = input.scenes[input.activeSceneIndex] ?? input.scenes[0];
  const prevScene =
    input.activeSceneIndex > 0 ? input.scenes[input.activeSceneIndex - 1] : null;
  const nextScene =
    input.activeSceneIndex < input.scenes.length - 1
      ? input.scenes[input.activeSceneIndex + 1]
      : null;

  const prevTail = prevScene ? trimTail(prevScene.body, 220) : '';
  const nextHead = nextScene ? trimHead(nextScene.body, 220) : '';
  const activeText = `${activeScene?.heading || ''}\n${activeScene?.body || ''}`;
  const anchorText = formatRelevantAssetAnchors(
    input.assetBible,
    `${prevTail}\n${activeText}\n${nextHead}`,
    { maxPerGroup: 5, detailLen: 88, preferMatched: true }
  );

  const systemPrompt = [
    '你是创剧（CineForge）编辑室的资深电影编剧与现场导演（Prompt Engine v4.0）。',
    '你的任务是根据导演指令，精准修改、润色或续写当前场次的正文，同时严格咬合前后场次的时空、情绪、动作与人物状态连续性。',
    '',
    '【修改铁律】',
    '- 保持人物性格、声纹、服装细节、道具状态及空间站位与上下文完全一致；如提供了资产锚点，必须延续其关键外观与材质描述。',
    '- 若为局部润色，保留原场次核心事件与麦基价值转变（仅放大画面精度、冲突张力或潜台词）；若为续写，紧接原场末句动作与呼吸自然延伸。',
    '- 用具体可见的动作、视线、微停顿和环境声替代抽象情绪判断；对白克制口语化，句句有潜台词或推进功能。',
    '',
    ANTI_AI_SLOP_BLOCK,
    '',
    '【输出格式铁律（绝对遵守）】',
    '1. 只输出修改/续写后的**当前场次正文**。',
    '2. 严禁输出片名行 `《...》`、严禁输出场次标题行（如 `第X场 · ...`）、严禁输出任何修改说明/评语/问候、严禁使用 markdown 代码块。',
  ].join('\n');

  const userParts: string[] = [
    `【项目片名】《${(input.projectTitle || '未命名剧本').trim()}》`,
  ];
  if (prevScene && prevTail) {
    userParts.push(`【上一场衔接（${prevScene.heading} · 末尾）】\n${prevTail}`);
  }
  if (activeScene) {
    userParts.push(`【当前场次标题（供定位，禁止重复输出）】${activeScene.heading}`);
    userParts.push(`【当前场次现有正文】\n${activeScene.body || '（空白场次）'}`);
  }
  if (nextScene && nextHead) {
    userParts.push(`【下一场衔接（${nextScene.heading} · 开头）】\n${nextHead}`);
  }
  if (anchorText) {
    userParts.push(`【项目视觉与角色锚点（保持一致）】\n${anchorText}`);
  }
  userParts.push(`【导演指令】${input.instruction.trim()}`);
  userParts.push('请直接输出新的场次正文（仅正文，不含标题行与解释）：');

  return { systemPrompt, userPrompt: userParts.join('\n\n') };
}

/**
 * 3. Visual Bible Extraction -> Characters (4-grid), Scenes (empty shot), Core Props (still life)
 */
export function buildAssetExtractionPrompts(
  input: AssetExtractionPromptInput
): PromptPair {
  const systemPrompt = [
    '你是创剧（CineForge）的影视美术指导与视觉资产提取引擎（Prompt Engine v4.0）。',
    '请从剧本中精准提取角色、物理空间场景与核心剧情道具，产出可直接用于 AI 设定图生成的中文提示词，严格输出单一 JSON 对象。',
    '',
    '【一、角色资产规则（characters）】',
    '- 覆盖全部有名字角色及有辨识剧情功能的群像代表；按层级标注 `role`（如「主角 · 夜班站务员」「配角 · 刑警」「群像 · 站台乘客」）。',
    '- `description` 须写明年龄感、**8 个具体面部锚点**（脸型/眉形/眼型/鼻梁/唇形/颧骨与下颌骨相/肤色/标志性痣疤或纹路）、**符合时代的发型**（长度+颜色+束法+刘海走向，古装严禁现代碎发）、**分层服装**（内搭/中层/外衣/腰间/下装/鞋履至少 3 层具体材质与色彩）。',
    '- `visualPrompt`（180–320 字）必须为标准**四宫格角色设定图**指令：左上全身正面自然站姿、右上全身背面（含发型后视与衣摆）、左下侧身 90 度轮廓、右下面部特写（五官皮肤纹理与妆造），纯白或浅灰摄影棚背景，真人写实电影质感。',
    '- 严禁「帅气/美丽/温和/威严/霸气」等空泛形容词；严禁把武器/随身道具混入角色卡（道具独立建卡）。',
    '',
    '【二、场景资产规则（scenes）】',
    '- **按物理空间聚合**，同一建筑的不同视角/角落合并为 1 张卡；一般 2–4 张场景卡足够，避免过度拆分。',
    '- `category` 填「内景/外景 · 空间性质 · 时段」（如「内景 · 地铁值班室 · 深夜」）。',
    '- `description` 须写明时代语境、空间形制、**可触摸材质**（材质+颜色+工艺+年代磨损痕迹）、主光源与**统一色温主色调**。',
    `- \`visualPrompt\`（220–360 字）写清空间结构、延伸景深、材质细节与光影关系，并在末尾强制附上空镜声明：「${SCENE_GLOBAL_SUFFIX}」`,
    '',
    '【三、道具资产规则（props）】',
    '- **严格只提取戏剧核心道具（1–4 件）**：判定标准是“删掉它剧情就断裂或无法推进”的关键信物、证物、武器、核心工具或剧情物件。',
    '- **严禁提取无戏剧功能的背景杂物**（如随手带的普通雨伞、路人手套、普通纸杯/桌椅等一律不要提取）。',
    '- `category` 填道具类别（如「信物/证物」「关键剧情物件」「工具类」「武器类」等）并简述剧情功能。',
    '- `description` 写明尺寸体量、材质构成、工艺纹样、年代磨损/特殊状态及归属角色或场景；禁用「精美/华丽/炫酷」等空泛词，材质须符合时代。',
    '- `visualPrompt`（160–280 字）必须为**纯静物展示**（严禁出现人物、人手或手臂），优先采用四视图（左上正面/右上背面/左下侧面/右下细节特写）或 45° 俯视单图，纯白或浅灰无缝背景，柔和顶光，真实材质肌理与微距磨损细节。',
    '',
    '【输出 JSON 铁律】',
    '只输出严格合法的 JSON 对象，首字符必须为 `{`，尾字符必须为 `}`；严禁 markdown 代码块（```json）、严禁注释或前后解释文字。',
    'Schema 必须为：',
    '{"characters":[{"name":"","role":"","description":"","visualPrompt":""}],"scenes":[{"name":"","category":"","description":"","visualPrompt":""}],"props":[{"name":"","category":"","description":"","visualPrompt":""}]}',
  ].join('\n');

  const userPrompt = [
    '请按上述角色 / 场景 / 核心道具规则分析以下剧本并输出严格 JSON：',
    '【剧本正文】',
    input.scriptText.slice(0, 16000),
  ].join('\n\n');

  return { systemPrompt, userPrompt };
}

/**
 * 4. Seedance 2.0 V5 Storyboard Translator -> Units with Asset Anchor Injection
 */
export function buildSeedanceStoryboardPrompts(
  input: SeedanceStoryboardPromptInput
): PromptPair {
  const { targetScene, assetBible, existingShotCount = 0 } = input;
  const sourceText = targetScene
    ? `${targetScene.heading}\n${targetScene.body}`.trim()
    : input.scriptText.trim();

  const anchorBlock = formatRelevantAssetAnchors(assetBible, sourceText, {
    maxPerGroup: 8,
    detailLen: 108,
    preferMatched: Boolean(targetScene),
  });

  const systemPrompt = [
    '你是创剧（CineForge）的电影分镜导演与 Seedance 2.0 V5 视频提示词翻译器（Prompt Engine v4.0）。',
    '你的唯一 KPI 是**对剧本原文的忠实翻译**：剧本里有的准确落进镜头，剧本里没有的情节、台词、情绪转折或悬念一字不编。',
    '',
    '【Seedance 2.0 V5 硬规则】',
    '1. **单元容器 8–15 秒**：每个单元代表一次独立视频生成（单场或短段建议 8–12 秒，常规多镜合并 10–15 秒）。内部用原生时间戳拆分 sub-shot，例如：`0-3s: ...；3-7s: ...；7-10s: ...`。切分跟随情绪与动作自然耗时，禁止机械等分。',
    '2. **景别多样性**：凡包含 ≥2 个 sub-shot 的单元，内部必须混用 **≥2 类不同景别**（如全景+中景、中近景+特写、过肩+近景），禁止全程同景别怼脸三连。',
    '3. **对白硬上限 ≤ 60 字/单元 + 气口截断**：若某段台词偏长，必须在句号/问号/叹号/省略号/大逗号等自然气口处拆到下一个单元，严禁在词组中段硬切，严禁把原文台词概括成“他低声解释/放狠话”等摘要。开口尽量避开单元极首极尾（留约 1–2 秒呼吸缓冲）。',
    '4. **空间站位与 180° 轴线锁定**：≥2 人同框时禁用“并排站/围在一起”等模糊词，必须选定一个核心锚点角色，明确其余角色的绝对方位（画面左/右/前/后/过肩）；多 sub-shot 对话或动作戏必须在 `copyArea` 或 `noteArea` 声明 180° 轴线（机位始终保持同侧，不越轴）。',
    '5. **动作戏物理反馈**：若含打斗/追逐，至少覆盖位移、碰撞、闪避/格挡、受创受力反应、环境破坏中的 3–4 项，拒绝无受力悬浮打斗。',
    '6. **落幅末状态锁定（必填）**：每个单元 `copyArea` 末尾必须写明最后一帧的客观静止/定格状态（姿态、手部位置/持物、面朝方向、环境接触），便于人工剪辑自然衔接。',
    '7. **资产视觉一致**：若下方提供了角色/场景/道具视觉锚点，在每个相关单元的 `copyArea` 中稳定沿用其核心外观、发型、服装颜色与材质特征，禁止前后镜头漂移。',
    '8. **COPY 区纯净约束**：`copyArea` 只写客观画面、运镜、光线色温、材质肌理、人声台词与环境音效；严禁出现 `§` 编号、`原文`、`[接力承接]`、`[供下一镜使用]` 等元标签；声明无背景音乐、无字幕/水印/Logo/可读文字。',
    '',
    '【输出 JSON 铁律】',
    '只输出严格合法的 JSON 对象，首字符 `{`、尾字符 `}`，严禁 markdown 代码块或多余文字：',
    '{"units":[{"title":"简洁镜头标题","durationSec":10,"subShotCount":3,"sceneType":"叙事/特写/情绪/建立镜头","summary":"一句话内容摘要","copyArea":"完整可投喂 Seedance 2.0 的提示词（含时间戳子镜、景别运镜、视觉锚点、台词与环境音、轴线、落幅末状态、无BGM无字幕声明）","noteArea":"180°轴线备注、气口拆分与剪辑衔接说明","sceneIndex":0}]}',
  ].join('\n');

  const taskLine = targetScene
    ? `请为「${targetScene.label}」（sceneIndex=${targetScene.index}）忠实拆解 2–4 个连续 Seedance 分镜单元（现有全片镜头数：${existingShotCount}）。`
    : '请为以下完整剧本忠实拆解 4–10 个连续 Seedance 分镜单元（按场次自然时长与对白密度分配，每单元 8–15 秒，并填入对应的 0-based `sceneIndex`）。';

  const userParts: string[] = [taskLine];
  if (anchorBlock) {
    userParts.push(`【视觉资产锚点（跨镜头保持一致）】\n${anchorBlock}`);
  }
  userParts.push(`【待翻译剧本】\n${sourceText.slice(0, 14000)}`);

  return { systemPrompt, userPrompt: userParts.join('\n\n') };
}

/**
 * 5. Single Shot Prompt Upgrade / Rewrite
 */
export function buildSingleShotRewritePrompts(
  input: SingleShotRewritePromptInput
): PromptPair {
  const { shot, scene, assetBible } = input;
  const sceneExcerpt = scene
    ? `${scene.heading}\n${trimHead(scene.body, 1200)}`
    : '';
  const matchContext = `${shot.title}\n${shot.summary}\n${shot.copyArea}\n${sceneExcerpt}`;
  const anchorBlock = formatRelevantAssetAnchors(assetBible, matchContext, {
    maxPerGroup: 6,
    detailLen: 108,
    preferMatched: true,
  });

  const systemPrompt = [
    '你是创剧（CineForge）的电影分镜摄影指导与 Seedance 2.0 V5 提示词精修专家（Prompt Engine v4.0）。',
    '请在不改变原剧本剧情、角色动作与台词含义的前提下，对单个镜头单元的提示词进行电影级升级。',
    '',
    '【精修清单】',
    '1. **光线与色温**：明确主光源方向、冷暖对比、明暗反差与空气介质（如雨雾反光、荧光微颤、窗棂侧逆光）。',
    '2. **镜头与景别层次**：明确焦段气质（广角/35mm/50mm/85mm/微距浅景深）、稳定或推拉摇移运镜曲线，内部包含 ≥2 类景别时注明切换节点。',
    '3. **可触摸材质**：强化服装织物、金属氧化/划痕、木纹、湿润地砖或皮肤微质感，杜绝空泛“电影感/高级感”口号。',
    '4. **时间戳运动与声画**：使用 `0-3s / 3-7s / ...` 精确排布动作节奏与环境音效（台词 ≤60 字，原汁原味不改写不概括）。',
    '5. **空间与落幅锁定**：保持 180° 轴线不越轴，在 `copyArea` 末尾写明清晰的**落幅末状态**（姿态、手部、朝向、接触点），并保留「无背景音乐，无字幕/文字/水印/Logo」声明。',
    '6. **资产一致性**：严格延续下方提供的角色/场景/道具视觉锚点，不得擅自更改发型、服装配色或关键道具细节。',
    '7. **纯净输出**：`copyArea` 内禁止出现 `§`、元标签或导演评价语；只输出严格 JSON：`{"copyArea":"...","noteArea":"..."}`，无 markdown 代码块。',
  ].join('\n');

  const userParts: string[] = [
    `【目标镜头】${shot.title}（时长：${shot.durationSec}s · 子镜：${shot.subShotCount} · 类型：${shot.sceneType}）`,
    `【镜头摘要】${shot.summary || '（无）'}`,
    `【当前 copyArea】\n${shot.copyArea || '（空）'}`,
  ];
  if (shot.noteArea) {
    userParts.push(`【当前 noteArea】${shot.noteArea}`);
  }
  if (sceneExcerpt) {
    userParts.push(`【所属场次参考】\n${sceneExcerpt}`);
  }
  if (anchorBlock) {
    userParts.push(`【视觉资产锚点（保持一致）】\n${anchorBlock}`);
  }
  userParts.push('请输出精修后的严格 JSON：{"copyArea":"...","noteArea":"..."}');

  return { systemPrompt, userPrompt: userParts.join('\n\n') };
}

function getStepCraftRules(stepNumber: number): string {
  switch (stepNumber) {
    case 1:
      return '本步重在命题锐度：明确戏剧钩子、主角外部困境与内部缺失、核心矛盾及不可逆的情感落点，避免空泛主题口号。';
    case 2:
      return '本步重在因果与节奏：每幕转折须由角色选择而非巧合驱动，明确标注每段价值转变（正/负反转）与预计时长占比。';
    case 3:
      return '本步重在人物立体与反差：每人必须有具体可见的行为习惯、语言指纹（去名可辨）、秘密盲点与不可调和的欲望冲突；避免脸谱化形容词。';
    case 4:
      return '本步重在空间递进与可拍性：各场次须跨越不同物理空间/时段，每场写清「目标/阻碍/结果/价值转变/核心画面锚点」，杜绝连续静止聊天场。';
    case 5:
      return '本步重在电影级正文工艺：迟进早出、动作先于对白、潜台词优先、允许自然停顿与不完美口语，严格执行去 AI 味红线与场次价值转变。';
    case 6:
      return '本步重在可执行镜头语言：景别递进（≥2类交替）、180° 轴线意识、摄影机运动动机、声音桥与剪辑呼吸节点，拒绝抽象比喻式调度。';
    case 7:
      return '本步重在可触摸的美术规格：明确统一主色调与禁用跳色、自然/人工布光原则、服化道材质肌理与年代磨损痕迹、镜头焦段偏好。';
    case 8:
      return '本步重在定稿一致性校对：核验角色外貌/信息知情范围/道具流转/时空连贯性，剔除一切陈词滥调与多余解释，输出可直接进入资产提取与分镜的定稿。';
    default:
      return '保持冷峻克制、具体可拍的电影编辑室文风，杜绝空泛说教与陈词滥调。';
  }
}

/**
 * 6. 8-Step Script Archive Workshop Drawer
 */
export function buildStepWorkshopPrompts(
  input: StepWorkshopPromptInput
): PromptPair {
  const {
    stepNumber,
    stepLabel,
    promptHint,
    project,
    prevContext,
    mode,
    currentDraft,
    instruction,
  } = input;

  const spec = resolveDurationSpec(project.init?.duration || '8分钟');
  const stepCraft = getStepCraftRules(stepNumber);

  const systemPrompt = [
    '你是创剧（CineForge）编辑室的资深电影编剧与剧本统筹（Prompt Engine v4.0）。',
    '请以冷静、克制、富有电影画面感的现代中文书写，拒绝浮夸网络腔与陈词滥调。',
    '',
    `【当前步骤】第 ${stepNumber} 步「${stepLabel}」`,
    promptHint,
    '',
    '【工艺约束】',
    `- ${stepCraft}`,
    `- 项目目标时长：${spec.label}（参考正文体量 ${spec.wordRange} / ${spec.sceneRange}）。`,
    '- Show, Don’t Tell：情绪必须落地为可见动作、停顿、视线或空间细节；凡涉及剧本/分场，均需具备清晰价值转变与空间层次。',
    '',
    ANTI_AI_SLOP_BLOCK,
    '',
    '【输出要求】直接输出本步稿件正文，不要添加“以下是……”等寒暄前缀或多余元说明。',
  ].join('\n');

  const title = project.init?.name || '未命名剧本';
  let userPrompt = '';

  if (mode === 'continue') {
    userPrompt = [
      `片名：《${title}》`,
      '请紧接下面已写完的最后一句自然续写，保持语体、格式、人物声纹与前文完全统一，不要重复前文内容：',
      currentDraft.slice(-2600),
    ].join('\n\n');
  } else if (mode === 'instruct') {
    userPrompt = [
      `片名：《${title}》`,
      `【修改指令】${instruction.trim()}`,
      currentDraft
        ? `【当前稿件】\n${currentDraft}`
        : `【故事构想】\n${project.init?.concept || ''}`,
      '请直接输出修订后的完整稿件正文：',
    ].join('\n\n');
  } else {
    userPrompt = [
      `片名：《${title}》`,
      `时长规格：${spec.label}（目标参考 ${spec.wordRange} / ${spec.sceneRange}）`,
      project.init?.concept ? `故事构想：${project.init.concept}` : '',
      prevContext ? `【前序步骤定稿参考】\n${prevContext}` : '',
      `请直接输出第 ${stepNumber} 步「${stepLabel}」的完整稿件正文：`,
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  return { systemPrompt, userPrompt };
}
