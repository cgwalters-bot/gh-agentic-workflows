#!/usr/bin/env node
'use strict';

/**
 * Stage scenario: ci-triage.md end to end in the cgwalters-forge-stage org.
 *
 * Run by tracker's stage scenario runner (tracker docs/stage.md) with
 * GH_TOKEN set to the stage App's installation token, from a checkout of
 * this repository at the ref under test. It creates a throwaway repository
 * in the stage org, installs that checkout's ci-triage workflow next to a
 * stage "CI" workflow that fails in a controlled way, opens a pull request
 * that trips it, checks what ci-triage does, writes a report to the job
 * summary and deletes the repository.
 *
 * `--engine none` (the default) tests only the plumbing: the failing CI run
 * triggers ci-triage and its pre-activation gate passes; activation then
 * stops at the missing engine secret, so nothing spends credits.
 * `--engine claude` also installs ANTHROPIC_API_KEY and the pipeline App
 * (GH_AW_APP_CLIENT_ID, GH_AW_APP_PRIVATE_KEY) from this process's
 * environment as the stage repository's secrets, and checks that ci-triage
 * comments on the pull request and does not rerun the real failure. Any
 * workflow in the stage org can read those secrets, so the pipeline App must
 * be one installed only on the stage org, never the production one.
 *
 * Every API call goes through `gh` and refuses paths outside the stage org,
 * so the stage token never acts on cgwalters-forge or upstream. A cancelled
 * job skips cleanup and leaves a gaw-ci-triage-* repository behind.
 */

const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');

const ORG = 'cgwalters-forge-stage';
const STAGE_PATH = new RegExp(`^/?(repos|orgs)/${ORG}(/|$)`);
const ROOT = path.resolve(__dirname, '..', '..');
const ENGINES = ['none', 'claude'];
const ENGINE_SECRETS = ['ANTHROPIC_API_KEY', 'GH_AW_APP_PRIVATE_KEY'];
const ENGINE_VARIABLES = ['GH_AW_APP_CLIENT_ID'];
const TRIAGE_WORKFLOW = 'ci-triage.lock.yml';
const FAIL_FILE = 'stage-fail';
const FAILING_STEP = 'Check for regressions';
const POLL_SECONDS = 15;

// ci-triage.md monitors a workflow named CI at this path. Its one job fails
// like a real regression, so triage should not classify it as transient.
const STAGE_CI = `name: CI
on: pull_request
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - name: ${FAILING_STEP}
        run: |
          if test -f ${FAIL_FILE}; then
            echo "error: ${FAIL_FILE} is present: this pull request breaks the build" >&2
            exit 1
          fi
`;

function usage() {
  return `Usage: node tests/stage/ci-triage.js [--engine none|claude] [--timeout <seconds>]

Drive ci-triage.md end to end in a throwaway ${ORG} repository.
Needs GH_TOKEN for the stage App; see the header of this file.

  --engine none     Default. Check only that the failing CI run triggers
                    ci-triage and passes its pre-activation gate.
  --engine claude   Also run the agent, which spends credits. Needs
                    ${[...ENGINE_SECRETS, ...ENGINE_VARIABLES].join(', ')} in the environment,
                    for an App installed only on ${ORG}.
  --timeout <s>     Overall time budget. Default: 1800.`;
}

function parseArgs(argv) {
  const opts = { engine: 'none', timeout: 1800 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') return { help: true };
    if (arg !== '--engine' && arg !== '--timeout') throw new Error(`unknown argument: ${arg}`);
    const value = argv[++i];
    if (value === undefined) throw new Error(`${arg} needs a value`);
    if (arg === '--engine') {
      if (!ENGINES.includes(value)) throw new Error(`--engine must be one of ${ENGINES.join(', ')}, got: ${value}`);
      opts.engine = value;
    } else {
      opts.timeout = Number(value);
      if (!Number.isInteger(opts.timeout) || opts.timeout <= 0) throw new Error(`--timeout must be a positive integer, got: ${value}`);
    }
  }
  return opts;
}

function assertStage(apiPath) {
  if (!STAGE_PATH.test(apiPath) || apiPath.split(/[/?]/).includes('..')) {
    throw new Error(`refusing ${apiPath}: not under ${ORG}`);
  }
}

// Sets an Actions secret or variable through `gh`, which seals secrets.
function setRepoValue(kind, fullName, name, value) {
  assertStage(`repos/${fullName}`);
  gh([kind, 'set', name, '--repo', fullName], value);
}

function gh(args, input) {
  return childProcess.execFileSync('gh', args, {
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
}

function api(apiPath, { method = 'GET', body } = {}) {
  assertStage(apiPath);
  const args = ['api', '--method', method, apiPath];
  if (body !== undefined) args.push('--input', '-');
  const out = gh(args, body === undefined ? undefined : JSON.stringify(body));
  return out.trim() ? JSON.parse(out) : null;
}

// The files the scenario commits to the stage repository's default branch:
// ci-triage as compiled at this checkout, its shared imports, and the stage CI.
function installFiles(root = ROOT) {
  const workflows = path.join(root, '.github', 'workflows');
  const files = new Map();
  for (const name of ['ci-triage.md', TRIAGE_WORKFLOW]) {
    files.set(`.github/workflows/${name}`, fs.readFileSync(path.join(workflows, name), 'utf8'));
  }
  for (const name of fs.readdirSync(path.join(workflows, 'shared')).sort()) {
    files.set(`.github/workflows/shared/${name}`, fs.readFileSync(path.join(workflows, 'shared', name), 'utf8'));
  }
  files.set('.github/workflows/ci.yml', STAGE_CI);
  return files;
}

function commitFiles(repo, branch, files, message) {
  const parent = api(`${repo}/git/ref/heads/${branch}`).object.sha;
  const baseTree = api(`${repo}/git/commits/${parent}`).tree.sha;
  const tree = [...files].map(([filePath, content]) => ({ path: filePath, mode: '100644', type: 'blob', content }));
  const treeSha = api(`${repo}/git/trees`, { method: 'POST', body: { base_tree: baseTree, tree } }).sha;
  const commit = api(`${repo}/git/commits`, { method: 'POST', body: { message, tree: treeSha, parents: [parent] } });
  api(`${repo}/git/refs/heads/${branch}`, { method: 'PATCH', body: { sha: commit.sha } });
  return commit.sha;
}

function summary(line) {
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
}

function check(cond, what) {
  if (!cond) throw new Error(`check failed: ${what}`);
  summary(`- ok: ${what}`);
}

async function waitFor(deadline, what, probe) {
  for (;;) {
    const result = probe();
    if (result) return result;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, POLL_SECONDS * 1000));
  }
}

function checkoutRef() {
  try {
    return childProcess.execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

async function run(opts) {
  if (!process.env.GH_TOKEN) throw new Error('GH_TOKEN must hold a stage App token');
  if (opts.engine === 'claude') {
    const missing = [...ENGINE_SECRETS, ...ENGINE_VARIABLES].filter((name) => !process.env[name]);
    if (missing.length) throw new Error(`--engine claude needs ${missing.join(', ')} in the environment`);
  }
  const deadline = Date.now() + opts.timeout * 1000;
  const runId = process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT ?? 1}` : Date.now();
  const name = `gaw-ci-triage-${runId}`;
  const fullName = `${ORG}/${name}`;
  const repo = `repos/${fullName}`;
  summary(`## Stage scenario: ci-triage (engine: ${opts.engine})\n`);
  summary(`gh-agentic-workflows at ${checkoutRef()}, in ${fullName}\n`);

  // Public, so Actions minutes are free; secrets stay unreadable either way.
  const created = api(`orgs/${ORG}/repos`, { method: 'POST', body: { name, visibility: 'public', auto_init: true } });
  try {
    const base = created.default_branch;
    const installed = commitFiles(repo, base, installFiles(), 'Install ci-triage under test');
    check(true, `installed ci-triage on ${base}`);

    // ci-triage's on.bots and trusted-users read this variable, and the stage
    // App is the actor of every event the scenario provokes.
    const bot = api(`${repo}/commits/${installed}`).author.login;
    setRepoValue('variable', fullName, 'GH_AW_APP_BOT_SLUG', bot);
    if (opts.engine === 'claude') {
      for (const secret of ENGINE_SECRETS) setRepoValue('secret', fullName, secret, process.env[secret]);
      for (const variable of ENGINE_VARIABLES) setRepoValue('variable', fullName, variable, process.env[variable]);
    }

    const branch = 'stage/break-ci';
    api(`${repo}/git/refs`, { method: 'POST', body: { ref: `refs/heads/${branch}`, sha: installed } });
    const head = commitFiles(repo, branch, new Map([[FAIL_FILE, 'controlled CI failure\n']]), 'Break CI');
    const pr = api(`${repo}/pulls`, { method: 'POST', body: { title: 'Break CI', head: branch, base, body: 'Opened by the ci-triage stage scenario.' } });
    check(true, `opened pull request #${pr.number} that fails CI`);

    const ci = await waitFor(deadline, 'the CI run to fail', () =>
      api(`${repo}/actions/workflows/ci.yml/runs?head_sha=${head}`).workflow_runs.find((r) => r.status === 'completed'));
    check(ci.conclusion === 'failure', `CI run ${ci.html_url} concluded ${ci.conclusion}`);
    const failedSteps = api(`${repo}/actions/runs/${ci.id}/jobs`).jobs
      .flatMap((j) => j.steps ?? []).filter((s) => s.conclusion === 'failure').map((s) => s.name);
    check(failedSteps.includes(FAILING_STEP), `CI failed at "${FAILING_STEP}" (failed steps: ${failedSteps.join(', ')})`);

    const triage = await waitFor(deadline, 'ci-triage to start', () =>
      api(`${repo}/actions/workflows/${TRIAGE_WORKFLOW}/runs?event=workflow_run`).workflow_runs[0]);
    check(true, `CI failure triggered ci-triage run ${triage.html_url}`);

    // pre_activation succeeds even when its role or bot check rejects the
    // actor; the rejection shows as a skipped activation job.
    const activation = await waitFor(deadline, 'the ci-triage activation job', () =>
      api(`${repo}/actions/runs/${triage.id}/jobs`).jobs.find((j) => j.name === 'activation' && j.status === 'completed'));
    check(activation.conclusion !== 'skipped', `ci-triage passed its pre-activation gate (activation ${activation.conclusion})`);
    if (opts.engine === 'none') return;

    const done = await waitFor(deadline, 'ci-triage to finish', () => {
      const r = api(`${repo}/actions/runs/${triage.id}`);
      return r.status === 'completed' && r;
    });
    check(done.conclusion === 'success', `ci-triage concluded ${done.conclusion}`);
    // The scenario itself posts no comments.
    const comments = api(`${repo}/issues/${pr.number}/comments`);
    check(comments.length > 0, `ci-triage commented on #${pr.number}`);
    const rerun = api(`${repo}/actions/runs/${ci.id}`);
    check(rerun.run_attempt === 1, `real failure not rerun (CI attempt ${rerun.run_attempt})`);
  } finally {
    try {
      api(repo, { method: 'DELETE' });
    } catch (e) {
      console.error(`cleanup failed, delete ${fullName} by hand: ${e.message}`);
    }
  }
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`error: ${e.message}\n\n${usage()}`);
    process.exit(2);
  }
  if (opts.help) {
    console.log(usage());
    return;
  }
  try {
    await run(opts);
    summary('\nPassed.');
  } catch (e) {
    summary(`\nFailed: ${e.message}`);
    process.exitCode = 1;
  }
}

module.exports = { ORG, STAGE_CI, assertStage, installFiles, parseArgs };

if (require.main === module) main();
