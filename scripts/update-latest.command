#!/bin/bash
# Standalone macOS launcher. Safe to copy outside the repository.
set -euo pipefail
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.cargo/bin"
dir=$(cd "$(dirname "$0")" && pwd)
if [[ -e "$dir/../.git" && -f "$dir/update-all.mjs" ]]; then
  repo=$(cd "$dir/.." && pwd)
else
  repo="${REBOTARM_DESK_REPO:-$HOME/Project/easy_debug}"
fi
preview=0
for arg in "$@"; do
  case "$arg" in
    --help) echo "用法：$0 [--host SSH别名] [--dry-run]"; exit 0 ;;
    --dry-run) preview=1 ;;
  esac
done
[[ "$(uname -s)" == Darwin ]] || { echo '请在 macOS 上运行' >&2; exit 1; }
remote=$(git -C "$repo" remote get-url origin)
case "${remote%.git}" in
  git@github.com:phamstered/rebotarm-debug-desk|git@github.com:phamstered/robot-debug-desk|\
  https://github.com/phamstered/rebotarm-debug-desk|https://github.com/phamstered/robot-debug-desk) ;;
  *) echo "请核对项目 origin，拒绝更新未知仓库" >&2; exit 1 ;;
esac
git -C "$repo" fetch --no-write-fetch-head --no-tags origin refs/heads/main:refs/remotes/origin/main
commit=$(git -C "$repo" rev-parse --verify "refs/remotes/origin/main^{commit}")
sandbox=$(mktemp -d /tmp/robot-console-update.XXXXXXXX)
cleanup() {
  cd "$repo"
  if [[ -e "$sandbox/desk/.git" ]]; then
    git worktree remove "$sandbox/desk" || { echo "临时工作区仍有改动，保留在 $sandbox/desk" >&2; return; }
  fi
  rmdir "$sandbox"
}
trap cleanup EXIT
git -C "$repo" worktree add --detach "$sandbox/desk" "$commit"
cd "$sandbox/desk"
if [[ "$preview" == 0 ]]; then
  npm ci --no-audit --no-fund
fi
node scripts/update-all.mjs "$@"
