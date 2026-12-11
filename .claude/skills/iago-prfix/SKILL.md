---
name: iago-prfix
description: >-
  Use after a PR review to fix all review comments on the current branch's PR.
  Tags @claude on the PR, which triggers the GitHub Action review-fix loop.
---

## Purpose

Fix every review comment on this branch's open PR, whatever its base (`main`,
Sentria's `sentria-qc`, or a feature integration branch). Tags @claude for a
REVIEW (not fix) — `claude.yml` reviews (read-only: findings go only in its
review comment), then `claude-review-fix.yml` handles the automated fix → build →
push → re-review loop (5 rounds per @claude tag; each `/iago-prfix` starts a fresh
cycle).

## Arguments

`/iago-prfix` — fix all comments on the current branch's PR.

Optional:
- `{pr-number}` — target a specific PR (e.g., `/iago-prfix 42`).
- `{pr-number} {pr-number} ...` — fix multiple PRs sequentially.
- `--all` — find and fix all open PRs with unresolved review comments.

## Preconditions

- `gh` CLI must be authenticated.
- If no PR numbers given and no `--all` flag: must be on a feature branch with
  an open PR (any base).
- The repo must have `.github/workflows/claude-review-fix.yml` installed.
  `issue_comment` workflows run the DEFAULT branch's copy of the workflow file,
  so a repo gets a loop fix only once it is on its default branch.

## Steps

### 1. Identify the PR(s)

**Single PR (default):**
```bash
gh pr view --json number,url,headRefName,baseRefName
```

If no open PR found, STOP: "No open PR found for this branch."

**Multiple PRs (explicit numbers):**
```bash
gh pr view {number} --json number,url,headRefName,baseRefName
```

**All PRs (`--all` flag):**
```bash
gh pr list --state open --json number,url,headRefName,baseRefName,reviewDecision
```

Filter to PRs with open findings: the latest finished `claude[bot]` review ends in
`Verdict: FAIL` or `Verdict: PASS_WITH_CONCERNS` (the CI reviewer writes its findings
only there), or a person requested changes or left unresolved review comments.

### 2. Skip PRs that change the review loop itself

For each PR, list its changed files. A failed listing is not an empty one, so
do not tag that PR either:

```bash
if files=$(gh api --paginate "repos/{owner}/{repo}/pulls/{number}/files" --jq '.[] | .filename, (.previous_filename // empty)'); then
  printf '%s\n' "$files" | grep -E '^\.github/workflows/claude(-review-fix)?\.yml$' && echo "LOOP CHANGE: do not tag"
else
  echo "LISTING FAILED: do not tag"
fi
```

Any match → do NOT tag that PR. A tag runs the default branch's copy of these
workflows, not the PR's, so it cannot test the change: it only adds rounds and
posts, and a default-branch loop older than the change may push edits to the
PR's own workflow files. Tell the user, and gate the PR in-session with
`/dual-adversarial` instead; the new loop proves itself on the first PR tagged
after the merge. With `--all`, skip these PRs and list them in the report.

### 3. Tag @claude on each PR

For each PR, post a comment that triggers `claude.yml` to REVIEW:

```bash
gh pr comment {number} --body "@claude Review this PR. Check all existing review comments and whether they have been addressed. Flag any unresolved findings. General pass for anything unexpected."
```

The review-fix loop handles everything after:
1. `claude.yml` reviews → posts findings → signals `[claude-review-complete]`
2. `claude-review-fix.yml` fixes all findings → pushes → re-tags @claude
3. `claude.yml` re-reviews → if clean, posts summary → human merges
4. If still findings → loop repeats (5 rounds per @claude tag)

The reviewer is read-only: it runs no PR code (no installs, tests, scripts or repo
hooks), reads the changed files and the PR's CI results, reads comments only from
write-access users, and has no tools to edit files, commit, open issues or edit the
PR. Fork PRs, and PRs whose author is a bot or lacks write access, are not reviewed or
fixed in CI (review those by hand);
a round that changes nothing ends the loop. The fix loop never changes `CLAUDE.md`,
`.claude/`, `AGENTS.md`, `.mcp.json`, `.husky/` (the action swaps in the base branch's
copies), `.npmrc`, `bunfig.toml` or `.github/workflows/`, in any letter case; the fix
agent names findings there in the round's commit message (or, when the round changes
nothing, the stop comment links the run) — fix them locally, then `/iago-prfix` again.

### 4. Report

Display:
1. PR(s) tagged
2. PR URLs
3. PR(s) skipped in step 2, and why
4. "Review-fix loop running on GitHub Actions. Check PR for progress."

## Boundaries

- ALL comments are fixed. Zero tolerance for skipping.
- The orchestrator does NOT implement fixes directly — the Action does.
- Never close or resolve review threads programmatically.
- The loop has built-in safety limits: 5 rounds per @claude tag.
