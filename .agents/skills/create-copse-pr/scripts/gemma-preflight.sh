#!/usr/bin/env bash
set -eu

# Run this script from a separately trusted reviewer checkout. Its working
# directory is the candidate checkout; only immutable Git objects are inputs.
if [[ $# -ne 2 || ! $1 =~ ^[0-9a-f]{40}$ || ! $2 =~ ^[0-9a-f]{40}$ || $1 == "$2" ]]; then
  printf 'Usage: %s <base-commit-sha> <head-commit-sha>\n' "$0" >&2
  exit 2
fi

# The reviewer materializes scratch worktrees. Keep Git from fetching
# missing objects or downloading LFS objects while doing so.
export GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 GIT_LFS_SKIP_SMUDGE=1
export GIT_ALLOW_PROTOCOL=''
if ! git cat-file -t "$1" 2>/dev/null | grep -qx commit ||
   ! git cat-file -t "$2" 2>/dev/null | grep -qx commit; then
  printf '{"status":"unavailable","detail":"Both exact commits must already exist in the candidate checkout."}\n'
  exit 1
fi

trusted_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../../.." && pwd -P)
exec node "$trusted_root/packages/review/bin/copse-review.mjs" studio-advisory \
  --base "$1" --head "$2"
