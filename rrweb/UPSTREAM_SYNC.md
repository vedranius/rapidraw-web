# Keeping rapidraw-web 1:1 with RapidRAW

rapidraw-web is RapidRAW (`CyberTimon/RapidRAW`, branch `main`) plus three layers that upstream does not have:
the web layer (`rrweb/`), the AI layer (AI Style, AI Editor, MCP server: `src/agent/`, `src-tauri/src/style_profile.rs`,
`src-tauri/src/rrweb_tools.rs`, `rrweb/relay/`) and a few small hooks inside upstream files.

`.github/workflows/rrweb-sync.yml` merges `upstream/main` every day:

1. A clean merge is checked first (TypeScript, MCP relay tests, `cargo check`). Only a merge that passes goes to `main`.
2. Locale files are merged by `rrweb/merge-locales.mjs` (upstream wins on shared keys, our extra keys stay).
3. Any other conflict, or a merge that does not build, goes to the branch `upstream-sync`. If the secret
   `CLAUDE_CODE_OAUTH_TOKEN` is set (`claude setup-token`, it uses the Claude subscription, never the API), Claude Code
   resolves it with the rules below and opens a pull request. Otherwise an issue "Upstream merge konflikt" is opened.
4. Pull requests from `upstream-sync` are merged with a **merge commit**, never squashed, or the next sync conflicts again.

## Rules for resolving a conflict

- Upstream wins. Take upstream's version of every upstream feature, API, rename and refactor, then re-apply our hook on
  top of it in the smallest form. Do not keep an older copy of something upstream rewrote (e.g. culling, metadata undo).
- Our additions to upstream files must stay small and additive (a field with `#[serde(default)]`, one extra call,
  one extra prop) so they survive the next upstream change. Fork-only logic lives in fork-only files.
- When upstream renames or changes a function our code calls, update our call sites, not upstream's function.
- When upstream removes something we relied on, adapt our layer to upstream's replacement and note it in
  `rrweb/CHANGELOG.md` under the next version.
- Keep the MCP server's public tool names and parameters stable; adapt the relay (`rrweb/relay/mcp.mjs`) to the new
  bridge commands instead.
- Check: `npx tsc --noEmit`, `npm run lint`, `node --test rrweb/relay/*.test.mjs rrweb/relay/test/*.test.mjs`,
  `cd src-tauri && cargo check --lib --tests`.

## Merges done by hand

- 2026-12-17 (web 1.19.0): RapidRAW v1.7.3 + 112 commits. Upstream rewrote culling (face/eyes aware, review view),
  metadata (hierarchical keywords, label, undoable library actions, no XMP sidecar sync) and thumbnail JPEG encoding.
  Taken from upstream: culling, culling modal, library undo, thumbnail encoder. Kept on top: `includeScores` in
  culling (MCP ranking), denoise in MCP previews, fast-export denoise, AI Style keyword matching.
- 2026-12-22 (after web 1.20.0): 39 commits. One conflict: upstream split the thumbnail cache key into `thumbnail_adjustments` and
  `thumbnail_cache_key`; kept ours only as `pub(crate)` on `compute_thumbnail_cache_hash` (used by style_profile.rs).
