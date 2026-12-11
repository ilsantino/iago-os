# Workflow scripts refused outside iago-os: rule, fix, proof

Branch `fix/workflow-script-path`, 2026-12-11. Task: stop the path refusal that halts the
execution pipeline and the pre-merge gate when they run from a repo that is not iago-os.

## The rule (established, not assumed)

Claude Code loads a Workflow `scriptPath` only when the session's Read tool is already allowed
on the file's **real** path without asking. The same check runs for the top-level
`Workflow({ scriptPath })` and for a nested `workflow({ scriptPath })` inside a script.

A path passes when it is:

- inside the session's working directory, or a directory added to the session (`--add-dir`,
  `permissions.additionalDirectories`, a folder added in the desktop app);
- a path the Workflow tool itself returned, or the session's scratchpad;
- anything at all, if the session runs in `bypassPermissions` mode.

A path is refused when it is anywhere else, and also when:

- it is a symlink whose target is outside those folders (links are resolved before the check);
- the file has more than one hard link;
- it is a network path.

How this was established:

1. **Source.** The CLI build 2.1.334 carries readable JavaScript. The check resolves the path,
   refuses network shapes, opens the file, refuses `nlink > 1`, resolves the real path and asks
   the Read-permission layer about it; a "would ask because of the permission mode" answer is
   accepted only when the mode is `bypassPermissions`. The desktop app's bundled build (2.1.341)
   is bytecode with the same error strings, so its behaviour was confirmed by test instead.
2. **Zero-agent fixture workflows** (no model tokens inside the workflow), run in two clients:

   | Where the script was | Desktop 2.1.341, auto mode | CLI 2.1.334, default mode |
   |---|---|---|
   | Outside the session's folders | refused | refused (main checkout and git worktree) |
   | In an added directory | runs | runs (`--add-dir`), nested call included |
   | In the session scratchpad | runs | not tested |
   | Symlink inside → target outside | refused | not tested |
   | Hard-linked file | refused | not tested |
   | Nested `workflow()` to an outside path | refused, same message | refused, same message |

3. **Past transcripts on this machine and the migrated Windows archive**, 2026-09-08 to
   2026-12-11: 101 distinct Workflow calls with a recorded result.

   | Calls | Where the script lived | Client | Outcome |
   |---|---|---|---|
   | 73 | an untracked hand copy inside a client repo's own `.claude/workflows/` | desktop | ran |
   | 8 | the iago-os path, called from another repo | desktop, auto mode | **refused** |
   | 6 | the iago-os path, called from another repo | CLI, `bypassPermissions` | ran |
   | 6 | the iago-os path, session inside iago-os | desktop | ran |
   | 4 | a hand copy in the session scratchpad | desktop | ran |
   | 2 | a hand copy in `<repo>/.iago/state/wf/` (2026-12-11) | desktop | ran |
   | 2 | inline script | desktop | ran |

So the answers to the open questions:

- **Not new.** First refusal 2026-09-16 (2.1.271), then 09-22, 11-09, 11-10 and 12-11. Each
  session worked around it by hand and nobody recorded it.
- **Not desktop-only.** The CLI refuses the same call in its default mode. Every past CLI
  success ran in `bypassPermissions`, which is the one mode that skips the check.
- **Not worktree-specific.** A main checkout and a git worktree behave the same.
- **Not specific to the nested call.** Top-level and nested go through one check; on
  2026-12-11 the top-level call was refused first, and the nested one failed later because the
  hand-copied pipeline still pointed at iago-os.
- Calls into iago-os from another repo have **never** worked in a normal session. What looked
  like success was a hand copy inside the calling repo. One such copy of the fix workflow has
  already drifted from `main`.

## What changed

| File | Change | Pipeline-only? |
|---|---|---|
| `scripts/sync-workflows.sh` (new) | Copies every `.claude/workflows/*.js` to `<project>/.iago/state/wf/`, byte for byte, on each run; prints that folder. Refuses (exit 66, nothing written) when git would see the copies, with the one-line fix in the message. Replaces symlinked or hard-linked copies with plain files. Removes a copy whose source is gone only if an earlier run of the script wrote it. Never touches git state. | No. Knows no workflow by name. |
| `scripts/test-sync-workflows.sh` (new) | 136 checks over real throwaway repos and worktrees, built on fixture workflows. One case runs the real script over whatever `*.js` the folder holds. The last group fails if a skill, rule or workflow points a `scriptPath` at the iago-os checkout again, if the sync block differs between two callers, or if the block as documented does not run from a client repo. | No. Names no workflow, skill or rule file. |
| `.github/workflows/validate.yml` | Runs the new test in the existing "Validate Scripts" job, with a per-file syntax check. | No |
| `.claude/skills/dual-adversarial/SKILL.md` | Step 1 runs the sync block; the gate and the fix workflow are called from `<WF_DIR>`. | No. This is the caller that stays. |
| `.claude/rules/execution-pipeline.md` | New section "Loading a workflow script (every Workflow call)": the rule and the one invocation. | The new section and the pass #2 call are not; the edited "Invocation" block is. |
| `.claude/workflows/execute-pipeline.js` | The nested team gate is loaded from `args.workflowsDir` (default `<iagoRoot>/.claude/workflows`, the old behaviour). 18 lines, one of them the call. | **Yes** |
| `.claude/workflows/execute-pipeline.test.mjs` | Three cases: the gate is loaded from `workflowsDir` on the first review and the re-review; the fallback; every documented pipeline call passes `workflowsDir`. | **Yes** |
| `.claude/skills/iago-execute/SKILL.md`, `iago-quick/SKILL.md`, `subagent-driven-development/SKILL.md` | The sync block, `<WF_DIR>` script paths, the `workflowsDir` argument. | **Yes** |

The one invocation, byte-identical in the rule file and all four skills (the test checks it):

```bash
IAGO_ROOT="${IAGO_OS_ROOT:-$HOME/Developer/iago-os}"; PROJECT_DIR="<repo or worktree root>"   # same Bash call: variables do not outlive it
WF_DIR="$(bash "$IAGO_ROOT/scripts/sync-workflows.sh" "$PROJECT_DIR")" && echo "IAGO_ROOT=$IAGO_ROOT" && echo "WF_DIR=$WF_DIR"
```

```
Workflow({ scriptPath: "<WF_DIR>/<script>.js", args: { iagoRoot: "<IAGO_ROOT>", ... } })
```

The block prints both values the Workflow call needs as literals. A refused sync fails the whole
line and prints nothing to paste.

One behaviour change outside the copy step: with `IAGO_OS_ROOT` unset, the skills used to take
the iago-os root from `git rev-parse --show-toplevel`. From a client repo that is the client
root, which is the exact case this change exists for. They now fall back to
`~/Developer/iago-os`. The `home/` settings set `IAGO_OS_ROOT`, so nothing changes on a wired
machine.

When the pipeline is retired, delete the rows marked **Yes** with it. Nothing else in this
change refers to the pipeline. Not touched: fail-closed behaviour, review depth, severity
floors, `SECRET_EXCLUDES`, `scripts/execute-pipeline.sh`, `.iago/STATE.md`, any settings file.

Why the copies must be ignored by git, beyond the commit stage's `git add -A`: the fix workflow
asserts a clean `git status` before it starts, and both rollback paths sweep untracked files with
`git ls-files --others --exclude-standard`. An ignored copy is invisible to all three; a visible
one would block the fix workflow or be deleted mid-run.

## What was tested, and how

- `bash scripts/test-sync-workflows.sh`: 136 passed, 0 failed (macOS, bash 3.2.57; 7 of the
  checks run the documented block under zsh and are skipped where zsh is absent). Covers:
  - byte-identical copies; a no-op second run (same inodes, nothing newer than a marker);
    restore of a hand-edited copy;
  - symlinked and hard-linked copies replaced, with decoy targets proving nothing is written
    through a link; a link to a directory under a script's name;
  - prune limited to the script's own manifest, each manifest rule pinned on its own, a
    symlinked manifest never read, a source renamed only in case (the macOS trap);
  - refusal when the folder is not ignored (nothing written, status unchanged), the printed
    fix working as printed (also from a worktree), refusal when a copy path is tracked, when
    the copies are ignored only name by name (temp files would show), and when `.iago/` is a
    repository of its own;
  - a git worktree; a dirty tree left exactly as it was; a path with a space; a subdirectory;
    no argument; not a repo; a symlinked copy folder; an empty source folder;
  - failure paths leaving no temp file; links planted at guessable temp names left untouched;
  - the sync block identical in every caller, and run as documented from a client repo with
    `IAGO_OS_ROOT` unset and set, in bash and zsh.
- Mutation check on a scratch copy: 18 changes, one at a time (6 on the first version, 12 after
  the review: prune order, guessable temp name, cleanup trap, temp files outside the ignore
  gate, nested-repo check, each manifest rule, symlinked manifest, write through a link, one
  skill drifting from the block, the block not printing `IAGO_ROOT`, the block falling back to
  the git top-level). The suite failed every time.
- `node .claude/workflows/execute-pipeline.test.mjs`: 40 passed. The `workflowsDir` cases were
  red before the change; the caller guard fails when a skill drops the argument.
- `node .claude/workflows/dual-adversarial.test.mjs` 49 passed, `classifyTier.test.mjs` 22
  passed, `node scripts/validate-workflows.mjs` OK, `bash scripts/validate-skills.sh` OK.
- **The proof.** A fake iago-os (a copy of `sync-workflows.sh` next to two zero-agent fixture
  workflows) was synced into a throwaway client repo and into a git worktree of it. The outer
  fixture nests the inner one with the same `workflowsDir` expression the pipeline now uses.

  | Run | Client | Result |
  |---|---|---|
  | Client repo, main checkout, `workflowsDir` = synced folder | CLI 2.1.334, default mode | outer ran, nested ran |
  | Git worktree of it, same | CLI 2.1.334, default mode | outer ran, nested ran |
  | Same worktree, `workflowsDir` omitted (falls back to the fake iago-os) | CLI | nested refused, the 2026-12-11 message |
  | Worktree's synced copies | desktop 2.1.341, auto mode | outer ran, nested ran |
  | Same, `workflowsDir` omitted | desktop | nested refused |

  The fixture repos stayed clean in `git status` throughout. No pipeline run was spent. The
  three CLI rows were run again after the review, with the final script and the sync block
  pasted as documented: same results. The desktop rows used the first version of the script.
- The real script was run against an iago-os worktree: three copies identical to their sources,
  second run a no-op, nothing visible to git.

## Independent review

One Opus reviewer read the uncommitted change with no brief beyond the task: 0 Critical,
2 Important, 9 Minor.

Fixed:

- **Important.** The block printed `WF_DIR` only, and the lines it replaced were the only
  output that showed the iago-os root, which the Workflow call needs as a literal. A guessed
  root does not fail loudly (the review check modules are read from it). The block prints both.
- **Important.** Three different ways to find the iago-os root across the callers, one of which
  pointed at the client repo when `IAGO_OS_ROOT` was unset. One block now, identical everywhere.
- A source renamed only in case deleted its own copy on macOS and exited 0: prune runs first.
- Temp files had guessable names and were written through a planted link: `mktemp` inside the
  copy folder, removed on any exit.
- Temp files were outside the "git must not see it" check: a project that ignores the copies
  name by name is refused.
- A repository of its own at `.iago/` saw the copies: refused.
- The CI syntax check parsed only the first file on its line: the two new scripts get a loop.
- Three assertions that could not fail or did not pin their guard: rewritten with decoys.
- The docs did not say the session must hold the repo root: one sentence in the rule.

Left as it is, on purpose:

- **The `workflowsDir` fallback still fails late.** A caller that omits it from a client repo
  is refused at the review stage, after implement, build and commit. Throwing early would
  break the one setup where the old path loads (`bypassPermissions`). Every documented call
  passes it, and the pipeline test fails if one stops. Pipeline-only, retires with it.
- **One copy folder per project.** A sync from a second iago-os checkout replaces the scripts
  a run in the same project will load next. Stated in the script header and the rule.

## What could not be tested

- **A desktop session whose working folder is the client repo.** The desktop runs above came
  from a session rooted in iago-os, reading the fixture through its scratchpad. That is the same
  branch of the rule (a path the session may read), and the 2026-12-11 session ran this exact
  shape by hand, but a fresh desktop session inside a client repo has not run the new skills.
- **A real pipeline or gate run** through the edited skills. By design: the proof used fixtures.
  The first real `/dual-adversarial` from a client repo is the live check.
- **Linux.** The script uses only constructs that exist in both BSD and GNU tools, but the test
  has run only on macOS so far. CI runs it on ubuntu on this PR.
- **Cleanup on a signal.** The temp file is removed on a failed exit (tested). Removal on
  Ctrl-C or a kill goes through the same trap and was not staged.
- **shellcheck.** Not installed here and not part of CI.
- **A second machine.** Nothing here depends on machine setup beyond the skills being linked,
  as they already are.

## Found on the way, not fixed here

1. **A cleaner route may exist: workflows registered by name.** The same CLI build loads named
   workflows from the user's own `~/.claude/workflows/` folder as well as from a project's
   `.claude/workflows/`, and both the Workflow tool and a nested `workflow()` accept a name
   instead of a path. If that folder were a link to `iago-os/.claude/workflows` (as `agents` and
   `skills` already are), a call by name would need no copy, no sync step and no
   `workflowsDir`. This is **read from source only, not tested**: registering a fixture there
   means writing under `~/.claude`, which this session was not allowed to do, and an isolated
   config folder is not logged in. Two things to check before relying on it: a project-level
   workflow with the same name overrides the user-level one (so a stale copy in a client repo
   would win silently), and every script in the folder would be listed in every session. Worth a
   ten-minute test by hand once the pipeline is retired and only one workflow remains.
2. **Hand copies in a client repo.** One client repo has untracked copies of the gate and fix
   workflows in its own `.claude/workflows/`; 73 past runs used them, and the fix-workflow copy
   no longer matches `main`. With this change the skills stop using them. They should be deleted
   there by whoever owns that checkout.
3. **Hand copies in `.iago/state/wf/` from 2026-12-11.** The next sync in that worktree
   overwrites both with the current scripts and reports it.
4. **The CI syntax check covers one file.** `bash -n a.sh b.sh …` in "Validate Scripts" parses
   only `a.sh`; the other eight names on that line are never checked. Older than this change.
5. **`scripts/test-pipeline-wip-restore.sh` fails 3 of 44 checks on macOS** (the slug with an
   internal `..`). It passes on CI (ubuntu) and this change does not touch it.
