# GitHub Pipeline Setup

Step-by-step guide for enabling the iaGO review-fix loop on any GitHub repo.
This powers the async PR review cycle: pipeline creates PR → tags @claude →
Claude reviews → fixes findings → re-reviews → posts summary → you merge.

How the loop behaves (since the 2026-12 port of sentria#626):

- The reviewer (`claude.yml`) is read-only by tool rules: Opus, up to 150 turns,
  strict tool list (`--permission-mode default`). It reads every changed file, runs
  the tests that cover them and reports findings only in its review comment; it has
  no tools to edit files, commit, open issues or edit the PR. That is not a security
  boundary: the token can write, and running the tests runs the PR's code.
- Only same-repository PRs are reviewed or fixed. A fork PR is skipped before
  anything is checked out: the job would run the fork's code next to secrets.
- The fix agent (`claude-review-fix.yml`) commits and is denied push tools; the workflow
  resets `CLAUDE.md`, `.claude/`, `AGENTS.md`, `.mcp.json`, `.husky/` (and the
  other config paths the action restores from the base branch) and
  `.github/workflows/` to the PR's own state. Findings in those paths come back as
  a PR comment for a person.
- `GH_PAT` never sits in a job that runs the PR's code: the signal comment, the
  push and the re-tag run in jobs of their own. The fix job hands its commits on as
  a git bundle; the push job checks that they build on the reviewed commit and
  leave every protected path alone, then fast-forwards the PR branch. The jobs
  that run PR code still hold the Claude App token (OIDC) and, in the review job,
  a read-only `GITHUB_TOKEN`.
- The signal names the commit that was reviewed (`sha=…`). If the PR head moved
  after the review, no fix round runs: the loop stops with a PR comment.
- Never tag a PR that changes `claude.yml` or `claude-review-fix.yml`: the tag
  runs the default branch's copy, so it cannot test the change. Gate it in-session
  (`/dual-adversarial`); `/iago-prfix` skips such PRs.
- The budget is 5 rounds per @claude tag: each `/iago-prfix` starts a fresh cycle.
  A round that changes nothing, or whose push fails, ends the loop with a PR
  comment, since re-reviewing the same code cannot give a different answer.
- A review is clean only when its last `Verdict:` line says PASS and no Critical,
  Important or Minor label is left in it; PASS_WITH_CONCERNS and FAIL start a round.
- Comment triggers need an author with write access: admin, maintain or write in
  the repository's collaborator permissions (OWNER / MEMBER / COLLABORATOR is only
  a pre-filter, since it includes read-only collaborators). That holds for the
  `@claude` tag, the `[claude-review-complete]` signal and the tag that resets the
  round count.
- Cost: every review is an Opus run with a dependency install and tests, and one
  @claude tag can trigger up to six of them (first review + five re-reviews), on
  the `CLAUDE_CODE_OAUTH_TOKEN` subscription.
- `issue_comment` workflows run the DEFAULT branch's copy of the workflow file,
  so a repo gets a loop fix only once it is on its default branch.

## What You Need

Two GitHub secrets on the target repo:

| Secret | What it does | Who provides it |
|--------|-------------|-----------------|
| `CLAUDE_CODE_OAUTH_TOKEN` | Authenticates Claude Code in GitHub Actions | Anthropic (your Claude plan) |
| `GH_PAT` | Posts cross-workflow signal comments | GitHub (your personal access token) |

**Why two tokens?** GitHub's built-in `GITHUB_TOKEN` cannot trigger other workflows.
The review-fix loop is two workflows chained together: `claude.yml` (review) →
`claude-review-fix.yml` (fix). The signal comment that chains them **must** come
from a Personal Access Token, not the default token.

## Step 1: Get CLAUDE_CODE_OAUTH_TOKEN

This token lets the GitHub Action run Claude Code on your behalf.

### Option A: From Anthropic Console (recommended)

1. Go to **https://console.anthropic.com**
2. Sign in with the account that has your Claude Max or Team subscription
3. Navigate to **Settings → Claude Code**
4. Under **OAuth tokens**, click **Create token**
5. Name it something like `github-actions-"orgname"`
6. Copy the token — you won't see it again

### Option B: From Claude Code CLI

```bash
# If already authenticated locally:
claude auth status
# Shows your current auth method and account

# To generate a new token:
claude auth token
# Outputs a token string — copy it
```

### Where to add it

You can add this at **org level** (covers all repos) or **repo level** (one repo at a time).

#### Org level (recommended — set once, works everywhere)

1. Go to **https://github.com/organizations/bas-labs/settings/secrets/actions**
   - You need **org admin** access for this page
2. Click **New organization secret**
3. Name: `CLAUDE_CODE_OAUTH_TOKEN`
4. Value: paste the token from Step 1
5. Repository access: select **All repositories** (or choose specific repos)
6. Click **Add secret**

#### Repo level (one repo at a time)

1. Go to `https://github.com/bas-labs/{repo-name}/settings/secrets/actions`
   - You need **admin** access to the repo
2. Click **New repository secret**
3. Name: `CLAUDE_CODE_OAUTH_TOKEN`
4. Value: paste the token from Step 1
5. Click **Add secret**

## Step 2: Create GH_PAT (GitHub Personal Access Token)

This token lets workflows post comments that trigger other workflows.

### Create the token

1. Go to **https://github.com/settings/tokens?type=beta**
   - This is your **personal** settings, not the org's
   - Use Fine-grained tokens (the `?type=beta` param takes you there)
2. Click **Generate new token**
3. Fill in:
   - **Token name:** `iago-review-loop` (or whatever you want)
   - **Expiration:** 90 days (set a calendar reminder to rotate)
   - **Resource owner:** `bas-labs` (the org that owns your repos)
   - **Repository access:** select **All repositories** (or pick specific ones)
   - **Permissions → Repository permissions:**
     - `Contents`: **Read and write** (the fix workflow pushes the agent's commits with it)
     - `Issues`: **Read and write** (signal comments are posted on issues)
     - `Pull requests`: **Read and write** (fix agent reads PR diff, posts comments)
     - `Metadata`: **Read-only** (auto-selected, required)
   - All other permissions: leave as **No access**
4. Click **Generate token**
5. **Copy the token immediately** — you will NOT see it again

### Alternative: Classic token (simpler but broader)

1. Go to **https://github.com/settings/tokens**
2. Click **Generate new token (classic)**
3. Fill in:
   - **Note:** `iago-review-loop`
   - **Expiration:** 90 days
   - **Scopes:** check `repo` (full control of private repositories)
4. Click **Generate token**
5. Copy the token

Fine-grained is more secure (least privilege). Classic is easier (one checkbox).
Both work.

### Add GH_PAT to each repo

Unlike `CLAUDE_CODE_OAUTH_TOKEN`, **GH_PAT should be a repo-level secret** (not org-level).
This is because the PAT is tied to your personal account, and you may want different
PATs per repo or team member.

1. Go to `https://github.com/bas-labs/{repo-name}/settings/secrets/actions`
2. Click **New repository secret**
3. Name: `GH_PAT`
4. Value: paste the token from above
5. Click **Add secret**

Repeat for each repo that needs the review-fix loop.

## Step 3: Add Workflow Files

If you scaffolded the project with `/iago-scaffold` or `new-client.sh`, the
workflow files are already there. Otherwise, copy them manually:

```bash
# From iago-os root:
mkdir -p /path/to/client-repo/.github/workflows

cp templates/client-project/.github/workflows/claude.yml \
   /path/to/client-repo/.github/workflows/

cp templates/client-project/.github/workflows/claude-review-fix.yml \
   /path/to/client-repo/.github/workflows/
```

**Push to the default branch (usually `main`).** `issue_comment` workflows run
the DEFAULT branch's copy of the workflow file, so a repo gets the loop (and any
later fix to it) only once the file is on its default branch. If you put it on
a feature branch, nothing will happen.

```bash
cd /path/to/client-repo
git add .github/workflows/
git commit -m "ci: add iaGO review-fix loop workflows"
git push origin main
```

## Step 4: Add CI Review Rules to CLAUDE.md

The GitHub Action reads the repo's `CLAUDE.md` for review instructions, from the
PR's BASE branch (the action restores it before Claude runs). Projects created
from `templates/client-project/CLAUDE.md.template` already have the section;
otherwise add a `## CI Review Rules` section. Minimum viable version:

```markdown
## CI Review Rules

When reviewing PRs (triggered by @claude), follow these rules:

### Procedure
- The review job is read-only: no file edits, commits, pushes, issues, PR
  title/body edits or `gh api` calls. Findings go only in the review comment;
  the fix loop applies them.
- Read every changed file in full (`gh pr diff --name-only`, then Read each).
  `CLAUDE.md`, `.claude/`, `AGENTS.md`, `.mcp.json`, `.husky/` hold the base
  branch's copies during the review: read the PR's version with
  `git show HEAD:<path>`.
- Run the tests that cover the changed files, plus lint and type-check. A
  failing suite is a finding; name the suites you ran.

### Output
- Report ONLY actionable findings (things that need to change)
- Do NOT list files/functions that are correct — no "clean" confirmations
- If everything is clean, just say "No issues found" and stop
- Categorize findings as **Critical**, **Important**, or **Minor**
- NEVER dismiss a finding as "acceptable" or "carry-over"
- End with one verdict line: `Verdict: PASS`, `Verdict: PASS_WITH_CONCERNS` or `Verdict: FAIL`.
  The fix loop reads the last such line; PASS counts as clean only with no Critical,
  Important or Minor label left in the review.

### Re-Review (when previous review comments exist)
- Check if previously flagged findings have been resolved
- Report only: (1) findings that are STILL unresolved, (2) NEW findings
- Do NOT re-report findings that were fixed
- If all previous findings are resolved and no new ones, verdict is PASS

Be concise. Findings only. No filler.
```

Customize the Critical rules per project (e.g., multi-tenancy violations for
Sentria, payment flow issues for Munet).

## Verification

After setup, test the full loop:

1. Create a test branch and PR:
   ```bash
   git checkout -b test/review-loop
   echo "// test" >> src/test-file.ts
   git add src/test-file.ts
   git commit -m "test: verify review loop"
   git push -u origin test/review-loop
   gh pr create --title "test: verify review loop" --body "Testing iaGO pipeline"
   ```

2. Tag @claude on the PR:
   ```bash
   gh pr comment test/review-loop --body "@claude Review this PR."
   ```

3. Watch the Actions tab: `https://github.com/bas-labs/{repo}/actions`
   - `Claude Code` workflow should fire (review)
   - After it finishes, `Claude Review Fix Loop` should fire (fix)
   - If clean, a summary comment appears. If not, the loop continues.

4. Clean up:
   ```bash
   gh pr close test/review-loop --delete-branch
   ```

If the `Claude Code` workflow fires but `Claude Review Fix Loop` does not, the
`GH_PAT` secret is missing or doesn't have the right permissions.

## Troubleshooting

### "Resource not accessible by integration"

Both jobs are deliberately narrow; check they match the template:

```yaml
# claude.yml (reviewer, read-only — it writes only through the Claude App token)
permissions:
  contents: read
  pull-requests: read
  issues: read
  id-token: write
  actions: read

# claude-review-fix.yml (pushes go through GH_PAT)
permissions:
  contents: read
  pull-requests: write
  issues: write
  id-token: write
```

### Review works but fix loop never starts

The signal comment (`[claude-review-complete]`) must be posted via `GH_PAT`,
not `GITHUB_TOKEN`. Comments from `GITHUB_TOKEN` cannot trigger other workflows.
Verify `GH_PAT` is set and has `Issues: Read and write` permission.

### "claude-code-action" fails with auth error

`CLAUDE_CODE_OAUTH_TOKEN` is missing or expired. Check:
- Repo settings → Secrets → verify the secret exists
- If org-level, verify the repo is in the secret's repository access list
- Token may have expired — regenerate from Anthropic Console

### Fix commits never reach the PR

The fix agent only commits; the `fix` job bundles the commits and the `publish`
job's `Push fix commits` step pushes them with `GH_PAT` in the push URL, as a
fast-forward of the PR branch. `GH_PAT` needs `Contents: Read and write`. When
the push fails (someone pushed in the meantime, or the bundle touches a protected
path) the run goes red, the loop posts a stop comment and does not re-tag @claude.

### A finding in CLAUDE.md, .claude/ or .github/workflows/ is never fixed

By design. The action swaps the config paths for the base branch's copies, the
loop never edits workflow files, and the push step resets all of them to the
PR's own state, so the fix agent answers with a PR comment instead. Fix them locally and tag again (`/iago-prfix`).

### Workflows don't fire at all

`issue_comment` workflows **must exist on the default branch**, and they run the
default branch's copy. If you added or changed them on a feature branch, nothing
changes until that reaches the default branch. Comment triggers also need an
author with write access (admin, maintain or write).

### Loop runs more than expected

The loop is capped at 5 rounds per @claude tag. If it's hitting max rounds repeatedly, the
CI Review Rules in `CLAUDE.md` may be too strict or the findings are
genuinely hard to auto-fix. Check the PR comments for the pattern.

## Token Rotation

GH_PATs expire. Set a calendar reminder for the expiration date.

To rotate:
1. Create a new token (same steps as above)
2. Update the `GH_PAT` secret on each repo
3. Delete the old token from https://github.com/settings/tokens

`CLAUDE_CODE_OAUTH_TOKEN` rotation depends on your Anthropic plan. Check
console.anthropic.com for token management.

## Quick Reference

| What | Where |
|------|-------|
| Create GH_PAT | https://github.com/settings/tokens?type=beta |
| Add repo secret | `https://github.com/bas-labs/{repo}/settings/secrets/actions` |
| Add org secret | https://github.com/organizations/bas-labs/settings/secrets/actions |
| Claude Code OAuth | https://console.anthropic.com → Settings → Claude Code |
| Workflow templates | `templates/client-project/.github/workflows/` |
| Live reference | iago-os `.github/workflows/` (same loop, plus iago-os's own review procedure) |
| Pipeline script | `scripts/execute-pipeline.sh` (local pipeline, not GitHub) |
