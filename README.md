# CineForge 创剧 v3.1.0

从剧本到成片的桌面级 AI 创作工作室。基于 **Tauri 2 + SQLite (WAL) + 受控 Node ESM Pi AI SDK Sidecar + React 19** 构建，采用 **Stitch Option 3 — Quiet Daylight Editorial Studio** 双主题设计（暖纸日间模式 / 暗房剪辑室夜间模式）。

## 架构总览

```text
┌─────────────────────────────────────────────────────────────────────┐
│  Frontend — Vite + React 19 + TypeScript + Tailwind v4              │
│  双主题编辑室 UI · 流式思考边栏 · 键盘快捷键 · 专业导出             │
└───────────────────────────────┬─────────────────────────────────────┘
                                │ Tauri IPC / Events
┌───────────────────────────────▼─────────────────────────────────────┐
│  Core — Tauri 2 (Rust 2021) + SQLite (WAL)                          │
│  命令注册 · 本地持久化 · Seedance 并发调度 · 媒体生成与评审         │
│  PiSidecar 生命周期管理（127.0.0.1 + Bearer Token 鉴权）            │
└───────────────────────────────┬─────────────────────────────────────┘
                                │ HTTP + SSE (127.0.0.1, Bearer Auth)
┌───────────────────────────────▼─────────────────────────────────────┐
│  Sidecar — Node ESM Pi Engine (pi-engine/)                          │
│  @mariozechner/pi-ai + @mariozechner/pi-agent-core                  │
│  31 个内置服务商 · 自定义 OpenAI 兼容 · 3 类 OAuth 订阅 · Agent 管线│
└─────────────────────────────────────────────────────────────────────┘
```

| 层面 | 技术栈 |
|------|--------|
| 桌面容器与核心 | Tauri 2 + Rust 2021 + tokio + reqwest (rustls-tls) |
| 本地存储 | SQLite（`rusqlite` bundled，WAL 模式） |
| 推理与 Agent 侧车 | Node.js ESM、`@mariozechner/pi-ai`、`@mariozechner/pi-agent-core` |
| 前端界面 | Vite 6 + React 19 + TypeScript 5.8 + Tailwind CSS v4 |
| 安全边界 | 仅绑定 `127.0.0.1`，每次启动生成 `PI_ENGINE_TOKEN`，恒定时间摘要校验 |

## 核心功能

- **免登录直达工作台**：打开即进入创作界面，所有项目与凭据仅存储在本地应用数据目录。
- **Pi 统一模型与鉴权**：支持 **31 个内置服务商**（Anthropic、OpenAI、DeepSeek、Google Gemini、OpenRouter、Moonshot Kimi、MiniMax、Z.AI、xAI、Groq、Mistral 等）、**自定义 OpenAI 兼容端点**，以及 **3 类 OAuth 订阅登录**：
  - Anthropic Claude
  - OpenAI Codex（ChatGPT Plus / Pro）
  - GitHub Copilot
- **流式思考与成本账本**：实时渲染 `thinking_delta` 推理过程，支持随时中止（Abort）与续写（Continue）、跨服务商无缝交接上下文（Cross-provider Handoff），以及按任务/模型统计 Token 与费用（USD）账本。
- **8 步结构化剧本工作坊**：核心概念 → 三幕结构 → 角色设定 → 场景大纲 → 剧本初稿 → 分镜规划 → 视觉风格 → 最终定稿，支持自检、版本历史与回滚。
- **视觉资产工作台**：自动从剧本提取角色、场景、道具资产，统一风格与提示词管理。
- **Seedance 分镜管线**：支持 Phase AD 分析设计与 Unit EFG 逐单元执行，内置有界并发控制与质量校验。
- **真实图像/视频生成与结构化评审**：对接真实图/视生成服务，提供生成任务跟踪与结构化质量评审（密钥仅本地加密/脱敏存储，不回传明文）。
- **Pi Agentic Director 导演管线**：基于 `@mariozechner/pi-agent-core` 编排多步骤创作闭环，支持自动返工与人工审批闸门（Human Approval Gates）。
- **双主题编辑室界面**：支持暖纸日间模式（Warm Paper Light）与暗房剪辑室模式（Dark Editing Room）平滑切换。
- **专业导出**：
  - `.fountain` 标准剧本格式
  - 可打印 PDF 排印导出
  - UTF-8 BOM `.csv` 分镜/资产表格（Excel 中文无乱码）
  - `.cineforge.json` 完整项目归档包

## 快速开始

### 环境要求

- **Node.js** 22+（CI 基线；本地需支持 ESM 与 `node --test`）
- **Rust** 1.80+（含 `clippy`）
- **macOS** 14+ / **Windows** 10+ / **Linux**（桌面端主要验证平台为 macOS）

### 安装、开发与构建

```bash
# 1. 安装前端依赖
npm install

# 2. 安装 Pi Engine 侧车依赖
cd pi-engine && npm install && cd ..

# 3. 启动完整桌面开发模式（Vite + Rust + Pi Sidecar）
npm run dev

# 4. 仅构建前端静态产物（tsc --noEmit && vite build）
npm run build:web

# 5. 构建桌面生产安装包
npm run build

# 6. 运行 Pi Engine 单元测试
cd pi-engine && node --test

# 7. 运行 Rust 静态检查与单元测试
cd src-tauri && cargo clippy --all-targets && cargo test
```

### macOS `.dmg` 打包说明

使用 `npm run build` 构建 `.app` 后，如需要手动封装或重新生成压缩镜像，可使用系统自带的 `hdiutil`：

```bash
hdiutil create -volname "CineForge" \
  -srcfolder src-tauri/target/release/bundle/macos/CineForge.app \
  -ov -format UDZO CineForge-3.1.0.dmg
```

## 键盘快捷键

| 快捷键 | 功能 |
|--------|------|
| `⌘1–6` | 快速切换顶栏工作区视图 |
| `⌘Enter` | 触发当前视图主操作（生成 / 运行 / 提交） |
| `⌘\` | 展开或收起右侧 Pi 思考边栏（Marginalia） |
| `Esc` | 关闭弹窗或中止当前进行中的操作 |

## 目录结构

```text
.
├── .github/
│   └── workflows/
│       └── ci.yml                 # CI 工作流（pi-engine / frontend / rust-tauri）
├── pi-engine/                     # Node ESM Pi AI SDK 侧车
│   ├── server.mjs                 # 127.0.0.1 HTTP/SSE 服务（Bearer 鉴权）
│   ├── providers.mjs              # 31 内置服务商、自定义端点与密钥脱敏
│   ├── oauth.mjs                  # OAuth 登录会话管理（Claude / Codex / Copilot）
│   ├── auth-store.mjs             # 本地凭据与默认配置存储
│   ├── package.json
│   └── test/
│       └── server.test.mjs        # 侧车单元测试
├── src/                           # React 19 + TypeScript + Tailwind v4 前端
│   ├── App.tsx                    # 主工作台壳层、状态编排与快捷键
│   ├── main.tsx                   # 前端入口
│   ├── index.css                  # 双主题设计令牌与排版样式
│   ├── components/
│   │   ├── TopBar.tsx             # 顶栏导航、模型状态与主题切换
│   │   ├── EditorialPrimitives.tsx# 编辑室基础 UI 原语
│   │   └── PiMarginalia.tsx       # 右侧流式思考与费用边栏
│   ├── lib/
│   │   ├── pi.ts                  # Pi 模型/费用/思考等级工具
│   │   └── tauri.ts               # Tauri IPC 封装
│   ├── types/
│   │   └── cineforge.ts           # 前端领域类型定义
│   └── views/
│       ├── ScreenplayWorkshop.tsx     # 8 步剧本工作坊
│       ├── VisualAssetsView.tsx       # 视觉资产提取与管理
│       ├── SeedanceStoryboardView.tsx # Seedance 分镜管线
│       ├── MediaPromptsView.tsx       # 图/视提示词与生成评审
│       └── ModelsAuthView.tsx         # 模型配置、OAuth 与费用账本
├── src-tauri/                     # Tauri 2 Rust 后端
│   ├── Cargo.toml
│   ├── Cargo.lock
│   ├── tauri.conf.json
│   ├── build.rs
│   ├── capabilities/
│   │   └── default.json
│   ├── icons/
│   └── src/
│       ├── main.rs                # 桌面入口
│       ├── lib.rs                 # 命令注册与生命周期
│       ├── pi_sidecar.rs          # Pi Sidecar 进程管理与代理
│       ├── db/                    # SQLite (WAL) 初始化、表结构与 CRUD
│       ├── llm/                   # Prompt 模板与 OpenAI 兼容代理
│       ├── services/              # 剧本、资产、Seedance、媒体与评审服务
│       └── utils/                 # 步骤与 Markdown 解析工具
├── index.html
├── package.json
├── tsconfig.json
├── vite.config.ts
├── CLAUDE.md                      # 工程协作指南
└── README.md
```

## 版本与 CI

- 当前版本：**v3.1.0**（`package.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`src-tauri/tauri.conf.json` 保持一致）。
- GitHub Actions CI（[`.github/workflows/ci.yml`](./.github/workflows/ci.yml)）在推送到 `master` 及 `pull_request` 时并行执行 `pi-engine` 测试、前端类型检查与构建、macOS Rust `clippy` 与单元测试。

## License

Private — All rights reserved.
