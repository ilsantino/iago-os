#!/usr/bin/env bash
# Behavioral tests for scripts/sync-workflows.sh.
#
# The script exists because Claude Code loads a Workflow `scriptPath` only from inside the
# session's own folders, so every repo that is not iago-os needs a real copy of the workflow
# scripts. A copy that drifts, a copy git can see, or a copy the Workflow tool refuses
# (symlink, hard link) each fail far from here, in the middle of a client run. So the script
# is exercised against real throwaway repos and worktrees.
#
# Each case builds a fake iago-os (a copy of the script next to fixture workflow files), so
# no case depends on which workflows this repo ships. The last case runs the real script
# over whatever `.claude/workflows/*.js` holds today.
#
# Run:  bash scripts/test-sync-workflows.sh
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SUBJECT="${SCRIPT_DIR}/sync-workflows.sh"

PASS=0
FAIL=0

ok() {
  PASS=$((PASS + 1))
  echo "PASS  $1"
}
bad() {
  FAIL=$((FAIL + 1))
  echo "FAIL  $1"
  [ $# -gt 1 ] && printf '      %s\n' "$2"
}
assert_eq() { # <name> <expected> <actual>
  if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "expected [$2] got [$3]"; fi
}
assert_contains() { # <name> <haystack> <needle>
  case "$2" in
  *"$3"*) ok "$1" ;;
  *) bad "$1" "[$2] does not contain [$3]" ;;
  esac
}
assert_same_bytes() { # <name> <file-a> <file-b>
  if cmp -s "$2" "$3"; then ok "$1"; else bad "$1" "$2 and $3 differ (or one is missing)"; fi
}
assert_absent() { # <name> <path>
  if [ ! -e "$2" ] && [ ! -L "$2" ]; then ok "$1"; else bad "$1" "$2 exists"; fi
}
# A plain file the Workflow tool will load: regular, not a symlink, link count 1.
assert_loadable() { # <name> <path>
  if [ -n "$(find "$2" -maxdepth 0 -type f -links 1 2>/dev/null)" ]; then
    ok "$1"
  else
    bad "$1" "$2 is not a regular single-link file"
  fi
}

ROOT=$(mktemp -d)
ROOT=$(cd "$ROOT" && pwd -P)
trap 'rm -rf "$ROOT"' EXIT

# A fake iago-os: the script under test plus fixture workflow sources. The script finds
# its sources relative to itself, so this needs no test-only switch in the script.
make_home() { # <name>  -> prints the home dir
  local home="$ROOT/$1"
  mkdir -p "$home/scripts" "$home/.claude/workflows"
  cp "$SUBJECT" "$home/scripts/sync-workflows.sh" 2>/dev/null || true
  printf "export const meta = { name: 'alpha', description: 'fixture' }\nreturn 'alpha v1'\n" >"$home/.claude/workflows/alpha.js"
  printf "export const meta = { name: 'beta', description: 'fixture' }\nreturn 'beta v1'\n" >"$home/.claude/workflows/beta.js"
  printf "// a helper module, not a workflow script\n" >"$home/.claude/workflows/helper.mjs"
  printf "// a test harness, not a workflow script\n" >"$home/.claude/workflows/alpha.test.mjs"
  echo "$home"
}

# A client repo with one commit. <ignore> = gitignore | exclude | none.
make_project() { # <name> <ignore>  -> prints the project dir
  local dir="$ROOT/$1"
  mkdir -p "$dir"
  (
    cd "$dir" || exit 1
    git init -q -b main
    git config user.email test@example.invalid
    git config user.name test
    echo "# client" >README.md
    case "$2" in
    gitignore) printf '.iago/state/\n' >.gitignore ;;
    exclude) printf '.iago/state/\n' >>.git/info/exclude ;;
    none) : ;;
    esac
    git add -A
    git commit -q -m "chore: init"
  )
  echo "$dir"
}

run_sync() { # <home> [args...]  -> sets OUT, ERR, RC
  local home=$1
  shift
  OUT=$(bash "$home/scripts/sync-workflows.sh" "$@" 2>"$ROOT/stderr.txt")
  RC=$?
  ERR=$(cat "$ROOT/stderr.txt")
}

# ── 1. copies every workflow script, byte for byte ─────────────────────────────────
HOME1=$(make_home home1)
P1=$(make_project p1 gitignore)
run_sync "$HOME1" "$P1"
assert_eq "copy: exits 0" 0 "$RC"
assert_eq "copy: stdout is exactly the copy directory" "$P1/.iago/state/wf" "$OUT"
assert_same_bytes "copy: alpha.js is byte-identical" "$HOME1/.claude/workflows/alpha.js" "$P1/.iago/state/wf/alpha.js"
assert_same_bytes "copy: beta.js is byte-identical" "$HOME1/.claude/workflows/beta.js" "$P1/.iago/state/wf/beta.js"
assert_loadable "copy: alpha.js is a regular single-link file" "$P1/.iago/state/wf/alpha.js"
assert_absent "copy: helper .mjs is not copied" "$P1/.iago/state/wf/helper.mjs"
assert_absent "copy: test .mjs is not copied" "$P1/.iago/state/wf/alpha.test.mjs"
assert_eq "copy: git sees nothing new" "" "$(git -C "$P1" status --porcelain)"
assert_eq "copy: no temp files left behind" "" "$(find "$P1/.iago/state/wf" -name '.sync.*')"

# ── 2. a second run is a no-op ─────────────────────────────────────────────────────
inodes_before=$(ls -i "$P1/.iago/state/wf"/* "$P1/.iago/state/wf"/.synced 2>/dev/null | sort)
touch "$ROOT/marker"
sleep 1
run_sync "$HOME1" "$P1"
assert_eq "no-op: exits 0" 0 "$RC"
assert_eq "no-op: same stdout" "$P1/.iago/state/wf" "$OUT"
assert_eq "no-op: no file rewritten (inodes unchanged)" "$inodes_before" "$(ls -i "$P1/.iago/state/wf"/* "$P1/.iago/state/wf"/.synced 2>/dev/null | sort)"
assert_eq "no-op: no file touched (nothing newer than the marker)" "" "$(find "$P1/.iago/state/wf" -type f -newer "$ROOT/marker")"
assert_contains "no-op: reports nothing changed" "$ERR" "0 updated"

# ── 3. drift is repaired on every run ──────────────────────────────────────────────
# A hand-edited copy (the 2026-12-11 workaround) must not survive the next run.
echo "// hand edit" >>"$P1/.iago/state/wf/alpha.js"
run_sync "$HOME1" "$P1"
assert_same_bytes "drift: a hand-edited copy is restored" "$HOME1/.claude/workflows/alpha.js" "$P1/.iago/state/wf/alpha.js"
assert_contains "drift: the restore is reported" "$ERR" "alpha.js"
# A changed source reaches the copy.
printf "export const meta = { name: 'beta', description: 'fixture' }\nreturn 'beta v2'\n" >"$HOME1/.claude/workflows/beta.js"
run_sync "$HOME1" "$P1"
assert_same_bytes "drift: a changed source reaches the copy" "$HOME1/.claude/workflows/beta.js" "$P1/.iago/state/wf/beta.js"

# ── 4. copies the Workflow tool would refuse are replaced ──────────────────────────
# The tool resolves symlinks before its path check and refuses files with more than one
# hard link, so an identical-looking link is still a broken copy.
rm -f "$P1/.iago/state/wf/alpha.js"
ln -s "$HOME1/.claude/workflows/alpha.js" "$P1/.iago/state/wf/alpha.js"
rm -f "$P1/.iago/state/wf/beta.js"
ln "$HOME1/.claude/workflows/beta.js" "$P1/.iago/state/wf/beta.js"
run_sync "$HOME1" "$P1"
assert_eq "links: exits 0" 0 "$RC"
assert_loadable "links: a symlinked copy becomes a regular file" "$P1/.iago/state/wf/alpha.js"
assert_loadable "links: a hard-linked copy becomes a single-link file" "$P1/.iago/state/wf/beta.js"
assert_same_bytes "links: the replaced symlink has the source's bytes" "$HOME1/.claude/workflows/alpha.js" "$P1/.iago/state/wf/alpha.js"
assert_loadable "links: the source keeps a single link" "$HOME1/.claude/workflows/beta.js"

# Links to files that are NOT the source: a write through the link would change them.
echo "decoy: must never be written" >"$ROOT/decoy-symlink.txt"
echo "decoy: must never be written" >"$ROOT/decoy-hardlink.txt"
rm -f "$P1/.iago/state/wf/alpha.js" "$P1/.iago/state/wf/beta.js"
ln -s "$ROOT/decoy-symlink.txt" "$P1/.iago/state/wf/alpha.js"
ln "$ROOT/decoy-hardlink.txt" "$P1/.iago/state/wf/beta.js"
run_sync "$HOME1" "$P1"
assert_eq "links (decoy): exits 0" 0 "$RC"
assert_same_bytes "links (decoy): the symlink became a real copy" "$HOME1/.claude/workflows/alpha.js" "$P1/.iago/state/wf/alpha.js"
assert_same_bytes "links (decoy): the hard link became a real copy" "$HOME1/.claude/workflows/beta.js" "$P1/.iago/state/wf/beta.js"
assert_eq "links (decoy): the file behind the symlink is untouched" "decoy: must never be written" "$(cat "$ROOT/decoy-symlink.txt")"
assert_eq "links (decoy): the file behind the hard link is untouched" "decoy: must never be written" "$(cat "$ROOT/decoy-hardlink.txt")"
assert_loadable "links (decoy): the copy no longer shares the hard link" "$ROOT/decoy-hardlink.txt"

# A link to a directory under a script's name: `mv` would drop the file inside that directory.
mkdir -p "$ROOT/linked-dir"
rm -f "$P1/.iago/state/wf/alpha.js"
ln -s "$ROOT/linked-dir" "$P1/.iago/state/wf/alpha.js"
run_sync "$HOME1" "$P1"
assert_eq "links: a link to a directory is replaced, exit 0" 0 "$RC"
assert_loadable "links: the copy is a regular file again" "$P1/.iago/state/wf/alpha.js"
assert_eq "links: nothing was written into the linked directory" "" "$(ls -A "$ROOT/linked-dir")"

# ── 5. a workflow removed upstream is removed from the copy; foreign files stay ────
echo "mine" >"$P1/.iago/state/wf/notes.txt"
echo "// not from iago-os" >"$P1/.iago/state/wf/mine.js"
rm "$HOME1/.claude/workflows/beta.js"
run_sync "$HOME1" "$P1"
assert_eq "prune: exits 0" 0 "$RC"
assert_absent "prune: a copy whose source is gone is removed" "$P1/.iago/state/wf/beta.js"
assert_eq "prune: a file the script never wrote is kept" "mine" "$(cat "$P1/.iago/state/wf/notes.txt" 2>/dev/null)"
assert_eq "prune: a foreign .js the script never wrote is kept" "// not from iago-os" "$(cat "$P1/.iago/state/wf/mine.js" 2>/dev/null)"
echo "outside" >"$ROOT/outside-victim.txt"
printf '../../../../outside-victim.txt\n.hidden\n' >>"$P1/.iago/state/wf/.synced"
run_sync "$HOME1" "$P1"
assert_eq "prune: a path in the manifest is never followed" "outside" "$(cat "$ROOT/outside-victim.txt" 2>/dev/null)"
assert_same_bytes "prune: the remaining script is still in sync" "$HOME1/.claude/workflows/alpha.js" "$P1/.iago/state/wf/alpha.js"

# Each manifest rule on its own. The first entry does not start with a dot, so only the
# "no path" rule stops it; the second has no slash, so only the "no dotfile" rule does.
mkdir -p "$P1/.iago/state/wf/sub"
echo "outside" >"$ROOT/victim-slash.txt"
echo "foreign dotfile" >"$P1/.iago/state/wf/.keep-me"
printf 'sub/../../../../../victim-slash.txt\n.keep-me\n' >>"$P1/.iago/state/wf/.synced"
run_sync "$HOME1" "$P1"
assert_eq "prune: a path that does not start with a dot is never followed" "outside" "$(cat "$ROOT/victim-slash.txt" 2>/dev/null)"
assert_eq "prune: a dotfile named in the manifest is never removed" "foreign dotfile" "$(cat "$P1/.iago/state/wf/.keep-me" 2>/dev/null)"

# A manifest that is a symlink was not written by this script: it is never read as a list
# of files to remove, and it is replaced by a real file without touching its target.
echo "// foreign, named only by the planted list" >"$P1/.iago/state/wf/planted.js"
printf 'planted.js\n' >"$ROOT/planted-manifest.txt"
rm -f "$P1/.iago/state/wf/.synced"
ln -s "$ROOT/planted-manifest.txt" "$P1/.iago/state/wf/.synced"
run_sync "$HOME1" "$P1"
assert_eq "prune (linked manifest): exits 0" 0 "$RC"
assert_eq "prune (linked manifest): a file it names is kept" "// foreign, named only by the planted list" "$(cat "$P1/.iago/state/wf/planted.js" 2>/dev/null)"
assert_loadable "prune (linked manifest): the manifest is a real file again" "$P1/.iago/state/wf/.synced"
assert_eq "prune (linked manifest): the file behind the link is untouched" "planted.js" "$(cat "$ROOT/planted-manifest.txt")"

# A source renamed only in case. On a case-insensitive filesystem (the macOS default) the
# old name IS the new copy, so pruning after copying would delete the copy and exit 0.
HOME4=$(make_home home4)
P11=$(make_project p11 gitignore)
run_sync "$HOME4" "$P11"
mv "$HOME4/.claude/workflows/alpha.js" "$HOME4/.claude/workflows/renaming.tmp"
mv "$HOME4/.claude/workflows/renaming.tmp" "$HOME4/.claude/workflows/Alpha.js"
run_sync "$HOME4" "$P11"
assert_eq "case rename: exits 0" 0 "$RC"
assert_same_bytes "case rename: the renamed script still has a copy" "$HOME4/.claude/workflows/Alpha.js" "$P11/.iago/state/wf/Alpha.js"
assert_eq "case rename: exactly one copy, under the new name" "Alpha.js" "$(ls "$P11/.iago/state/wf" | grep -i '^alpha\.js$')"

# ── 6. a project that does not ignore .iago/state/ is refused, untouched ───────────
HOME2=$(make_home home2)
P2=$(make_project p2 none)
echo "keep me" >"$P2/untracked-before.txt"
status_before=$(git -C "$P2" status --porcelain)
run_sync "$HOME2" "$P2"
assert_eq "not ignored: exits 66" 66 "$RC"
assert_eq "not ignored: prints no copy directory" "" "$OUT"
assert_contains "not ignored: says why" "$ERR" "not ignored"
assert_contains "not ignored: gives the fix, with the clone's own exclude file" "$ERR" "echo '.iago/state/' >> '$P2/.git/info/exclude'"
assert_absent "not ignored: nothing is written" "$P2/.iago"
assert_eq "not ignored: git status unchanged" "$status_before" "$(git -C "$P2" status --porcelain)"
assert_eq "not ignored: the earlier untracked file is intact" "keep me" "$(cat "$P2/untracked-before.txt")"

# The printed fix, applied as printed, is enough.
echo '.iago/state/' >>"$P2/.git/info/exclude"
run_sync "$HOME2" "$P2"
assert_eq "not ignored: the printed fix makes the next run pass" 0 "$RC"
assert_eq "not ignored: the earlier untracked file is still the only thing git sees" "$status_before" "$(git -C "$P2" status --porcelain)"

# From a worktree, the printed fix names the clone's shared exclude file, not the worktree's.
PX=$(make_project px none)
git -C "$PX" worktree add -q -b feature "$ROOT/px-wt"
run_sync "$HOME2" "$ROOT/px-wt"
assert_eq "not ignored (worktree): exits 66" 66 "$RC"
assert_contains "not ignored (worktree): the fix names the shared exclude file" "$ERR" "'$PX/.git/info/exclude'"

# Ignored through .git/info/exclude only (no committed .gitignore) is accepted.
P3=$(make_project p3 exclude)
run_sync "$HOME2" "$P3"
assert_eq "info/exclude: exits 0" 0 "$RC"
assert_same_bytes "info/exclude: copy is byte-identical" "$HOME2/.claude/workflows/alpha.js" "$P3/.iago/state/wf/alpha.js"

# A copy path that is TRACKED is not ignored, whatever .gitignore says: git would commit it.
P4=$(make_project p4 gitignore)
mkdir -p "$P4/.iago/state/wf"
echo "// committed by mistake" >"$P4/.iago/state/wf/alpha.js"
git -C "$P4" add -f .iago/state/wf/alpha.js
git -C "$P4" commit -q -m "chore: track a copy by mistake"
run_sync "$HOME2" "$P4"
assert_eq "tracked copy: exits 66" 66 "$RC"
assert_eq "tracked copy: the tracked file is not overwritten" "// committed by mistake" "$(cat "$P4/.iago/state/wf/alpha.js")"
assert_eq "tracked copy: tree stays clean" "" "$(git -C "$P4" status --porcelain)"

# Ignoring the copies name by name leaves this script's temp files visible to git while a
# run lasts, and for good after an interrupted one: refused.
P12=$(make_project p12 none)
printf '.iago/state/wf/*.js\n.iago/state/wf/.synced\n' >>"$P12/.git/info/exclude"
run_sync "$HOME2" "$P12"
assert_eq "per-file ignore: exits 66" 66 "$RC"
assert_contains "per-file ignore: names what git would see" "$ERR" "temp files"
assert_absent "per-file ignore: nothing is written" "$P12/.iago"

# A repository of its own at .iago/ owns the copies, and the project's ignore rules say
# nothing about what that repository sees: refused.
P13=$(make_project p13 gitignore)
mkdir -p "$P13/.iago"
git -C "$P13/.iago" init -q
run_sync "$HOME2" "$P13"
assert_eq "nested repo: exits 66" 66 "$RC"
assert_contains "nested repo: says why" "$ERR" "git repository of its own"
assert_absent "nested repo: nothing is written" "$P13/.iago/state"

# ── 7. a git worktree gets its own copies ──────────────────────────────────────────
P5=$(make_project p5 gitignore)
git -C "$P5" worktree add -q -b feature "$ROOT/p5-wt"
run_sync "$HOME2" "$ROOT/p5-wt"
assert_eq "worktree: exits 0" 0 "$RC"
assert_eq "worktree: copies land inside the worktree" "$ROOT/p5-wt/.iago/state/wf" "$OUT"
assert_same_bytes "worktree: copy is byte-identical" "$HOME2/.claude/workflows/alpha.js" "$ROOT/p5-wt/.iago/state/wf/alpha.js"
assert_absent "worktree: the main checkout is not written to" "$P5/.iago"
assert_eq "worktree: git sees nothing new" "" "$(git -C "$ROOT/p5-wt" status --porcelain)"
# A worktree whose repo ignores the folder only through info/exclude (shared by all worktrees).
git -C "$P3" worktree add -q -b feature "$ROOT/p3-wt"
run_sync "$HOME2" "$ROOT/p3-wt"
assert_eq "worktree + info/exclude: exits 0" 0 "$RC"

# ── 8. git state is never touched ──────────────────────────────────────────────────
P6=$(make_project p6 gitignore)
echo "scratch" >"$P6/untracked.txt"
echo "edit" >>"$P6/README.md"
echo "staged" >"$P6/staged.txt"
git -C "$P6" add staged.txt
head_before=$(git -C "$P6" rev-parse HEAD)
status_before=$(git -C "$P6" status --porcelain)
run_sync "$HOME2" "$P6"
assert_eq "git state: exits 0 on a dirty tree (it is not this script's business)" 0 "$RC"
assert_eq "git state: HEAD unchanged" "$head_before" "$(git -C "$P6" rev-parse HEAD)"
assert_eq "git state: status unchanged (nothing staged, nothing swept)" "$status_before" "$(git -C "$P6" status --porcelain)"
assert_eq "git state: the earlier untracked file is intact" "scratch" "$(cat "$P6/untracked.txt")"

# ── 9. where the project is, and what it is ────────────────────────────────────────
# A path with a space, and a subdirectory of the repo: both resolve to the repo root.
P7=$(make_project "p7 with space" gitignore)
mkdir -p "$P7/src/deep"
run_sync "$HOME2" "$P7/src/deep"
assert_eq "paths: exits 0 for a subdirectory of a repo with a space in its path" 0 "$RC"
assert_eq "paths: copies land at the repo root" "$P7/.iago/state/wf" "$OUT"
# No argument: the current directory.
OUT=$(cd "$P7" && bash "$HOME2/scripts/sync-workflows.sh" 2>/dev/null)
assert_eq "paths: defaults to the current directory" "$P7/.iago/state/wf" "$OUT"
# Not a git work tree.
mkdir -p "$ROOT/plain"
run_sync "$HOME2" "$ROOT/plain"
assert_eq "not a repo: exits 65" 65 "$RC"
assert_absent "not a repo: nothing is written" "$ROOT/plain/.iago"
run_sync "$HOME2" "$ROOT/does-not-exist"
assert_eq "missing dir: exits 65" 65 "$RC"
run_sync "$HOME2" "$P7" extra-arg
assert_eq "usage: a second argument exits 64" 64 "$RC"

# The copy directory behind a symlink would resolve outside the project: refused.
P8=$(make_project p8 gitignore)
mkdir -p "$P8/.iago/state" "$ROOT/elsewhere"
ln -s "$ROOT/elsewhere" "$P8/.iago/state/wf"
run_sync "$HOME2" "$P8"
assert_eq "symlinked copy dir: exits 67" 67 "$RC"
assert_eq "symlinked copy dir: nothing is written through the link" "" "$(ls -A "$ROOT/elsewhere")"

# A copy that cannot be written fails loudly and leaves no temp file behind.
P14=$(make_project p14 gitignore)
mkdir -p "$P14/.iago/state/wf/alpha.js"
echo "mine" >"$P14/.iago/state/wf/alpha.js/kept.txt"
run_sync "$HOME2" "$P14"
assert_eq "blocked copy: a directory under a script's name exits 70" 70 "$RC"
assert_eq "blocked copy: prints no copy directory" "" "$OUT"
assert_eq "blocked copy: the directory is left alone" "mine" "$(cat "$P14/.iago/state/wf/alpha.js/kept.txt" 2>/dev/null)"
assert_eq "blocked copy: no temp file is left behind" "" "$(find "$P14/.iago/state/wf" -name '.sync.*')"
if [ "$(id -u)" -ne 0 ]; then # root reads any file, so the failure cannot be staged
  HOME5=$(make_home home5)
  P15=$(make_project p15 gitignore)
  chmod 000 "$HOME5/.claude/workflows/beta.js"
  run_sync "$HOME5" "$P15"
  chmod 644 "$HOME5/.claude/workflows/beta.js"
  assert_eq "unreadable source: exits 70" 70 "$RC"
  assert_eq "unreadable source: prints no copy directory" "" "$OUT"
  assert_eq "unreadable source: no temp file is left behind" "" "$(find "$P15/.iago/state/wf" -name '.sync.*')"
  assert_absent "unreadable source: no half-written copy" "$P15/.iago/state/wf/beta.js"
fi

# The temp file a copy is written through must not be guessable. An earlier version used
# <name>.tmp.<pid>: a link planted at that name was written through, to wherever it pointed.
# `exec` keeps the pid, so the planted names are exactly the ones that version would use.
P16=$(make_project p16 gitignore)
mkdir -p "$P16/.iago/state/wf"
echo "outside: must never be written" >"$ROOT/victim-temp.txt"
OUT=$(bash -c 'for n in alpha.js beta.js .synced; do ln -s "$1" "$2/$n.tmp.$$"; done; exec bash "$3" "$4"' _ \
  "$ROOT/victim-temp.txt" "$P16/.iago/state/wf" "$HOME2/scripts/sync-workflows.sh" "$P16" 2>/dev/null)
RC=$?
assert_eq "temp names: exits 0 with links planted at guessable temp names" 0 "$RC"
assert_eq "temp names: the file behind the planted links is untouched" "outside: must never be written" "$(cat "$ROOT/victim-temp.txt")"
assert_loadable "temp names: the copy is a real file" "$P16/.iago/state/wf/alpha.js"
assert_same_bytes "temp names: the copy is byte-identical" "$HOME2/.claude/workflows/alpha.js" "$P16/.iago/state/wf/alpha.js"

# No workflow scripts to copy: a broken install, not a success.
HOME3=$(make_home home3)
rm "$HOME3/.claude/workflows"/*.js
P9=$(make_project p9 gitignore)
run_sync "$HOME3" "$P9"
assert_eq "empty source: exits 68" 68 "$RC"
assert_absent "empty source: nothing is written" "$P9/.iago"

# ── 10. the real script over this repo's real workflows ────────────────────────────
# Generic on purpose: whatever *.js the folder holds today, each copy must match.
P10=$(make_project p10 gitignore)
OUT=$(bash "$SUBJECT" "$P10" 2>"$ROOT/stderr.txt")
RC=$?
assert_eq "real workflows: exits 0" 0 "$RC"
real_count=0
for src in "$SCRIPT_DIR"/../.claude/workflows/*.js; do
  [ -f "$src" ] || continue
  real_count=$((real_count + 1))
  assert_same_bytes "real workflows: $(basename "$src") is byte-identical" "$src" "$OUT/$(basename "$src")"
done
if [ "$real_count" -gt 0 ]; then ok "real workflows: found $real_count script(s) to check"; else bad "real workflows: no *.js found under .claude/workflows"; fi
assert_eq "real workflows: copied exactly the *.js files" "$real_count" "$(find "$OUT" -maxdepth 1 -name '*.js' -type f | wc -l | tr -d ' ')"

# ── 11. every caller goes through the copies ───────────────────────────────────────
# A scriptPath that points at the iago-os checkout works only from inside iago-os, which is
# exactly how the defect stayed hidden. Generic on purpose: any skill, rule or workflow.
REPO="$SCRIPT_DIR/.."
offenders=$(grep -rnE 'scriptPath:[^,]*\.claude/workflows/' "$REPO/.claude/skills" "$REPO/.claude/rules" 2>/dev/null || true)
assert_eq "callers: no skill or rule points a scriptPath into .claude/workflows" "" "$offenders"
offenders=$(grep -nE 'scriptPath:[^,}]*iagoRoot' "$REPO"/.claude/workflows/*.js 2>/dev/null || true)
assert_eq "callers: no workflow script builds a nested scriptPath from iagoRoot" "" "$offenders"

# One invocation, the same everywhere: every skill or rule that passes a <WF_DIR> scriptPath
# must carry the same two-line block, byte for byte (indentation aside). Three near-copies
# with three ways to find iago-os is how one of them ends up pointing at the client repo.
# Generic on purpose: no file is named, so this outlives any one skill or rule.
callers=$(grep -rlE 'scriptPath: *"<WF_DIR>/' "$REPO/.claude/skills" "$REPO/.claude/rules" 2>/dev/null | sort)
caller_count=0
all_pre=""
all_run=""
while IFS= read -r f; do
  [ -n "$f" ] || continue
  caller_count=$((caller_count + 1))
  label=${f#"$REPO"/}
  pre=$(sed -n 's/^[[:space:]]*\(IAGO_ROOT=.*PROJECT_DIR=.*\)$/\1/p' "$f")
  run=$(sed -n 's/^[[:space:]]*\(WF_DIR="\$(bash .*\)$/\1/p' "$f")
  assert_eq "callers: $label carries the sync block exactly once" "1 1" \
    "$(printf '%s\n' "$pre" | grep -c .) $(printf '%s\n' "$run" | grep -c .)"
  # Any other line that sets IAGO_ROOT in a caller must not find iago-os through git: from a
  # client repo `git rev-parse --show-toplevel` is the client.
  assert_eq "callers: $label never finds iago-os through git" "" "$(grep -n 'IAGO_ROOT=.*git rev-parse' "$f" || true)"
  all_pre="$all_pre$pre"$'\n'
  all_run="$all_run$run"$'\n'
done <<EOF
$callers
EOF
if [ "$caller_count" -gt 0 ]; then ok "callers: found $caller_count file(s) that load a workflow"; else bad "callers: no skill or rule loads a workflow through <WF_DIR>"; fi
assert_eq "callers: one way to set IAGO_ROOT and PROJECT_DIR, identical in every file" 1 \
  "$(printf '%s' "$all_pre" | grep . | sort -u | wc -l | tr -d ' ')"
assert_eq "callers: one sync line, identical in every file" 1 \
  "$(printf '%s' "$all_run" | grep . | sort -u | wc -l | tr -d ' ')"
canon_pre=$(printf '%s' "$all_pre" | grep . | sort -u | head -1)
canon_run=$(printf '%s' "$all_run" | grep . | sort -u | head -1)

# The block as documented, pasted into a shell from inside a client repo. The Bash tool's
# shell is zsh on macOS, so it runs there too when zsh exists.
run_block() { # <shell> <cwd> <home> <iago-os-root-or-empty> <project>  -> sets OUT, RC
  local snippet
  snippet=$(printf '%s\n%s\n' "$canon_pre" "$canon_run" | sed "s|<repo or worktree root>|$5|")
  if [ -n "$4" ]; then
    OUT=$(cd "$2" && HOME="$3" IAGO_OS_ROOT="$4" "$1" -c "$snippet" 2>/dev/null)
  else
    OUT=$(cd "$2" && env -u IAGO_OS_ROOT HOME="$3" "$1" -c "$snippet" 2>/dev/null)
  fi
  RC=$?
}
DOC_HOME="$ROOT/doc-home"
DOC_IAGO=$(make_home "doc-home/Developer/iago-os")
PD=$(make_project pd gitignore)
PD_BAD=$(make_project pd-bad none)
for sh in bash zsh; do
  command -v "$sh" >/dev/null 2>&1 || continue
  # IAGO_OS_ROOT unset, run from the client repo: iago-os is found under $HOME, never the client.
  run_block "$sh" "$PD" "$DOC_HOME" "" "$PD"
  assert_eq "documented block ($sh): exits 0 from a client repo with IAGO_OS_ROOT unset" 0 "$RC"
  assert_contains "documented block ($sh): prints IAGO_ROOT, the literal for args.iagoRoot" "$OUT" "IAGO_ROOT=$DOC_IAGO"
  assert_contains "documented block ($sh): prints WF_DIR, the literal for scriptPath" "$OUT" "WF_DIR=$PD/.iago/state/wf"
  assert_same_bytes "documented block ($sh): the copy is byte-identical" "$DOC_IAGO/.claude/workflows/alpha.js" "$PD/.iago/state/wf/alpha.js"
  # IAGO_OS_ROOT set: it wins.
  run_block "$sh" "$PD" "$DOC_HOME" "$HOME2" "$PD"
  assert_contains "documented block ($sh): IAGO_OS_ROOT wins when set" "$OUT" "IAGO_ROOT=$HOME2"
  # A refused sync must fail the whole line and print no WF_DIR to paste.
  run_block "$sh" "$PD_BAD" "$DOC_HOME" "" "$PD_BAD"
  assert_eq "documented block ($sh): a refused sync fails the line" 66 "$RC"
  assert_eq "documented block ($sh): a refused sync prints no path to paste" "" "$OUT"
done

echo
echo "sync-workflows: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
