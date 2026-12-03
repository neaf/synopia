#!/bin/bash
# Runs every check: the backend unit tests, a type check of the shell and its DaemonFilesTest, and a
# check of the page scripts (classic and modules). Prints one pass or fail line per part, plus
# the names of failing tests, and exits nonzero if any part fails.
#   app/check.sh          the fast parts, no Chrome
#   app/check.sh --page   then every headless page check (app/web/dev/cdp/run.sh all)
set -uo pipefail
page=0
case "${1:-}" in --page) page=1 ;; "") ;; *) echo "usage: app/check.sh [--page]" >&2; exit 2 ;; esac
app="$(cd "$(dirname "$0")" && pwd)"
failed=0
out="$(mktemp "${TMPDIR:-/tmp}/synopia-check.XXXXXX")"
ledger="$(mktemp "${TMPDIR:-/tmp}/synopia-check-pids.XXXXXX")"
trap 'rm -f "$out" "$ledger"' EXIT
# Run from inside a Synopia session, nothing here may carry its mark: the session would show the tests'
# processes as its detached runs (docs/macOS.md "Processes by an environment variable"). Everything started
# is tagged with this run instead, and the processes tests own are listed in the ledger, for the leak guard.
unset SYNOPIA_SESSION
export SYNOPIA_TEST_RUN=$$ SYNOPIA_TEST_LEDGER="$ledger"

# Backend, then the leak guard (test/end): no process the suite started is still alive
node --experimental-strip-types --disable-warning=ExperimentalWarning \
  --test --test-reporter=tap "$app"/backend/test/*.test.ts >"$out" 2>&1; suite=$?
guard="$(mktemp "${TMPDIR:-/tmp}/synopia-check-guard.XXXXXX")"
node --experimental-strip-types --disable-warning=ExperimentalWarning \
  --test --test-reporter=tap "$app"/backend/test/end/*.test.ts >"$guard" 2>&1; leaks=$?
if [ $suite -eq 0 ] && [ $leaks -eq 0 ]; then
  echo "backend: pass ($(sed -n 's/^# pass //p' "$out" | tail -1) tests, none left running)"
else
  failed=1
  [ $suite -eq 0 ] || { echo "backend: fail ($(sed -n 's/^# fail //p' "$out" | tail -1) failing)"; grep -E '^ *not ok ' "$out" | sed -E 's/^( *)not ok [0-9]+ - /\1  /'; }
  [ $leaks -eq 0 ] || { echo "backend: fail (processes left running, now ended)"; grep -E "^ *[+-] +'[0-9]+ " "$guard" | sed 's/^ */  /'; }
fi
rm -f "$guard"

# Shell
shopt -s nullglob
swift=("$app"/shell/*.swift)
if [ ${#swift[@]} -eq 0 ]; then
  failed=1
  echo "shell: fail (no Swift files in app/shell)"
elif ! swiftc -typecheck "${swift[@]}" >"$out" 2>&1; then
  failed=1
  echo "shell: fail (typecheck)"
  grep -E 'error:' "$out" | head -20
else
  # DaemonFilesTest: DaemonFiles.swift on the goldens, as a plain binary (no window)
  bin="$(mktemp -d "${TMPDIR:-/tmp}/synopia-shelltest.XXXXXX")"
  if ! swiftc "$app"/shell/DaemonFiles.swift "$app"/shell/test/DaemonFilesTest.swift -o "$bin/t" >"$out" 2>&1; then
    failed=1
    echo "shell: fail (DaemonFilesTest build)"
    grep -E 'error:' "$out" | head -20
  elif "$bin/t" "$app/shell/test/golden" >"$out" 2>&1; then
    echo "shell: pass (typecheck, $(sed -n 's/.*pass (\(.*\))/\1/p' "$out") in DaemonFilesTest)"
  else
    failed=1
    echo "shell: fail (DaemonFilesTest)"
    sed '1d' "$out" | head -20
  fi
  rm -rf "$bin"
fi

# Page scripts: each parses as index.html loads it (classic or module), and module imports resolve; then
# the page's unit tests (app/web/test: the pure parts of the modules, in Node)
if ! node "$app"/web/dev/check-web.mjs >"$out" 2>&1; then
  failed=1
  echo "web: fail"
  sed '$d' "$out" | sed 's/^/  /' | head -20
else
  read -r n c m < <(tail -1 "$out")
  if node --test --test-reporter=tap "$app"/web/test/*.test.js >"$out" 2>&1; then
    echo "web: pass ($n files: $c classic, $m modules; $(sed -n 's/^# pass //p' "$out" | tail -1) tests)"
  else
    failed=1
    echo "web: fail ($(sed -n 's/^# fail //p' "$out" | tail -1) failing tests)"
    grep -E '^ *not ok ' "$out" | sed -E 's/^( *)not ok [0-9]+ - /\1  /'
  fi
fi

# Page checks: headless Chrome against the scripted SDK, each in its own Chrome and backend
if [ $page -eq 1 ]; then
  # waited as a background child, so a TERM or Ctrl-C here reaches it at once and each run's teardown runs
  "$app"/web/dev/cdp/run.sh all >"$out" 2>&1 & pages=$!
  trap 'kill -TERM "$pages" 2>/dev/null; wait "$pages"; exit 130' INT TERM
  if wait "$pages"; then
    echo "page: pass ($(grep -c '^[a-z]* *pass ' "$out") checks)"
  else
    failed=1
    echo "page: fail"
    sed -n '2,$p' "$out" | grep -v ' pass [0-9]*/[0-9]*$'
  fi
fi

exit $failed
