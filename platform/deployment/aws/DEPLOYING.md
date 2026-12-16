# Deploying Trading Scene — a guide for a new maintainer

This is everything you need to change the code and put it live yourself. Read
it once top to bottom before your first deploy.

There are two separate apps, on two servers in AWS (region `ap-southeast-2`,
Sydney):

| App | Code | Server (EC2 `Name` tag) | What it is |
|---|---|---|---|
| **Platform** | this repo, `platform/` | `srtrend-app` | the website, its API and Caddy (HTTPS); database is RDS PostgreSQL |
| **Execution Bot** | `MuhammadMuhamid/3commabotclone` | `trading-scene-execution-bot` | places orders on Binance; its own SQLite database |

Both are built **on the server** from a commit you have pushed to GitHub. There
is no CI deploy and no container registry in use.

---

## 1. One-time setup

### Access you need from the owner

- **GitHub:** collaborator (write) on `MuhammadMuhamid/my-tradingview-clone` and
  `MuhammadMuhamid/3commabotclone`.
- **AWS:** your own IAM user with an **access key** (a `.csv` the owner sends you
  privately). This AWS account is under AWS-managed free-plan restrictions that
  forbid console passwords for IAM users, so the AWS website is not available
  to you; everything here runs from the command line. Never use the owner's
  sign-in or the root account.
- **The identifiers file:** `platform/deployment/aws/.env`, sent to you privately
  (it is git-ignored; never commit it). It names the servers, database and
  domain. You can also rebuild it from `.env.example` with §2 below.
- **The website:** sign up on the site; the main administrator can make you an
  administrator from the **Members** page.

### Tools on your computer

- `git`, Node.js 22, Python 3.11+ (for the Screener only).
- **AWS CLI v2**, version 2.32 or newer (`aws --version`).
- **Session Manager plugin** for the AWS CLI:
  macOS `brew install --cask session-manager-plugin`; others:
  <https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html>.
  Check with `session-manager-plugin --version`.

### Sign the CLI in

```bash
aws configure --profile tradingscene
#   AWS Access Key ID:     from the .csv
#   AWS Secret Access Key: from the .csv
#   Default region name:   ap-southeast-2
#   Default output format: json
export AWS_PROFILE=tradingscene
aws sts get-caller-identity        # should end in user/<your user>
```

Put `export AWS_PROFILE=tradingscene` in your shell profile. Then delete the
`.csv`: the key now lives in `~/.aws/credentials`. The key does not expire and
gives full control of the account, so never commit it, paste it anywhere, or
copy it to another machine. If it may have leaked, tell the owner at once so
they can delete it (IAM → Users → you → Security credentials → Access keys).

(If the account later allows console sign-in, `aws login --profile
tradingscene --region ap-southeast-2` replaces the key.)

---

## 2. Finding things

Nothing below needs a private ID: ask AWS.

```bash
# The Platform stack's outputs: AppInstanceId, AppPublicIp, SiteUrl, DatabaseEndpoint, ...
aws cloudformation describe-stacks --stack-name srtrend-production \
  --query 'Stacks[0].Outputs[].[OutputKey,OutputValue]' --output table

# Both servers
aws ec2 describe-instances --filters Name=instance-state-name,Values=running \
  --query 'Reservations[].Instances[].[Tags[?Key==`Name`]|[0].Value,InstanceId,PublicIpAddress]' --output table

# The database
aws rds describe-db-instances --query 'DBInstances[].[DBInstanceIdentifier,DBInstanceStatus]' --output table
```

Secrets (database password, Google sign-in, Bot keys) live in **Secrets
Manager** and in each server's own `.env`. They are never in git, and should
never be pasted into chat, tickets or commits.

---

## 3. Getting onto a server

**Run Command (`aws ssm send-command`) does not work in this AWS account** —
every command ends `AccessDenied`. That includes `bot-stack.sh` commands that
use it (`deploy`, `verify`, `backups-on`, …). Use Session Manager instead,
through `session.sh` in this folder:

```bash
cd platform/deployment/aws
bash session.sh shell <instance-id>                      # interactive; then: sudo -i
bash session.sh start <instance-id> <job-name> job.sh    # run a script as root, detached
bash session.sh log   <instance-id> <job-name> 30        # its output; ends with JOBRC=<code>
```

A started job keeps running after the session closes. `JOBRC=0` means it
succeeded.

On the app server, everything lives in `/opt/srtrend/deployment/`:
`.env` (live settings and secrets, mode 600), `compose.app.yml`, `Caddyfile`.
Run compose there as:

```bash
cd /opt/srtrend/deployment
docker compose --env-file .env -f compose.app.yml ps
docker compose --env-file .env -f compose.app.yml logs --tail 100 backend
```

---

## 4. Changing the code

```bash
git clone https://github.com/MuhammadMuhamid/my-tradingview-clone.git
cd my-tradingview-clone/platform
```

Local development and tests: see `platform/README.md`. Before you push:

```bash
cd platform/backend  && npm ci && npx tsc --noEmit -p . && npm test     # needs local PostgreSQL on :5433 (scripts/db.sh)
cd platform/frontend && npm ci && npx tsc --noEmit -p . && npm test
```

Work on a branch and open a pull request, or push small fixes to `main`.
Whatever you deploy must be pushed to GitHub first: the server downloads it
from there.

Database changes are migrations in `platform/backend/src/db/migrations`. They
run automatically when the new backend starts, and they only go forward, so
make each one safe on the live data (the deploy takes a snapshot first in case
one is not).

---

## 5. Deploying the Platform (website + API)

```bash
cd platform/deployment/aws
bash deploy-platform.sh                 # deploys origin/main
bash deploy-platform.sh <commit-sha>    # or a specific pushed commit
```

It:

1. snapshots the database as `pre-deploy-<tag>`;
2. starts a job on the app server that downloads the commit and runs
   `update-app.sh <tag>` — builds both images there (10–15 minutes; the server
   is small), keeps the server's `.env`, swaps the containers, waits until the
   backend is healthy, reloads Caddy;
3. prints the `session.sh log …` command to follow it.

The old version keeps serving until the swap, so the site is not down while it
builds. Done when the log ends with `OK <tag>` and `JOBRC=0`. Then check:

```bash
curl -s https://<site>/readyz      # {"ready":true, ... "missing":[]}
```

and open the site and sign in.

### If it goes wrong

- **Build failed** (`JOBRC` not 0 before the swap): nothing changed; fix and deploy again.
- **New backend unhealthy:** the log prints the exact rollback command
  (restores the previous `.env`, which names the previous images). Run it in a
  `session.sh shell`.
- **A migration damaged data:** restore the `pre-deploy-<tag>` snapshot (RDS →
  Snapshots → Restore). This creates a *new* database; talk to the owner before
  doing it.
- **Out of memory during a build:** the server has 1 GB RAM plus 2 GB swap.
  Make sure nothing else heavy is running, and deploy again.

### Changing a live setting

Settings such as `ALLOW_SIGNUPS`, `OWNER_EMAIL` or Google sign-in are in the
server's `/opt/srtrend/deployment/.env`, not in git. In a `session.sh shell`:

```bash
sudo -i
cd /opt/srtrend/deployment
cp .env .env.bak-manual-$(date -u +%Y%m%dT%H%M%SZ)
nano .env                                   # change the one line
docker compose --env-file .env -f compose.app.yml up -d --no-deps backend
```

`$` inside a value must be written `$$` (compose reads `$` as a variable).

**Screener.** These compose files do not run the screener, and `.env` leaves
`SCANNER_SERVICE_URL` unset, so the screener pages answer "not configured".
If you add it, set `SCANNER_SERVICE_URL` and `SCANNER_SERVICE_TOKEN`
(`openssl rand -hex 32`) for the backend, and the same token for the screener.
The backend refuses to start in production with the URL but no token.
Give the screener `SCREENER_EXCHANGE=binance` on a host that reaches Binance
(this one does): unset, it reads Coinbase Spot, whose rows have no Shariah
decisions and no Alert/Trade actions, and the saved Binance symbol list is
not used.

**Stock and FX charts (optional).** `ALPACA_PAPER_API_KEY` /
`ALPACA_PAPER_API_SECRET` (an Alpaca paper account's data key) and
`OANDA_PRACTICE_TOKEN` / `OANDA_PRACTICE_ACCOUNT_ID` (an OANDA practice
account) turn on read-only stock/ETF and FX charts with live updates. Unset,
those markets show "Needs your connection". They never enable orders. Do not use
keys from a funded or trading-enabled account.

Alpaca needs a third value, `ALPACA_EQUITY_CLASSIFICATION_FILE`: all three are
set together or none, and the backend refuses to start with only the keys. The
file says which symbols are stocks and which are ETFs (Alpaca's asset list does
not say reliably); symbols missing from it are not offered. Generate it on the
host from the public Nasdaq Trader symbol directory and point the variable at
the container path (the folder is mounted read-only by `compose.app.yml`):

    sudo mkdir -p /opt/srtrend/market-data
    sudo python3 platform/backend/scripts/generate-alpaca-classification.py \
      /opt/srtrend/market-data/alpaca-equity-classification.json
    # .env: ALPACA_EQUITY_CLASSIFICATION_FILE=/app/market-data/alpaca-equity-classification.json

Re-run it now and then (new listings appear only after a refresh and a backend
restart). The Basic (free) Alpaca data plan streams the IEX exchange only, and
IEX history starts on 2020-07-27; the charts say "IEX exchange only".

**Things that stay local.** The MCP connection for AI clients (Profile →
Connected applications) runs on the user's own computer over stdio against the
API; nothing extra is deployed. The Research "Find better settings" recipes
call the local Research controller (`RESEARCH_CONTROLLER_URL`, default
`http://127.0.0.1:8765`, with optional `RESEARCH_CONTROLLER_TOKEN` matching the
controller's `BACKTESTER_SERVICE_TOKEN`); it is not deployed by these compose
files, so that tab reports the controller as unavailable in production. The
built-in settings search runs inside the backend and needs nothing extra.

**Migrations in this release** (062 Shariah research batches, 063 research
jobs, 064 AI connection tokens, 066 Pine script revision) only add tables,
columns and indexes. The deploy script's `pre-deploy-<tag>` snapshot still
applies.

### Administrators

- From the website: the main administrator's **Members** page.
- From the server:
  `docker compose --env-file .env -f compose.app.yml exec -T backend node dist/scripts/setRole.js <email> admin|user`

---

## 6. Deploying the Execution Bot

Read `BOT-DEPLOY.md` first. The Bot is paired with the Platform: its contract
files must match (`platform/scripts/release.sh gate`), so a change on one side
often needs the other.

To update it to a new pushed Bot commit:

1. Set `BOT_SHA` near the top of `bot-stack.sh` to the new commit, and commit
   that change here.
2. Make sure `.env` in this folder has `BOT_REGION=ap-southeast-2` and
   `BOT_DOMAIN=bot.<site domain>`.
3. Back the Bot up, then deploy, both through `session.sh` (Run Command is
   blocked, so use `print-remote`, which writes the script the server runs):

```bash
cd platform/deployment/aws
BOT=$(aws ec2 describe-instances --filters Name=tag:Name,Values=trading-scene-execution-bot Name=instance-state-name,Values=running --query 'Reservations[0].Instances[0].InstanceId' --output text)
APP_IP=$(aws cloudformation describe-stacks --stack-name srtrend-production --query "Stacks[0].Outputs[?OutputKey=='AppPublicIp'].OutputValue" --output text)

bash bot-stack.sh print-remote backup-now > /tmp/bot-backup.sh
bash session.sh start "$BOT" bot-backup /tmp/bot-backup.sh
bash session.sh log "$BOT" bot-backup            # wait for JOBRC=0

bash bot-stack.sh print-remote deploy "$APP_IP" > /tmp/bot-deploy.sh
bash session.sh start "$BOT" bot-deploy /tmp/bot-deploy.sh
bash session.sh log "$BOT" bot-deploy 30         # wait for JOBRC=0
curl -s https://bot.<site domain>/health
```

The deploy never rewrites the Bot's own `.env` (it holds the encryption key
for the stored exchange keys), and refuses to run if
`MAINNET_MANUAL_TRADING_ENABLED` is not `false`.

---

## 7. Rules that protect real money and data

- **The Bot stays in simulation.** `DRY_RUN=true`, `BINANCE_TESTNET=true`,
  `MAINNET_MANUAL_TRADING_ENABLED=false`, `EXCHANGE_STOPS_ENABLED=false`, and
  the Platform's `LIVE_RUNNER_ENABLED=false`. Changing any of them is the
  owner's decision, never part of a routine deploy.
- **Never commit** any `.env`, key, password or token. The repo is public.
- **Never delete** the database, its snapshots, the servers or the backup
  bucket. Database deletion protection is on; leave it on.
- **Snapshot before anything risky** (`deploy-platform.sh` does it for you).
- **Costs:** the account runs on AWS credit. Don't create new servers,
  databases or other paid resources without asking the owner.
- Each `.env` on a server is mode `600`. Keep it that way.
