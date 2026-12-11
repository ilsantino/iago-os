# GitHub Pipeline Setup

Step-by-step guide for enabling the IAGO review-fix loop on any GitHub repo.
This powers the async PR review cycle: pipeline creates PR → tags @claude →
Claude reviews → fixes findings → re-reviews → posts summary → you merge.

How the loop behaves (since the 2026-12 port of sentria#626):

- Trust boundary: everything the loop acts on comes from someone with write access.
  The PR's code (no fork PRs), the `@claude` tag, the signal, and the comments the
  reviewer reads: `include_comments_by_actor` lists only the PR's commenters and
  reviewers with write access, plus `claude[bot]`. A drive-by comment never reaches
  the reviewer's prompt. Only PRs trigger it: `@claude` on an issue, or assigning
  Claude, starts nothing. The summary agent (clean review) gets the bound review,
  the loop's round commits and the diff of the reviewed commit (taken in a step
  before it starts, so a push meanwhile changes nothing), never the PR's comments;
  all it can do is post its summary comment, which names the reviewed commit.
- No agent that holds the Claude App token (reviewer, summary) loads anything from
  the checkout: `--setting-sources user` keeps out `.claude/settings.json` (whose
  hooks run `node .iago/hooks/*.mjs`, scripts the PR controls), project tool
  permissions and CLAUDE.md files. The reviewer reads CLAUDE.md, AGENTS.md and
  `.claude/rules/` as files instead (the action has put the base branch's copies
  there).
- The reviewer (`claude.yml`) is read-only by tool rules: Opus, up to 150 turns,
  strict tool list (`--permission-mode default`). It reads every changed file and
  the CI results for the reviewed commit (iago-os: the Validate run) and reports
  findings only in its review comment. It runs none of the PR's code: no install,
  tests or scripts, because its job holds the write-capable Claude App token and,
  after a fix round, the PR's code includes code the fix agent wrote. It has no
  tools to edit files, commit, open issues, edit the PR or read unfiltered comments
  (`gh pr view`), and no `git log/diff/show` (their `--output=<file>` writes files). **A client repo needs its own CI test workflow** for reviews to
  cite test results; without one the reviewer says so and reviews the code alone.
- The fix job installs with `npm ci --ignore-scripts`: no package's install script
  runs next to the Claude token. A dependency that needs one (iago-os `runtime/`'s
  `node-pty`) fails to load there; the fix agent says so instead of "fixing" it.
- Only same-repository PRs are reviewed or fixed. A fork PR is skipped before
  anything is checked out: the job would run the fork's code next to secrets. A PR
  whose author is a bot or lacks write access is neither reviewed (a notice in the
  Actions log) nor fixed (a stop comment): its title and body reach the reviewer
  unfiltered, anyone can open a PR from an existing branch of a public repository,
  and for such a PR the action swaps `.npmrc`, `bunfig.toml` and `package.json`'s
  command fields for the base branch's copies, which a round would commit.
- The fix agent runs with `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`: the commands it runs,
  the PR's tests among them, get no Anthropic or GitHub token in their environment.
  Only bubblewrap keeps them from reading the agent's own process through `/proc`,
  and the action installs it only when `allowed_non_write_users` is set, so the fix
  job installs it, lifts Ubuntu's AppArmor limit on user namespaces, and fails before
  the agent starts unless a command gets its own PID namespace. The fix step times out
  at 45 minutes, under the job's 60: a timed-out step still hands its commits on, a
  timed-out job (cancelled) would not. A failed or timed-out agent's uncommitted edits
  are dropped: only its finished commits go on.
- A PR whose head branch is the repository's default branch (a promotion PR from
  `main` into a release branch) is reviewed and gets its summary, but never a fix
  round: the fixes would be pushed straight onto the default branch. The check job
  stops with a notice, and the publish job reads the default branch again just
  before pushing and refuses it.
- The fix agent (`claude-review-fix.yml`) commits and is denied push tools. It runs
  with the fix job's own `GITHUB_TOKEN`, not the Claude App token. The action writes
  that token into the checkout's origin URL, where the PR's code can read it, so it
  is read-only (`contents`, `pull-requests`, `issues: read`): no push, comment or PR
  edit through it. The agent has no comment tool either. The workflow resets `CLAUDE.md`,
  `.claude/`, `AGENTS.md`, `.mcp.json`, `.husky/` (and the other config paths the
  action restores from the base branch), `.npmrc`, `bunfig.toml` and
  `.github/workflows/`, in any letter case, to the PR's own state, drops untracked
  files, and squashes the round into one commit without the PR's commit hooks. Findings it
  could not fix, and findings in protected paths, are named in its commit message, which
  the round's commit keeps; a round that changes nothing ends with a stop comment that
  links the run.
- `GH_PAT` never sits in a job that runs the PR's code: the signal comment, the
  push and the re-tag run in jobs of their own. The fix job hands its commit on as
  a git bundle; the publish job re-checks that the PR is open and still at the
  reviewed commit, accepts only one non-merge commit whose parent is the reviewed
  commit and whose tree leaves every protected path and `package.json`'s command
  fields alone, and pushes with a lease
  on the reviewed commit, so a branch that moved, was rewound or was deleted
  rejects the push.
- The signal names the commit that was reviewed (`sha=…`) and the review comment
  (`review=…`, the `claude[bot]` comment whose "View job" link points at that run).
  The fix loop reads exactly that comment, never "the newest `claude[bot]`
  comment". If the PR head moved after the review, no fix round runs.
- Never tag a PR that changes `claude.yml` or `claude-review-fix.yml`: the tag
  runs the default branch's copy, so it cannot test the change. Gate it in-session
  (`/dual-adversarial`); `/iago-prfix` skips such PRs.
- The budget is 5 rounds per @claude tag: each `/iago-prfix` starts a fresh cycle.
  Only the loop's own re-tags (posted with `GH_PAT`) count as rounds. Every round
  that ends without a re-tag posts a `[review-fix-loop]` comment saying why: it
  changed nothing, the fix job failed, the PR changed meanwhile, the push failed, or
  the check job hit a GitHub API error. A review that fails in `claude.yml` shows in
  the action's tracking comment, or only in the Actions tab when it fails before
  Claude starts or the signal cannot be posted (an expired `GH_PAT`, for example).
- A review is clean only when every `Verdict:` line in it says PASS and no
  Critical, Important or Minor label is left in it (bold, colon, parenthesised or
  as a heading); PASS_WITH_CONCERNS and FAIL start a round. A `> ` quote never
  counts (an earlier review's FAIL may be quoted); a verdict in a code block does,
  so an example FAIL there costs a round, never a false pass, but at least one PASS
  must stand outside a code block. PASS must be the
  whole verdict: "PASS only after X is fixed" is unreadable, and an unreadable
  verdict is never clean. Neither is a review without a verdict line, whatever else it says
  ("No issues found", a ticked checklist). A reviewer that cannot read the diff
  (GitHub refuses `gh pr diff` past 300 files) ends with FAIL.
- Comment triggers need an author with write access: admin, maintain or write in
  the repository's collaborator permissions (OWNER / MEMBER / COLLABORATOR is only
  a pre-filter, since it includes read-only collaborators). That holds for the
  `@claude` tag, the `[claude-review-complete]` signal and the tag that resets the
  round count.
- Cost: every review is an Opus run, and one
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
     - `Contents`: **Read and write** (the publish job pushes the round's commit with it)
     - `Issues`: **Read and write** (the signal and the re-tag are PR conversation comments)
     - `Pull requests`: **Read and write** (PR comments)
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
git commit -m "ci: add IAGO review-fix loop workflows"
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
  branch's copies during the review: read the PR's version under
  `.claude-pr/<path>`.
- Run no code from the PR. Read the CI results for this commit with the CI
  status tools; a failing check is a finding; name the checks you read. Without
  CI, say so once.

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
- Do NOT re-report findings that were fixed; a severity label marks an open finding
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
   gh pr create --title "test: verify review loop" --body "Testing IAGO pipeline"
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

Every job is deliberately narrow; check they match the template:

```yaml
# claude.yml, claude job (reviewer; it writes only its review, through the Claude App token)
permissions: { contents: read, pull-requests: read, issues: read, id-token: write, actions: read }
# claude.yml, signal job (GH_PAT only)
permissions: {}

# claude-review-fix.yml
check:   { contents: read, pull-requests: read, issues: write }        # stop comments
fix:     { contents: read, pull-requests: read, issues: read }         # agent runs on this GITHUB_TOKEN; PR code can read it
publish: { contents: read, pull-requests: read, issues: write }        # pushes and re-tags with GH_PAT
summary: { contents: read, pull-requests: read, issues: read, id-token: write }    # posts with the App token
```

### Review works but fix loop never starts

The signal comment (`[claude-review-complete]`) must be posted via `GH_PAT`,
not `GITHUB_TOKEN`. Comments from `GITHUB_TOKEN` cannot trigger other workflows.
Verify `GH_PAT` is set and has `Issues: Read and write` permission.

The loop starts only from an `@claude` in the PR conversation: on a review-comment
thread the action answers in the thread and no signal is posted. If the signal is
there but carries no `review=…`, the signal job could not find the run's finished
review comment; the fix loop says so in a `[review-fix-loop]` comment.

### "claude-code-action" fails with auth error

`CLAUDE_CODE_OAUTH_TOKEN` is missing or expired. Check:
- Repo settings → Secrets → verify the secret exists
- If org-level, verify the repo is in the secret's repository access list
- Token may have expired — regenerate from Anthropic Console

### Fix commits never reach the PR

The fix agent only commits; the `fix` job squashes the round into one commit and
bundles it, and the `publish` job's `Push fix commits` step pushes it with `GH_PAT`
in the push URL, leased on the reviewed commit (`--force-with-lease`). `GH_PAT`
needs `Contents: Read and write`. When the push cannot happen (the PR was closed or
moved during the round, the branch was rewound or deleted, or a commit in the
bundle touches a protected path) the loop posts a stop comment with the reason and
does not re-tag @claude. A PAT without the `workflow` permission cannot push any
commit that touches `.github/workflows/`; the loop never produces one. A run you
cancel hands nothing on, pushes nothing and posts no stop comment.

### A finding in CLAUDE.md, .claude/ or .github/workflows/ is never fixed

By design. The action swaps the config paths for the base branch's copies, the
loop never edits workflow files, and the fix job's bundle step resets all of them to
the PR's own state (the push step refuses a round that still changes one), so the fix agent names them in the round's commit message instead (or,
when the round changes nothing, the stop comment links the run, where its notes are). Fix
them locally and tag again (`/iago-prfix`).

### Workflows don't fire at all

`issue_comment` workflows **must exist on the default branch**, and they run the
default branch's copy. If you added or changed them on a feature branch, nothing
changes until that reaches the default branch. Comment triggers also need an
author with write access (admin, maintain or write).

### Loop runs more than expected

The loop is capped at 5 rounds per @claude tag. If it's hitting max rounds repeatedly, the
CI Review Rules in `CLAUDE.md` may be too strict or the findings are
genuinely hard to auto-fix. Check the review comments and the round commits' messages for
the pattern.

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
| Pipeline workflow | `.claude/workflows/execute-pipeline.js` (local pipeline, not GitHub) |
