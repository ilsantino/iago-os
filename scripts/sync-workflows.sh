#!/usr/bin/env bash
# Copy the workflow scripts into a project, so the Workflow tool will load them there.
#
# Why this exists
#   Claude Code loads a Workflow `scriptPath` (the top-level call and a nested `workflow()`
#   alike) only when the file's REAL path is one the session can already read without
#   asking: the working directory or a directory added to the session. The scripts live in
#   iago-os, so from any other repo they are refused. A symlink does not help (links are
#   resolved before the check) and neither does a hard link (files with more than one link
#   are refused). A plain copy inside the project is the one shape that loads with no
#   permission change.
#
# What it does
#   Copies every `*.js` in <this repo>/.claude/workflows/ to <project>/.iago/state/wf/, byte
#   for byte, on every run. A copy can therefore never drift from its source, and a
#   hand-edited copy does not survive the next run. It knows nothing about any particular
#   workflow. A copy whose source no longer exists is removed, but only if an earlier run of
#   this script wrote it (tracked in `.synced`): files it never wrote are left alone.
#
#   It never touches git state: nothing is staged, committed, stashed or cleaned. It refuses
#   to write anything when git would see the copies, because callers commit with
#   `git add -A` and block on a dirty tree.
#
#   There is one copy folder per project, shared by every run in it. A sync from another
#   iago-os checkout replaces the scripts a workflow already running there will load next.
#
# Usage
#   scripts/sync-workflows.sh [PROJECT_DIR]     (default: the current directory)
#
#   PROJECT_DIR is any directory inside the repo or worktree the session is working in.
#   The copies go to that repo's root, which must be inside the session's own folders.
#
# Output
#   stdout  the absolute path of the copy directory, one line, nothing else
#   stderr  what changed
#
# Exit codes
#   0   in sync (copies written, or already identical)
#   64  usage error
#   65  PROJECT_DIR is missing or not inside a git work tree
#   66  git would see the copies there: .iago/state/ is not ignored, a copy path is
#       tracked, or a folder on the way is a git repository of its own (nothing written)
#   67  the copy directory or a parent of it is a symlink (nothing written)
#   68  no workflow scripts found next to this script (broken install)
#   70  a copy could not be written or did not verify

set -euo pipefail

die() { # <exit code> <message...>
  local code=$1
  shift
  printf 'sync-workflows: %s\n' "$*" >&2
  exit "$code"
}

# The one temp file a run may hold at a time, removed however the run ends.
TMP_FILE=""
cleanup() { [ -z "$TMP_FILE" ] || rm -f "$TMP_FILE"; }
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

[ $# -le 1 ] || die 64 "usage: sync-workflows.sh [PROJECT_DIR]"

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.claude/workflows" 2>/dev/null && pwd -P)" ||
  die 68 "no .claude/workflows folder next to this script"

PROJECT="${1:-$PWD}"
[ -d "$PROJECT" ] || die 65 "not a directory: $PROJECT"
TOP="$(git -C "$PROJECT" rev-parse --show-toplevel 2>/dev/null)" ||
  die 65 "not inside a git work tree: $PROJECT"
TOP="$(cd "$TOP" && pwd -P)"

REL_DIR=".iago/state/wf"
DEST="$TOP/$REL_DIR"
MANIFEST=".synced"
TMP_PREFIX=".sync" # temp files are <copy dir>/.sync.XXXXXX

# The scripts to copy: every *.js, nothing else (tests and helpers are .mjs).
NAMES=()
for src in "$SRC_DIR"/*.js; do
  [ -f "$src" ] || continue
  NAMES+=("$(basename "$src")")
done
[ ${#NAMES[@]} -gt 0 ] || die 68 "no *.js workflow scripts in $SRC_DIR"

# A copy directory behind a symlink resolves outside the project: the Workflow tool would
# refuse it, and this script would be writing somewhere it was not pointed at.
for part in ".iago" ".iago/state" "$REL_DIR"; do
  [ ! -L "$TOP/$part" ] || die 67 "$TOP/$part is a symlink; the copies must live inside the project itself"
  # A nested repository (or submodule) on the way owns the copies instead of the project,
  # and the check below asks only the project. Refuse rather than vouch for a repo not asked.
  [ ! -e "$TOP/$part/.git" ] || die 66 "$TOP/$part is a git repository of its own, so nothing was written.
  It would see the copies, and only the ignore rules of $TOP are checked here."
done

# Refuse before writing anything if git would see a copy. `check-ignore` answers "not
# ignored" for a tracked path too, which is the right answer here: git would commit it.
# The last name stands for this script's own temp files: an interrupted run can leave one
# behind, so a project that ignores the copies name by name is refused as well.
for name in "${NAMES[@]}" "$MANIFEST" "$TMP_PREFIX.probe"; do
  if ! git -C "$TOP" check-ignore -q -- "$REL_DIR/$name" 2>/dev/null; then
    # The exclude file of the clone itself: shared by every worktree, never committed.
    exclude="$(cd "$TOP" && cd "$(git rev-parse --git-common-dir)" && pwd -P)/info/exclude" ||
      exclude="<the clone's .git folder>/info/exclude"
    what="$REL_DIR/$name"
    [ "$name" != "$TMP_PREFIX.probe" ] || what="$REL_DIR/$TMP_PREFIX.* (this script's temp files)"
    die 66 "$what is not ignored by git in $TOP, so nothing was written.
  The callers commit with 'git add -A' and block on a dirty tree, so the copies must stay invisible to git.
  Ignore the folder for this clone (never committed, covers every worktree of it):
    echo '.iago/state/' >> '$exclude'
  or add '.iago/state/' to the project's .gitignore. If the path is tracked, untrack it first."
  fi
done

mkdir -p "$DEST" || die 70 "cannot create $DEST"

# True when <copy> is a regular single-link file with the same bytes as <source>: the only
# kind of copy that is both current and loadable. `find -type f` does not follow a symlink.
in_sync() { # <source> <copy>
  [ -n "$(find "$2" -maxdepth 0 -type f -links 1 2>/dev/null)" ] && cmp -s "$1" "$2"
}

# Write through a temp file and rename: a reader never sees a half-written script, and a
# symlink or hard link at the destination is replaced, never written through. (`mv` onto a
# symlink that points at a directory would move the file INTO that directory, so a link is
# removed first.)
replace_file() { # <temp file> <destination>
  if [ -L "$2" ]; then
    rm -f "$2"
  elif [ -d "$2" ]; then
    rm -f "$1"
    die 70 "$2 is a directory"
  fi
  if ! mv -f "$1" "$2"; then
    rm -f "$1"
    die 70 "could not write $2"
  fi
}

# A fresh temp file inside the copy directory, so the rename stays on one filesystem.
# `mktemp` creates it exclusively under a name nobody can predict: a link planted at a
# guessable temp name would otherwise be written through, to wherever it points.
new_temp() { # sets TMP_FILE
  TMP_FILE=""
  TMP_FILE="$(mktemp "$DEST/$TMP_PREFIX.XXXXXX")" || die 70 "cannot create a temp file in $DEST"
}

install_copy() { # <source> <copy>
  new_temp
  if ! cp "$1" "$TMP_FILE" || ! chmod 644 "$TMP_FILE"; then
    die 70 "could not write $2"
  fi
  replace_file "$TMP_FILE" "$2"
  TMP_FILE=""
}

unchanged=0
updated=0
removed=0

# Remove copies this script wrote earlier whose source is gone. Anything not listed in the
# previous manifest was not written by this script and is never touched. This runs BEFORE
# the copies are written: on a case-insensitive filesystem a source renamed only in case
# (Alpha.js -> alpha.js) has an old name that is the same file as the new one, so removing
# it after the copy would delete the copy just verified.
if [ -f "$DEST/$MANIFEST" ] && [ ! -L "$DEST/$MANIFEST" ]; then
  while IFS= read -r old || [ -n "$old" ]; do
    case "$old" in
    "" | */* | .*) continue ;; # a bare file name only; never a path, never a dotfile
    esac
    keep=0
    for name in "${NAMES[@]}"; do
      if [ "$name" = "$old" ]; then
        keep=1
        break
      fi
    done
    [ "$keep" -eq 0 ] || continue
    if [ -f "$DEST/$old" ] || [ -L "$DEST/$old" ]; then
      rm -f "$DEST/$old"
      printf 'sync-workflows: removed %s (its source no longer exists)\n' "$old" >&2
      removed=$((removed + 1))
    fi
  done <"$DEST/$MANIFEST"
fi

for name in "${NAMES[@]}"; do
  if in_sync "$SRC_DIR/$name" "$DEST/$name"; then
    unchanged=$((unchanged + 1))
    continue
  fi
  if [ -e "$DEST/$name" ] || [ -L "$DEST/$name" ]; then
    printf 'sync-workflows: updated %s (the copy differed from its source or was a link)\n' "$name" >&2
  else
    printf 'sync-workflows: copied %s\n' "$name" >&2
  fi
  install_copy "$SRC_DIR/$name" "$DEST/$name"
  in_sync "$SRC_DIR/$name" "$DEST/$name" || die 70 "$DEST/$name did not verify after writing"
  updated=$((updated + 1))
done

# Record what this run owns, rewriting the manifest only when it changed.
new_temp
printf '%s\n' "${NAMES[@]}" >"$TMP_FILE" || die 70 "could not write $DEST/$MANIFEST"
if in_sync "$TMP_FILE" "$DEST/$MANIFEST"; then
  rm -f "$TMP_FILE"
else
  chmod 644 "$TMP_FILE" || die 70 "could not write $DEST/$MANIFEST"
  replace_file "$TMP_FILE" "$DEST/$MANIFEST"
fi
TMP_FILE=""

printf 'sync-workflows: %d script(s) in %s (%d unchanged, %d updated, %d removed)\n' \
  "${#NAMES[@]}" "$DEST" "$unchanged" "$updated" "$removed" >&2
printf '%s\n' "$DEST"
