'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ORG, STAGE_CI, assertStage, installFiles, parseArgs } = require('./stage/ci-triage.js');

test('API paths stay in the stage org', () => {
  for (const ok of [`orgs/${ORG}/repos`, `repos/${ORG}/x/pulls`, `/repos/${ORG}/x`]) assertStage(ok);
  for (const bad of [
    'repos/cgwalters-forge/gh-agentic-workflows',
    `repos/${ORG}-evil/x`,
    `repos/x/${ORG}`,
    `repos/${ORG}/../../cgwalters-forge/x`,
    'user/repos',
    `graphql?q=${ORG}`,
  ]) assert.throws(() => assertStage(bad), /not under/, bad);
});

test('installs ci-triage, its shared imports and the stage CI', () => {
  const files = installFiles();
  for (const name of ['ci-triage.md', 'ci-triage.lock.yml', 'shared/workflow-rerun.cjs', 'shared/defaults.md']) {
    assert.ok(files.has(`.github/workflows/${name}`), name);
  }
  assert.equal(files.get('.github/workflows/ci.yml'), STAGE_CI);
  assert.match(STAGE_CI, /^name: CI\n/);
  const topLevel = [...files.keys()].filter((name) => !name.startsWith('.github/workflows/shared/'));
  assert.deepEqual(topLevel.sort(), ['.github/workflows/ci-triage.lock.yml', '.github/workflows/ci-triage.md', '.github/workflows/ci.yml']);
});

test('arguments', () => {
  assert.deepEqual(parseArgs([]), { engine: 'none', timeout: 1800 });
  assert.deepEqual(parseArgs(['--engine', 'claude', '--timeout', '60']), { engine: 'claude', timeout: 60 });
  assert.deepEqual(parseArgs(['--help']), { help: true });
  for (const [args, error] of [
    [['--engine', 'copilot'], /--engine must be/],
    [['--engine'], /needs a value/],
    [['--timeout', '0'], /positive integer/],
    [['--timeout', 'soon'], /positive integer/],
    [['--repo', 'x'], /unknown argument/],
  ]) assert.throws(() => parseArgs(args), error, args.join(' '));
});
