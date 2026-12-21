# Trading Scene — Computer Helper (Research → Computers)

Status: current (R26, 2026-12-21; re-verified on this Mac with real helper processes — §9). Supersedes `docs/FINAL_SYSTEM_GUIDE_COMPUTE_HELPER_2026-10-11.md`,
which describes the retired Python/mTLS helper of the old `research` repository and is historical only.

The Computer Helper lets **your own computers** run **your** research — backtests, optimizations
(settings searches, native and Pine), Stress analyses and (optionally) research recipes — for your
Trading Scene account. Heavy research is meant to run on the account's own computers, not on a
hosted server. A helper is a *worker only*: it connects **out** to the Platform, takes a run queued
by its own account, computes it with the same engine the Platform uses, and sends the result back.
It opens no port and holds no database address, exchange key or other secret.

Code: `platform/backend/src/compute/deviceMain.ts` (entry point), `deviceRunner.ts` (claim/heartbeat/
result loop), `wire.ts` (bit-exact transport), `deviceJobs.ts` (server side), `api/routes/compute.ts`
(routes), `frontend/components/research/ComputersPanel.tsx` (Research → Computers).

---

## 1. Distribution and versions — what exactly you install

There is **no separate installer or binary**. The helper is the Platform's own backend code, started
with `npm run compute-device`. A helper is therefore "versioned" by the **git commit of the platform
repository** it runs from, and it must run the **same engine** as the Platform it connects to:

* The Platform and every helper compute an *engine fingerprint* from the engine source files
  (`src/engine/**`, plus `src/pine/**` for the Pine engine; `engine/engineIdentity.ts`,
  `pine/pineIdentity.ts`). Any change to those files — e.g. tonight's R25 Pine interpreter and native
  worker changes — gives a new fingerprint.
* A helper whose native engine differs is **refused** on its first claim (HTTP 409 `engine_mismatch`),
  logs *"This computer runs a different version of the Trading Scene engine …"* and **exits with code 2**.
  Research → Computers then shows it as **incompatible**. Results computed on another engine are never
  mixed into a search: the Platform also re-checks the engine stated with every result.
* A helper whose native engine matches but whose **Pine** engine differs keeps taking native runs but
  is never given Pine search settings. It logs once *"this computer's Pine engine differs from the site's:
  it takes native runs only …"*, and the search page says Pine settings wait for a computer on this site's
  Pine engine. Research → Computers shows it idle/busy (its native engine matches) with *"Pine engine differs
  (native runs only)"* on its detail line. Update it to take Pine settings too.
* Node.js is **not** part of the fingerprint. Every claim answer carries the site's Node major (`siteNode`); a
  helper on another major logs once *"this computer runs a different Node.js major version from the site's …"*
  (it keeps working: its results are still checked against the engine identity it reports, and each accepted
  result records the computer's and the site's Node major in `computedOn.node` — but install the site's Node version).
* Compare by eye: Research → Computers prints *"Engine on this site: native:… · pine:…"*; a helper prints
  the same words in its first `"computer started"` log line (`"engine": "native:… · pine:…"`).

**Update path:** on the helper computer, check out the same commit/tag as the Platform
(`git fetch && git checkout <the Platform's commit>`), run `npm ci` in `platform/backend`, and restart
the helper (`compute-device-service.sh stop && … start`, or Ctrl-C and start again). Nothing else changes:
its key and service file stay as they are.

## 2. Supported systems (be exact)

| System | Status | How |
|---|---|---|
| macOS (Apple silicon / Intel) | **Supported, verified on this Mac** (same-Mac processes) | Terminal, or user launch agent via `platform/scripts/compute-device-service.sh` |
| Linux with systemd (user session) | **Supported** (service file rendered and dry-run tested; not run on a physical Linux box tonight) | Terminal, or `systemctl --user` unit via the same script |
| Windows 10/11 via **WSL 2** (Ubuntu, systemd enabled) | Supported as Linux | Inside WSL, exactly as Linux |
| Windows native (PowerShell/cmd) | **Not supported** | no service script; the key-file permission check is skipped on win32, so a key file is not protected the same way; use WSL 2 |
| Big-endian machines | Refused | the bit-exact wire format needs little-endian (`wire.ts`) |

## 3. Prerequisites (helper computer)

* Node.js, the **same major version as the Platform** (the repo's `.nvmrc` says 22; the development
  Macs run Node 26 — the `compute-device` script already starts Node with `--no-maglev`, which Node 26
  needs for correct engine arithmetic). The Node version is not part of the engine fingerprint, so
  keep it the same as the Platform's (`node --version` on both); the helper warns once if the majors differ (§1).
* git, and a checkout of the platform repository at the Platform's commit; `npm ci` in `platform/backend`.
* Network access **out** to the Platform's **backend** port: an `https://` address, or `http://127.0.0.1` / `localhost`
  on the same computer (or through an SSH tunnel, §8). The backend listens on `PORT` (4000 by default; the
  local preview stack uses 4100). Plain `http://` to another host is refused —
  the helper will not send its key unencrypted.
* No database, no `.env`, no exchange keys. The helper reads only the variables in §5.

## 4. Secure pairing ("Connect a computer")

1. On the Platform, open **Research → Computers**, give the computer a name, confirm with your password
   or authenticator code (a fresh step-up confirmation; with sign-in turned off locally there is none).
2. The key (`tsk_…`) is shown **once**. On the helper computer save it to a file only you can read:
   `(umask 077; mkdir -p "$HOME/.trading-scene" && pbpaste > "$HOME/.trading-scene/device-token")`
   (Linux: paste with your clipboard tool or an editor; then `chmod 600` the file). The helper refuses a
   key file readable by others (macOS/Linux).
3. What the key can do: it carries **only** the `compute:device` scope. It reaches only
   `POST /api/compute/claim`, `/jobs/:id/{heartbeat,result,release}` and `/recipes/:id/{heartbeat,result,release}`.
   It cannot read the Computers list, backtests, settings, "who am I" routes, place orders or see any
   other account's work (verified: 403 `not_available_to_computer`). The server stores only its hash.
   It expires after 90 days; "sign out everywhere" or a password change ends it; at most 10 computers
   per account.
4. What the helper receives: a run's inputs (strategy, parameters, candles as raw doubles) and nothing
   else — never exchange credentials, webhook secrets, or other users' data.

## 5. Start, stop, limits

From `platform/backend` on the helper computer:

```sh
TRADING_SCENE_URL=https://your-platform \
TRADING_SCENE_DEVICE_TOKEN_FILE="$HOME/.trading-scene/device-token" \
COMPUTE_DEVICE_LANES=2 npm run compute-device
```

| Variable | Meaning (default) |
|---|---|
| `COMPUTE_DEVICE_LANES` | runs at once on this computer (1; capped by `BACKTEST_MAX_CONCURRENT_RUNS`) — the main **CPU limit** |
| `BACKTEST_MAX_CONCURRENT_RUNS` | this computer's worker-thread pool (min(2, cores)) |
| `NATIVE_WORKER_HEAP_MB`, `NATIVE_RUN_TIME_BUDGET_MS` | memory/time ceiling of one run here; reported to the Platform, which then sends only runs that fit |
| `COMPUTE_DEVICE_INPUT_CACHE_MB` | candle columns kept between settings of one search (64; 0 = off) — later settings arrive in KB instead of MB |
| `COMPUTE_DEVICE_STOP_GRACE_MS` | on stop, how long a running job may finish and upload before it is handed back (10000) |
| `COMPUTE_DEVICE_RECIPES` | `0` = take no research recipes (otherwise only while this computer's own Research service answers on loopback) |

Under critical memory pressure (as the OS reports it) the helper keeps reporting in but takes no new run.

* **Stop:** Ctrl-C / SIGTERM is graceful: no new claim; a run in progress gets the grace time, otherwise it is
  handed straight back to the queue (not lost, not counted as a failure for the first 3 hand-backs). A second
  Ctrl-C exits at once.
* **Keep it running without a Terminal:** `platform/scripts/compute-device-service.sh install --url URL
  [--token-file F] [--lanes N]`, then `status | stop | start | uninstall` (`--dry-run` shows what it would do).
  macOS: user launch agent (log: `~/Library/Logs/TradingScene/compute-device.log`); Linux/WSL: `systemctl --user`
  unit (`journalctl --user -u trading-scene-compute-device`; `loginctl enable-linger` keeps it running while logged
  out). No sudo; the service file holds the key's *path*, never the key. A built server (`npm run build`) records
  its engine identity in `dist/engine/engine-identity.json`, so it matches a helper running from source of the same commit.
* **Disconnect:** Research → Computers → Disconnect. Its key stops working at once; runs it held go back
  to the queue; a running helper gets 401 and exits with code 2.

## 6. Status meanings (Research → Computers)

| Shown | Meaning |
|---|---|
| **busy · running N** | reported in the last 45 s and holds N runs now |
| … *Pine engine differs (native runs only)* (detail line) | native engine matches, Pine engine does not: it gets no Pine search settings until updated |
| **idle · online, waiting for research** | reported in the last 45 s, holds nothing (no queued run of yours fits it) |
| **incompatible — different engine version** | its last claim was refused for its engine; update it (§1). Set by the last claim, so it clears on the first claim after the update (and a helper still running when the *site* is updated changes state on its next claim) |
| **offline · last seen …** | no report for more than 45 s (stopped, asleep, network down). Runs it held return to the queue 60 s after its last heartbeat |
| **never connected yet** | key created, the helper has not called in |
| **key expired** | 90 days passed — connect it again |
| **disconnected: you signed out everywhere…** | the account's sessions were ended; connect it again |

A computer you **disconnect** is not shown as a state: its key is revoked at once and it leaves the list (the page
confirms what happened to the runs it held; a helper still running exits with code 2).

A run's own page says which computer runs it, its stage (preparing / simulating / uploading), its last
report and, if a computer went silent, that it will be handed to another.

## 7. How work is split and reconciled

* A search's settings are separate queued rows; each helper lane claims one at a time. A claim is an atomic
  row update (`FOR UPDATE SKIP LOCKED` + an attempt id), so **one setting is never run by two helpers at
  once** and a result is accepted only from the attempt that holds the row, with the input hash it was sent.
* A helper that stops heartbeating for 60 s loses the row (lease); it is queued again for another computer;
  after 3 lost attempts it ends *Interrupted* in words. A late result from the old attempt is refused.
* If the Platform cannot be reached while a helper holds a run (network down, server restarting), the helper
  keeps computing, keeps the finished result and resends it every few seconds for up to 10 minutes; if the
  server comes back within the 60 s lease it is accepted. A claim the server granted just as the connection
  dropped (its answer never arrived) waits out its 60 s lease and is then run again — slower, never lost or doubled.
* A resend of an accepted result answers `duplicate` and changes nothing.
* Cancel (search page) stops queued settings and tells running helpers to stop at their next heartbeat;
  finished settings are kept.
* Results travel bit for bit (NaN/±Infinity/-0 preserved), so a setting computed on a helper is identical
  to one computed anywhere else on the same engine.

## 8. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| exits at once: `TRADING_SCENE_URL must be https, or http on this computer` | use https, or an SSH tunnel to the backend port (`ssh -N -L 4000:127.0.0.1:<backend port> user@platform-mac`, then `TRADING_SCENE_URL=http://127.0.0.1:4000`; backend port 4000 by default, 4100 on the preview stack) |
| logs `different Node.js major version` | install the site's Node major on this computer (§3) |
| exits: key file `readable by others` | `chmod 600` the key file |
| exits code 2: `key was refused (disconnected, expired, …)` | connect it again in Research → Computers and save the new key |
| exits code 2: `different version of the Trading Scene engine` / shows incompatible | update to the Platform's commit (§1) |
| stays idle while a search waits | Pine search + helper on another Pine engine (its log says *"Pine engine differs"*; update); or the run needs more memory than this computer reports (raise `NATIVE_WORKER_HEAP_MB` or use a bigger computer — the run page says so); or the queued work belongs to another account |
| `Platform unreachable; waiting` | network/server down; it retries, and keeps a finished result for up to 10 min |
| slower than expected | every lane needs a CPU core; on a computer already busy, extra lanes or helpers only share the same cores |

## 9. Verification status (honest)

| Lifecycle step | Implementation | Verified how |
|---|---|---|
| install / start | `npm run compute-device` from a repo checkout | same-Mac: separate processes, each from its own copy of the source, own HOME/key, minimal env (`scripts/compute_helpers_e2e.ts`) |
| service install (launchd/systemd) | `compute-device-service.sh` | rendered + dry-run (`tests/computeDeviceService.test.ts`); real SIGTERM graceful stop of the process |
| pairing + step-up | `POST /api/compute/devices` | DB tests with auth on (`computeDevicesDb.test.ts`); e2e with auth off |
| narrow scope | `compute:device`, `aiTokens.ts` route gate | e2e (403 on list/backtests) + DB tests |
| resource detection / limits | `deviceSample.ts`, capacity sizing | unit/DB tests; e2e logs |
| claim, duplicate-claim safety | `claimForDevice` (attempt ids, SKIP LOCKED) | DB tests; e2e: 2 helpers, every setting claimed once |
| splitting | per-setting rows | e2e: 16 settings split 8/8 across two helpers; `E2E_MODE=local`: split server + helpers |
| result reconciliation | `submitForDevice` (attempt + hash + engine) | e2e: two-helper and kill/restart runs identical to single-helper run (metrics, equity curve, every trade) |
| cancel | cancel flag + heartbeat stop | e2e: cancelled mid-search, nothing left running |
| crash / restart | 60 s lease, re-queue | e2e: SIGKILL + restart, results identical |
| engine mismatch / update | fingerprint check on claim and result | e2e: helper with one engine file changed → refused, exit 2, listed incompatible; Pine-only change → native runs only, logged once; site and helper print the same engine label |
| graceful stop | SIGTERM → grace → hand back | e2e: SIGTERM while busy → exit 0, run handed back, results identical |
| revoke | `DELETE /api/compute/devices/:id` | e2e: running helper exits 2; it leaves the list |
| Platform outage mid-job | result kept + resent ≤10 min; heartbeat failures ignored; lease decides | e2e phase H (R26): server SIGKILLed the moment a helper held a job, restarted ~10 s later — the helper resent its result, every setting identical, none lost or doubled |
| duplicate / late result | attempt id + `duplicate` answer; lease-expired or cancelled attempt refused | DB tests (`computeDevicesDb`: resend → `duplicate`, lost lease → late result refused, cancel → refused) |
| local ≡ helper | same engine, bit-exact wire | `E2E_MODE=local`: server alone vs server + 1 / + 2 helpers — every setting's metrics, equity curve and trades identical |
| Node version notice | claim answer `siteNode`, helper logs once | `computeInputCache.test.ts` (R26-D5) |
| **two physical computers** | — | **OWNER-UNVERIFIED** (only one Mac available; same-Mac processes do not prove it) — owner procedure §10 |

Last same-Mac run: R26 2026-12-21, devices mode 15/15 (incl. phase H: 4 result resends, nothing lost) and local mode 5/5 (campaign evidence `R26/EVIDENCE/compute-mcp/`).

## 10. Owner test procedure — two physical computers

Computer **A** runs the Platform; computer **B** is the helper. Same git commit on both.

1. **A:** start the Platform as usual (local stack). Note its commit: `git rev-parse --short HEAD`.
2. **B:** `git clone` the platform repo (or `git fetch`), `git checkout <A's commit>`, `cd platform/backend && npm ci`.
   Expected: `npm ci` succeeds; `node --version` has A's major version.
3. **B → A connection:** the backend on A listens on 127.0.0.1 only, so tunnel it (A needs Remote Login on):
   `ssh -N -L 4000:127.0.0.1:<A's backend port> <you>@<A's address>` (leave it open; the port is 4000 by default,
   4100 on the preview stack). Check: `curl -s http://127.0.0.1:4000/healthz` on B answers. (Or use A's https address.)
4. **A:** Research → Computers → name it "Computer B" → Connect (confirm). Copy the key.
5. **B:** save it: `(umask 077; mkdir -p ~/.trading-scene && cat > ~/.trading-scene/device-token)`, paste, Ctrl-D.
6. **B:** `TRADING_SCENE_URL=http://127.0.0.1:4000 TRADING_SCENE_DEVICE_TOKEN_FILE=~/.trading-scene/device-token COMPUTE_DEVICE_LANES=2 npm run compute-device`
   Expected: a `"computer started"` line whose `engine` equals *"Engine on this site"* on A's Computers page,
   and no `different Node.js major version` line;
   within ~15 s A shows "Computer B" as **idle · online**, with B's CPU/RAM sample and `node … · darwin/linux …`.
7. **A:** Research → Optimize: any strategy, a search of ≥ 12 settings. Expected: Computer B turns **busy**; the run
   page names "Computer B"; B's log shows `job claimed` / `job simulated` / `result answered … accepted`.
   (With A in `COMPUTE_EXECUTION=local` mode, A's own queue also takes settings — the work splits between A and B.)
8. **Correctness:** when it finishes, run the **same** search again with B stopped (Ctrl-C) so A computes everything
   (local mode). Expected: every setting's net profit, trades, drawdown are identical between the two runs.
9. **Restart:** start a new search, and while B is busy, close B's Terminal (or `kill -9` the node process). Expected:
   B shows **offline** after ~45 s; its run returns to the queue ~60 s after its last report and is finished by A
   (or by B after you start it again); nothing is lost or doubled.
10. **Cancel:** start a search, press Cancel. Expected: B logs `job stopped`, the search shows Cancelled, finished
    settings are kept.
11. **Incompatible:** on B, add a blank line to `platform/backend/src/engine/nativeRun.ts` and start the helper.
    Expected: it exits with *"different version of the Trading Scene engine"* (exit code 2) and A shows it
    **incompatible**. `git checkout -- platform/backend/src/engine/nativeRun.ts` on B and start again → idle.
12. **Outage:** start a search; while B is busy, stop A's backend (or close the SSH tunnel) for ~10 s and restore it.
    Expected: B logs `result upload waiting for the Platform` / `Platform unreachable; waiting`, then `result answered … accepted`;
    the search finishes with every setting once.
13. **Disconnect:** A → Disconnect "Computer B". Expected: B logs *"key was refused"* and exits (code 2); B leaves the list.

Record for each step: pass/fail, wall time of step 7 vs step 8, and B's log file.

### Reproducible integration test (same Mac)

```sh
cd platform/backend
E2E_ALLOW_DB=<your test db> DATABASE_URL=postgres://postgres@127.0.0.1:5433/<your test db> \
  node --no-maglev --env-file=tests/test.env --import tsx scripts/compute_helpers_e2e.ts
# E2E_PORT (4120), E2E_SETTINGS (16), E2E_BARS (1800), E2E_LANES (1), E2E_WORKDIR
```

It starts a hosted-control-only backend and helpers as separate processes and checks scope, split (each setting
claimed once), exact parity over repeated one-/two-helper runs (timed), SIGKILL + restart, SIGTERM while busy, server
outage while a helper holds a job (phase H), cancel,
old-engine refusal, Pine-only mismatch and disconnect. `E2E_MODE=local` instead runs the server's own queue too:
server alone, server + one helper, server + two helpers — split and identical. SYNTHETIC FIXTURE candles only; it refuses
any database not on 127.0.0.1:5433, the preview database, and any whose name does not contain test/e2e unless
`E2E_ALLOW_DB` repeats it (it rewrites queued runs and revokes computer keys in that database), and stops if
something already answers on its port. Same Mac ≠ separate machines.
