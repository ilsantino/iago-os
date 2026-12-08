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

Filter to PRs that have `CHANGES_REQUESTED` or unresolved review comments.

### 2. Tag @claude on each PR

For each PR, post a comment that triggers `claude.yml` to REVIEW:

```bash
gh pr comment {number} --body "@claude Review this PR. Check all existing review comments and whether they have been addressed. Flag any unresolved findings. General pass for anything unexpected."
```

The review-fix loop handles everything after:
1. `claude.yml` reviews → posts findings → signals `[claude-review-complete]`
2. `claude-review-fix.yml` fixes all findings → pushes → re-tags @claude
3. `claude.yml` re-reviews → if clean, posts summary → human merges
4. If still findings → loop repeats (5 rounds per @claude tag)

The reviewer is read-only: it never edits files, commits, opens issues or edits
the PR. The fix loop never changes `CLAUDE.md`, `.claude/`, `AGENTS.md`,
`.mcp.json` or `.husky/` (the action swaps in the base branch's copies); findings
there come back as a PR comment — fix them locally, then `/iago-prfix` again.

### 3. Report

Display:
1. PR(s) tagged
2. PR URLs
3. "Review-fix loop running on GitHub Actions. Check PR for progress."

## Boundaries

- ALL comments are fixed. Zero tolerance for skipping.
- The orchestrator does NOT implement fixes directly — the Action does.
- Never close or resolve review threads programmatically.
- The loop has built-in safety limits: 5 rounds per @claude tag.
