#!/bin/sh
# dsh-autorestart - launcher for the out-of-DSH rescue console (POSIX).
#
# WHY THIS FILE EXISTS:
#
# On Windows the launcher is launch-rescue.bat. A .bat is useless on Linux
# and macOS, so this is the same launcher written for /bin/sh. It is what
# the Linux .desktop entry and the macOS .command file run.
#
# THE COMMENTS IN THIS FILE ARE PURE ASCII ON PURPOSE. A shell script whose
# comments are ASCII stays readable in every terminal, in every diff, and in
# every editor that guesses the wrong encoding. The ONE Chinese string in
# this file is not a comment: it is the message shown to the USER when node
# cannot be found, and it is printed with printf.
#
# Node lookup order:
#   1. $DSH_RESCUE_NODE   - an explicit path to a node binary
#   2. node on PATH
#   Neither found -> print the Chinese hint and exit with code 1.
#
# The server to start:
#   1. $DSH_RESCUE_SERVER - an absolute path to rescue-server.mjs
#   2. rescue-server.mjs next to this script
#
# The profile to rescue:
#   $DSH_RESCUE_PROFILE_DIR is turned into "--profile-dir <dir>".
#   An explicit --profile-dir argument always wins over it, because the
#   argument is passed last and the rescue server reads the last one.
set -e

NODE="${DSH_RESCUE_NODE:-}"
if [ -z "$NODE" ]; then
  NODE=$(command -v node 2>/dev/null || true)
fi
if [ -z "$NODE" ]; then
  printf '%s\n' '找不到 node：请先安装 Node.js，或者用环境变量 DSH_RESCUE_NODE 指定 node 的完整路径。' >&2
  exit 1
fi

SERVER="${DSH_RESCUE_SERVER:-}"
if [ -z "$SERVER" ]; then
  SERVER="$(dirname "$0")/rescue-server.mjs"
fi

if [ -n "${DSH_RESCUE_PROFILE_DIR:-}" ]; then
  set -- --profile-dir "$DSH_RESCUE_PROFILE_DIR" "$@"
fi

exec "$NODE" "$SERVER" "$@"
