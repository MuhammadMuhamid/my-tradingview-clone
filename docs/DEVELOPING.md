# Developing Trading Scene on Windows (WSL2), Linux or macOS

One guide for all three repositories — Platform (this one), Bot and Research.
Everyone works in the same repositories; there is no Windows fork. Commands
below are the ones the repositories actually define (`package.json` scripts,
`scripts/*.sh`, the READMEs); nothing here deploys or trades.

Taking over development? Start with section 9.

> **Status (2026-12-21, R26).** Commands below were checked against the
> `package.json` scripts of all three repositories on macOS. The development
> machine runs **Node 26.0** (always with `--no-maglev`); CI runs Node 22.
> Linux was simulated (Node 22.24 / 24.24 / 26.0, Python 3.12 / 3.14, a forced
> `core.autocrlf=true` checkout). **No run on real Windows or WSL2 has been
> done yet.** The first WSL2 setup should follow this page step by step and
> report anything that differs.

Where to look next: [README.md](README.md) (index of every document and its
status), [SAFETY_POLICY.md](SAFETY_POLICY.md) (what the system does to protect
money), [COMPUTE_HELPER.md](COMPUTE_HELPER.md) (Computer Helper install),
[MCP_CLIENTS.md](MCP_CLIENTS.md) (Claude/Codex connection).

## 1. Prerequisites and versions

| Tool | Version | Notes |
|---|---|---|
| Node.js | **22 LTS** (CI), 24 LTS, or 26 (current dev machine) | `.nvmrc` in each repository says `22`. On Node 26 every Platform backend entry point (and every Research launch of the Platform engine) is started with `--no-maglev` (V8 Maglev miscompiles engine code on 26; see `platform/backend/src/runtime/v8Mitigation.ts`). The flag is harmless on 22 and 24 (checked: accepted, Maglev reported off), so the same `npm` scripts work everywhere. It cannot go in `NODE_OPTIONS`. |
| npm | the one bundled with Node | Use `npm ci` (lockfiles are committed). |
| PostgreSQL | **16** | Platform database and database-backed tests. TimescaleDB image in `platform/docker-compose.yml`; plain Postgres 16 is enough for the tests (CI uses `postgres:16`). |
| Python | 3.12 or newer | Research (standard library only, except the pattern-science path, which reuses the Scanner's packages) and the Scanner service (`platform/screener/backend/requirements.txt`, in its own venv). |
| Docker | optional | Only for `docker compose` Postgres. Docker Desktop with the WSL2 backend, or Docker Engine inside WSL. |
| Git | 2.30+ | `.gitattributes` in each repository fixes line endings (section 6). |
| bash, lsof | any | All shell scripts are bash. `lsof` is used by `platform/screener/start.sh`. |

### Recommended Windows path: WSL2 + Ubuntu 24.04

In an administrator PowerShell: `wsl --install -d Ubuntu-24.04`, then inside Ubuntu:

```bash
sudo apt update
sudo apt install -y git build-essential python3 python3-venv lsof postgresql-16
# Node: install nvm (https://github.com/nvm-sh/nvm), then in each checkout
nvm install && nvm use     # reads .nvmrc
```

Ubuntu's `postgresql-16` package also starts its own cluster on port 5432;
leave it alone or stop it. `platform/scripts/db.sh` (below) runs a separate,
self-contained cluster on 5433, finds `/usr/lib/postgresql/16/bin` itself, and
puts its socket in `/tmp` (Ubuntu's default `/var/run/postgresql` is not
writable by an ordinary user). Not yet run on a real Ubuntu/WSL2 machine; if
`init` still fails, use option (A) in section 4.

Edit with VS Code + the "WSL" extension (or Cursor/JetBrains Gateway) so the
editor works on the Linux files directly.

The repository's `.mcp.json` (Playwright browser for Claude Code) uses
Mac-style folders under `${HOME}` (`Library/Caches/...`, `Desktop/...`) and
`--browser chrome`. On WSL it still works but creates those folders in your
Linux home and needs Chrome installed inside WSL; to change them, add your own
server entry with `claude mcp add --scope local` instead of editing the shared file.

The shared `.claude/settings.json` registers optional `graphify` hooks. They
use `graphify` from `PATH` (or the older macOS Python-framework location) and do
nothing when it is not installed, so WSL and Linux need no change; install it
with `pip install graphifyy` if you want the graph. The Playwright MCP entry in
`.mcp.json` writes its captures under the gitignored `.playwright-mcp/` folder.

### Native Windows (not recommended)

Not supported for the full workflow and never tested:

- Research cannot run: `research:backtester/run_queue.py` and `research:backtester/storage.py`
  import `fcntl` (POSIX only), and Research launches TypeScript through bash
  (`research:shared/run-typescript.sh`).
- Every `*.sh` here needs bash; several backend tests spawn `sh`.
- If you must, use Git Bash, enable `git config --global core.longpaths true`
  (deep `node_modules` paths), and still run Postgres 16 somewhere reachable on
  127.0.0.1:5433.

## 2. Clone and layout

Keep the three checkouts **side by side, with these folder names**, inside the
WSL filesystem (for example `~/src/trading-scene`), **not** under `/mnt/c`:
`/mnt/c` is slow for `node_modules`, loses Unix permissions (the MCP token file
must be `chmod 600`; scripts need their executable bit) and is case-insensitive.

```bash
mkdir -p ~/src/trading-scene && cd ~/src/trading-scene
git clone https://github.com/2ms-muzammil/trading-scene-platform platform
git clone https://github.com/2ms-muzammil/trading-scene-bot bot
git clone https://github.com/2ms-muzammil/trading-scene-research research
```

The names matter because the cross-repository tests find each other by
default: Platform's `crossRepositoryRealization` test walks up looking for a
`bot/` folder, and Research looks for `../platform/platform/{backend,frontend}`.
With any other layout set the variables in section 5.

Install dependencies (once per checkout or worktree):

```bash
(cd platform/platform/backend && npm ci)
(cd platform/platform/frontend && npm ci)
(cd bot/backend && npm ci && npm run db:generate)
(cd bot/frontend && npm ci)
```

## 3. Configuration

Each service reads a `.env` made from its committed `.env.example`; the
examples document every variable. Copy, then fill in values yourself — **never
commit a `.env`, never paste real keys into tickets, prompts or logs.**

Paths in this table are relative to the Platform repository root (`bot:` = the
Bot repository root); elsewhere this guide uses paths from the folder that
holds all three checkouts.

| Service | Example file | Copy to |
|---|---|---|
| Platform backend | `platform/backend/.env.example` | `platform/backend/.env` |
| Bot backend | `bot:backend/.env.example` | `bot:backend/.env` |
| Bot frontend | `bot:frontend/.env.example` | `bot:frontend/.env` |
| Scanner | `platform/screener/backend/.env.example` | `platform/screener/backend/.env` |

Platform authentication fails closed: see "Configuration" in the root
[README](../README.md#configuration) and "Security" in
[platform/README.md](../platform/README.md#security). For local development keep every
live/execution switch in the example at its safe default (`LIVE_RUNNER_ENABLED`,
`LIVE_TEST_ENABLED`, `*_EXECUTION_ENABLED` off; Bot `DRY_RUN=true`).

Both backends default to port 4000. When running both, move the **Bot** to 4001
as its README describes (`PORT`, `PUBLIC_URL` in its `.env`, plus its Vite
proxy); Platform's `MANUAL_TRADING_BOT_URL` already defaults to 4001.

## 4. Database

Either (A) Docker, from `platform/platform`:

```bash
docker compose up -d      # TimescaleDB/Postgres 16 on 127.0.0.1:5433, user/password platform
docker compose stop
```

or (B) the self-contained cluster in `platform/platform/.pgdata`, no Docker:

```bash
scripts/db.sh init        # once: initdb, port 5433, loopback only, database "platform"
scripts/db.sh start | stop | status | psql
```

Then `cd backend && npm run migrate` (the backend also migrates on start).

**Test isolation.** `platform/backend/tests/test.env` points at
`postgres://platform:platform@127.0.0.1:5433/platform_test`. Most `*Db` tests
drop and recreate their own databases named from that one (for example
`platform_test_bot_control`), so two checkouts or worktrees on one server must
each use their **own** name — `DATABASE_URL` on the command line wins over the
env file:

```bash
DATABASE_URL=postgres://platform:platform@127.0.0.1:5433/platform_test_<yourname> npm test
```

Check the server first: `pg_isready -h 127.0.0.1 -p 5433`. Never point tests at
a database that holds anybody's data. The Bot uses SQLite; its tests create and
remove their own temporary file.

## 5. Run, test, build

Platform backend (`platform/platform/backend`):

```bash
npm run dev               # tsx watch, http://127.0.0.1:4000 (Ctrl-C stops)
npm test                  # whole suite; *Db tests need Postgres, else they skip with a reason
node --no-maglev --env-file=tests/test.env --import tsx --test tests/<file>.test.ts   # one file
npm run lint && npm run typecheck && npm run build    # or: npm run verify
npm run mcp               # the stdio MCP server (needs a connection key; see MCP_CLIENTS.md); `npm run mcp:smoke` checks it
npm run compute-device    # a Computer Helper process (see COMPUTE_HELPER.md)
```

Platform frontend (`platform/platform/frontend`):

```bash
npm run dev               # http://localhost:3000, proxies /api to BACKEND_URL (default http://localhost:4000)
npm run test:unit         # node:test unit + source-contract tests
npm run test:dom          # DOM harness suite (slow)
node --import tsx --test tests/<file>.test.ts
node --import tsx --import ./tests/dom/harness/register.ts --test --test-concurrency=1 tests/dom/<file>.test.tsx
npm run typecheck && npm run build                    # or: npm run verify
```

Scanner (`platform/platform/screener`): `./start.sh` / `./start.sh --stop`
(creates its venv on first run); tests: `cd backend && .venv/bin/python -m pytest`.

Repository checks (Platform root, as CI runs them):

```bash
bash scripts/ci/scan-secrets.sh
bash scripts/ci/check-docs.sh
bash scripts/ci/check-repo-hygiene.sh     # refuses absolute home directories in tracked source
python3 scripts/ledger/render.py --check
```

Bot (`bot/backend`, then `bot/frontend`): `npm run dev` (backend API; frontend
Vite on http://localhost:5173), `npm test`, `npm run lint`, `npm run typecheck`,
`npm run build`, or `npm run verify`. Migrations: `npm run db:migrate`.

Research (`research`), from its README:

```bash
PLATFORM_BACKEND=$PWD/../platform/platform/backend python3 -m unittest discover -s tests -v
node --test tests/*.test.mjs
python3 -m backtester     # local Backtester controller, http://127.0.0.1:8765
```

Heavy research (backtests, searches, Stress) runs on your own computer(s),
never as hosted heavy execution — see [`COMPUTE_HELPER.md`](COMPUTE_HELPER.md) for the Computer Helper.

**Cross-repository variables** (only needed when the layout in section 2 is
not used, or to switch on the checks that are off by default):

| Variable | Set where | Points at |
|---|---|---|
| `TRADING_SCENE_BOT_ROOT` | Platform backend tests | the Bot checkout root |
| `TRADING_SCENE_PLATFORM_ROOT` | Bot backend tests | the Platform checkout root; the Bot's contract byte-equality tests skip without it |
| `PLATFORM_BACKEND` | Research | `platform/platform/backend` of a Platform checkout with `node_modules` |
| `PLATFORM_FRONTEND` | Research UI tests | `platform/platform/frontend` (jsdom comes from there) |

Paired release gate (contract diff + cross-repository test):
`platform/scripts/release.sh gate --peer-bot-root ../../bot` from
`platform/platform`, and `scripts/release.sh gate --peer-platform-root ../platform/platform`
from the Bot root ([OPERATIONS §7](OPERATIONS.md)). Both are read/report only.

## 6. Worktrees, line endings, paths, permissions

- **Worktrees.** `git worktree add ../platform-<topic> -b <branch>` gives a
  second checkout; it has no `node_modules` (run `npm ci`) and must use its own
  test database name (section 4). A worktree not named `platform`/`bot` beside
  its siblings needs the section 5 variables.
- **Line endings.** Each repository's `.gitattributes` stores and checks out
  LF everywhere (`* text=auto eol=lf`), so a clone made by Git for Windows
  (default `core.autocrlf=true`) still runs its bash scripts. Two older Platform
  files were committed with CRLF and are left byte-for-byte as they are. Keep
  your editor on LF.
- **Paths.** Never hard-code `/Users/...`, `/home/...` or `C:\...` in tracked
  files; derive from the script's own location or an environment variable.
  `scripts/ci/check-repo-hygiene.sh` fails CI on an absolute home directory.
  Node `--import` takes a URL, not a Windows drive path — use
  `pathToFileURL` (Node) / `Path.as_uri()` (Python).
- **Permissions.** Development shell scripts are committed executable; on `/mnt/c` that bit
  is lost. The MCP token file must not be group/world readable
  (`platform/backend/src/mcp/main.ts`; the check is skipped on native Windows).
- **Case.** Linux is case-sensitive, macOS and Windows usually are not: import
  paths must match the file name's case exactly or CI/WSL will fail where a Mac
  passed.

## 7. macOS-only parts (optional; nothing in dev/test depends on them)

- launchd agents: `platform/scripts/install-launchd.sh`, the plists under
  `platform/launchd/` and `platform/backend/launchd/`, and Research's
  `research:scripts/install-launchd.sh` / `research:launchd/`. They only render
  files; on Linux use your own process manager if you need one.
- The Research Compute Helper's resource sampler (memory pressure, idle,
  power) is macOS-only; a Windows Compute Helper is explicitly deferred.
- `npm run bench:search-workers` reports swap/memory pressure only on macOS
  (other systems show `NaN` for those columns).
- Profile → Connected applications offers a `pbpaste` one-liner for saving the
  MCP key; elsewhere paste it into the file with an editor and `chmod 600` it.
- Old optimizer tree helpers in Research (`queued_start.sh`, `auto_run.sh`,
  `launchctl` notes in `coins.txt`) are historical Mac operations.

## 8. What not to touch

Developer access is not deployment authority.

- **No deploys.** Production runs from the owner's deployment workflow
  ([OPERATIONS §4, §9, §10](OPERATIONS.md),
  [BOT-DEPLOY.md](../platform/deployment/aws/BOT-DEPLOY.md)); do not run
  anything under `platform/deployment/` or the Bot's `deploy/`, and do not push
  to a branch that deploys, without the owner's explicit instruction.
- **No production access**: hosts, SSH, AWS, production databases.
- **No orders**: live, paper or testnet. Keep `DRY_RUN=true` and the
  execution/live switches off.
- **No credentials**: do not read, print or commit `.env` values, keys or
  tokens; use `.env.example` names. `scripts/ci/scan-secrets.sh` refuses
  credential-shaped literals.
- **Never weaken** account isolation, auth/MFA, trading protections or Shariah
  enforcement, and never skip or delete a test to get green.

## 9. Taking over development

- **Authority lives outside the repositories.** The owner's controlling
  mission, the campaign ledgers (current state, next steps, acceptance, open
  owner decisions) and the recovery tags are private; get them, and the name of
  the branch or tag to start from, from the owner. The repositories' default
  branch can be behind the current development branch. Never copy private
  mission text, machine paths, hostnames or credentials into these public
  repositories. Each repository's `CLAUDE.md` holds the short portable rules. The workspace root also carries a `PROJECT_MAP.md` (what each folder is: current, retired, archive) if you were given the owner's workspace.
- **Access.** Ask for what development needs and nothing more: read/write on
  the three repositories for your own branches. Developer access is not
  deployment authority (section 8): no production hosts, AWS, deployment
  secrets or production data.
- **First run on a new machine** (record every step that differs and report it):
  1. Section 1 tools; `node --version` matches `.nvmrc` (or 24 LTS).
  2. Section 2 clone layout and `npm ci`; section 3 `.env` files from the
     examples with every live/execution switch off.
  3. Section 4 database on 127.0.0.1:5433; `pg_isready -h 127.0.0.1 -p 5433`;
     `npm run migrate`.
  4. Section 5, smallest first: one backend `*Db` test file with your own
     `DATABASE_URL` name, `npm run test:unit` (frontend), the Bot's `npm test`,
     Research's Python and `.mjs` tests, then `bash scripts/ci/check-repo-hygiene.sh`.
  5. `npm run dev` for both Platform services; sign in locally; open Chart and
     Research.
  6. Then the whole suites (`npm test`, `npm run test:dom`) once.
- **How work is done.** One topic per branch or worktree (section 6), local
  commits, a focused test that fails without the change, and an independent
  review before integrating anything touching money, auth or account
  isolation, execution, Shariah, compute-worker security or the cross-repository
  contract. Claude Code and Codex read `CLAUDE.md` / `AGENTS.md`; give an agent
  only the relevant part of the mission and the exact acceptance.
- **Product direction to build for.** One ordinary personal account type with
  equal functionality: ownership, quotas and limits keyed to the account or
  device, no new administrator-versus-standard tiers. Packages and Members are
  retired ([PACKAGES.md](PACKAGES.md), historical). Trading → Execution Bot in
  the Platform is the only Bot UI; the standalone Classic Bot dashboard was
  retired after the Execution Bot parity check (2026-12-18). The Bot origin
  serves only `/enroll` (keys, one-time secret reveal).

## 10. Backups and restoring a workspace

The repositories hold code and documentation only. Before the R26 cleanup
(2026-12-21) the owner's workspace was backed up outside them, and the record
of what exists is kept there, not here (it names machine paths and holds
configuration):

- an all-ref `git bundle` of each repository (restore-tested: `git fsck` clean,
  every ref present), plus a second copy on another disk;
- a dump of the local preview database (`pg_restore`-able) and an archive of
  non-Git configuration and data;
- a manifest, an execution log and the executor script (dry-run by default,
  re-checks its safety conditions at run time);
- archives of removed scratch files and a checksum list for files moved off the
  internal disk.

Restore, generically: clone a repository from its bundle
(`git clone --mirror <bundle> <dir>`), re-add a removed worktree with
`git worktree add <path> <branch-or-commit>` (branches and tags were never
deleted), extract the configuration archive into place, and `pg_restore` the
preview dump into a fresh database. Ask the owner for the cleanup record
(`CLEANUP_RECORD_R26.md`) and follow its Restore section; never restore over a
database or worktree that holds work. Database and release recovery for a
deployed system is separate: [OPERATIONS §5, §7](OPERATIONS.md#5-platform-backup-and-recovery).

Architecture: [ARCHITECTURE.md](ARCHITECTURE.md). Cross-repository wire
contract: [WEBHOOK-CONTRACT.md](WEBHOOK-CONTRACT.md). Safety behaviour:
[SAFETY_POLICY.md](SAFETY_POLICY.md).
