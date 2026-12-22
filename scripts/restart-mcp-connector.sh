#!/bin/bash
set -Eeuo pipefail

REPO="$HOME/Documents/Code/chatgpt-mac-terminal-mcp"
STARTUP_SCRIPT="$HOME/bin/start-multi-repo-mcp"
TUNNEL_BIN="$HOME/bin/tunnel-client"
PROFILE_NAME="collectors-vault-mac"
TUNNEL_PROFILE="$HOME/.config/tunnel-client/$PROFILE_NAME.yaml"
LOG_FILE="/tmp/chatgpt-mac-terminal-mcp-restart.log"

fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

find_tunnel_pids() {
  ps -axo pid=,command= | awk -v bin="$TUNNEL_BIN" -v profile="$PROFILE_NAME" '
    $2 == bin && $3 == "run" && $4 == "--profile" && $5 == profile { print $1 }
  '
}

printf '\n== ChatGPT Mac Terminal MCP restart ==\n'
[[ -d "$REPO" ]] || fail "Connector repository not found: $REPO"
[[ -x "$STARTUP_SCRIPT" ]] || fail "Startup script is missing or not executable: $STARTUP_SCRIPT"
[[ -x "$TUNNEL_BIN" ]] || fail "Tunnel client is missing or not executable: $TUNNEL_BIN"
[[ -f "$TUNNEL_PROFILE" ]] || fail "Tunnel profile not found: $TUNNEL_PROFILE"

cd "$REPO"
if [[ "${MCP_TESTS_ALREADY_PASSED:-0}" == "1" ]]; then
  printf '\n[1/4] Connector tests already passed in the parent verify command; skipping duplicate run.\n'
else
  printf '\n[1/4] Running connector tests (includes TypeScript build)...\n'
  npm test
fi

printf '\n[2/4] Confirming compiled MCP server contains the async verification tools...\n'
SERVER_JS="$REPO/dist/server.js"
[[ -f "$SERVER_JS" ]] || fail "Compiled server missing: $SERVER_JS"
grep -q 'get_cv_verify_status' "$SERVER_JS" || fail "Compiled server is missing get_cv_verify_status"
grep -q 'get_cv_verify_result' "$SERVER_JS" || fail "Compiled server is missing get_cv_verify_result"
grep -q 'run_local_command' "$SERVER_JS" || fail "Compiled server is missing run_local_command"
grep -q 'start_cv_verify' "$SERVER_JS" || fail "Compiled server is missing start_cv_verify"
grep -q 'Go test commands are restricted to the cybermanmac' "$SERVER_JS" || fail "Compiled server is missing the restricted CybermanMac Go test runner"
grep -q 'scripts/restart-mcp-connector.sh' "$SERVER_JS" || fail "Compiled server is missing the fixed connector restart entry point"

printf '\n[3/4] Locating the exact tunnel-client process...\n'
MATCHED_PIDS=()
PIDS="$(find_tunnel_pids)"
while IFS= read -r line; do
  [[ -n "$line" ]] && MATCHED_PIDS+=("$line")
done <<< "$PIDS"

if [[ "${#MATCHED_PIDS[@]}" -ne 1 ]]; then
  printf 'Found %s matching tunnel processes.\n' "${#MATCHED_PIDS[@]}"
  printf '%s\n' "${MATCHED_PIDS[@]:-<none>}"
  fail "Refusing to guess which process to restart. No process was stopped."
fi

TUNNEL_PID="${MATCHED_PIDS[0]}"
TUNNEL_COMMAND="$(ps -p "$TUNNEL_PID" -o command= || true)"
[[ "$TUNNEL_COMMAND" == "$TUNNEL_BIN run --profile $PROFILE_NAME" ]] ||
  fail "PID command did not exactly confirm the expected tunnel process."

printf 'Stopping tunnel-client PID %s only.\n' "$TUNNEL_PID"
kill -TERM "$TUNNEL_PID"

STOPPED=false
for _ in {1..40}; do
  if ! kill -0 "$TUNNEL_PID" 2>/dev/null; then
    STOPPED=true
    break
  fi
  sleep 0.25
done
[[ "$STOPPED" == true ]] || fail "Tunnel client did not stop cleanly. Refusing to force-kill it."

printf '\n[4/4] Restarting the tunnel-client profile (which launches its configured MCP command)...\n'
: > "$LOG_FILE"
nohup "$TUNNEL_BIN" run --profile "$PROFILE_NAME" >>"$LOG_FILE" 2>&1 </dev/null &
NEW_TUNNEL_PID=$!
sleep 2

if ! kill -0 "$NEW_TUNNEL_PID" 2>/dev/null; then
  printf '\nTunnel client exited. Recent log output:\n'
  tail -80 "$LOG_FILE" || true
  fail "Tunnel client did not remain running. Check the log above."
fi

NEW_MATCHES=()
NEW_PIDS="$(find_tunnel_pids)"
while IFS= read -r line; do
  [[ -n "$line" ]] && NEW_MATCHES+=("$line")
done <<< "$NEW_PIDS"
[[ "${#NEW_MATCHES[@]}" -eq 1 ]] ||
  fail "Expected exactly one restarted tunnel process; found ${#NEW_MATCHES[@]}. Review $LOG_FILE."

printf '\nTunnel profile restarted. PID: %s\n' "${NEW_MATCHES[0]}"
printf 'Startup log: %s\n' "$LOG_FILE"
printf '\nNext: refresh/reconnect the ChatGPT MCP connection so it rediscovers the tool list.\n'
printf 'Confirm start_cv_verify, get_cv_verify_status, and get_cv_verify_result are available.\n'