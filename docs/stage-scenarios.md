# Stage scenarios

> This text is LLM generated.

Nothing in it was run: no stage token was available while writing it.

This is the design for driving this repository's workflows end to end in
[cgwalters-forge-stage](https://github.com/cgwalters-forge-stage), a
playground org described in tracker's
[docs/stage.md](https://github.com/cgwalters-forge/tracker/blob/main/docs/stage.md).
Only tracker workflows can mint the stage token. It lasts an hour and
reaches only the stage org. Unlike `tests/e2e.sh`, which runs the real
drafter, review, fix and merge loop against an existing repository and
spends real engine credits, a stage scenario creates throwaway repositories
and, to begin with, runs no real engine.

## Decisions

**Scenario code lives here, under `tests/stage/`.** Tracker keeps only a
dispatch workflow that mints the stage token and checks out this repository
at a pinned commit. Tracker's shrink check rejects new script files, so
the scenario scripts in the
[first runner draft](https://github.com/cgwalters-forge/tracker/pull/2057)
cannot land there. Here they get ordinary review and unit tests.

**Language: standalone Node using only the standard library, tested with
`node --test`.** That matches `scripts/` and `tests/` here. This
repository has no Rust toolchain. A scenario is mostly `gh` calls and
polling, where types buy little. If scenarios later grow shared state
machines or need sharing with a Rust tool elsewhere, revisit this. Nothing
today makes Rust clearly better.

**The first scenario uses a stub engine and tests only plumbing.** Copying
real engine secrets into the stage org is a credentials decision for the
operator and is out of scope here (see "Later steps").

## Code

`tests/stage/run.js <scenario>` is the entry point; each scenario is one
file under `tests/stage/scenarios/`, and the stub agent is
`tests/stage/stub-engine.js`. Every call to GitHub goes through one helper
that refuses anything outside the stage org: `gh api` paths must start with
`repos/cgwalters-forge-stage/` or `orgs/cgwalters-forge-stage/` (the same
guard as the tracker draft's `lib.mjs`), and the only other commands
allowed are `gh secret set` and `git push`, whose `-R` owner or remote URL
must be the stage org. Setting a secret needs a libsodium sealed box, which
Node's standard library lacks, hence `gh secret set`. Unit tests under
`tests/stage/*.test.js` cover the guard, repository naming, stale
repository selection, the stub's output and the report, without network.

## Dispatcher contract with tracker

Tracker adds one `workflow_dispatch` workflow, run only from tracker
`main`, in place of the scenario files in its draft runner. It takes two
inputs: `scenario`, a choice naming `tests/stage/scenarios/<name>.js`
(starting with `ci-triage`), and `ref`, a full 40-hex commit of
cgwalters-forge/gh-agentic-workflows used for both the scenario code and
the workflows it installs.

The dispatcher rejects a `ref` that is not a full SHA or is not reachable
from that repository's `main` (`GET repos/.../compare/main...{ref}`, status
`behind` or `identical`). The threat it stops: a commit that never passed
review (an unmerged branch, or a fork commit reachable by SHA through the
shared object network) running with the stage token. One ref keeps
scenario code and the workflows under test in step; testing an unmerged
workflow change means merging it first or running `tests/e2e.sh`.

Steps:

1. Check out this repository at `ref` with `persist-credentials: false`,
   and install gh-aw at the version in its `.github/aw/gh-aw-version`.
2. Mint the token with
   [actions/create-github-app-token](https://github.com/actions/create-github-app-token)
   (`owner: cgwalters-forge-stage`, no `repositories`, keeping the draft's
   `zizmor: ignore[github-app]` for that) and these explicit inputs:
   - `permission-administration: write`: create and delete repositories,
     enable Actions, add the merge queue ruleset;
   - `permission-contents: write`: push the files and branches;
   - `permission-workflows: write`: push files under `.github/workflows/`;
   - `permission-pull-requests: write`: open and close PRs;
   - `permission-merge-queues: write`: enqueue the PR;
   - `permission-issues: write`: the flake tracker issue, reading comments;
   - `permission-actions: write`: read runs, dispatch `install-labels.yml`;
   - `permission-secrets: write`: set the repository secrets the installed
     workflows read.

   The action has no input for repository variables, so the scenario sets
   none (see "Stub engine"). Unverified: that creating an org repository
   needs only `administration: write` on an installation token, that
   `enqueuePullRequest` needs `merge-queues`, that a token minted before a
   repository exists can act on it, and that the stage App is granted all
   of these; see
   [permissions for GitHub Apps](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps).
   An ungranted permission fails the token step.
3. Run `node tests/stage/run.js "$SCENARIO"` with the token only in that
   step's `GH_TOKEN`, plus `STAGE_REF`, `STAGE_RUN_ID` (tracker's
   `run_id` and `run_attempt`) and `STAGE_REPORT` (a path under
   `$RUNNER_TEMP`). Inputs go through `env:`, never inlined into `run:`.
4. Always (`if: always()`), mint a fresh token, since the first may have
   expired, run `node tests/stage/run.js --cleanup` with it, then upload
   `STAGE_REPORT` as an artifact.

Exit status: 0 when every check passed, 1 when a check failed, timed out
or cleanup failed, 2 on bad inputs or a setup error before the first check.
The report is one JSON object, `result` being `pass`, `fail` or `error`;
`--cleanup` updates it, or writes it if the scenario died first:

```json
{"scenario": "ci-triage", "ref": "<sha>", "result": "pass",
 "checks": [{"name": "triage comment on PR", "ok": true},
            {"name": "queue-triage", "skipped": "merge queue unavailable"}],
 "repositories": ["cgwalters-forge-stage/gaw-ci-triage-123-1"],
 "cleanup": "ok"}
```

The same checks go to `$GITHUB_STEP_SUMMARY` as one line each.

## The first scenario: `ci-triage`

1. Create `cgwalters-forge-stage/gaw-<scenario>-<run_id>-<attempt>`,
   public, with a README commit on `main`.
2. Install the workflows at `ref`: copy `ci-triage.md`, `queue-triage.md`,
   `shared/`, `install-labels.yml`, their resources and
   `.github/aw/actions-lock.json` from the checkout, apply the stage edits
   (next section), compile with `gh aw compile ... --approve` as the
   justfile does, and push. Add a fixture `ci.yml` named `CI`, triggered
   by `pull_request` and `merge_group`, whose job fails on `run_attempt` 1
   with a log line that reads as a transient runner failure, and passes on
   attempt 2.
3. Set the secrets the workflows read (see "App credentials") and dispatch
   `install-labels.yml`; check the labels exist.
4. Open a PR from a branch. Assert, with a deadline: `CI` fails; ci-triage
   runs and posts one comment by the App bot carrying the stub's marker;
   `CI` attempt 2 runs and passes. Today this fails: ci-triage's
   `workflow_run` trigger filters on `branches: [main]`, which matches the
   PR's head branch, contradicting the comment above it. Fix that in
   production first (see "Follow-up implement steps").
5. queue-triage: add a merge queue ruleset on `main` with `CI` required,
   file the `agent/flake-tracker` issue, enqueue the PR and assert the
   comment, the ledger update in that issue and a rerun of the failed
   merge-group run. queue-triage hardcodes `cgwaltersbot[bot]` in
   `on.bots` and `trusted-users`, so it would reject the stage App as
   actor until production uses `vars.GH_AW_APP_BOT_SLUG` as ci-triage
   does. Unverified: that merge queues work on public repositories in this
   org's plan, that
   [`enqueuePullRequest`](https://docs.github.com/en/graphql/reference/mutations#enqueuepullrequest)
   works with the App token, and that rerunning a merge-group run after
   GitHub has dequeued the PR does anything. If the queue is unavailable,
   the step is reported as skipped rather than failed.

## Stub engine

Production workflows are not touched. Only the copy installed in the stage
repository changes, and the scenario applies all of these edits itself
before compiling:

- `shared/defaults.md` keeps `engine: claude` but sets
  [`engine.command`](https://github.github.com/gh-aw/reference/engines/)
  to the stub, which ignores its prompt and emits canned safe outputs:
  one `add_comment` with a fixed marker and one `workflow_rerun` with
  `scope: failed`. A dummy, non-secret `ANTHROPIC_API_KEY` satisfies the
  secret validation step.
- `safe-outputs.threat-detection: false`. Detection runs its own
  `threat-detect --engine claude` invocation in the v0.89.21 lock files,
  which `engine.command` likely does not reach, and there is nothing in a
  canned output to detect.
- `${{ vars.GH_AW_APP_CLIENT_ID }}` and `${{ vars.GH_AW_APP_BOT_SLUG }}`
  are replaced with the stage App's literal values, since the token cannot
  set variables.

Unverified, and the first thing the scenario implementation must confirm
against v0.89.21, not only the current docs: that `engine.command` exists
there; that the stub's output satisfies `claude_harness.cjs`, which runs
the agent with `--output-format stream-json`, and the error detection
after it; and that a command may write the safe-outputs file directly
instead of calling the safe-outputs MCP server. If not, the fallback is a
`pre-agent-steps` stub behind the same edits.

## App credentials

The installed workflows mint their own token for safe outputs from
`GH_AW_APP_PRIVATE_KEY`. A stage token cannot produce a private key, so
the stage repository needs one, and it would sit as a secret in a public
repository whose `workflow_run` workflows any fork PR can trigger while it
exists. Passing the stage App's own key there breaks the rule in tracker's
docs/stage.md that only tracker workflows read it, and that key mints
tokens for the whole stage org long after the run. The recommendation is a
separate App installed on the stage org with only the safe-output
permissions (issues, pull requests, actions), its key a second tracker
secret passed to the scenario step only. Either way this is a credentials
decision for the operator, needed before steps 3 to 5 can run.

## Cleanup

Every repository a run creates is named `gaw-<scenario>-<run_id>-<attempt>`,
and nothing else in the stage org may use the `gaw-` prefix. `--cleanup`
deletes the repositories listed in the report, falling back to the exact
name for this run if no report exists. It runs in an `always()` step with
a fresh token, so it also runs after a failed, timed out or cancelled
scenario. As a backstop, `run.js` first deletes every `gaw-` repository
created more than two hours ago. A cleanup failure sets the report's
`cleanup` field to the error and the exit status to 1, even if every check
passed.

## README pointer

Once a runnable scenario exists, add a short paragraph to `README.md` near
the `tests/e2e.sh` description: how to dispatch tracker's stage workflow
with a scenario and `ref`, and a link to this doc. Not before: a pointer to
nothing runnable is noise.

## Later steps

Each needs separate approval: copying real engine secrets into the stage
org to drive drafter, review and fix there, and any scenario beyond triage
plumbing.

## Follow-up implement steps

1. Tracker: replace the scenario files in the draft runner for
   [tracker#2054](https://github.com/cgwalters-forge/tracker/issues/2054)
   with the dispatcher above. It has nothing to run until step 3 lands.
2. Here: drop ci-triage's `branches: [main]` filter and use
   `vars.GH_AW_APP_BOT_SLUG` in queue-triage.
3. Here: `tests/stage/` with the guarded helper, `run.js`, the stub, unit
   tests in CI and the `ci-triage` scenario, once the operator has decided
   on the App credentials.
4. Here: the README pointer, once the scenario has passed in the stage org.
