# AGENTS.md — `dsh-tako` Engineering Contract

> `CLAUDE.md` and `AGENTS.md` must remain byte-for-byte identical (`<= 100` lines).

`dsh-tako` is a Cordis plugin for the official DeepSeek Harness (`@deepseek-ai/dsh`, Node.js `>= 22`) that syncs the live Tako chat model catalog (`GET https://tako.shiroha.tech/api/pricing`), registers an OpenAI-compatible `providers.tako` entry in `llm-pi-ai`, provides browser/API-key sign-in, and injects the Web UI sidebar console, quota footer, and image generation tool.

## 1. Architecture & Hard Invariants

1. **Delegate Transport to Official `dsh`**:
   - Never re-implement LLM chat streaming, retry, or credential storage adapters inside this plugin; write normalized provider metadata into `llm-pi-ai` (`providers.tako`) and let upstream `dsh` handle execution.
2. **Catalog Filtering & Context Window Rules (`src/`)**:
   - Keep only chat-capable OpenAI-compatible models; filter out pure image/audio/video/music/search endpoints, `jev-*`, and Claude-Code-only restricted models.
   - Prefer structured `context_window` / `context_length` fields over capacity tags (`272K`, `400K`, `1M`), ignore parameter-count tags (`31B`), and preserve explicit text-only detection (`TextOnly` / `NoVision` / `input_modalities` without `image`).
   - Never copy directory `max_output_tokens` into `TakoModel.maxTokens` (`llm-pi-ai` treats per-model `maxTokens` as a per-request output reservation subtracted from `contextWindow` by `compaction-basic`; see `decisions/ADR-0001-omit-catalog-max-tokens.md`); honor `maxTokens` only from explicit user `overrides`.
3. **Browser Client Bundle Constraints (`client/client.js`)**:
   - `dsh` loads `client/client.js` as a classic browser `<script>`, **NOT** an ES module: **never** use `import.meta`, top-level `import`/`export`, or Node-only globals inside `client/`.
   - Serve custom UI icons via inline SVG / data URLs so packaged `.tgz` installs render without broken static asset paths.
4. **Release & Security Discipline**:
   - Never commit API keys, internal hostnames, or user tokens.
   - Never move or overwrite an existing published Git release tag; ship fixes with a fresh semver bump.

## 2. Key Paths & Verification Gate

- `src/`: Node/Cordis plugin entry, catalog sync, auth flow, quota polling, and image tool registration (compiled to `lib/`).
- `client/client.js` & `cordis.patch.yml`: Web UI sidebar console, quota bar, and bundle patch config.
- `tests/` & `scripts/e2e/`: Vitest unit suite and end-to-end tarball verification.
- `decisions/ADR-*.md`: Append-only Architecture Decision Records documenting rejected approaches (`Why Not`).

Run the full pre-publish gate before opening or merging any PR:

```bash
npm run typecheck && npm test && npm run build
```
