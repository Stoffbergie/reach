import { defaultCommandTimeoutSeconds, resultRetrySeconds } from "../shared/config";
import { quoteShell } from "../shared/strings";
import { scriptUsage } from "../site/pages";

export function shellAgentScript(baseUrl: string, preparedCode?: string): string {
  const startPath = preparedCode ? `/${preparedCode}/join` : "/";
  return `#!/bin/sh
${scriptUsage(baseUrl, "#")}
set -u
BASE_URL=${quoteShell(baseUrl)}
START_PATH=${quoteShell(startPath)}

copy_text() {
  if command -v pbcopy >/dev/null 2>&1; then
    printf '%s' "$1" | pbcopy
  elif command -v wl-copy >/dev/null 2>&1; then
    printf '%s' "$1" | wl-copy
  elif command -v xclip >/dev/null 2>&1; then
    printf '%s' "$1" | xclip -selection clipboard
  elif command -v xsel >/dev/null 2>&1; then
    printf '%s' "$1" | xsel --clipboard --input
  elif command -v clip.exe >/dev/null 2>&1; then
    printf '%s' "$1" | clip.exe
  else
    return 1
  fi
}

decode_b64() {
  [ -n "$1" ] || return 0
  if command -v base64 >/dev/null 2>&1; then
    printf '%s' "$1" | base64 -d 2>/dev/null || printf '%s' "$1" | base64 -D 2>/dev/null || printf ''
  else
    printf ''
  fi
}

header_value() {
  awk -F': ' -v name="$1" 'tolower($1) == tolower(name) { sub("\\r$", "", $2); print $2; exit }' "$2"
}

end_session() {
  if [ "\${REACH_NO_END_ON_EXIT:-}" = "1" ]; then
    return 0
  fi
  curl -fsS --connect-timeout 5 --max-time 10 -X DELETE "$BASE_URL/$CODE" >/dev/null 2>&1 || true
}

cleanup() {
  rm -f "\${headers_file:-}" "\${body_file:-}" "\${stdout_file:-}" "\${stderr_file:-}"
  end_session
}

stop_command() {
  descendants=$(ps -A -o pid= -o ppid= 2>/dev/null | awk -v root="$1" '{ pids[NR] = $1; parent[$1] = $2 } END { for (row = 1; row <= NR; row++) { pid = pids[row]; ancestor = parent[pid]; while (ancestor > 1 && ancestor != root) ancestor = parent[ancestor]; if (ancestor == root) print pid } }')
  kill "$1" 2>/dev/null || return 1
  [ -z "$descendants" ] || kill $descendants 2>/dev/null
  return 0
}

run_shell() {
  command_file=$1
  cwd=$2
  timeout_seconds=$3
  stdout_file=$4
  stderr_file=$5
  if [ -n "$cwd" ]; then
    if [ ! -d "$cwd" ]; then
      printf 'Working directory does not exist: %s\\n' "$cwd" > "$stderr_file"
      return 1
    fi
    cd "$cwd" || return 1
  fi
  if command -v timeout >/dev/null 2>&1; then
    timeout "$((timeout_seconds + 1))" sh "$command_file" > "$stdout_file" 2> "$stderr_file" &
  else
    sh "$command_file" > "$stdout_file" 2> "$stderr_file" &
  fi
  command_pid=$!
  (
    trap 'kill $! 2>/dev/null; exit 1' TERM
    sleep "$timeout_seconds" &
    wait $! || exit 1
    trap '' TERM
    stop_command "$command_pid"
  ) &
  timer_pid=$!
  trap 'kill "$timer_pid" 2>/dev/null; stop_command "$command_pid"; exit 130' INT TERM
  wait "$command_pid" 2>/dev/null
  exit_code=$?
  kill "$timer_pid" 2>/dev/null
  if wait "$timer_pid" 2>/dev/null; then
    exit_code=124
    printf 'Command timed out after %s seconds\\n' "$timeout_seconds" >> "$stderr_file"
  fi
  return "$exit_code"
}

CODE=$(curl -sS --connect-timeout 5 --max-time 15 -X POST -H "X-Agent-Shell: sh" -H "X-Agent-Platform: $(uname -s)" "$BASE_URL$START_PATH") || exit 1
case "$CODE" in
  ????????) ;;
  *)
    printf '%s\\n' "$CODE" >&2
    exit 1
    ;;
esac

if [ "$START_PATH" != "/" ]; then
  SESSION_NOTE='connected, nothing to send back'
elif copy_text "$CODE"; then
  SESSION_NOTE='copied to clipboard'
else
  SESSION_NOTE='clipboard copy unavailable'
fi

printf 'Session: %s (%s)\\nStop anytime: Ctrl+C\\n' "$CODE" "$SESSION_NOTE"
trap 'exit 0' INT TERM
trap cleanup EXIT

command_id=
while true; do
  headers_file=$(mktemp)
  body_file=$(mktemp)
  status_code=$(curl -sS --connect-timeout 5 --max-time 35 -D "$headers_file" -o "$body_file" -w "%{http_code}" "$BASE_URL/$CODE/next?last=$command_id" || printf '000')
  if [ "$status_code" = "204" ]; then
    rm -f "$headers_file" "$body_file"
    continue
  fi
  if [ "$status_code" = "410" ] || [ "$status_code" = "404" ]; then
    rm -f "$headers_file" "$body_file"
    exit 0
  fi
  if [ "$status_code" != "200" ]; then
    cat "$body_file"
    printf '\\n'
    rm -f "$headers_file" "$body_file"
    sleep 1
    continue
  fi
  command_id=$(header_value X-Command-Id "$headers_file")
  cwd=$(decode_b64 "$(header_value X-Command-Cwd-Base64 "$headers_file")")
  timeout_seconds=$(header_value X-Command-Timeout "$headers_file")
  [ -n "$timeout_seconds" ] || timeout_seconds=${defaultCommandTimeoutSeconds}
  stdout_file=$(mktemp)
  stderr_file=$(mktemp)
  (run_shell "$body_file" "$cwd" "$timeout_seconds" "$stdout_file" "$stderr_file")
  exit_code=$?
  stdout_bytes=$(wc -c < "$stdout_file")
  cat "$stdout_file" "$stderr_file" > "$body_file"
  retry_until=$(($(date +%s) + ${resultRetrySeconds}))
  while true; do
    result_status=$(curl -sS --connect-timeout 5 --max-time 30 -o /dev/null -w "%{http_code}" -X POST -H "X-Stdout-Bytes: $stdout_bytes" --data-binary "@$body_file" "$BASE_URL/$CODE/result/$command_id?exit=$exit_code")
    case "$result_status" in
      "" | 000 | 5??) ;;
      *) break ;;
    esac
    [ "$(date +%s)" -lt "$retry_until" ] || break
    sleep 1
  done
  rm -f "$headers_file" "$body_file" "$stdout_file" "$stderr_file"
done
`;
}
