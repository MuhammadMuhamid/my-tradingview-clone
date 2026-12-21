## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:
- For codebase questions, first run `graphify query "<question>"` when graphify-out/graph.json exists. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).

## Documentation map

`docs/README.md` is the single index (every document with its status: current, historical, dormant, experimental). Setup and commands: `docs/DEVELOPING.md`. Current trading-safety behaviour (dry run, halts, daily-loss exits, Shariah gate): `docs/SAFETY_POLICY.md`. Do not read historical documents to start work.

## UI / UX — read before changing anything visual

`docs/TRADING_SCENE_UI_UX_CONTRACT.md` is the authority on how this product
looks and behaves: tokens, density, the control-state grammar, the symbol
display policy, and which rules have tests.

It documents CURRENT INTENT. Where it and an older screenshot, branch, comment
or test disagree, the contract and the current production state win. Do not
revert a decision in it because older code did it differently — in particular:

- the symbol control shows a TICKER, never a canonical `instrument:v1:…` id;
- selection is a neutral chip, never accent blue;
- the toolbar row is 38px, dropdown rows 40px, context-menu rows 32px;
- provider/fixture error strings are never primary page copy;
- unique pages (Research, Shariah, Screener, Optimizer) use the same shared
  primitives in `components/ui.tsx` as the chart workstation.

## Controlling mission and working rules (OWNER17 · mission v2.0 · 2026-12-17)

- **Authority.** The owner's controlling mission v2.0 (2026-12-17) is kept in the private campaign records, not in this repo; ask the owner/integrator for it. Order: latest explicit owner decisions → earlier compatible decisions → verified implementation/evidence → historical plans and audits (reference only). Older contradictory instructions in this repo are historical.
- **Capability propagation.** Before changing a capability, find its existing consumers. Reuse existing identity, catalogue, adapters, engines, persistence and components; prove each affected consumer, or record why it is incompatible and what the user sees. Expose → connect → fix → simplify → extend. A new layer, engine, queue or service needs a demonstrated reason, and owner approval if material.
- **Never weaken** numerical/financial correctness (no lookahead, no invented bars, honest refusals), account isolation and ownership, auth/MFA/step-up, trading protections, Shariah enforcement or provider rights. Remove a validator only with a regression proving the new contract; never skip or delete tests to get green.
- **Safety.** No push, deploy, production access, production/shared-DB migrations, real/paper/testnet orders, paid services or credential changes without explicit owner authorization. Never read or print secrets, `.env` values, keychains or private DB rows. Work on a branch with local commits; financial, auth/isolation, execution, Shariah, worker-security and cross-repo contract changes get an independent review before integration.
- **Evidence.** A unit test, queued job or green badge is not acceptance of a user journey. Label fixture vs real provider vs browser vs human evidence.
- **Portable development.** No hard-coded personal machine paths in shared runtime/build/test defaults (Windows/WSL developers use the same repos). Setup and takeover: `docs/DEVELOPING.md`.
- **Product direction (settled).** One ordinary personal account type with equal functionality: build per account/device (ownership, quotas, limits); add no new administrator-vs-standard tiers or labels, and remove an existing operator-only gate only once per-account ownership is proven. Research, backtests and Stress belong to each account and are isolated; heavy research runs on the owner's/user's own computers, never as hosted heavy execution. Packages and Members are retired (`docs/PACKAGES.md`, historical; no reactivation without owner approval). Trading → Execution Bot is the ordinary Bot UI; the standalone Classic Bot dashboard is retired after the parity check, so do not extend it.
- **Node 26.** Start every Platform backend/engine process with `--no-maglev` (V8 Maglev miscompiles engine code on 26; `src/runtime/v8Mitigation.ts`); it cannot go in `NODE_OPTIONS`.
