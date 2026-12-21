# Platform documentation: the index

This is the single index for the Platform repository and the entry point for the sibling Bot and Research repositories. Each topic has **one** owning document. Where a document and the current source disagree, the source wins. Dated files are records of what was true on their date, not instructions.

Status words used below:

| Status | Meaning |
|---|---|
| **current** | Maintained; describes the product as it behaves now. |
| **historical** | A dated record, kept for evidence. Do not follow it as an instruction and do not read it unless you are investigating that date. |
| **dormant** | Describes code that exists and is kept for reuse but is switched off or retired. Reactivation needs the owner. |
| **experimental** | Behaviour that is built but off by default, or not yet verified against the real external system. |

Agents: read [`CLAUDE.md`](../CLAUDE.md) (working rules) and then this page. Nothing under "historical" is needed to start work.

## 1. Start here (current)

| Document | Owner topic |
|---|---|
| [DEVELOPING.md](DEVELOPING.md) | Setting up a machine, clone layout, configuration, database, run/test/build commands, worktrees, taking over development. |
| [ARCHITECTURE.md](ARCHITECTURE.md) | The three systems, how a signal becomes an order, Platform components. |
| [SAFETY_POLICY.md](SAFETY_POLICY.md) | **The one statement of current trading-safety behaviour:** dry-run, halts, daily-loss rules, Shariah gate (M-1, M-3, M-4), what MCP can and cannot do. Other documents link here. |
| [OPERATIONS.md](OPERATIONS.md) | The operator console, halt controls, paper/testnet, backup and recovery, paired release, production status. Runbook for whoever holds the system. |
| [SECURITY-POSTURE.md](SECURITY-POSTURE.md) | Trust boundaries, deployment checks, remaining risk. |
| [WEBHOOK-CONTRACT.md](WEBHOOK-CONTRACT.md) | The versioned Platform-to-Bot wire contract (vendored on both sides; a test on each side fails if they diverge). |
| [Bot deployment runbook](../platform/deployment/aws/BOT-DEPLOY.md) | Deploying the execution Bot (owner only). |

## 2. Product behaviour and contracts (current)

| Document | Owner topic |
|---|---|
| [TRADING_SCENE_UI_UX_CONTRACT.md](TRADING_SCENE_UI_UX_CONTRACT.md) | The authority on how the product looks and behaves. Read before any visual change. |
| [TRADING_SCENE_OWNER_GUIDE.md](TRADING_SCENE_OWNER_GUIDE.md) | What a user can do and where (written 2026-11-01, reconciled through 2026-11-09; the in-app manual at `/getting-started` is newer for anything it covers). |
| [INDICATOR_STRATEGY_COMPATIBILITY.md](INDICATOR_STRATEGY_COMPATIBILITY.md) | What each built-in indicator/strategy computes and how far it was checked against its reference definition. |
| [ANALYSIS_DATA_SOURCES.md](ANALYSIS_DATA_SOURCES.md) | Data providers behind the instrument-analysis views, licences, what was rejected, open owner decisions, the `ANALYSIS_PERSONAL_USE` gate. |
| [ACCOUNTS.md](ACCOUNTS.md) | Per-account ownership and default-deny reach. |
| [ALERTS.md](ALERTS.md) | Notification alerts: condition families, trend gates, frequency modes. |
| [STRESS-ANALYSIS.md](STRESS-ANALYSIS.md) | Stress analysis workflow. |
| [SHARIAH-UNIVERSE.md](SHARIAH-UNIVERSE.md) | Shariah screening registry, universe sync, publication, snapshots and the exposure gate in detail. Behaviour summary: [SAFETY_POLICY.md](SAFETY_POLICY.md). |
| [COMPUTE_HELPER.md](COMPUTE_HELPER.md) | The Computer Helper (Research → Computers): install, pairing, resource limits. Supersedes the 2026-10-11 compute guide. |
| [MCP_CLIENTS.md](MCP_CLIENTS.md) | Connecting Claude Code, Codex or another MCP client (stdio), the smoke test, abilities. |

## 3. Quality, performance and parity (current, measured)

| Document | Owner topic |
|---|---|
| [WEB-QA.md](WEB-QA.md) | Desktop and mobile browser QA (`platform/frontend/qa/`). |
| [CANDLE-PERFORMANCE.md](CANDLE-PERFORMANCE.md) | Candle loading measurements (`npm run bench:candles` in `platform/backend`). |
| [TRADING_SCENE_BROWSER_PARITY.md](TRADING_SCENE_BROWSER_PARITY.md) | Method for browsing Trading Scene and TradingView side by side (capture scripts in `platform/frontend/scripts/`). |
| [PREMIUM_GOLDEN_EVIDENCE.md](PREMIUM_GOLDEN_EVIDENCE.md) | Index of surfaces accepted against TradingView Premium and the check that guards each. Current as a regression lock. |
| [BE-08-VALIDATION.md](BE-08-VALIDATION.md) | The resolved multi-timeframe merge validation; still the reference for that convention. |
| [REMEDIATION-LEDGER.md](REMEDIATION-LEDGER.md) | Findings of the 2026-08-23 audit and their disposition. **Generated** from `scripts/ledger/findings.json`; never hand-edit. |
| [CLAUDE_CHAT_BRIEF.md](CLAUDE_CHAT_BRIEF.md) | Brief to give an AI chat before writing a change prompt. Carries a 2026-11-13 snapshot, so its commit hashes are stale; its structure is still useful. |

## 4. Dormant and experimental (kept, documented, not active)

| Item | Where | Status |
|---|---|---|
| Packages and cohorts (pooled investing), Members | [PACKAGES.md](PACKAGES.md); git tag `archive/packages-members-20261218` | **dormant**, retired 2026-12-18; no reactivation without the owner. |
| Exchange-native stop/take-profit orders | `bot:backend/src/services/exchangeStops.ts`; Bot guide "Known gaps"; REMEDIATION-LEDGER `BOT-017` | **experimental**: disabled, not wired, needs Binance testnet validation. TP/SL is a 30-second Bot poll. |
| Classic Bot dashboard | removed 2026-12-18 (Bot CHANGELOG); the Bot origin serves only `/enroll` | **dormant/retired**; do not rebuild. |
| Strategy Discoverer design (V4 plan) | design documents archived outside the repositories (ask the owner) | **dormant**, design only. |
| Windows Computer Helper | [COMPUTE_HELPER.md](COMPUTE_HELPER.md) | **deferred**; macOS-only resource sampler today. |
| Third-party data sources (Coin Metrics Community, mempool.space) | [ANALYSIS_DATA_SOURCES.md](ANALYSIS_DATA_SOURCES.md) | **experimental**, private use only, off unless `ANALYSIS_PERSONAL_USE` is set. |
| Strict Shariah compliance (M-4) | [SAFETY_POLICY.md](SAFETY_POLICY.md) | built, **off by default** (owner decision pending). |

## 5. Historical records (do not follow as instructions)

| Document | What it records |
|---|---|
| [FINAL_SYSTEM_GUIDES_INDEX_2026-10-11.md](FINAL_SYSTEM_GUIDES_INDEX_2026-10-11.md), [FINAL_RELEASE_ACCEPTANCE_2026-10-11.md](FINAL_RELEASE_ACCEPTANCE_2026-10-11.md), [FINAL_SYSTEM_GUIDE_BACKTESTER_2026-10-11.md](FINAL_SYSTEM_GUIDE_BACKTESTER_2026-10-11.md), [FINAL_SYSTEM_GUIDE_SHARIAH_2026-10-11.md](FINAL_SYSTEM_GUIDE_SHARIAH_2026-10-11.md), [FINAL_SYSTEM_GUIDE_COMPUTE_HELPER_2026-10-11.md](FINAL_SYSTEM_GUIDE_COMPUTE_HELPER_2026-10-11.md) | The 2026-10-11 accepted release. The compute guide is superseded by COMPUTE_HELPER.md; the Shariah and Backtester guides are superseded where SHARIAH-UNIVERSE.md and the Research docs differ. |
| [NONVISUAL_ENGINEERING_CLOSURE_2026-10-11.md](NONVISUAL_ENGINEERING_CLOSURE_2026-10-11.md), [NONVISUAL_FRESH_REVIEW_2026-10-11.md](NONVISUAL_FRESH_REVIEW_2026-10-11.md) | Closure and review of the same release. |
| [MAHAMID_HANDOFF_2026-11-02.md](MAHAMID_HANDOFF_2026-11-02.md), [MAHAMID_HANDOFF_2026-11-09.md](MAHAMID_HANDOFF_2026-11-09.md), [MAHAMID_FINAL_HANDOFF_2026-11-09.md](MAHAMID_FINAL_HANDOFF_2026-11-09.md), [MAHAMID_RELEASE_HANDOFF_2026-11-09.md](MAHAMID_RELEASE_HANDOFF_2026-11-09.md) | Collaboration handoffs and owner decisions OD-1..OD-7 (all implemented since). |
| [SECURITY-AUDIT-2026-08-31.md](SECURITY-AUDIT-2026-08-31.md) | A dated security audit (SSRF fix, AWS cost answer). Current posture: SECURITY-POSTURE.md. |
| [TRADINGVIEW_CHART_PARITY_LEDGER.md](TRADINGVIEW_CHART_PARITY_LEDGER.md) | Chart parity ledger of 2026-09-11. |
| [archive/](archive/) | Superseded 2026-09-18 campaign handoffs. |
| [backtests/](backtests/) | Dated research write-ups and coin lists for the MSB strategies (generated results are not in Git). |
| [`../evidence/`](../evidence/TVP1_DEEP_TRADINGVIEW_CHART_PARITY.md) | TVP1..TVP5 TradingView-parity engineering evidence. |
| [`../CLAUDE_HANDOFF.md`](../CLAUDE_HANDOFF.md) | A July 2026 handover; its own banner lists what is wrong in it. |
| Root `*.pine` files, `SR_Trend_v5_Claude_Briefing_Manual.md`, `3commas_alert_message_template.json`, `untitled folder/` | Strategy-development material from before the repository split. Not run by the application; some Pine files are read by tests, so do not move them without grepping first. |

## 6. Other repositories and the workspace

| Where | Entry point |
|---|---|
| Bot (`trading-scene-bot`) | `README.md`, then `bot:docs/BOT_COMPLETE_GUIDE.md` (complete reference), `CHANGELOG.md` (what changed, newest first). |
| Research (`trading-scene-research`) | `README.md`, then `docs/README.md` (Backtester controller, methodology, cost models, pattern science). |
| In-app manual | `/getting-started`; topics in `platform/frontend/app/getting-started/topics.ts`; `platform/frontend/tests/manualTopics.test.ts` fails when a control the manual names is renamed. |
| Docs checks | `bash scripts/ci/check-docs.sh` (internal links and file citations in the current documents above). |

Recovery of a development workspace (git bundles of every ref, database dump, non-Git configuration archive, and the steps to restore each) is recorded in the owner's private workspace archive, not in these repositories. [DEVELOPING.md §10](DEVELOPING.md#10-backups-and-restoring-a-workspace) describes what exists and how to ask for it.
