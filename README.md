# Trio for Pi

A single-session planner → executor → reviewer workflow for [Pi](https://pi.dev). Trio keeps one shared conversation while switching models between phases, and now includes a native planning interview with an explicit approval gate before any executor can run.

This repository is the reviewed local fork of [`dlusson/trio-pi`](https://github.com/dlusson/trio-pi), based on commit `bdb5ce7f0f2eb3ce96f926209811cac82145d0c5`. The original README installation command pointed at a different repository (`jnsahaj/trio`); do not use that command for this code.

## What `/trio <task>` does

1. **Planning / interview.** The planner switches to trusted inspection tools only, investigates the repository, and separates verifiable facts from decisions the user owns. It cites the files it used and never builds anything during planning.
2. **Sensible rounds.** The planner asks every currently independent, material question in one numbered round, with a short title and a recommendation on a separate line. Questions that depend on an unanswered question wait for a later round. The planner then stops and waits for an actual user turn.
3. **Replies reshape the plan.** After each reply, answered decisions are preserved, unanswered questions are carried forward, and questions made irrelevant by a changed answer are dropped. Silence, “I don’t know,” and model recommendations are not consent. A precise task skips unnecessary rounds.
4. **Explicit plan approval.** Once no material decisions remain, the planner proposes the complete handoff. Trio freezes a snapshot of the plan and shows the complete human-readable snapshot, including the actual executor provider/model, in Pi’s UI. The snapshot includes the task, scope, exclusions, agreed decisions, constraints, ordered steps, relevant files, observable acceptance criteria, and confirmation that no unresolved questions remain.
5. **Approve, revise, or cancel.** The approval dialog offers **Approve and execute**, **Revise**, and **Cancel**, with cancellation as the safe default. Long plans are scrollable in the TUI; RPC receives the complete text. Nothing switches models, activates execution tools, or emits execution instructions while the dialog is waiting.
6. **Execution and review.** Only an explicit approval of that exact snapshot can switch to the executor. The executor receives the exact confirmed handoff once and keeps Trio’s existing reviewer workflow; routine reviewer corrections stay under the approved scope, while new scope returns to planning for fresh approval.

Example round and reply:

```text
I found the existing orders filters and permission checks in [src/orders.ts] and [test/orders.test.ts].

Q1 — Rows: Should the export include every row matching the current filters?
Recommendation: Yes — this matches the filtered results, not just the visible page.

Q2 — Headers: Should the first row contain column names?
Recommendation: Yes — this makes the file easier to use in a spreadsheet.

1 yes, 2 no.
```

If an answer changes — for example, “actually use the current page only” — the planner updates that decision, retains unrelated settled choices such as “no headers,” and drops any large-export question that depended on exporting every filtered row. A question that is still open is carried into the next round; a question that depends on it cannot be asked in the same round.

### Approval, revision, cancellation, and failure behavior

- Interview replies are **not** plan approval. Calling `trio_delegate_to_executor` only opens the approval dialog; model-supplied booleans or forged approval fields are ignored.
- **Revise** stays in planning, collects feedback, invalidates the previous proposal, preserves settled decisions, and requires a fresh approval dialog for the revised snapshot.
- **Cancel**, Escape, `/trio stop`, an abort, a UI error, an invalid/empty response, or a missing interactive UI never execute. Trio stops the workflow, aborts the current run before restoring permissions, and reports why. There are no automatic retry loops.
- Pending approval callbacks are invalidated on stop, model change, branch/session change, revision, and reload. A late or duplicate approval response is stale and cannot execute or cross sessions.
- Human plan approval is separate from `trio_approve`, which is the reviewer’s verdict on completed work. Reviewer-requested corrections can return to execution only if the workflow has a valid approved snapshot; `newScope: true` returns to planning and clears the approval.
- **Scope classification limitation:** Trio cannot infer from reviewer prose whether required changes alter scope. The reviewer tool defaults `newScope` to `false`, so corrections with `newScope` omitted (or `false`) are treated as routine under the existing approved snapshot; only `newScope: true` returns to planning for fresh human approval. Reviewers and prompts must classify scope changes explicitly. If you require fresh human approval for every reviewer-requested change, stop/restart the workflow or review the diff before allowing continued execution; do not rely on model wording to enforce scope.
- **Model drift safety:** Trio distinguishes its own role switches from external model changes. If the active model does not match the role expected for the current phase (and, during execution, the approved executor destination), or if the configured destination changes, the workflow stops before another request or tool call, invalidates approval, aborts the run, and restores the previous state. The reviewer is compared against the reviewer role, not the executor. Pending and queued role transitions capture the ownership generation and source state before awaiting, are serialized against host mutations, and are rejected if stop, abort, session change, model drift, or replacement invalidates them before or during the locked operation.
- **Canonical handoff text:** Before a plan snapshot is frozen, plan fields have terminal escape/control metadata removed while preserving ordinary text, indentation (tabs expand to four spaces), and line breaks. The approval dialog, persisted approved snapshot, and executor handoff all use this same canonical text; unsafe executor destination identifiers are rejected rather than rewritten. This sanitizes the handoff, not the shared conversation context, which may still contain the original input.

### Review-round cap

The default is **uncapped** when `maxReviewRounds` is omitted. An explicit value, including `0`, is preserved. When the cap prevents another revision, Trio stops with the unresolved findings and a clear **NOT APPROVED** outcome instead of telling the reviewer to approve; no further executor or planning transition is made. Reviewers are never instructed to approve merely because the limit was reached.

## Commands and configuration

```text
/trio <task>          Start a workflow
/trio start <task>    Same as above
/trio status          Show phase, planning state, and review rounds used
/trio config          Show the effective configuration and source paths
/trio setup           Choose planner, executor, and reviewer models
/trio stop            Abort and restore previous model, thinking level, tools, and status
```

`/trio setup` saves the selected three role models to `~/.pi/agent/trio.json` and **replaces** any existing global `trio.json`; back that file up first if you have custom settings. Roles accept optional `thinkingLevel` (Pi 1.10 includes `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`) and `systemPrompt` fields. The optional top-level `maxReviewRounds` field must be an integer between `0` and `20`.

A complete global configuration provides a provider and model for all three roles. A project-local `.pi/trio.json` can override models, thinking levels, role prompts, or the review cap, but **only when the project is trusted** (`ctx.isProjectTrusted()`); untrusted project configuration is ignored. Preserve and review project trust decisions before starting a workflow in an untrusted checkout.

The same conversation — including code, tool results, plans, and review findings — can be sent to every configured role provider, including providers chosen by a trusted project override. Inspect `/trio config` before use, check the reported config paths, and only use providers/credentials approved for that repository.

## Tool permissions and their limits

Trio captures the originally active non-Trio tools **before** registering or enabling any Trio controls. A registered tool is not automatically authorized, and Trio never grants a non-Trio capability just because it appears in `getAllTools()`. Disabled tools stay disabled.

| Phase | Non-Trio tools exposed | Trio controls exposed |
| --- | --- | --- |
| Idle | Prior permitted original tools, intersected with what is still available | None |
| Planning | Originally active, available, trusted built-in inspection tools only (`read`, `grep`, `find`, `ls`) | `trio_plan_round`, `trio_plan_resolve`, `trio_delegate_to_executor` |
| Executing | Originally active, still-available original tools only | `trio_submit_for_review` |
| Reviewing | Trusted built-in inspection tools only | `trio_request_changes`, `trio_approve` |
| Finalizing | Trusted built-in inspection tools only | None |

Details and limits:

- Trusted inspection means Pi reports the tool with builtin provenance (`sourceInfo.source === "builtin"`, `path === "builtin:<name>"`) and direct exposure without indirect tool reach. Shell (`bash`, `powershell`), edits, writes, extension overrides of builtin names, custom tools, and generic dispatchers are not trusted inspection tools. In planning/reviewing/finalizing they are excluded even if they were originally active.
- Missing permissions are reported as blockers, not filled in from the registered tool list. If you originally had only `read` active, planning exposes only `read` plus its controls, and execution only adds its control; it never gains `bash`, `edit`, or `write`.
- All Trio controls are registered inactive by default. Phase policy is enforced both in the model’s active tool list and at call time in the `tool_call` handler: wrong-phase controls, idle controls, indirect/nested control calls, sibling tool calls sharing a transition response, and calls to non-permitted tools are blocked. Active tools are re-asserted before requests so `tool_search`/`codemode` activation cannot leave a broader loadout in place; nested calls still pass through phase checks. Tool aliases and indirect dispatch are limited to what Pi `1.10.0` exposes.
- Planning, reviewing, and finalizing are constrained by tool filtering, not an OS sandbox. Pi extensions, other extensions, and the user’s own `!` shell commands run with the host user’s permissions. Review the code before running it and use an isolated environment for untrusted repositories.
- Pre-Trio tools can include extension tools during **execution** if they were originally active and still available; this is the user’s original grant for that workflow, not an expansion by Trio. Only builtin provenance is trusted for inspection phases.

### Interview state, compaction, and resume

Planning uses a small substate (`investigating`, `awaiting_answers`, `ready_for_confirmation`) while keeping the top-level phases `idle → planning → executing → reviewing → finalizing`. Trio stores a concise branch-local state entry (`customType: "trio-workflow"`) containing the workflow identity, round, stable question IDs, open questions, settled decisions, plan revision, and the approved handoff snapshot when one is in force. No project-side interview files are created and no full transcript or secrets are logged.

- A planning-only state reminder is injected into each subsequent planning model request so open questions, settled decisions, the revision feedback, and the approval rule survive despite the one-time phase introduction. After compaction and session resume, both the short phase introduction and the reminder are restored. Reviewing and finalization never restart the interview.
- Saved state is validated on load. Legacy planning entries migrate as **unapproved** planning. Legacy non-planning phases, malformed state, missing/malformed approvals, and old executing/reviewing/finalizing sessions are never resumed as execution: Trio pauses them back into unapproved planning and requires fresh confirmation. If state cannot be safely reconstructed, Trio stays idle/fails safe and notices the problem.
- Resuming never uses an old saved tool list to broaden current permissions: the saved original tool list is narrowed to tools that are still available **and currently active** at resume. A mid-planning resume may therefore drop `bash`/`edit`/`write` that were inactive during planning; stop Trio and restart the workflow if those execution tools are needed again.
- Pending UI callbacks are invalidated on stop, model change, branch/session change, reload, and revision. Revisions invalidate the previous snapshot by advancing the plan revision.
- **Without UI** (`-p`, JSON mode, or any context where `hasUI` is false): `/trio` can plan only until approval is needed; the approval dialog cannot be shown, so Trio stops the workflow with a clear reason and restores the previous state. `/trio setup` also requires an interactive UI.

## Trial locally (one session) and install after review

Do not install a modified Trio before the diff has been reviewed. For a one-session trial, use an isolated disposable directory and agent directory so personal settings and sessions are untouched:

```sh
TMP="$(mktemp -d)"
cd "$TMP"
# create a disposable project fixture here
HOME="$TMP/home" PI_CODING_AGENT_DIR="$TMP/agent" PI_CODING_AGENT_SESSION_DIR="$TMP/sessions" \
  pi -e /absolute/path/to/reviewed/trio-pi
```

`-e` loads executable extension code from that checkout, exactly like a normal extension load; it is **not** a sandbox. Use a disposable fixture, an isolated agent directory, and approved test credentials/models only. Run `/trio setup` inside that isolated session if needed (it writes only to the isolated agent directory).

Only **after** reviewing and accepting the diff, install the reviewed local package from a controlled checkout:

```sh
pi install /absolute/path/to/reviewed/trio-pi
```

Pi loads local packages in place, so later edits to the checkout affect subsequent loads. Keep the approved revision under version control and re-review changes before reloading. This repository does not install itself.

## Manual live verification (NOT RUN here)

No authorized live model environment or credentials were available while preparing this branch, so the two model-quality walkthroughs were **not run**. Mocked automated tests are not live results. Exact manual steps for an isolated disposable fixture, including the ambiguous CSV example with a changed answer and a fully specified task, are in [docs/manual-verification.md](docs/manual-verification.md).

Automated verification uses Node `22.24.0` and Pi `1.10.0`; run `npm test` from the checkout. The suites use pure policy/state tests, mocked Pi orchestration tests (fake UI, fake session state, and call logs for model/tool changes, persistence, notifications, and delegation), and adapter-level approval tests that import the real extension registration, invoke handlers through Pi’s `wrapRegisteredTool`, and render/drive the actual TUI approval component with the installed real Pi TUI library. Adapter tests locate installed Pi host packages (or `PI_NODE_MODULES`); no live credentials are required.

A production type-check step is available as `npm run typecheck` (or directly: `tsc --noEmit --strict --skipLibCheck --allowImportingTsExtensions --module NodeNext --target es2022 --types node src/*.ts`) using TypeScript 5.6.3 with Pi host packages and Node types resolvable in the development environment.

## Credits and license

Trio is MIT-licensed; see [LICENSE](LICENSE). The planning interview behavior is original Trio-specific implementation inspired by the behavioral references [grill-me](https://github.com/mattpocock/skills/blob/61703f8f71d668e40369940cc95e0d758d02e67b/skills/productivity/grill-me/SKILL.md) and [grilling](https://github.com/mattpocock/skills/blob/61703f8f71d668e40369940cc95e0d758d02e67b/skills/productivity/grilling/SKILL.md) at commit `61703f8f71d668e40369940cc95e0d758d02e67b`. Those skills are not installed, fetched, or invoked at runtime. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for attribution and license notice.
