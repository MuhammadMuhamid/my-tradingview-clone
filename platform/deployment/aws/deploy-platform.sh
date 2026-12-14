#!/usr/bin/env bash
# Deploy the Platform (website + API) to the app server from a pushed commit.
#
#   bash deploy-platform.sh [commit]     default: the current origin/main
#
# 1. snapshots the database (pre-deploy-<tag>), so a bad migration can be undone;
# 2. starts a job on the app server, over session.sh, that downloads that
#    commit from GitHub and runs update-app.sh <tag> (builds both images on the
#    server, keeps the server's .env, rolls the containers, waits for health);
# 3. prints the command to follow it. A deploy takes about 10-15 minutes.
#
# The commit must be pushed: the server downloads it from GitHub.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
[ -f "$HERE/.env" ] && { set -a; . "$HERE/.env"; set +a; }
export AWS_REGION="${AWS_REGION:-${REGION:-ap-southeast-2}}"
STACK="${STACK_NAME:-srtrend-production}"
REPO="${GITHUB_REPO:-MuhammadMuhamid/my-tradingview-clone}"

git -C "$HERE" fetch -q origin
SHA="$(git -C "$HERE" rev-parse "${1:-origin/main}")"
git -C "$HERE" branch -r --contains "$SHA" | grep -q . \
  || { echo "$SHA is not on GitHub yet; push it first"; exit 1; }

out() { aws cloudformation describe-stacks --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
INSTANCE="${APP_INSTANCE:-$(out AppInstanceId)}"
DB_ID="${DB_ID:-$(aws rds describe-db-instances \
  --query "DBInstances[?starts_with(DBInstanceIdentifier, '$STACK') || contains(DBInstanceIdentifier, 'srtrend')].DBInstanceIdentifier | [0]" --output text)}"
TAG="$(date -u +%Y%m%dT%H%M%SZ)"
echo "commit $SHA  ->  app server $INSTANCE  (tag $TAG, database $DB_ID)"

aws rds create-db-snapshot --db-instance-identifier "$DB_ID" \
  --db-snapshot-identifier "pre-deploy-$(echo "$TAG" | tr 'A-Z' 'a-z')" --query DBSnapshot.Status --output text

job="$(mktemp)"; trap 'rm -f "$job"' EXIT
cat > "$job" <<JOB
set -euo pipefail
mkdir -p /opt/srtrend-src-$TAG
curl -fsSL "https://codeload.github.com/$REPO/tar.gz/$SHA" | tar -xz -C /opt/srtrend-src-$TAG --strip-components=1
docker image prune -f >/dev/null || true
bash /opt/srtrend-src-$TAG/platform/deployment/aws/update-app.sh $TAG
JOB
bash "$HERE/session.sh" start "$INSTANCE" "deploy-$TAG" "$job"
echo
echo "Follow it (repeat until the last line is JOBRC=0, about 10-15 minutes):"
echo "  bash $HERE/session.sh log $INSTANCE deploy-$TAG 30"
