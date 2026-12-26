# CineForge 创剧 v3.4.0

从剧本到成片的桌面级 AI 创作工作室。基于 **Tauri 2 + SQLite (WAL) + 受控 Node ESM Pi AI SDK Sidecar + React 19** 构建，采用 **Stitch Option 3 — Quiet Daylight Editorial Studio** 双主题设计（暖纸日间模式 / 暗房剪辑室夜间模式）。

## 架构总览

```text
┌─────────────────────────────────────────────────────────────────────┐
│  Frontend — Vite + React 19 + TypeScript + Tailwind v4              │
│  导演工作台 · 全片总览 · 剧本与角色抽屉 · 导出与归档                │
└───────────────────────────────┬─────────────────────────────────────┘
                                │ Tauri IPC / Events
┌───────────────────────────────▼─────────────────────────────────────┐
│  Core — Tauri 2 (Rust 2021) + SQLite (WAL)                          │
│  命令注册 · 项目、分镜与媒体记录持久化 · 归档导入导出               │
│  PiSidecar 生命周期管理（127.0.0.1 + Bearer Token 鉴权）            │
└───────────────────────────────┬─────────────────────────────────────┘
                                │ HTTP + SSE (127.0.0.1, Bearer Auth)
┌───────────────────────────────▼─────────────────────────────────────┐
│  Sidecar — Node ESM Pi Engine (pi-engine/)                          │
│  @mariozechner/pi-ai + @mariozechner/pi-agent-core                  │
│  pi-ai 内置服务商 · OpenAI 兼容端点 · OAuth 订阅 · Agent 管线 · 图视│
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

- **开始页**：写下片名、梗概、时长和类型，可以先生成剧本、一步生成全片，或直接自己写；也能打开近期作品、导入工程归档。
- **导演工作台**：左边按场次写剧本，用一句话让 AI 改写、续写或润色当前场；右边是本场的角色、场景与分镜卡片。每张分镜卡可以改提示词，并生成首帧图和视频。
- **视频生成**：可以用分镜的首帧图开头（“首帧驱动”，默认），也可以只用提示词（“纯文生”）。生成时间再长也会一直跟进；关掉应用后，下次打开这个项目会接着查询。完成的视频会下载到本机，优先播放本地文件，在线链接过期也能看。
- **取消生成**：图片和视频都能随时取消，取消后不会再冒出来。如果上游没有接受取消，应用会提示它可能仍在生成并计费。
- **全片总览**：按场次横向查看全部分镜与已生成的画面，可直接打印或导出。
- **历史与草稿抽屉**：从故事核到终稿的八步稿件，每步都有版本记录，可以恢复旧版本。
- **角色与场景抽屉**：维护角色、场景、道具的设定和视觉提示词，可让 AI 从剧本重新提取，也可生成参考图。
- **五阶段 Agent 管线**：剧本 → 评审 → 视觉资产 → 分镜 → 画面提示词。评审不到 82 分时自动返工，最多两轮；每个阶段都等人工确认后再继续。完成后作为新项目导入工作台，画面提示词写在每个分镜的备注里。
- **模型与账号**：pi-ai 内置服务商、自定义 OpenAI 兼容端点，以及 Anthropic、OpenAI Codex、GitHub Copilot 三种 OAuth 登录；按服务商统计 Token 与费用。生图和视频接口单独配置。
- **导出**：
  - `.fountain` 标准剧本
  - 通过系统打印另存为 PDF
  - 带 UTF-8 BOM 的分镜 `.csv`（Excel 打开中文不乱码）
  - `.cineforge.json` 工程归档

## 数据存放

所有数据都在本机的应用数据目录里，应用没有自己的服务器；只有调用你配置的模型和图视接口时，才会把内容发出去。

| 位置 | 内容 |
|------|------|
| `cineforge.db` | SQLite：剧本任务、角色与场景、分镜、图片与视频记录、用量 |
| `screenplay-projects/*.json` | 每个项目一个文件，保存八步稿件与版本，以这里的剧本为准 |
| `pi-engine/pi-auth.json` | 模型账号、API Key 与默认设置，仅当前用户可读写，未加密 |
| `pi-engine/generated-media/` | 下载到本地的图片和视频，以及视频任务记录 |

界面只能直接读取其中的 `videos/` 文件夹，用来播放视频；图片存在数据库里。

### 工程归档

- 归档包含项目信息、八步稿件与版本、剧本、角色与场景、分镜、图片，以及视频记录和它的在线链接。
- 归档**不包含视频文件**，也不包含本机路径和密钥。导入后，视频只有在线链接还有效时才能播放。
- 导入会新建一个项目，不会覆盖已有项目；归档文件上限 200 MB。

## 快速开始

### 环境要求

- **Node.js** 22+（与 CI 一致）。打包后的应用也要用本机的 Node 运行侧车，可用环境变量 `CINEFORGE_NODE_BIN` 指定路径。
- **Rust** stable（含 `clippy`）
- **macOS**：桌面端只在 macOS 上检查和验证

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

# 6. 运行前端单元测试
npm test

# 7. 运行 Pi Engine 单元测试
(cd pi-engine && node --test)

# 8. 运行 Rust 静态检查与单元测试
(cd src-tauri && cargo clippy --all-targets -- -D warnings && cargo test)
```

### macOS `.dmg` 打包说明

使用 `npm run build` 构建 `.app` 后，如需要手动封装或重新生成压缩镜像，可使用系统自带的 `hdiutil`：

```bash
hdiutil create -volname "CineForge" \
  -srcfolder src-tauri/target/release/bundle/macos/CineForge.app \
  -ov -format UDZO CineForge-3.4.0.dmg
```

## 键盘快捷键

macOS 用 `⌘`，其他系统用 `Ctrl`。

| 快捷键 | 功能 |
|--------|------|
| `⌘K` | 打开或关闭命令面板 |
| `⌘1` / `⌘2` | 切换到工作台 / 全片总览 |
| `⌘\` | 打开或关闭历史与草稿抽屉 |
| `⌘,` | 打开模型与账号设置 |
| `⌘Enter` | 在开始页的梗概框里生成剧本 |
| `⌘S` | 在历史与草稿抽屉的编辑框里保存 |
| `Enter` | 在 AI 修改指令框里发送 |
| `Esc` | 关闭当前弹窗、抽屉或大图 |

## 目录结构

```text
.
├── .github/workflows/ci.yml   # 三项 CI：pi-engine、frontend、rust-tauri
├── src/                       # React 前端
│   ├── App.tsx                # 工作台外壳：状态、快捷键、各流程的编排
│   ├── index.css              # 双主题设计令牌
│   ├── components/            # 开始页、工作台、总览、抽屉、弹窗与分镜卡片
│   ├── lib/                   # 不含 React 的逻辑，单元测试放在同名 .test.ts 里
│   │   ├── tauri.ts           # 全部 Tauri 命令的封装
│   │   ├── script-store.ts    # 剧本保存队列
│   │   └── storyboard-store.ts# 分镜保存队列，以及旧版本地分镜的迁移
│   └── types/                 # 前端共用类型
├── pi-engine/                 # Node 侧车：模型、OAuth、Agent 管线、图视生成
│   ├── server.mjs             # 127.0.0.1 HTTP/SSE 入口
│   └── test/                  # node --test 单元测试
├── src-tauri/                 # Tauri 2 / Rust 后端
│   ├── tauri.conf.json        # 窗口、打包与资源
│   ├── capabilities/          # 前端可用的 Tauri 权限
│   └── src/
│       ├── lib.rs             # 命令注册与生命周期
│       ├── pi_sidecar.rs      # 侧车进程的启动、鉴权、转发与关闭
│       ├── db/                # SQLite 表结构、读写与归档
│       └── services/          # 项目文件存取与各业务服务
├── dist/                      # 随版本提交的前端构建产物
├── CLAUDE.md                  # 工程协作指南
└── README.md
```

## 版本与 CI

- 当前版本：**v3.4.0**（`package.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`src-tauri/tauri.conf.json` 保持一致）。
- GitHub Actions CI（[`.github/workflows/ci.yml`](./.github/workflows/ci.yml)）在推送到 `master` 及 `pull_request` 时并行执行 `pi-engine` 测试、前端单元测试与类型检查和构建、macOS Rust `clippy` 与单元测试。

## License

Private — All rights reserved.
