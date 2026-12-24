# CLAUDE.md

Engineering guide for **CineForge（创剧）v3.1.0** — a Tauri 2 desktop studio for going from screenplay to visual storyboard, generated media, and professional exports.

> User-facing overview: [README.md](./README.md)

## Repository Layout

```text
.
├── .github/workflows/ci.yml   # 3-job CI: pi-engine, frontend, rust-tauri
├── pi-engine/                 # Managed local Node ESM sidecar (@mariozechner/pi-ai + pi-agent-core)
│   ├── server.mjs             # Loopback HTTP/SSE server (Bearer token auth)
│   ├── providers.mjs          # 31 built-in providers + custom OpenAI-compatible + secret redaction
│   ├── oauth.mjs              # OAuth session manager (Anthropic, OpenAI Codex, GitHub Copilot)
│   ├── auth-store.mjs         # Local credential/defaults persistence
│   └── test/                  # node --test unit tests
├── src/                       # Vite + React 19 + TypeScript + Tailwind v4 frontend
│   ├── App.tsx                # Direct workspace shell, shortcuts, Pi state orchestration
│   ├── index.css              # Dual-theme design tokens (warm paper light & dark editing room)
│   ├── components/            # TopBar, EditorialPrimitives, PiMarginalia
│   ├── lib/                   # Tauri IPC wrappers, Pi helpers, Fountain/PDF/CSV/archive exports
│   ├── types/                 # Shared TypeScript interfaces
│   └── views/                 # Screenplay, Visual Assets, Seedance, Media Prompts, Pipeline, Models & Auth
└── src-tauri/                 # Tauri 2 Rust core + SQLite (WAL)
    ├── Cargo.toml             # Rust crate metadata & dependencies
    ├── tauri.conf.json        # Window, bundle, resources (../pi-engine), frontendDist (../dist)
    ├── capabilities/          # Tauri capability permissions
    └── src/
        ├── main.rs            # Desktop binary entry
        ├── lib.rs             # Tauri command registration & app lifecycle
        ├── pi_sidecar.rs      # Spawns, authenticates, proxies, and shuts down pi-engine
        ├── db/                # SQLite WAL init, schema, CRUD
        ├── llm/               # Prompt templates & OpenAI-compatible proxy helpers
        ├── services/          # Screenplay, assets, Seedance, media generation/review, agentic pipeline
        └── utils/             # Parsers & helpers
```

## Dev / Test / Build Commands

Run commands per layer:

```bash
# 1. Pi Engine sidecar (Node 22+)
cd pi-engine
npm ci                # or npm install
node --test           # unit tests

# 2. Frontend (Vite + React 19 + TS + Tailwind v4)
npm ci                # or npm install (repo root)
npm run dev:web       # Vite dev server only
npm run build:web     # tsc --noEmit && vite build

# 3. Rust / Tauri 2 backend
cd src-tauri
cargo check
cargo clippy --all-targets -- -D warnings
cargo test

# Full desktop app
npm run dev           # Tauri dev (starts Vite + Rust + managed pi-engine sidecar)
npm run build         # Production Tauri bundle
```

### macOS `.dmg` Packaging Note

If Tauri's bundler skips DMG creation or needs a manual image, package the built `.app` with `hdiutil`:

```bash
hdiutil create -volname "CineForge" \
  -srcfolder src-tauri/target/release/bundle/macos/CineForge.app \
  -ov -format UDZO CineForge-3.1.0.dmg
```

## Key Engineering Invariants

1. **Loopback-only authenticated sidecar**: `pi-engine` MUST bind strictly to `127.0.0.1` and require `Authorization: Bearer <PI_ENGINE_TOKEN>` verified via constant-time SHA-256 `timingSafeEqual`. `PiSidecar` generates the per-process token and shuts down the child process on `tauri::RunEvent::Exit`.
2. **Zero secrets committed or logged**: Never commit `.env`, API keys, OAuth tokens, or `node_modules/`. Never return raw API keys/secrets from Tauri IPC responses (return masked/configured flags only), and sanitize secrets from error messages and logs.
3. **Never hold `Mutex<Connection>` across `.await`**: Scope SQLite locks tightly inside synchronous blocks (e.g., `with_db`) and drop the guard before any async IPC, HTTP, or sidecar call.
4. **Dual-theme CSS token discipline**: Follow **Stitch Option 3 — Quiet Daylight Editorial Studio** tokens defined in `src/index.css`. Use semantic CSS variables (`--color-paper`, `--color-paper-muted`, `--color-surface`, `--color-border`, `--color-ink`, `--color-ink-muted`, `--color-accent`, status tokens) so both warm paper light and dark editing room themes stay legible. Avoid hardcoding light-only hex colors in views or primitives.
5. **Tauri JS/Rust minor version alignment**: Keep `@tauri-apps/api`, `@tauri-apps/cli`, and `@tauri-apps/plugin-*` minor versions in `package.json` aligned with the corresponding `tauri` and `tauri-plugin-*` crates in `src-tauri/Cargo.toml`.
6. **Release version parity**: Keep the version string (`3.1.0`) synchronized across `package.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, and `src-tauri/tauri.conf.json`.
7. **Bounded concurrency & human gates**: Seedance batch runs must use bounded concurrency with quality checks; Pi Agentic Director pipelines must preserve explicit human approval gates before advancing critical stages.

## CI

`.github/workflows/ci.yml` runs on `push` to `master` and on `pull_request` with 3 parallel jobs: `pi-engine` (`node --test`), `frontend` (`npm run build:web`), and `rust-tauri` (`macos-latest`, `cargo clippy --all-targets -- -D warnings && cargo test`).
