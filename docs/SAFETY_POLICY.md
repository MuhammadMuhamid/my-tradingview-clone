# Trading safety policy (current behaviour, R26, 2026-12-21)

**Status:** current. This is the one place that states what the system does to protect money and the Shariah rule, in a page. It summarises; the detail and the code citations are in the documents linked per section. If this page and the code disagree, the code wins and this page is a bug.

Working rules for developers (no deploys, no real orders, no secrets) are in [`CLAUDE.md`](../CLAUDE.md) and [DEVELOPING.md §8](DEVELOPING.md#8-what-not-to-touch).

## 1. Where orders can come from

- **Platform decides, the Bot executes.** The Platform never holds exchange keys and never places an order; the Bot is the only process with them ([ARCHITECTURE.md](ARCHITECTURE.md)). Every exposure-increasing BUY reaches the Bot with signed, single-use Platform authority ([WEBHOOK-CONTRACT.md](WEBHOOK-CONTRACT.md)). Direct TradingView alerts can only SELL.
- **Spot only.** No futures, margin or short semantics anywhere in execution.
- **Nothing runs by default.** Platform `LIVE_RUNNER_ENABLED`, `LIVE_TEST_ENABLED` and the `*_EXECUTION_ENABLED` switches default off; the Bot defaults to `DRY_RUN=true`.

## 2. Dry run and paper

- **Bot `DRY_RUN=true`**: orders are logged and recorded as `DRY_RUN` trades, no Binance call is made. The Bot test suite forces it. Dry-run trades are kept apart from real ones (F-BOT-6/7 tests), and a halt gates a dry run exactly as it gates a live one. Turning it off requires `ENCRYPTION_KEY` and the other settings listed in the Bot README, and an explicit owner decision.
- **Platform `delivery: "paper"`**: a deployment simulates its fills (live cost model, no slippage) and sends nothing ([OPERATIONS §2](OPERATIONS.md#2-paper-mode)). Testnet: [OPERATIONS §3](OPERATIONS.md#3-binance-testnet).
- Development and agent sessions never place real, paper-exchange or testnet orders without explicit owner authorization.

## 3. Halts and limits

Two independent halts (Platform and Bot) plus a per-account halt; the operator's own exits (manual SELL, Close, Partial) are never refused. Full matrix: [OPERATIONS §1, "Platform halt and Bot halt" and "Personal halt…"](OPERATIONS.md#platform-halt-and-bot-halt-added-2026-11-09).

| Situation | BUYs | SELLs / exits | TP/SL pollers |
|---|---|---|---|
| **Explicit halt** (Platform, Bot or account) | refused | webhook/signal SELLs refused at the Bot; operator exits allowed | **stop** (touch nothing) |
| **Daily-loss halt** (a numeric loss limit latched the halt; **F-BOT-8**) | refused (they wait) | **every reduce-only exit keeps running**: TP, SL, sweeps, webhook and strategy SELLs, each clamped to the position actually held | keep running |
| Both set | explicit halt wins: touch nothing | | stop |
| Exposure / open-trade limit reached | refused | never refused by a number | keep running |

- A numeric limit never refuses an exit: that would trap the position that caused the breach. Platform `evaluateRisk` passes any SELL of a tracked long under a loss latch, and refuses a flat SELL and every BUY.
- An explicit halt over a loss latch escalates to touch-nothing, and resume re-checks the loss whenever a limit is set (Bot global and per account; Platform `/api/ops/resume`; 409 `still_breached`).
- Halting never closes positions and there is no flatten-all control (the Platform cannot place orders).
- The Platform's own realised-loss limit is disabled (it does not see fills); the Bot's daily-loss limit acts.
- Protection is a 30-second in-process Bot poll, not an exchange-resting order, so a position is unprotected while the Bot is down or explicitly halted.

## 4. Shariah gate

Detail: [SHARIAH-UNIVERSE.md "Shariah Mode"](SHARIAH-UNIVERSE.md#shariah-mode-sh-3). The gate is enforced server-side on every order path; browser disabling is only UX. The Bot applies its own final gate from the signed context.

- **Mode** is per account, default **off**. When `enforce`, a BUY needs an `ELIGIBLE` decision. `REVIEW`, `EXCLUDED`, unscreened, stale, or unresolvable identity refuses (fails closed).
- **SELL, reduce and exit are never gated**, and a status change never liquidates anything.
- **M-1, third-party automation.** With Mode ON, a BUY delivered to a 3Commas or custom receiver that is not this installation's own Bot needs a current per-deployment attestation (`TS_AUTOMATION_SPOT_LONG_V1`, step-up; scoped to delivery, symbol and a hash of the receiver; editing the URL/pair, another account, a newer statement version or revocation makes it stale; an unreadable attestation refuses). A SELL that reduces the tracked long is never refused; a SELL with no tracked long needs the attestation. It is the owner's recorded word, not verification of the receiver.
- **M-3, resting BUYs.** When Mode is turned on, the Shariah page lists the account's still-working manual LIMIT BUYs with the gate's answer for each, and the owner may cancel the selected ones (confirmation, explicit ids, audited). Never automatic. SELLs are `not_a_buy`; repeats are `already_terminal`.
- **M-4, strict compliance.** Opt-in per account (`PUT /api/shariah/compliance-policy`), **default OFF**. When ON, a decision whose age reached the hard expiry (exactly N days counts as expired), whose age is unknown, or that conflicts (same verified underlying EXCLUDED on another listing, or the account's own frozen installation decision EXCLUDED) is treated as `REVIEW` for BUYs. Classification and citations are never rewritten. Enabling it when ELIGIBLE decisions would lapse needs `confirm_lapse`. The separate advisory freshness interval never reaches the gate.
- **Known bounds.** The Bot cannot re-check strict compliance for a BUY already queued (it has no copy of the hard expiry); this is bounded by the 15-minute intent age limit and the M-3 cancel offer. Closing it needs a cross-repository contract change.

## 5. MCP and AI clients

MCP is stdio-only and runs with a per-account connection key limited to the abilities ticked when it was created; look-only by default ([MCP_CLIENTS.md](MCP_CLIENTS.md)). The AI route set contains no order, deployment, attestation, compliance-policy or resting-buy route (asserted by `r26PolicyChokepoint`), so an AI client cannot trade or change a safety setting. Its Shariah status read comes from the same gate-backed boundary as the UI.

## 6. Recovery and restoration

Database backup and restore: [OPERATIONS §5](OPERATIONS.md#5-platform-backup-and-recovery); Bot: Bot README "Backup and restore". Paired release and rollback: [OPERATIONS §7](OPERATIONS.md#7-paired-platformbot-release-and-rollback-added-2026-09-02). Restoring a development workspace: [DEVELOPING.md §10](DEVELOPING.md#10-backups-and-restoring-a-workspace).
