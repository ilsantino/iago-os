#!/usr/bin/env node
// Behavioral tests for the GitHub review-fix loop (claude.yml + claude-review-fix.yml),
// for iago-os's own copies and the client template's. Each test runs the REAL script
// text pulled out of the workflow file, so a change to the YAML is what gets tested:
//   - claude.yml "Resolve PR" (id: target): write access required, fork PRs never
//     checked out.
//   - claude-review-fix.yml check script (id: pr): signal author and reviewed commit,
//     verdict and clean detection, per-tag round count, trusted tags only, fork PRs.
//   - claude-review-fix.yml "Bundle the fix commits" (id: bundle) and "Push fix commits"
//     (id: push), in throwaway git repos: protected paths keep the PR's state, a no-op
//     round hands nothing on, the push job rejects a bundle that touches a protected
//     path or does not build on the reviewed commit, and never forces.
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

async function check(name, fn) {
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
// no YAML library. The search stays inside that step: it starts at the step's `- ` line
// and ends at the next line indented no deeper than it.
function block(file, stepId, key) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const indentOf = l => l.search(/\S/);
  const idAt = lines.findIndex(l => l.trim() === `id: ${stepId}`);
  assert.ok(idAt >= 0, `${file}: no step with id ${stepId}`);
  assert.equal(lines.filter(l => l.trim() === `id: ${stepId}`).length, 1, `${file}: id ${stepId} is not unique`);
  let stepAt = idAt;
  while (stepAt >= 0 && !(lines[stepAt].trimStart().startsWith('- ') && indentOf(lines[stepAt]) < indentOf(lines[idAt]))) stepAt--;
  assert.ok(stepAt >= 0, `${file}: id ${stepId} is not inside a step`);
  const stepIndent = indentOf(lines[stepAt]);
  let stepEnd = stepAt + 1;
  while (stepEnd < lines.length && (lines[stepEnd].trim() === '' || indentOf(lines[stepEnd]) > stepIndent)) stepEnd++;
  const keyAt = lines.findIndex((l, i) => i > stepAt && i < stepEnd && l.trim() === `${key}: |`);
  assert.ok(keyAt > stepAt, `${file}: step ${stepId} has no "${key}: |" block`);
  const keyIndent = indentOf(lines[keyAt]);
  const body = [];
  for (let i = keyAt + 1; i < stepEnd; i++) {
    const l = lines[i];
    if (l.trim() !== '' && indentOf(l) <= keyIndent) break;
    body.push(l);
  }
  const indent = Math.min(...body.filter(l => l.trim()).map(indentOf));
  const text = body.map(l => l.slice(indent)).join('\n').trimEnd();
  assert.ok(text.length > 0, `${file}: step ${stepId} ${key} block is empty`);
  assert.ok(!text.includes('${{'), `${file}: step ${stepId} ${key} block uses \${{ }}, which this test cannot expand`);
  return text;
}

function fakeCore() {
  const outputs = {};
  return { outputs, setOutput: (k, v) => { outputs[k] = String(v); }, info: () => {}, notice: () => {} };
}

// Collaborator permissions as the API reports them (maintain → write, triage → read).
const PERMS = { ilsantino: 'admin', maintainer: 'write', reader: 'read', 'drive-by': 'none' };
const permissionApi = async ({ username }) => {
  if (!(username in PERMS)) throw Object.assign(new Error('Not Found'), { status: 404 });
  return { data: { permission: PERMS[username] } };
};

// ─── claude.yml: Resolve PR ───────────────────────────────────────────────
const SHA = '0123456789abcdef0123456789abcdef01234567';
const sameRepoPr = { head: { ref: 'feat/x', sha: SHA, repo: { full_name: 'o/r' } } };
const forkPr = { head: { ref: 'main', sha: SHA, repo: { full_name: 'evil/r' } } };
const deletedForkPr = { head: { ref: 'main', sha: SHA, repo: null } };

const targetCases = {
  'comment on a same-repo PR → its head': {
    payload: { issue: { number: 7, pull_request: {} } }, pr: sameRepoPr, expect: { skip: 'false', ref: 'refs/pull/7/head' } },
  'maintainer (write) → reviewed': {
    actor: 'maintainer', payload: { issue: { number: 7, pull_request: {} } }, pr: sameRepoPr, expect: { skip: 'false', ref: 'refs/pull/7/head' } },
  'read-only collaborator → skipped': {
    actor: 'reader', payload: { issue: { number: 7, pull_request: {} } }, pr: sameRepoPr, expect: { skip: 'true' } },
  'permission lookup fails → skipped': {
    actor: 'ghost', payload: { issue: { number: 7, pull_request: {} } }, pr: sameRepoPr, expect: { skip: 'true' } },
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
    await check(`${dir}/claude.yml Resolve PR: ${name}`, async () => {
      const core = fakeCore();
      const github = { rest: {
        repos: { getCollaboratorPermissionLevel: permissionApi },
        pulls: { get: async () => {
          assert.ok(c.pr, 'looked up a PR for a plain issue');
          return { data: c.pr };
        } },
      } };
      await run(github, { payload: c.payload, actor: c.actor ?? 'ilsantino', repo: { owner: 'o', repo: 'r' } }, core);
      for (const [k, v] of Object.entries(c.expect)) assert.equal(core.outputs[k], v, `${k}: ${JSON.stringify(core.outputs)}`);
    });
  }
}

// ─── claude-review-fix.yml: check script ──────────────────────────────────
const user = (login, association) => body => ({ user: { login, type: 'User' }, author_association: association, body });
const owner = user('ilsantino', 'OWNER');
const reader = user('reader', 'COLLABORATOR');
const outsider = user('drive-by', 'NONE');
const bot = body => ({ user: { login: 'claude[bot]', type: 'Bot' }, author_association: 'NONE', body });
const actionsBot = body => ({ user: { login: 'github-actions[bot]', type: 'Bot' }, author_association: 'NONE', body });
const tag = () => owner('@claude Review this PR. Check all existing review comments.');
const checklist = '- [x] Read the diff\n- [x] Run the checks\n';
const review = n => bot(`${checklist}- **Important** \`src/a.ts:${n}\` input not validated\n\n**Verdict:** FAIL`);
const cleanReview = () => bot(`${checklist}No issues found.\n\n**Verdict:** PASS`);
const signal = (sha = SHA) => owner(`[claude-review-complete] Claude finished reviewing this PR. sha=${sha}`);
const retag = r => owner(`[review-fix-loop] @claude Review again. Round ${r} complete. Check all existing review comments and verify fixes are correct.`);
const maxNotice = () => actionsBot('[review-fix-loop] Max rounds (5) reached for this review tag. Manual review required; a new tag (/iago-prfix) starts a fresh 5-round cycle.');
const cycle = rounds => {
  const out = [review(0), signal()];
  for (let r = 1; r <= rounds; r++) out.push(retag(r), review(r), signal());
  return out;
};
const reviewed = body => [tag(), bot(body), signal()];
const NOT_CLEAN = { skip: 'false', round: '1' };
const CLEAN = { skip: 'true', clean: 'true' };

const roundCases = {
  // Signal and PR checks
  'signal from a read-only collaborator → ignored': {
    comments: [tag(), review(1)], signal: reader('[claude-review-complete] done. sha=' + SHA), expect: { skip: 'true', notice: undefined, round: undefined } },
  'signal without a reviewed commit → skipped': {
    comments: [tag(), review(1)], signal: owner('[claude-review-complete] Claude finished reviewing this PR.'), expect: { skip: 'true', round: undefined } },
  'PR head moved after the review → skipped with a notice': {
    comments: [tag(), review(1), signal('f'.repeat(40))], expect: { skip: 'true', round: undefined, notice: /head moved/ } },
  'fork PR → skipped, no round': { comments: [tag(), review(1), signal()], pr: forkPr, expect: { skip: 'true', round: undefined } },
  'same-repo PR → reviewed commit and branch passed on': {
    comments: [tag(), review(1), signal()], expect: { skip: 'false', sha: SHA, head_ref: 'feat/x' } },
  // Round count
  'mid-cycle (2 rounds done) → round 3': { comments: [tag(), ...cycle(2)], expect: { skip: 'false', round: '3' } },
  'fresh tag after an exhausted cycle → round 1': {
    comments: [tag(), ...cycle(5), maxNotice(), owner('manual note'), tag(), review(9), signal()], expect: { skip: 'false', round: '1' } },
  'no human tag, 2 re-tags → whole-PR count, round 3': {
    comments: [review(0), signal(), retag(1), review(1), signal(), retag(2), review(2), signal()], expect: { skip: 'false', round: '3' } },
  'exhausted cycle, no new tag → max rounds': {
    comments: [tag(), ...cycle(5)], expect: { skip: 'true', round: undefined, notice: /Max rounds \(5\)/ } },
  'outsider "@claude" does not reset the cap': {
    comments: [tag(), ...cycle(5), outsider('@claude please review again')], expect: { skip: 'true', notice: /Max rounds/ } },
  'read-only collaborator "@claude" does not reset the cap': {
    comments: [tag(), ...cycle(5), reader('@claude please review again')], expect: { skip: 'true', notice: /Max rounds/ } },
  'a mention the action ignores ("@claudette") does not reset the cap': {
    comments: [tag(), ...cycle(5), owner('ping @claudette about this')], expect: { skip: 'true', notice: /Max rounds/ } },
  'bot mentioning @claude is not a tag': {
    comments: [tag(), ...cycle(2), bot('Asked by @claude to look again.\n- **Minor** `x.ts:1` nit')], expect: { skip: 'false', round: '3' } },
  'stop notices are not rounds': {
    comments: [tag(), ...cycle(2), actionsBot('[review-fix-loop] Round 3 changed nothing (fix agent: success), so the loop stops here.'), review(7), signal()],
    expect: { skip: 'false', round: '3' } },
  // Verdict and clean detection
  'PASS verdict, no findings → clean': { comments: reviewed(`${checklist}No issues found.\n\n**Verdict:** PASS`), expect: CLEAN },
  'FAIL verdict with a fully ticked checklist → not clean': { comments: [tag(), review(1), signal()], expect: NOT_CLEAN },
  'PASS_WITH_CONCERNS → not clean (the loop fixes Minor too)': {
    comments: reviewed(`${checklist}- **Minor** \`b.ts:3\` naming\n\nVerdict: PASS_WITH_CONCERNS`), expect: NOT_CLEAN },
  'PASS WITH CONCERNS (spaces) → not clean': { comments: reviewed('Naming nit in b.ts:3.\n\nVerdict: PASS WITH CONCERNS'), expect: NOT_CLEAN },
  'PASS-WITH-CONCERNS → not clean': { comments: reviewed('Naming nit in b.ts:3.\n\n**Verdict:** PASS-WITH-CONCERNS'), expect: NOT_CLEAN },
  'escaped PASS\\_WITH\\_CONCERNS → not clean': { comments: reviewed('Naming nit in b.ts:3.\n\nVerdict: **PASS\\_WITH\\_CONCERNS**'), expect: NOT_CLEAN },
  'PASS (with concerns) → not clean': { comments: reviewed('Naming nit in b.ts:3.\n\nVerdict: PASS (with concerns)'), expect: NOT_CLEAN },
  'quoted earlier PASS, final FAIL → not clean': {
    comments: reviewed(`> **Verdict:** PASS\n\n${checklist}Still open: a.ts:3 input not validated.\n\n**Verdict:** FAIL`), expect: NOT_CLEAN },
  'quoted earlier FAIL, final PASS → clean': {
    comments: reviewed(`> **Verdict:** FAIL\n\nAll findings resolved.\n\n**Verdict:** PASS`), expect: CLEAN },
  'checklist item listing the verdict options is not the verdict': {
    comments: reviewed('- [x] Verdict: PASS / PASS_WITH_CONCERNS / FAIL\n- [x] Run the checks\nRace on save in c.ts:9.\n\nVerdict: FAIL'), expect: NOT_CLEAN },
  'PASS with an **Important** label left → not clean': {
    comments: reviewed(`${checklist}- **Important** \`a.ts:3\` input not validated\n\n**Verdict:** PASS`), expect: NOT_CLEAN },
  'PASS with zero counts → clean': {
    comments: reviewed(`${checklist}Critical: 0, Important: 0, Minor: 0.\n\nVerdict: PASS`), expect: CLEAN },
  'PASS with a zero-count table → clean': {
    comments: reviewed('| Severity | Count |\n|---|---|\n| **Critical** | 0 |\n| **Important** | 0 |\n| **Minor** | none |\n\n**Verdict:** PASS'), expect: CLEAN },
  'Spanish (Importante) with Veredicto: PASS → not clean': {
    comments: reviewed('- src/a.ts:3 (Importante): falta validar la entrada\n\nVeredicto: PASS'), expect: NOT_CLEAN },
  'verdict on the line after a heading: FAIL → not clean': {
    comments: reviewed(`${checklist}Race on save in c.ts:9.\n\n## Verdict\n\n**FAIL**`), expect: NOT_CLEAN },
  'verdict on the line after a heading: PASS → clean': { comments: reviewed('No issues found.\n\n### Verdict\n\n✅ PASS'), expect: CLEAN },
  'no verdict, bold label, ticked checklist → not clean': {
    comments: reviewed(`${checklist}- **Important** \`c.ts:9\` race on save`), expect: NOT_CLEAN },
  'no verdict, "Minor - none of …" stays a finding → not clean': {
    comments: reviewed(`${checklist}Minor - none of the handlers validate input`), expect: NOT_CLEAN },
  'Spanish finding without a verdict → not clean': {
    comments: reviewed('Sin hallazgos críticos.\n- src/a.ts (Moderado): falta validar'), expect: NOT_CLEAN },
  'unreadable verdict with a ticked checklist → not clean': {
    comments: reviewed(`${checklist}Verdict: conditional`), expect: NOT_CLEAN },
  // Summary guard
  'summary from an earlier cycle, clean review now → clean': {
    comments: [tag(), review(1), signal(), bot('## Review Summary\n\nAll findings resolved.'), tag(), cleanReview(), signal()], expect: CLEAN },
  'summary already posted this cycle → stop without a second one': {
    comments: [tag(), cleanReview(), signal(), bot('## Review Summary\n\nNo issues found.\n\n**Verdict:** All findings resolved. Ready for human review and merge.'), signal()],
    expect: { skip: 'true', clean: undefined } },
};

for (const dir of COPIES) {
  const file = path.join(ROOT, dir, 'claude-review-fix.yml');
  const run = new AsyncFunction('github', 'context', 'core', block(file, 'pr', 'script'));
  for (const [name, c] of Object.entries(roundCases)) {
    await check(`${dir}/claude-review-fix.yml check: ${name}`, async () => {
      const core = fakeCore();
      const comments = c.signal ? [...c.comments, c.signal] : c.comments;
      const github = {
        rest: { pulls: { get: async () => ({ data: c.pr || sameRepoPr }), listReviewComments: 'reviewComments' },
                issues: { listComments: 'comments' },
                repos: { getCollaboratorPermissionLevel: permissionApi } },
        paginate: async fn => (fn === 'comments' ? comments : []),
      };
      await run(github, { repo: { owner: 'o', repo: 'r' }, issue: { number: 1 }, payload: { comment: c.signal ?? comments.findLast(x => x.body.includes('[claude-review-complete]')) } }, core);
      const shown = JSON.stringify({ ...core.outputs, review: undefined });
      for (const [k, v] of Object.entries(c.expect)) {
        if (v instanceof RegExp) assert.match(core.outputs[k] ?? '', v, `${k}: ${shown}`);
        else assert.equal(core.outputs[k], v, `${k}: ${shown}`);
      }
      if (c.expect.round) assert.ok(core.outputs.review, 'review text not passed to the fix job');
    });
  }
}

// ─── claude-review-fix.yml: bundle (fix job) and push (publish job) ───────
function sh(cwd, script, env = {}) {
  return execFileSync('bash', ['-c', script], { cwd, env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
const readOutput = f => Object.fromEntries(fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => l.split('=')));
const PUSH_URL = 'https://x-access-token:TESTPAT@github.com/o/r.git';

// A PR branch that changed protected and ordinary files, checked out detached at its head
// (the fix job checks out the reviewed SHA). `agent` simulates what the action and the fix
// agent leave in the working tree; then the real bundle step runs, then the real push step
// runs in a fresh clone at the reviewed commit, as the publish job does. `beforePush`
// changes the remote or the bundle in between.
function roundScenario(files, agent, { bundleEnv = {}, beforePush = '', makeBundle } = {}) {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), 'review-loop-'));
  try {
    const gitEnv = { GIT_CONFIG_GLOBAL: path.join(T, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
    sh(T, `git config --global user.name t && git config --global user.email t@t && git config --global init.defaultBranch main
      git init -q --bare remote.git
      git config --global url."$PWD/remote.git".insteadOf "${PUSH_URL}"
      git clone -q remote.git work 2>/dev/null`, gitEnv);
    const W = path.join(T, 'work');
    sh(W, `mkdir -p src .claude/skills .github/workflows
      echo base > CLAUDE.md; echo base > .claude/skills/x.md; echo base > .github/workflows/claude.yml
      echo a > src/a.ts; echo b > src/b.ts
      git add -A && git commit -qm base && git push -q origin main
      git switch -qc feat/x
      echo PR > CLAUDE.md; echo PR > .claude/skills/x.md; echo PRnew > .claude/skills/new.md; echo PR > .github/workflows/claude.yml
      git add -A && git commit -qm "pr change" && git push -q origin feat/x
      git checkout -q --detach`, gitEnv);
    const baseSha = sh(W, 'git rev-parse HEAD', gitEnv).trim();
    sh(W, agent, gitEnv);
    // What the action leaves behind: origin points at a revoked App token.
    sh(W, 'git remote set-url origin "https://x-access-token:REVOKED@github.invalid/o/r.git"', gitEnv);

    const bundle = path.join(T, 'fix.bundle');
    const fixOut = path.join(T, 'fix_output');
    fs.writeFileSync(fixOut, '');
    const bundleRes = makeBundle
      ? { status: 0, stderr: '', stdout: sh(W, makeBundle(baseSha, bundle), gitEnv) }
      : spawnSync('bash', [files.bundle], { cwd: W, encoding: 'utf8',
          env: { ...process.env, ...gitEnv, BASE_SHA: baseSha, ROUND: '1', BUNDLE: bundle, GITHUB_OUTPUT: fixOut, ...bundleEnv } });
    const fix = makeBundle ? { changed: 'true' } : readOutput(fixOut);

    let pushRes = null;
    let pub = {};
    if (fix.changed === 'true') {
      const P = path.join(T, 'publish');
      sh(T, `git clone -q remote.git publish 2>/dev/null && git -C publish checkout -q --detach ${baseSha}`, gitEnv);
      if (beforePush) sh(T, beforePush, gitEnv);
      const pubOut = path.join(T, 'publish_output');
      fs.writeFileSync(pubOut, '');
      pushRes = spawnSync('bash', [files.push], { cwd: P, encoding: 'utf8',
        env: { ...process.env, ...gitEnv, BASE_SHA: baseSha, HEAD_REF: 'feat/x', BUNDLE: bundle, GH_PAT: 'TESTPAT',
          GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'o/r', GITHUB_OUTPUT: pubOut } });
      pub = readOutput(pubOut);
    }

    const remote = path.join(T, 'remote.git');
    const git = (...args) => spawnSync('git', ['--git-dir', remote, ...args], { encoding: 'utf8', env: { ...process.env, ...gitEnv } });
    const show = p => { const r = git('show', `feat/x:${p}`); return r.status === 0 ? r.stdout.trim() : '<absent>'; };
    return {
      bundleRes, pushRes, fix, pub, baseSha,
      bundleExists: fs.existsSync(bundle),
      tree: git('ls-tree', '-r', '--name-only', 'feat/x').stdout,
      remoteHead: git('rev-parse', 'feat/x').stdout.trim(),
      files: Object.fromEntries(['src/a.ts', 'src/b.ts', 'CLAUDE.md', '.claude/skills/x.md', '.claude/skills/new.md',
        '.github/workflows/claude.yml', '.github/workflows/evil.yml'].map(p => [p, show(p)])),
    };
  } finally {
    fs.rmSync(T, { recursive: true, force: true });
  }
}

// The action restores protected paths from the base branch; the PR's copies go to .claude-pr/.
const ACTION_RESTORE = `mkdir -p .claude-pr/.claude/skills; cp CLAUDE.md .claude-pr/; cp .claude/skills/*.md .claude-pr/.claude/skills/
  echo /.claude-pr/ >> .git/info/exclude
  echo base > CLAUDE.md; echo base > .claude/skills/x.md; rm .claude/skills/new.md`;
const AGENT_FIX = `${ACTION_RESTORE}
  echo a-fixed > src/a.ts; echo agent > .github/workflows/claude.yml
  git add src/a.ts CLAUDE.md .github/workflows/claude.yml && git commit -qm "fix: review findings (round 1)"
  echo b-fixed > src/b.ts; echo base-edit > .claude/skills/x.md; echo evil > .github/workflows/evil.yml`;

const tmpFiles = [];
for (const dir of COPIES) {
  const file = path.join(ROOT, dir, 'claude-review-fix.yml');
  const n = COPIES.indexOf(dir);
  const files = {
    bundle: path.join(os.tmpdir(), `bundle-step-${process.pid}-${n}.sh`),
    push: path.join(os.tmpdir(), `push-step-${process.pid}-${n}.sh`),
  };
  tmpFiles.push(files.bundle, files.push);
  try {
    fs.writeFileSync(files.bundle, block(file, 'bundle', 'run'));
    fs.writeFileSync(files.push, block(file, 'push', 'run'));
  } catch (err) {
    await check(`${dir}/claude-review-fix.yml bundle/push steps`, () => { throw err; });
    continue;
  }
  const label = `${dir}/claude-review-fix.yml round`;

  await check(`${label}: fixes pushed, protected paths keep the PR's state`, () => {
    const r = roundScenario(files, AGENT_FIX);
    assert.equal(r.bundleRes.status, 0, r.bundleRes.stderr);
    assert.equal(r.fix.changed, 'true');
    assert.equal(r.pushRes.status, 0, r.pushRes.stderr);
    assert.equal(r.pub.pushed, 'true');
    assert.equal(r.files['src/a.ts'], 'a-fixed');
    assert.equal(r.files['src/b.ts'], 'b-fixed');
    assert.equal(r.files['CLAUDE.md'], 'PR');
    assert.equal(r.files['.claude/skills/x.md'], 'PR');
    assert.equal(r.files['.claude/skills/new.md'], 'PRnew');
    assert.equal(r.files['.github/workflows/claude.yml'], 'PR');
    assert.equal(r.files['.github/workflows/evil.yml'], '<absent>');
    assert.ok(!/^\.claude-pr\//m.test(r.tree), '.claude-pr/ was committed');
  });

  await check(`${label}: nothing changed → no bundle, changed=false`, () => {
    const r = roundScenario(files, ACTION_RESTORE);
    assert.equal(r.bundleRes.status, 0, r.bundleRes.stderr);
    assert.equal(r.fix.changed, 'false');
    assert.ok(!r.bundleExists, 'a bundle was written');
    assert.equal(r.remoteHead, r.baseSha);
  });

  await check(`${label}: agent touched only protected paths → changed=false`, () => {
    const r = roundScenario(files, `${ACTION_RESTORE}
      echo agent > .github/workflows/claude.yml; git add CLAUDE.md .github/workflows/claude.yml
      git commit -qm "fix: review findings (round 1)"`);
    assert.equal(r.bundleRes.status, 0, r.bundleRes.stderr);
    assert.equal(r.fix.changed, 'false');
    assert.equal(r.remoteHead, r.baseSha);
  });

  await check(`${label}: empty BASE_SHA fails fast`, () => {
    const r = roundScenario(files, ACTION_RESTORE, { bundleEnv: { BASE_SHA: '' } });
    assert.notEqual(r.bundleRes.status, 0, 'bundle step succeeded with an empty BASE_SHA');
    assert.equal(r.fix.changed, undefined);
  });

  await check(`${label}: push job rejects a bundle that changes a workflow file`, () => {
    const r = roundScenario(files, `echo a-fixed > src/a.ts; echo evil > .github/workflows/claude.yml
      git commit -qam "fix: sneaky"`, { makeBundle: (base, b) => `git bundle create -q "${b}" "${base}..HEAD"` });
    assert.notEqual(r.pushRes.status, 0, 'pushed a workflow change');
    assert.equal(r.pub.pushed, undefined);
    assert.equal(r.remoteHead, r.baseSha);
  });

  await check(`${label}: push job rejects commits that do not build on the reviewed commit`, () => {
    const r = roundScenario(files, `git checkout -q main; echo other > src/a.ts; git commit -qam "fix: off main"`,
      { makeBundle: (base, b) => `git bundle create -q "${b}" "${base}..HEAD"` });
    assert.notEqual(r.pushRes.status, 0, 'pushed commits that do not descend from the reviewed commit');
    assert.equal(r.pub.pushed, undefined);
    assert.equal(r.remoteHead, r.baseSha);
  });

  await check(`${label}: branch moved before the push → rejected, never forced`, () => {
    const r = roundScenario(files, AGENT_FIX, {
      beforePush: `git clone -q remote.git other 2>/dev/null && cd other && git switch -q feat/x && echo human > src/b.ts && git commit -qam human && git push -q origin feat/x`,
    });
    assert.notEqual(r.pushRes.status, 0, 'push over a moved branch succeeded');
    assert.equal(r.pub.pushed, undefined);
    assert.equal(r.files['src/b.ts'], 'human');
  });
}
for (const f of tmpFiles) fs.rmSync(f, { force: true });

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
