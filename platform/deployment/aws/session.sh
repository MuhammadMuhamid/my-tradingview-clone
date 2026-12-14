#!/usr/bin/env bash
# Run a script as root on one of the servers, over an SSM Session Manager
# session.
#
# Why not `aws ssm send-command` (Run Command)? In this AWS account every Run
# Command invocation ends AccessDenied, and so does anything built on it
# (including bot-stack.sh's run_remote). Session Manager works, so this types
# the script into a session and starts it detached; the server keeps running
# it after the session closes.
#
#   session.sh start <instance-id> <job-name> <script-file>
#       uploads the script and starts it as root; output goes to /root/<job-name>.log,
#       which ends with JOBRC=<exit code> when the script finishes
#   session.sh log <instance-id> <job-name> [lines]
#       the last lines of that log (default 40)
#   session.sh shell <instance-id>
#       an interactive shell on the server (then `sudo -i` for root)
#
# Needs: AWS CLI v2 signed in (aws login), and session-manager-plugin on PATH.
# AWS_PROFILE / AWS_REGION are honoured; REGION from ./.env is used when set.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
[ -f "$HERE/.env" ] && { set -a; . "$HERE/.env"; set +a; }
export AWS_REGION="${AWS_REGION:-${REGION:-ap-southeast-2}}"

mode="${1:?usage: session.sh start|log|shell <instance-id> ...}"
inst="${2:?instance id required}"

command -v session-manager-plugin >/dev/null \
  || { echo "session-manager-plugin is not installed (see DEPLOYING.md)"; exit 1; }

# The session does not close on its own when input ends, so each run is cut
# off after a fixed time. `timeout` is missing on older macOS; perl is not.
limit() { if command -v timeout >/dev/null; then timeout "$@"; else perl -e 'alarm shift; exec @ARGV' "$@"; fi; }

drive() { # stdin = lines to type; prints the output between the markers
  local wait="$1"
  { sleep 4; echo 'stty -echo'; sleep 1; cat; echo 'echo __END__'; sleep "$wait"; echo exit; } \
    | limit $((wait + 60)) script -q /dev/null aws ssm start-session --target "$inst" 2>&1 \
    | tr -d '\r' | sed -E 's/\x1b\[[0-9;?]*[A-Za-z]//g' \
    | awk '/__BEGIN__/{on=1;next} /__END__/{on=0} on'
}

case "$mode" in
  start)
    name="${3:?job name required}"; file="${4:?script file required}"
    [[ "$name" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "job name: letters, digits, . _ - only"; exit 1; }
    { echo 'echo __BEGIN__'
      echo "sudo tee /root/$name.b64 >/dev/null <<'B64EOF'"
      base64 < "$file" | fold -w 76
      echo 'B64EOF'
      echo "sudo bash -c 'base64 -d /root/$name.b64 > /root/$name.sh && rm -f /root/$name.b64 && chmod 700 /root/$name.sh && (nohup bash -c \"bash /root/$name.sh; echo JOBRC=\\\$?\" > /root/$name.log 2>&1 &) && echo started $name'"
    } | drive 6 ;;
  log)
    name="${3:?job name required}"; n="${4:-40}"
    printf 'echo __BEGIN__\nsudo tail -n %s /root/%s.log\n' "$n" "$name" | drive 4 ;;
  shell)
    exec aws ssm start-session --target "$inst" ;;
  *) echo "unknown mode $mode"; exit 1 ;;
esac
