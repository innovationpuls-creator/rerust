use std::collections::HashMap;
use std::sync::OnceLock;

use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::llm::config::RuntimeConfig;
use crate::llm::server_proxy::{self, ServerLlmParams};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaPromptSection {
    pub title: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lines: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaPromptOutput {
    pub sections: Vec<MediaPromptSection>,
    pub raw_response: String,
    pub model: String,
}

fn now() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

fn md_heading_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^#{1,4}\s+(.+?)\s*$").expect("valid markdown heading regex"))
}

fn bracket_heading_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^【([^】]+)】\s*$").expect("valid bracket heading regex"))
}

fn score_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)(?:Total Score|总分|综合评分|评分)[^\d]{0,10}(\d{1,3})(?:\s*/\s*100)?")
            .expect("valid review score regex")
    })
}

fn whitespace_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\s+").expect("valid whitespace regex"))
}

fn ensure_llm_configured(runtime_config: &RuntimeConfig) -> Result<(), String> {
    if runtime_config.api_base_url.trim().is_empty() || runtime_config.api_key.trim().is_empty() {
        return Err(
            "尚未配置文本模型 API Endpoint 或 API Key，请先前往「设置」页完成配置后再试。".into(),
        );
    }
    Ok(())
}

fn is_llm_configured(runtime_config: &RuntimeConfig) -> bool {
    !runtime_config.api_base_url.trim().is_empty() && !runtime_config.api_key.trim().is_empty()
}

fn clamp_score(value: f64) -> i32 {
    value.round().clamp(0.0, 100.0) as i32
}

fn strip_code_fences(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(after_open) = trimmed.strip_prefix("```") {
        let body = if let Some(nl) = after_open.find('\n') {
            &after_open[nl + 1..]
        } else {
            after_open
        };
        if let Some(inner) = body.trim_end().strip_suffix("```") {
            return inner.trim();
        }
        return body.trim();
    }
    trimmed
}

fn extract_json_value(text: &str) -> Option<Value> {
    let cleaned = strip_code_fences(text);
    if let Ok(v) = serde_json::from_str::<Value>(cleaned) {
        return Some(v);
    }
    if let (Some(start), Some(end)) = (cleaned.find('{'), cleaned.rfind('}')) {
        if end > start {
            if let Ok(v) = serde_json::from_str::<Value>(&cleaned[start..=end]) {
                return Some(v);
            }
        }
    }
    if let (Some(start), Some(end)) = (cleaned.find('['), cleaned.rfind(']')) {
        if end > start {
            if let Ok(v) = serde_json::from_str::<Value>(&cleaned[start..=end]) {
                return Some(v);
            }
        }
    }
    None
}

fn value_to_section(v: &Value, default_title: &str) -> Option<MediaPromptSection> {
    let obj = v.as_object()?;
    let title = obj
        .get("title")
        .or_else(|| obj.get("heading"))
        .or_else(|| obj.get("name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_title)
        .to_string();

    let lines = obj
        .get("lines")
        .or_else(|| obj.get("items"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect::<Vec<_>>()
        })
        .filter(|v| !v.is_empty());

    let content = obj
        .get("content")
        .or_else(|| obj.get("prompt"))
        .or_else(|| obj.get("body"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| lines.as_ref().map(|ls| ls.join("\n")))
        .unwrap_or_default();

    if content.is_empty() && lines.is_none() {
        return None;
    }

    Some(MediaPromptSection {
        title,
        content,
        lines,
    })
}

fn build_lines_from_body(body: &str) -> Option<Vec<String>> {
    let ls: Vec<String> = body
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(|l| {
            l.strip_prefix("- ")
                .or_else(|| l.strip_prefix("* "))
                .map(str::trim)
                .unwrap_or(l)
                .to_string()
        })
        .collect();
    if ls.len() >= 2 {
        Some(ls)
    } else {
        None
    }
}

fn parse_markdown_sections(raw: &str) -> Vec<MediaPromptSection> {
    let cleaned = strip_code_fences(raw);
    let mut sections = Vec::new();
    let mut current_title: Option<String> = None;
    let mut current_lines: Vec<String> = Vec::new();
    let mut saw_heading = false;

    let flush = |title_opt: &mut Option<String>,
                 lines_buf: &mut Vec<String>,
                 out: &mut Vec<MediaPromptSection>| {
        if let Some(title) = title_opt.take() {
            let content = lines_buf.join("\n").trim().to_string();
            lines_buf.clear();
            if !content.is_empty() {
                let lines = build_lines_from_body(&content);
                out.push(MediaPromptSection {
                    title,
                    content,
                    lines,
                });
            }
        }
    };

    for line in cleaned.lines() {
        let trimmed = line.trim();
        let heading = md_heading_re()
            .captures(trimmed)
            .and_then(|c| c.get(1).map(|m| m.as_str().trim().to_string()))
            .or_else(|| {
                bracket_heading_re()
                    .captures(trimmed)
                    .and_then(|c| c.get(1).map(|m| m.as_str().trim().to_string()))
            });

        if let Some(title) = heading {
            saw_heading = true;
            flush(&mut current_title, &mut current_lines, &mut sections);
            current_title = Some(title);
        } else if current_title.is_some() {
            current_lines.push(line.to_string());
        } else if !trimmed.is_empty() {
            current_title = Some("总览".to_string());
            current_lines.push(line.to_string());
        }
    }

    flush(&mut current_title, &mut current_lines, &mut sections);
    if saw_heading {
        sections
    } else {
        Vec::new()
    }
}

pub(crate) fn parse_prompt_sections(raw: &str, fallback_title: &str) -> Vec<MediaPromptSection> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    if let Some(json_val) = extract_json_value(trimmed) {
        let arr_opt = json_val
            .get("sections")
            .and_then(Value::as_array)
            .or_else(|| json_val.as_array());
        if let Some(arr) = arr_opt {
            let parsed: Vec<MediaPromptSection> = arr
                .iter()
                .enumerate()
                .filter_map(|(i, item)| {
                    value_to_section(item, &format!("分节 {}", i + 1))
                })
                .collect();
            if !parsed.is_empty() {
                return parsed;
            }
        }
    }

    let md_sections = parse_markdown_sections(trimmed);
    if !md_sections.is_empty() {
        return md_sections;
    }

    let lines = build_lines_from_body(trimmed);
    vec![MediaPromptSection {
        title: fallback_title.to_string(),
        content: trimmed.to_string(),
        lines,
    }]
}

fn input_field<'a>(input: &'a Value, keys: &[&str]) -> &'a str {
    for key in keys {
        if let Some(s) = input.get(*key).and_then(Value::as_str) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return trimmed;
            }
        }
    }
    ""
}

fn build_image_generation_prompt(input: &Value) -> Result<String, String> {
    let mode = input_field(input, &["mode"]);
    let source_script = input_field(input, &["sourceScript", "source_script", "script", "prompt"]);
    let visual_style = input_field(input, &["visualStyle", "visual_style", "style"]);
    let image_goal = input_field(input, &["imageGoal", "image_goal", "goal"]);

    if source_script.is_empty() && visual_style.is_empty() && image_goal.is_empty() {
        return Err("请先填写剧本片段、视觉风格或画面目标后再生成图片提示词。".into());
    }

    Ok(format!(
        "你是一位电影美术指导与资深 AI 绘图提示词总监。请根据以下输入，生成可直接用于生图模型的结构化分镜图片提示词。\n\
         \n\
         ## 输入信息\n\
         - 任务模式：{mode}\n\
         - 视觉风格：{style}\n\
         - 画面目标：{goal}\n\
         - 剧本/剧情内容：\n{script}\n\
         \n\
         ## 输出要求\n\
         请严格输出 JSON 对象，不要附加多余解释，格式如下：\n\
         {{\n\
           \"sections\": [\n\
             {{\"title\": \"核心视觉锚点\", \"content\": \"...\", \"lines\": [\"...\"]}},\n\
             {{\"title\": \"分镜生图提示词\", \"content\": \"...\", \"lines\": [\"镜头1：...\", \"镜头2：...\"]}},\n\
             {{\"title\": \"光影与构图规范\", \"content\": \"...\", \"lines\": [\"...\"]}},\n\
             {{\"title\": \"负向提示词与一致性约束\", \"content\": \"...\", \"lines\": [\"...\"]}}\n\
           ]\n\
         }}\n\
         要求：每条提示词包含主体外观、场景环境、景别机位、光线氛围、材质细节、画幅与质感；禁止空洞词汇。",
        mode = if mode.is_empty() { "storyboard" } else { mode },
        style = if visual_style.is_empty() { "电影感写实" } else { visual_style },
        goal = if image_goal.is_empty() { "关键分镜静态画面" } else { image_goal },
        script = if source_script.is_empty() { "（未提供，请结合画面目标展开）" } else { source_script },
    ))
}

fn build_video_generation_prompt(input: &Value) -> Result<String, String> {
    let mode = input_field(input, &["mode"]);
    let script_beats = input_field(input, &["scriptBeats", "script_beats", "beats", "prompt"]);
    let video_style = input_field(input, &["videoStyle", "video_style", "style"]);
    let motion_focus = input_field(input, &["motionFocus", "motion_focus", "focus"]);

    if script_beats.is_empty() && video_style.is_empty() && motion_focus.is_empty() {
        return Err("请先填写剧本节拍、视频风格或动态重点后再生成视频提示词。".into());
    }

    Ok(format!(
        "你是一位电影摄影指导与 AI 视频运镜提示词总监。请根据以下输入，生成可直接用于视频生成模型的结构化动态提示词。\n\
         \n\
         ## 输入信息\n\
         - 任务模式：{mode}\n\
         - 视频风格：{style}\n\
         - 动态重点：{focus}\n\
         - 剧本节拍/镜头内容：\n{beats}\n\
         \n\
         ## 输出要求\n\
         请严格输出 JSON 对象，不要附加多余解释，格式如下：\n\
         {{\n\
           \"sections\": [\n\
             {{\"title\": \"运镜与节奏总纲\", \"content\": \"...\", \"lines\": [\"...\"]}},\n\
             {{\"title\": \"分镜动态提示词\", \"content\": \"...\", \"lines\": [\"镜头1（时长/景别/运镜/动作/音效）：...\"]}},\n\
             {{\"title\": \"物理与转场连续性\", \"content\": \"...\", \"lines\": [\"...\"]}},\n\
             {{\"title\": \"声音与禁忌约束\", \"content\": \"...\", \"lines\": [\"...\"]}}\n\
           ]\n\
         }}\n\
         要求：清晰写明起幅状态、主体动作链、摄影机运动轨迹、速度节奏、落幅衔接与环境音/禁用项。",
        mode = if mode.is_empty() { "motion" } else { mode },
        style = if video_style.is_empty() { "电影感写实" } else { video_style },
        focus = if motion_focus.is_empty() { "自然流畅的人物与镜头运动" } else { motion_focus },
        beats = if script_beats.is_empty() { "（未提供，请结合动态重点展开）" } else { script_beats },
    ))
}

pub async fn generate_image_prompts(
    runtime_config: &RuntimeConfig,
    input: &Value,
) -> Result<MediaPromptOutput, String> {
    ensure_llm_configured(runtime_config)?;
    let user_prompt = build_image_generation_prompt(input)?;

    let raw_response = server_proxy::request_server_llm(ServerLlmParams {
        runtime_config: runtime_config.clone(),
        prompt_slug: "image_prompt_generation".into(),
        user_messages: vec![json!({"role": "user", "content": user_prompt})],
        temperature: Some(0.6),
    })
    .await?;

    if raw_response.trim().is_empty() {
        return Err("模型返回了空的图片提示词结果，请检查模型配置或稍后重试。".into());
    }

    let sections = parse_prompt_sections(&raw_response, "图片提示词");
    Ok(MediaPromptOutput {
        sections,
        raw_response,
        model: runtime_config.default_model.clone(),
    })
}

pub async fn generate_video_prompts(
    runtime_config: &RuntimeConfig,
    input: &Value,
) -> Result<MediaPromptOutput, String> {
    ensure_llm_configured(runtime_config)?;
    let user_prompt = build_video_generation_prompt(input)?;

    let raw_response = server_proxy::request_server_llm(ServerLlmParams {
        runtime_config: runtime_config.clone(),
        prompt_slug: "video_prompt_generation".into(),
        user_messages: vec![json!({"role": "user", "content": user_prompt})],
        temperature: Some(0.6),
    })
    .await?;

    if raw_response.trim().is_empty() {
        return Err("模型返回了空的视频提示词结果，请检查模型配置或稍后重试。".into());
    }

    let sections = parse_prompt_sections(&raw_response, "视频提示词");
    Ok(MediaPromptOutput {
        sections,
        raw_response,
        model: runtime_config.default_model.clone(),
    })
}

fn count_keyword_hits(text: &str, keywords: &[&str]) -> usize {
    let lower = text.to_lowercase();
    keywords
        .iter()
        .filter(|kw| lower.contains(&kw.to_lowercase()))
        .count()
}

fn weighted_dimension_score(dimensions: &[Value]) -> i32 {
    if dimensions.is_empty() {
        return 0;
    }
    let sum: f64 = dimensions
        .iter()
        .filter_map(|d| d.get("score").and_then(Value::as_f64))
        .sum();
    clamp_score(sum / dimensions.len() as f64)
}

fn count_duplicate_lines(content: &str) -> usize {
    let mut seen: HashMap<String, usize> = HashMap::new();
    for line in content.lines() {
        let norm = whitespace_re().replace_all(line.trim(), " ").to_string();
        if norm.chars().count() >= 10 {
            *seen.entry(norm).or_insert(0) += 1;
        }
    }
    seen.values().filter(|&&count| count > 1).count()
}

pub(crate) fn build_heuristic_image_review(
    prompt_content: &str,
    mode: &str,
    threshold: u8,
    model_name: &str,
) -> Value {
    let trimmed = prompt_content.trim();
    if trimmed.is_empty() {
        return json!({
            "score": 0,
            "status": "failed",
            "summary": "待审核的图片提示词为空，请先生成或填写提示词后再审核。",
            "issues": ["图片提示词内容为空。"],
            "suggestions": ["先根据剧本完成图片提示词生成，确保包含主体、场景、光影与构图信息。"],
            "dimensions": [
                {"name": "主体与细节", "score": 0, "comment": "缺少主体描述。"},
                {"name": "光影与氛围", "score": 0, "comment": "缺少光影描述。"},
                {"name": "构图与机位", "score": 0, "comment": "缺少构图与景别信息。"},
                {"name": "一致性与负向约束", "score": 0, "comment": "缺少一致性或禁忌约束。"}
            ],
            "reviewModel": format!("cineforge-image-review-heuristic / {}", model_name),
        });
    }

    let char_count = trimmed.chars().count();
    let subject_hits = count_keyword_hits(
        trimmed,
        &[
            "主体", "人物", "角色", "服饰", "服装", "表情", "材质", "纹理", "细节", "背景", "环境",
            "道具", "character", "portrait", "texture", "detail",
        ],
    );
    let lighting_hits = count_keyword_hits(
        trimmed,
        &[
            "光", "逆光", "侧光", "冷暖", "色温", "阴影", "氛围", "色调", "电影感", "景深",
            "lighting", "cinematic", "bokeh", "shadow", "color",
        ],
    );
    let composition_hits = count_keyword_hits(
        trimmed,
        &[
            "构图", "景别", "特写", "近景", "中景", "远景", "全景", "机位", "俯拍", "仰拍", "视角",
            "留白", "9:16", "16:9", "close-up", "wide shot", "composition", "angle",
        ],
    );
    let constraint_hits = count_keyword_hits(
        trimmed,
        &[
            "禁止", "无字幕", "水印", "负向", "一致性", "锚点", "保持", "稳定", "negative",
            "watermark", "consistent", "no text",
        ],
    );
    let dup_lines = count_duplicate_lines(trimmed);

    let len_bonus = match char_count {
        0..=49 => -18,
        50..=149 => -6,
        150..=399 => 4,
        _ => 8,
    };

    let subject_score = clamp_score((58 + len_bonus + (subject_hits as i32 * 7).min(30)) as f64);
    let lighting_score = clamp_score((55 + (lighting_hits as i32 * 8).min(36)) as f64);
    let composition_score = clamp_score((56 + (composition_hits as i32 * 8).min(35)) as f64);
    let constraint_score =
        clamp_score((52 + (constraint_hits as i32 * 10).min(40) - (dup_lines as i32 * 6).min(18)) as f64);

    let dimensions = vec![
        json!({
            "name": "主体与细节",
            "score": subject_score,
            "comment": if subject_hits >= 3 { "主体、材质与环境层次较完整。" } else { "主体外观、服装或材质细节偏薄。" }
        }),
        json!({
            "name": "光影与氛围",
            "score": lighting_score,
            "comment": if lighting_hits >= 2 { "具备明确光影和氛围导向。" } else { "建议补充主光方向、色温与明暗对比。" }
        }),
        json!({
            "name": "构图与机位",
            "score": composition_score,
            "comment": if composition_hits >= 2 { "景别与机位交代清晰。" } else { "建议补充景别、机位角度与画面比例。" }
        }),
        json!({
            "name": "一致性与负向约束",
            "score": constraint_score,
            "comment": if constraint_hits >= 2 { "包含视觉锚点或负向约束。" } else { "缺少禁止项（如文字/水印）或角色一致性约束。" }
        }),
    ];

    let score = weighted_dimension_score(&dimensions);
    let status = if score >= threshold as i32 {
        "passed"
    } else {
        "failed"
    };

    let mut issues = Vec::new();
    let mut suggestions = Vec::new();

    if char_count < 120 {
        issues.push(format!("提示词总长度偏短（{} 字），画面控制力不足。", char_count));
        suggestions.push("扩充主体特征、环境材质、光影层次与景别描述。".to_string());
    }
    if subject_hits < 2 {
        issues.push("主体形象、服饰或环境材质关键词不足。".to_string());
        suggestions.push("补充人物造型、关键道具、材质与环境层次描写。".to_string());
    }
    if lighting_hits < 2 {
        issues.push("光影方向、色温或氛围描写不够明确。".to_string());
        suggestions.push("增加主光/轮廓光、冷暖色调对比与景深氛围词。".to_string());
    }
    if composition_hits < 2 {
        issues.push("缺乏清晰的景别、机位或画幅构图说明。".to_string());
        suggestions.push("明确标注景别（如特写/中景/全景）、视角与画幅比例。".to_string());
    }
    if constraint_hits < 1 {
        issues.push("缺少负向提示词或跨镜一致性约束。".to_string());
        suggestions.push("增加视觉锚点与禁止项（如禁止水印、乱码文字、畸变）。".to_string());
    }
    if dup_lines > 0 {
        issues.push(format!("检测到 {} 处重复的提示词行。", dup_lines));
        suggestions.push("合并重复描述，让每条提示词聚焦独特画面信息。".to_string());
    }

    let mode_label = if mode.trim().is_empty() { "image" } else { mode.trim() };
    let summary = if status == "passed" {
        format!("图片提示词（{}）本地启发式审核通过，综合评分 {} 分（阈值 {} 分）。", mode_label, score, threshold)
    } else {
        format!("图片提示词（{}）本地启发式审核未通过，综合评分 {} 分，低于阈值 {} 分。", mode_label, score, threshold)
    };

    json!({
        "score": score,
        "status": status,
        "summary": summary,
        "issues": issues,
        "suggestions": suggestions,
        "dimensions": dimensions,
        "reviewModel": format!("cineforge-image-review-heuristic / {}", model_name),
    })
}

pub(crate) fn build_heuristic_video_review(
    prompt_content: &str,
    mode: &str,
    threshold: u8,
    model_name: &str,
) -> Value {
    let trimmed = prompt_content.trim();
    if trimmed.is_empty() {
        return json!({
            "score": 0,
            "status": "failed",
            "summary": "待审核的视频提示词为空，请先生成或填写提示词后再审核。",
            "issues": ["视频提示词内容为空。"],
            "suggestions": ["先生成分镜动态提示词，确保包含动作链、运镜、时长节奏与约束信息。"],
            "dimensions": [
                {"name": "动作与物理真实感", "score": 0, "comment": "缺少动作描述。"},
                {"name": "运镜与镜头调度", "score": 0, "comment": "缺少运镜描述。"},
                {"name": "节奏与起落幅衔接", "score": 0, "comment": "缺少节奏或衔接描述。"},
                {"name": "声音与禁忌约束", "score": 0, "comment": "缺少声音与禁用项约束。"}
            ],
            "reviewModel": format!("cineforge-video-review-heuristic / {}", model_name),
        });
    }

    let char_count = trimmed.chars().count();
    let motion_hits = count_keyword_hits(
        trimmed,
        &[
            "动作", "走", "跑", "转身", "抬头", "挥", "推进", "飘", "摆动", "微表情", "呼吸",
            "反作用力", "重心", "惯性", "motion", "movement", "walk", "turn",
        ],
    );
    let camera_hits = count_keyword_hits(
        trimmed,
        &[
            "推镜", "拉镜", "摇镜", "移镜", "跟拍", "手持", "环绕", "运镜", "镜头", "景别",
            "变焦", "俯冲", "缓慢推进", "camera", "pan", "tilt", "dolly", "tracking", "zoom",
        ],
    );
    let pacing_hits = count_keyword_hits(
        trimmed,
        &[
            "秒", "节奏", "转场", "起幅", "落幅", "衔接", "定格", "慢动作", "停顿", "切镜",
            "transition", "pacing", "opening", "closing", "duration", "sec",
        ],
    );
    let audio_constraint_hits = count_keyword_hits(
        trimmed,
        &[
            "环境音", "音效", "无背景音乐", "禁止", "无字幕", "水印", "人声", "对白", "拟音",
            "ambient", "sfx", "no music", "no text", "watermark",
        ],
    );
    let dup_lines = count_duplicate_lines(trimmed);

    let len_bonus = match char_count {
        0..=49 => -18,
        50..=149 => -6,
        150..=399 => 4,
        _ => 8,
    };

    let motion_score = clamp_score((56 + len_bonus + (motion_hits as i32 * 7).min(32)) as f64);
    let camera_score = clamp_score((56 + (camera_hits as i32 * 7).min(35)) as f64);
    let pacing_score = clamp_score((54 + (pacing_hits as i32 * 8).min(36)) as f64);
    let constraint_score = clamp_score(
        (52 + (audio_constraint_hits as i32 * 9).min(38) - (dup_lines as i32 * 6).min(18)) as f64,
    );

    let dimensions = vec![
        json!({
            "name": "动作与物理真实感",
            "score": motion_score,
            "comment": if motion_hits >= 3 { "动作链条与动态细节较具体。" } else { "动态描写偏弱，建议补充主体动作与物理细节。" }
        }),
        json!({
            "name": "运镜与镜头调度",
            "score": camera_score,
            "comment": if camera_hits >= 2 { "摄影机运动指令明确。" } else { "建议明确推/拉/摇/移/跟拍等运镜方式。" }
        }),
        json!({
            "name": "节奏与起落幅衔接",
            "score": pacing_score,
            "comment": if pacing_hits >= 2 { "包含时长节奏或起落幅锚点。" } else { "缺少时长、节奏变化或起落幅衔接说明。" }
        }),
        json!({
            "name": "声音与禁忌约束",
            "score": constraint_score,
            "comment": if audio_constraint_hits >= 2 { "包含声音规范与画面禁用项。" } else { "建议补充环境音要求及禁字幕/禁水印声明。" }
        }),
    ];

    let score = weighted_dimension_score(&dimensions);
    let status = if score >= threshold as i32 {
        "passed"
    } else {
        "failed"
    };

    let mut issues = Vec::new();
    let mut suggestions = Vec::new();

    if char_count < 120 {
        issues.push(format!("视频提示词偏短（{} 字），难以支撑完整动态调度。", char_count));
        suggestions.push("补充起幅状态、动作过程、运镜路径与落幅定格细节。".to_string());
    }
    if motion_hits < 2 {
        issues.push("主体动作或物理运动描述不足。".to_string());
        suggestions.push("具体描述角色姿态变化、微表情、衣物/环境随动与重心转移。".to_string());
    }
    if camera_hits < 2 {
        issues.push("缺乏清晰的摄影机运镜指令。".to_string());
        suggestions.push("写明运镜类型（推/拉/摇/移/跟拍/环绕）与移动速度。".to_string());
    }
    if pacing_hits < 2 {
        issues.push("缺少时长节奏、起落幅或转场衔接提示。".to_string());
        suggestions.push("标注各镜头时长、起幅/落幅构图锚点及镜头衔接方式。".to_string());
    }
    if audio_constraint_hits < 1 {
        issues.push("缺少声音说明或禁字幕/禁水印约束。".to_string());
        suggestions.push("增加环境音/对白指引及“无字幕/无水印/无畸变”声明。".to_string());
    }
    if dup_lines > 0 {
        issues.push(format!("检测到 {} 处重复的动态提示词行。", dup_lines));
        suggestions.push("去重并强化每个镜头的动作递进与景别切换。".to_string());
    }

    let mode_label = if mode.trim().is_empty() { "video" } else { mode.trim() };
    let summary = if status == "passed" {
        format!("视频提示词（{}）本地启发式审核通过，综合评分 {} 分（阈值 {} 分）。", mode_label, score, threshold)
    } else {
        format!("视频提示词（{}）本地启发式审核未通过，综合评分 {} 分，低于阈值 {} 分。", mode_label, score, threshold)
    };

    json!({
        "score": score,
        "status": status,
        "summary": summary,
        "issues": issues,
        "suggestions": suggestions,
        "dimensions": dimensions,
        "reviewModel": format!("cineforge-video-review-heuristic / {}", model_name),
    })
}

fn normalize_review_response(
    raw: &str,
    fallback: Value,
    threshold: u8,
    model_name: &str,
    kind_slug: &str,
) -> Value {
    if let Some(parsed) = extract_json_value(raw) {
        if let Some(obj) = parsed.as_object() {
            let dimensions = obj
                .get("dimensions")
                .and_then(Value::as_array)
                .filter(|a| !a.is_empty())
                .cloned()
                .or_else(|| fallback.get("dimensions").and_then(Value::as_array).cloned())
                .unwrap_or_default();

            let score = obj
                .get("score")
                .and_then(Value::as_f64)
                .map(clamp_score)
                .unwrap_or_else(|| weighted_dimension_score(&dimensions));
            let status = if score >= threshold as i32 {
                "passed"
            } else {
                "failed"
            };

            let summary = obj
                .get("summary")
                .or_else(|| obj.get("overallVerdict"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| {
                    fallback
                        .get("summary")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string()
                });

            let issues: Vec<String> = obj
                .get("issues")
                .or_else(|| obj.get("problems"))
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(String::from)
                        .collect()
                })
                .unwrap_or_else(|| {
                    fallback
                        .get("issues")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(Value::as_str)
                                .map(String::from)
                                .collect()
                        })
                        .unwrap_or_default()
                });

            let suggestions: Vec<String> = obj
                .get("suggestions")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(String::from)
                        .collect()
                })
                .unwrap_or_else(|| {
                    fallback
                        .get("suggestions")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(Value::as_str)
                                .map(String::from)
                                .collect()
                        })
                        .unwrap_or_default()
                });

            return json!({
                "score": score,
                "status": status,
                "summary": summary,
                "issues": issues,
                "suggestions": suggestions,
                "dimensions": dimensions,
                "reviewModel": format!("{} / {}", kind_slug, model_name),
            });
        }
    }

    let extracted_score = score_re()
        .captures(raw)
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<f64>().ok())
        .map(clamp_score);

    let score = extracted_score
        .unwrap_or_else(|| fallback.get("score").and_then(Value::as_i64).unwrap_or(0) as i32);
    let status = if score >= threshold as i32 {
        "passed"
    } else {
        "failed"
    };

    let summary = crate::services::truncate_chars(raw.trim(), 300).to_string();
    json!({
        "score": score,
        "status": status,
        "summary": if summary.is_empty() {
            fallback.get("summary").and_then(Value::as_str).unwrap_or("").to_string()
        } else {
            summary
        },
        "issues": fallback.get("issues").cloned().unwrap_or_else(|| json!([])),
        "suggestions": fallback.get("suggestions").cloned().unwrap_or_else(|| json!([])),
        "dimensions": fallback.get("dimensions").cloned().unwrap_or_else(|| json!([])),
        "reviewModel": format!("{} / text-extraction / {}", kind_slug, model_name),
    })
}

async fn review_media_prompts(
    runtime_config: &RuntimeConfig,
    prompt_content: &str,
    mode: &str,
    is_video: bool,
) -> Result<Value, String> {
    let threshold = runtime_config.review_threshold;
    let fallback = if is_video {
        build_heuristic_video_review(prompt_content, mode, threshold, &runtime_config.default_model)
    } else {
        build_heuristic_image_review(prompt_content, mode, threshold, &runtime_config.default_model)
    };

    if prompt_content.trim().is_empty() || !is_llm_configured(runtime_config) {
        return Ok(fallback);
    }

    let (kind_label, slug, dim_names) = if is_video {
        (
            "视频动态提示词",
            "video_prompt_review",
            "动作与物理真实感、运镜与镜头调度、节奏与起落幅衔接、声音与禁忌约束",
        )
    } else {
        (
            "图片分镜提示词",
            "image_prompt_review",
            "主体与细节、光影与氛围、构图与机位、一致性与负向约束",
        )
    };

    let instruction = format!(
        "你是一位严苛的影视 AI 提示词审核专家。请对以下{kind_label}（模式：{mode}）进行质量审查，通过阈值：{threshold} 分。\n\
         评审维度：{dim_names}。\n\
         \n\
         ## 待审核内容\n{content}\n\
         \n\
         ## 输出要求\n\
         请严格输出 JSON 对象，不要包含额外解释：\n\
         {{\n\
           \"score\": 0到100的整数,\n\
           \"status\": \"passed\" 或 \"failed\",\n\
           \"summary\": \"一句话总评\",\n\
           \"issues\": [\"具体问题1\", \"具体问题2\"],\n\
           \"suggestions\": [\"可执行修改建议1\", \"可执行修改建议2\"],\n\
           \"dimensions\": [\n\
             {{\"name\": \"维度名\", \"score\": 0到100的整数, \"comment\": \"点评\"}}\n\
           ]\n\
         }}",
        mode = if mode.trim().is_empty() { "default" } else { mode.trim() },
        content = prompt_content,
    );

    match server_proxy::request_server_llm(ServerLlmParams {
        runtime_config: runtime_config.clone(),
        prompt_slug: slug.into(),
        user_messages: vec![json!({"role": "user", "content": instruction})],
        temperature: Some(0.2),
    })
    .await
    {
        Ok(raw) if !raw.trim().is_empty() => Ok(normalize_review_response(
            &raw,
            fallback,
            threshold,
            &runtime_config.default_model,
            slug,
        )),
        Ok(_) => {
            log::warn!("{} returned empty response; falling back to heuristic review", slug);
            Ok(fallback)
        }
        Err(err) => {
            log::warn!("{} failed ({}); falling back to heuristic review", slug, err);
            Ok(fallback)
        }
    }
}

pub async fn review_image_prompts(
    runtime_config: &RuntimeConfig,
    prompt_content: &str,
    mode: &str,
) -> Result<Value, String> {
    review_media_prompts(runtime_config, prompt_content, mode, false).await
}

pub async fn review_video_prompts(
    runtime_config: &RuntimeConfig,
    prompt_content: &str,
    mode: &str,
) -> Result<Value, String> {
    review_media_prompts(runtime_config, prompt_content, mode, true).await
}

pub fn evaluate_prompt_quality(
    grid_groups_json: Option<&str>,
    seedance_units: &[Value],
) -> Value {
    let mut issues: Vec<Value> = Vec::new();
    let mut penalty: i32 = 0;

    let mut grid_count: usize = 0;
    let mut invalid_grid_json = false;

    if let Some(raw_grid) = grid_groups_json {
        let trimmed = raw_grid.trim();
        if !trimmed.is_empty() && trimmed != "[]" {
            match serde_json::from_str::<Value>(trimmed) {
                Ok(Value::Array(arr)) => {
                    grid_count = arr.len();
                }
                Ok(Value::Object(obj)) => {
                    if let Some(shots) = obj.get("shots").and_then(Value::as_array) {
                        grid_count = shots.len();
                    } else if !obj.is_empty() {
                        grid_count = 1;
                    }
                }
                Ok(_) => {
                    invalid_grid_json = true;
                }
                Err(_) => {
                    invalid_grid_json = true;
                }
            }
        }
    }

    if invalid_grid_json {
        penalty += 15;
        issues.push(json!({
            "level": "error",
            "code": "INVALID_GRID_JSON",
            "message": "分镜大纲 / 宫格数据 JSON 格式损坏，无法解析。"
        }));
    }

    let total_units = seedance_units.len();
    let mut done_units: usize = 0;
    let mut failed_units: usize = 0;
    let mut pending_units: usize = 0;
    let mut short_prompt_count: usize = 0;
    let mut empty_prompt_count: usize = 0;
    let mut seen_prompts: HashMap<String, Vec<i64>> = HashMap::new();

    for (idx, unit) in seedance_units.iter().enumerate() {
        let unit_index = unit
            .get("unitIndex")
            .and_then(Value::as_i64)
            .unwrap_or((idx + 1) as i64);
        let status = unit
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("pending")
            .to_lowercase();
        let copy_area = unit
            .get("copyArea")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");

        match status.as_str() {
            "done" | "completed" | "ready" => {
                done_units += 1;
                if copy_area.is_empty() {
                    empty_prompt_count += 1;
                    penalty += 15;
                    issues.push(json!({
                        "level": "error",
                        "code": "EMPTY_PROMPT",
                        "message": format!("单元 #{} 状态为已完成，但提示词正文为空。", unit_index)
                    }));
                } else {
                    let char_len = copy_area.chars().count();
                    if char_len < 120 {
                        short_prompt_count += 1;
                        penalty += 8;
                        issues.push(json!({
                            "level": "warning",
                            "code": "SHORT_PROMPT",
                            "message": format!(
                                "单元 #{} 提示词偏短（{} 字，建议不少于 120 字）。",
                                unit_index, char_len
                            )
                        }));
                    }
                    let normalized = whitespace_re().replace_all(copy_area, " ").to_string();
                    seen_prompts.entry(normalized).or_default().push(unit_index);
                }
            }
            "failed" | "error" => {
                failed_units += 1;
                penalty += 18;
                let err_msg = unit
                    .get("errorMessage")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("未知错误");
                issues.push(json!({
                    "level": "error",
                    "code": "UNIT_FAILED",
                    "message": format!(
                        "单元 #{} 生成失败：{}",
                        unit_index,
                        crate::services::truncate_chars(err_msg, 120)
                    )
                }));
            }
            _ => {
                pending_units += 1;
                penalty += 6;
                issues.push(json!({
                    "level": "warning",
                    "code": "UNIT_INCOMPLETE",
                    "message": format!("单元 #{} 尚未完成（当前状态：{}）。", unit_index, status)
                }));
            }
        }
    }

    let mut duplicate_prompt_count: usize = 0;
    for unit_indices in seen_prompts.values() {
        if unit_indices.len() > 1 {
            duplicate_prompt_count += unit_indices.len() - 1;
            penalty += 10;
            let labels: Vec<String> = unit_indices.iter().map(|i| format!("#{}", i)).collect();
            issues.push(json!({
                "level": "warning",
                "code": "DUPLICATE_PROMPT",
                "message": format!("单元 {} 提示词内容完全重复。", labels.join("、"))
            }));
        }
    }

    let is_empty = grid_count == 0 && total_units == 0;
    let score = if is_empty {
        issues.push(json!({
            "level": "error",
            "code": "NO_OUTPUTS",
            "message": "尚未检测到任何分镜大纲或视频单元提示词输出。"
        }));
        0
    } else {
        if total_units == 0 && grid_count > 0 {
            penalty += 25;
            issues.push(json!({
                "level": "warning",
                "code": "NO_SEEDANCE_UNITS",
                "message": format!("已存在 {} 个大纲分镜，但尚未生成任何 Seedance 单元提示词。", grid_count)
            }));
        }
        (100 - penalty).clamp(0, 100)
    };

    let passed = score >= 80 && failed_units == 0 && empty_prompt_count == 0 && !is_empty;

    json!({
        "score": score,
        "passed": passed,
        "issues": issues,
        "stats": {
            "gridCount": grid_count,
            "totalUnits": total_units,
            "doneUnits": done_units,
            "failedUnits": failed_units,
            "pendingUnits": pending_units,
            "emptyPromptCount": empty_prompt_count,
            "shortPromptCount": short_prompt_count,
            "duplicatePromptCount": duplicate_prompt_count,
        },
        "checkedAt": now(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_prompt_sections_json_object_and_array() {
        let raw_obj = r#"```json
{"sections":[{"title":"镜头1","content":"雨夜霓虹街道","lines":["景别：全景","光影：冷暖对比"]}]}
```"#;
        let sections = parse_prompt_sections(raw_obj, "默认");
        assert_eq!(sections.len(), 1);
        assert_eq!(sections[0].title, "镜头1");
        assert_eq!(sections[0].lines.as_ref().map(Vec::len), Some(2));

        let raw_arr = r#"[{"title":"A","prompt":"主体清晰特写"}]"#;
        let arr_sections = parse_prompt_sections(raw_arr, "默认");
        assert_eq!(arr_sections.len(), 1);
        assert_eq!(arr_sections[0].title, "A");
        assert_eq!(arr_sections[0].content, "主体清晰特写");
    }

    #[test]
    fn parse_prompt_sections_markdown_and_fallback() {
        let md = "## 核心视觉锚点\n- 黑衣女主\n- 霓虹雨巷\n\n【分镜1】\n特写镜头，浅景深，侧逆光。";
        let sections = parse_prompt_sections(md, "默认");
        assert_eq!(sections.len(), 2);
        assert_eq!(sections[0].title, "核心视觉锚点");
        assert_eq!(sections[0].lines.as_ref().map(Vec::len), Some(2));
        assert_eq!(sections[1].title, "分镜1");

        let plain = "纯文本电影感画面描述，无任何标题标记。";
        let fallback = parse_prompt_sections(plain, "图片提示词");
        assert_eq!(fallback.len(), 1);
        assert_eq!(fallback[0].title, "图片提示词");
        assert_eq!(fallback[0].content, plain);

        assert!(parse_prompt_sections("   ", "空").is_empty());
    }

    #[test]
    fn heuristic_image_and_video_reviews_score_realistically() {
        let cfg_model = "deepseek-reasoner";
        let empty_img = build_heuristic_image_review("", "storyboard", 90, cfg_model);
        assert_eq!(empty_img["score"], 0);
        assert_eq!(empty_img["status"], "failed");

        let rich_img = "主体人物穿着深蓝长风衣，面部细节与服饰纹理清晰，站立在潮湿石板路环境背景下。采用电影感侧逆光与冷暖色温对比，浅景深营造厚重阴影与氛围。9:16 中景低机位仰拍构图，左侧留白突出眼神。视觉锚点保持角色一致性，负向约束：禁止字幕、水印、畸变、多余手指。";
        let img_res = build_heuristic_image_review(rich_img, "storyboard", 80, cfg_model);
        let img_score = img_res["score"].as_i64().unwrap();
        assert!(img_score >= 80, "expected rich image prompt score >= 80, got {}", img_score);
        assert_eq!(img_res["status"], "passed");

        let weak_vid = "一个人在走路。";
        let vid_weak = build_heuristic_video_review(weak_vid, "motion", 80, cfg_model);
        assert_eq!(vid_weak["status"], "failed");
        assert!(vid_weak["score"].as_i64().unwrap() < 80);

        let rich_vid = "【0-5秒】起幅：中景稳定机位。主体人物缓慢转身抬头，呼吸带动衣摆飘动，重心前移具有真实反作用力。运镜采用缓慢推镜转为低角度跟拍，节奏由静转紧，落幅定格在人物冷峻眼神，切镜转场自然衔接。声音仅保留雨滴环境音与脚步拟音，无背景音乐，禁止字幕、水印与画面畸变。";
        let vid_rich = build_heuristic_video_review(rich_vid, "motion", 80, cfg_model);
        let vid_score = vid_rich["score"].as_i64().unwrap();
        assert!(vid_score >= 80, "expected rich video prompt score >= 80, got {}", vid_score);
        assert_eq!(vid_rich["status"], "passed");
    }

    #[test]
    fn evaluate_prompt_quality_covers_empty_healthy_duplicate_and_failed() {
        // Empty output
        let empty = evaluate_prompt_quality(None, &[]);
        assert_eq!(empty["score"], 0);
        assert_eq!(empty["passed"], false);
        assert_eq!(empty["issues"][0]["code"], "NO_OUTPUTS");

        // Healthy output (both prompts >= 120 chars)
        let long_prompt_1 = "电影感写实分镜，雨夜霓虹街道，女主角身穿黑色长风衣缓步前行，低机位跟拍镜头缓慢推进，冷暖色温对比强烈，湿润石板路面反射霓虹倒影，呼吸节奏克制沉稳，落幅定格在回眸眼神，环境音仅有细雨敲打伞面与清晰脚步拟音，无背景音乐，禁止字幕与水印，画面高光保结构暗部不死黑，动作衔接自然流畅。";
        let long_prompt_2 = "书房内暖黄台灯照亮泛黄信纸与钢笔尖端，男主角特写微表情从震惊转为冷静决绝，缓慢拉镜展现整间陈旧木质书房与窗外骤亮的雷雨闪电，手指轻敲桌面后稳稳合上档案袋起身离去，转场自然衔接下一场走廊画面，仅保留低沉雷声与纸张摩擦拟音，无背景音乐，禁止字幕与可读文字，画质稳定电影感十足。";
        let healthy = evaluate_prompt_quality(
            Some(r#"{"shots":[{"index":0},{"index":1}]}"#),
            &[
                json!({"unitIndex": 1, "status": "done", "copyArea": long_prompt_1}),
                json!({"unitIndex": 2, "status": "done", "copyArea": long_prompt_2}),
            ],
        );
        assert_eq!(healthy["score"], 100);
        assert_eq!(healthy["passed"], true);
        assert!(healthy["issues"].as_array().unwrap().is_empty());

        // Failed + duplicate + short + invalid grid json
        let bad = evaluate_prompt_quality(
            Some("{broken"),
            &[
                json!({"unitIndex": 1, "status": "done", "copyArea": long_prompt_1}),
                json!({"unitIndex": 2, "status": "done", "copyArea": long_prompt_1}),
                json!({"unitIndex": 3, "status": "done", "copyArea": "过短提示词"}),
                json!({"unitIndex": 4, "status": "failed", "errorMessage": "超时"}),
                json!({"unitIndex": 5, "status": "pending", "copyArea": ""}),
            ],
        );
        assert_eq!(bad["passed"], false);
        assert!(bad["score"].as_i64().unwrap() < 80);
        let codes: Vec<&str> = bad["issues"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|i| i["code"].as_str())
            .collect();
        assert!(codes.contains(&"INVALID_GRID_JSON"));
        assert!(codes.contains(&"DUPLICATE_PROMPT"));
        assert!(codes.contains(&"SHORT_PROMPT"));
        assert!(codes.contains(&"UNIT_FAILED"));
        assert!(codes.contains(&"UNIT_INCOMPLETE"));
    }
}
