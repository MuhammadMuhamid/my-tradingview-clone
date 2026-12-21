# Platform documentation

Index of the documents in this directory (plus a few that live beside the code). Each document carries its own status line; where a document and the current source disagree, the source wins. Dated files are records of what was true on their date, not instructions.

## Start here

- [DEVELOPING.md](DEVELOPING.md) — setting up a development machine (Windows/WSL2, Linux or macOS) for the Platform, Bot and Research repositories.
- [ARCHITECTURE.md](ARCHITECTURE.md) — how the system is put together.
- [OPERATIONS.md](OPERATIONS.md) — controls, runbook and production state for whoever is holding the system. [BOT-DEPLOY.md](../platform/deployment/aws/BOT-DEPLOY.md) is the Bot deployment runbook.
- [SECURITY-POSTURE.md](SECURITY-POSTURE.md) — current security overview and trust boundaries.
- [CLAUDE_CHAT_BRIEF.md](CLAUDE_CHAT_BRIEF.md) — brief to give an AI chat before writing a change prompt.

## Product behaviour and contracts

- [TRADING_SCENE_UI_UX_CONTRACT.md](TRADING_SCENE_UI_UX_CONTRACT.md) — accepted interface behaviour; the authority on look and feel.
- [TRADING_SCENE_OWNER_GUIDE.md](TRADING_SCENE_OWNER_GUIDE.md) — what a user can do, where, and how much of it was verified (dated 2026-11-01).
- [INDICATOR_STRATEGY_COMPATIBILITY.md](INDICATOR_STRATEGY_COMPATIBILITY.md) — what each built-in indicator/strategy computes and how far it was checked against its reference definition.
- [ANALYSIS_DATA_SOURCES.md](../platform/docs/ANALYSIS_DATA_SOURCES.md) — data sources behind the instrument-analysis views, what was rejected, and open owner decisions.
- [ACCOUNTS.md](ACCOUNTS.md), [ALERTS.md](ALERTS.md), [WEBHOOK-CONTRACT.md](WEBHOOK-CONTRACT.md) (Platform-to-Bot wire boundary), [STRESS-ANALYSIS.md](STRESS-ANALYSIS.md) — operator workflows and contracts.
- [SHARIAH-UNIVERSE.md](SHARIAH-UNIVERSE.md) — Shariah screening registry, universe sync and exposure enforcement.
- [MCP_CLIENTS.md](MCP_CLIENTS.md) — connecting Claude Code, OpenAI Codex CLI or another MCP client to an account (stdio), the smoke test, and what each ability allows.
- [COMPUTE_HELPER.md](COMPUTE_HELPER.md) — the Computer Helper (Research → Computers); supersedes the 2026-10-11 compute guide.

## Quality, performance and parity

- [WEB-QA.md](WEB-QA.md) — desktop and mobile QA (see `platform/frontend/qa/`).
- [CANDLE-PERFORMANCE.md](CANDLE-PERFORMANCE.md) — candle loading measurements (`npm run bench:candles` in `platform/backend`).
- [TRADING_SCENE_BROWSER_PARITY.md](TRADING_SCENE_BROWSER_PARITY.md) — method for browsing Trading Scene and TradingView side by side; the capture scripts live in `platform/frontend/scripts/`.
- [TRADINGVIEW_CHART_PARITY_LEDGER.md](TRADINGVIEW_CHART_PARITY_LEDGER.md) — chart parity ledger (2026-09-11).
- [REMEDIATION-LEDGER.md](REMEDIATION-LEDGER.md) — generated from `scripts/ledger/findings.json`; do not hand-edit.

## Historical records (not current instructions)

- [PACKAGES.md](PACKAGES.md) — investor packages/cohorts; retired for now (2026-12-18), kept as the record of what was built.
- Release guides of 2026-10-11, indexed by [FINAL_SYSTEM_GUIDES_INDEX_2026-10-11.md](FINAL_SYSTEM_GUIDES_INDEX_2026-10-11.md); the compute guide in that set is superseded by COMPUTE_HELPER.md.
- Handoffs and audits: [MAHAMID_FINAL_HANDOFF_2026-11-09.md](MAHAMID_FINAL_HANDOFF_2026-11-09.md), [MAHAMID_HANDOFF_2026-11-09.md](MAHAMID_HANDOFF_2026-11-09.md), [MAHAMID_RELEASE_HANDOFF_2026-11-09.md](MAHAMID_RELEASE_HANDOFF_2026-11-09.md), [MAHAMID_HANDOFF_2026-11-02.md](MAHAMID_HANDOFF_2026-11-02.md), [SECURITY-AUDIT-2026-08-31.md](SECURITY-AUDIT-2026-08-31.md), [BE-08-VALIDATION.md](BE-08-VALIDATION.md), [PREMIUM_GOLDEN_EVIDENCE.md](PREMIUM_GOLDEN_EVIDENCE.md), the `NONVISUAL_*_2026-10-11.md` closure/review files, and [archive/](archive/).

The in-app manual is the `/getting-started` page; its topics are in `platform/frontend/app/getting-started/topics.ts`, and `tests/manualTopics.test.ts` fails when a control the Manual names is renamed.
