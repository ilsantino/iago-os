#!/usr/bin/env node
// Behavioral tests for the GitHub review-fix loop (claude.yml + claude-review-fix.yml),
// for iago-os's own copies and the client template's. Each test runs the REAL script
// text pulled out of the workflow file, so a change to the YAML is what gets tested:
//   - claude.yml "Resolve PR" (id: target): fork PRs are never checked out.
//   - claude-review-fix.yml findings/round script (id: pr): clean detection, per-tag
//     round count, trusted tags only, fork PRs skipped.
//   - claude-review-fix.yml push step (id: fallback), in throwaway git repos: protected
//     paths keep the PR's state, a no-op round pushes nothing, GH_PAT push URL.
// Node built-ins + git + bash only (no npm install). Run: node scripts/test-review-loop.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COPIES = ['.github/workflows', 'templates/client-project/.github/workflows'];
const AsyncFunction = (async () => {}).constructor;
let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`ok    ${name}`);
  } catch (err) {
    failed++;
    console.log(`FAIL  ${name}\n      ${String(err.message).split('\n').join('\n      ')}`);
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok    ${name}`);
  } catch (err) {
    failed++;
    console.log(`FAIL  ${name}\n      ${String(err.message).split('\n').join('\n      ')}`);
  }
}

// The block scalar (`key: |`) of the step whose `id:` is stepId, dedented. Plain text,
// no YAML library: the step's `id:` line comes before its `with:`/`run:` key.
function block(file, stepId, key) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const idAt = lines.findIndex(l => l.trim() === `id: ${stepId}`);
  assert.ok(idAt >= 0, `${file}: no step with id ${stepId}`);
  const keyAt = lines.findIndex((l, i) => i > idAt && l.trim() === `${key}: |`);
  assert.ok(keyAt > idAt, `${file}: step ${stepId} has no "${key}: |" block`);
  const keyIndent = lines[keyAt].search(/\S/);
  const body = [];
  for (let i = keyAt + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() !== '' && l.search(/\S/) <= keyIndent) break;
    body.push(l);
  }
  const indent = Math.min(...body.filter(l => l.trim()).map(l => l.search(/\S/)));
  const text = body.map(l => l.slice(indent)).join('\n').trimEnd();
  assert.ok(text.length > 0, `${file}: step ${stepId} ${key} block is empty`);
  assert.ok(!text.includes('${{'), `${file}: step ${stepId} ${key} block uses \${{ }}, which this test cannot expand`);
  return text;
}

function fakeCore() {
  const outputs = {};
  return { outputs, setOutput: (k, v) => { outputs[k] = String(v); }, info: () => {}, notice: () => {} };
}

// ─── claude.yml: Resolve PR ───────────────────────────────────────────────
const sameRepoPr = { head: { ref: 'feat/x', repo: { full_name: 'o/r' } } };
const forkPr = { head: { ref: 'main', repo: { full_name: 'evil/r' } } };
const deletedForkPr = { head: { ref: 'main', repo: null } };

const targetCases = {
  'comment on a same-repo PR → its head': {
    payload: { issue: { number: 7, pull_request: {} } }, pr: sameRepoPr, expect: { skip: 'false', ref: 'refs/pull/7/head' } },
  'comment on a fork PR → skipped': {
    payload: { issue: { number: 7, pull_request: {} } }, pr: forkPr, expect: { skip: 'true' } },
  'comment on a PR whose fork was deleted → skipped': {
    payload: { issue: { number: 7, pull_request: {} } }, pr: deletedForkPr, expect: { skip: 'true' } },
  'pull_request event from a fork → skipped': {
    payload: { pull_request: { number: 8 } }, pr: forkPr, expect: { skip: 'true' } },
  'review comment on a same-repo PR → its head': {
    payload: { pull_request: { number: 8 } }, pr: sameRepoPr, expect: { skip: 'false', ref: 'refs/pull/8/head' } },
  'plain issue → default branch, no PR lookup': {
    payload: { issue: { number: 9 } }, pr: null, expect: { skip: 'false', ref: '' } },
};

for (const dir of COPIES) {
  const file = path.join(ROOT, dir, 'claude.yml');
  const run = new AsyncFunction('github', 'context', 'core', block(file, 'target', 'script'));
  for (const [name, c] of Object.entries(targetCases)) {
    await checkAsync(`${dir}/claude.yml Resolve PR: ${name}`, async () => {
      const core = fakeCore();
      const github = { rest: { pulls: { get: async () => {
        assert.ok(c.pr, 'looked up a PR for a plain issue');
        return { data: c.pr };
      } } } };
      await run(github, { payload: c.payload, repo: { owner: 'o', repo: 'r' } }, core);
      for (const [k, v] of Object.entries(c.expect)) assert.equal(core.outputs[k], v, `${k}: ${JSON.stringify(core.outputs)}`);
    });
  }
}

// ─── claude-review-fix.yml: findings and round limit ──────────────────────
const owner = (body) => ({ user: { login: 'ilsantino', type: 'User' }, author_association: 'OWNER', body });
const outsider = (body) => ({ user: { login: 'drive-by', type: 'User' }, author_association: 'NONE', body });
const bot = (body) => ({ user: { login: 'claude[bot]', type: 'Bot' }, author_association: 'NONE', body });
const tag = () => owner('@claude Review this PR. Check all existing review comments.');
const checklist = '- [x] Read the diff\n- [x] Run the checks\n';
const review = n => bot(`${checklist}- **Important** \`src/a.ts:${n}\` input not validated\n\n**Verdict:** FAIL`);
const signal = () => owner('[claude-review-complete] Claude finished reviewing this PR.');
const retag = r => owner(`[review-fix-loop] @claude Review again. Round ${r} complete. Check all existing review comments and verify fixes are correct.`);
const maxNotice = () => bot('[review-fix-loop] Max rounds (5) reached for this review tag. Manual review required; a new tag (/iago-prfix) starts a fresh 5-round cycle.');
const cycle = rounds => {
  const out = [review(0), signal()];
  for (let r = 1; r <= rounds; r++) out.push(retag(r), review(r), signal());
  return out;
};

const roundCases = {
  'mid-cycle (2 rounds done) → round 3': { comments: [tag(), ...cycle(2)], expect: { skip: 'false', round: '3' } },
  'fresh tag after an exhausted cycle → round 1': {
    comments: [tag(), ...cycle(5), maxNotice(), owner('manual note'), tag(), review(9), signal()], expect: { skip: 'false', round: '1' } },
  'no human tag, 2 re-tags → whole-PR count, round 3': {
    comments: [review(0), signal(), retag(1), review(1), signal(), retag(2), review(2), signal()], expect: { skip: 'false', round: '3' } },
  'exhausted cycle, no new tag → max rounds': { comments: [tag(), ...cycle(5)], expect: { skip: 'true', max_rounds: 'true' } },
  'outsider "@claude" does not reset the cap': {
    comments: [tag(), ...cycle(5), outsider('@claude please review again')], expect: { skip: 'true', max_rounds: 'true' } },
  'bot mentioning @claude is not a tag': {
    comments: [tag(), ...cycle(2), bot('Asked by @claude to look again.\n- **Minor** `x.ts:1` nit')], expect: { skip: 'false', round: '3' } },
  'PASS verdict, no findings → clean': {
    comments: [tag(), bot(`${checklist}No issues found.\n\n**Verdict:** PASS`), signal()], expect: { skip: 'true', clean: 'true' } },
  'FAIL verdict with a fully ticked checklist → not clean': {
    comments: [tag(), review(1), signal()], expect: { skip: 'false', round: '1' } },
  'PASS_WITH_CONCERNS → not clean (the loop fixes Minor too)': {
    comments: [tag(), bot(`${checklist}- **Minor** \`b.ts:3\` naming\n\nVerdict: PASS_WITH_CONCERNS`), signal()], expect: { skip: 'false', round: '1' } },
  'no verdict, bold label, ticked checklist → not clean': {
    comments: [tag(), bot(`${checklist}- **Important** \`c.ts:9\` race on save`), signal()], expect: { skip: 'false', round: '1' } },
  'Spanish finding without a verdict → not clean': {
    comments: [tag(), bot('Sin hallazgos críticos.\n- src/a.ts (Moderado): falta validar'), signal()], expect: { skip: 'false', round: '1' } },
  'fork PR → skipped, no round': { comments: [tag(), review(1), signal()], pr: forkPr, expect: { skip: 'true' } },
};

for (const dir of COPIES) {
  const file = path.join(ROOT, dir, 'claude-review-fix.yml');
  const run = new AsyncFunction('github', 'context', 'core', block(file, 'pr', 'script'));
  for (const [name, c] of Object.entries(roundCases)) {
    await checkAsync(`${dir}/claude-review-fix.yml rounds: ${name}`, async () => {
      const core = fakeCore();
      const github = {
        rest: { pulls: { get: async () => ({ data: c.pr || sameRepoPr }), listReviewComments: 'reviewComments' },
                issues: { listComments: 'comments' } },
        paginate: async fn => (fn === 'comments' ? c.comments : []),
      };
      await run(github, { repo: { owner: 'o', repo: 'r' }, issue: { number: 1 } }, core);
      for (const [k, v] of Object.entries(c.expect)) {
        assert.equal(core.outputs[k], v, `${k}: ${JSON.stringify({ ...core.outputs, review: undefined })}`);
      }
      if (c.expect.round) assert.ok(core.outputs.review, 'review text not passed to the fix step');
    });
  }
}

// ─── claude-review-fix.yml: push step in throwaway repos ──────────────────
function sh(cwd, script, env = {}) {
  return execFileSync('bash', ['-c', script], { cwd, env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// A PR branch that changed protected and ordinary files; then `agent` simulates what the
// action and the fix agent leave in the working tree; then the real push step runs.
function pushScenario(stepFile, agent, envOverride = {}) {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), 'review-loop-'));
  const gitEnv = { GIT_CONFIG_GLOBAL: path.join(T, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  sh(T, `git config --global user.name t && git config --global user.email t@t && git config --global init.defaultBranch main
    git init -q --bare remote.git
    git config --global url."$PWD/remote.git".insteadOf "https://x-access-token:TESTPAT@github.com/o/r.git"
    git clone -q remote.git work 2>/dev/null`, gitEnv);
  const W = path.join(T, 'work');
  sh(W, `mkdir -p src .claude/skills .github/workflows
    echo base > CLAUDE.md; echo base > .claude/skills/x.md; echo base > .github/workflows/claude.yml
    echo a > src/a.ts; echo b > src/b.ts
    git add -A && git commit -qm base && git push -q origin main
    git switch -qc feat/x
    echo PR > CLAUDE.md; echo PR > .claude/skills/x.md; echo PRnew > .claude/skills/new.md; echo PR > .github/workflows/claude.yml
    git add -A && git commit -qm "pr change" && git push -q origin feat/x`, gitEnv);
  const baseSha = sh(W, 'git rev-parse HEAD', gitEnv).trim();
  sh(W, agent, gitEnv);
  // What the action leaves behind: origin points at a revoked App token.
  sh(W, 'git remote set-url origin "https://x-access-token:REVOKED@github.invalid/o/r.git"', gitEnv);
  const outFile = path.join(T, 'github_output');
  fs.writeFileSync(outFile, '');
  const env = { ...process.env, ...gitEnv, BASE_SHA: baseSha, HEAD_REF: 'feat/x', ROUND: '1', GH_PAT: 'TESTPAT',
    GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'o/r', GITHUB_OUTPUT: outFile, ...envOverride };
  const res = spawnSync('bash', [stepFile], { cwd: W, env, encoding: 'utf8' });
  const remote = path.join(T, 'remote.git');
  const show = p => {
    const r = spawnSync('git', ['--git-dir', remote, 'show', `feat/x:${p}`], { encoding: 'utf8', env: { ...process.env, ...gitEnv } });
    return r.status === 0 ? r.stdout.trim() : '<absent>';
  };
  const tree = spawnSync('git', ['--git-dir', remote, 'ls-tree', '-r', '--name-only', 'feat/x'], { encoding: 'utf8' }).stdout;
  const remoteHead = spawnSync('git', ['--git-dir', remote, 'rev-parse', 'feat/x'], { encoding: 'utf8' }).stdout.trim();
  const out = Object.fromEntries(fs.readFileSync(outFile, 'utf8').split('\n').filter(Boolean).map(l => l.split('=')));
  // Read the pushed files before the throwaway repos are deleted.
  const files = Object.fromEntries(['src/a.ts', 'src/b.ts', 'CLAUDE.md', '.claude/skills/x.md', '.claude/skills/new.md',
    '.github/workflows/claude.yml', '.github/workflows/evil.yml'].map(p => [p, show(p)]));
  fs.rmSync(T, { recursive: true, force: true });
  return { res, show: p => files[p], tree, remoteHead, baseSha, out };
}

// The action restores protected paths from the base branch; the PR's copies go to .claude-pr/.
const ACTION_RESTORE = `mkdir -p .claude-pr/.claude/skills; cp CLAUDE.md .claude-pr/; cp .claude/skills/*.md .claude-pr/.claude/skills/
  echo /.claude-pr/ >> .git/info/exclude
  echo base > CLAUDE.md; echo base > .claude/skills/x.md; rm .claude/skills/new.md`;

for (const dir of COPIES) {
  const file = path.join(ROOT, dir, 'claude-review-fix.yml');
  const stepFile = path.join(os.tmpdir(), `push-step-${process.pid}-${COPIES.indexOf(dir)}.sh`);
  fs.writeFileSync(stepFile, block(file, 'fallback', 'run'));
  const label = `${dir}/claude-review-fix.yml push`;

  check(`${label}: fixes pushed, protected paths keep the PR's state`, () => {
    const r = pushScenario(stepFile, `${ACTION_RESTORE}
      echo a-fixed > src/a.ts; echo agent > .github/workflows/claude.yml
      git add src/a.ts CLAUDE.md .github/workflows/claude.yml && git commit -qm "fix: review findings (round 1)"
      echo b-fixed > src/b.ts; echo base-edit > .claude/skills/x.md; echo evil > .github/workflows/evil.yml`);
    assert.equal(r.res.status, 0, r.res.stderr);
    assert.equal(r.out.pushed, 'true');
    assert.equal(r.show('src/a.ts'), 'a-fixed');
    assert.equal(r.show('src/b.ts'), 'b-fixed');
    assert.equal(r.show('CLAUDE.md'), 'PR');
    assert.equal(r.show('.claude/skills/x.md'), 'PR');
    assert.equal(r.show('.claude/skills/new.md'), 'PRnew');
    assert.equal(r.show('.github/workflows/claude.yml'), 'PR');
    assert.equal(r.show('.github/workflows/evil.yml'), '<absent>');
    assert.ok(!/^\.claude-pr\//m.test(r.tree), '.claude-pr/ was committed');
  });

  check(`${label}: nothing changed → no push, pushed=false`, () => {
    const r = pushScenario(stepFile, ACTION_RESTORE);
    assert.equal(r.res.status, 0, r.res.stderr);
    assert.equal(r.out.pushed, 'false');
    assert.equal(r.remoteHead, r.baseSha);
  });

  check(`${label}: agent touched only protected paths → no push, pushed=false`, () => {
    const r = pushScenario(stepFile, `${ACTION_RESTORE}
      echo agent > .github/workflows/claude.yml; git add CLAUDE.md .github/workflows/claude.yml
      git commit -qm "fix: review findings (round 1)"`);
    assert.equal(r.res.status, 0, r.res.stderr);
    assert.equal(r.out.pushed, 'false');
    assert.equal(r.remoteHead, r.baseSha);
  });

  check(`${label}: empty BASE_SHA fails fast`, () => {
    const r = pushScenario(stepFile, ACTION_RESTORE, { BASE_SHA: '' });
    assert.notEqual(r.res.status, 0, 'step succeeded with an empty BASE_SHA');
    assert.equal(r.out.pushed, undefined);
  });

  fs.rmSync(stepFile, { force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
