# Trio for Pi

A single-session planner → executor → reviewer workflow for [Pi](https://pi.dev). Trio keeps one shared conversation while switching models between phases, and includes a native planning interview with an explicit approval gate before the executor can run.

The source is at [`dlusson/trio-pi`](https://github.com/dlusson/trio-pi).

## TL;DR — what changed from the forked base

This fork starts from [`dlusson/trio-pi` at `bdb5ce7`](https://github.com/dlusson/trio-pi/tree/bdb5ce7f0f2eb3ce96f926209811cac82145d0c5). The original README's install command pointed at a different repository (`jnsahaj/trio`). Main changes:

- **Native planning interview before execution.** `/trio <task>` has the planner investigate, then ask unresolved decisions in numbered, independent rounds (`trio_plan_round` / `trio_plan_resolve`), using Pi's `ask_user` wizard when available and falling back to chat. Settled decisions, open questions, feedback, and plan revisions live in branch-local session state and survive compaction and resume.
- **Explicit human plan approval.** `trio_delegate_to_executor` no longer switches straight to the executor. It freezes a canonical handoff snapshot (scope, decisions, constraints, ordered steps, relevant files, acceptance criteria, and actual executor destination) and waits for **Approve and execute / Revise / Cancel** in Pi's UI. Revise returns to planning with feedback; Cancel/Escape/stop/no-UI/errors fail closed and restore state. Stale callbacks, delayed role switches, external model changes, and destination drift cannot revive execution. Human plan approval remains separate from the reviewer's `trio_approve`.
- **Review-round and failure behavior.** Explicit `maxReviewRounds` (including `0`) is preserved; reaching the cap stops with unresolved findings and a **NOT APPROVED** outcome instead of telling the reviewer to approve (uncapped remains the default). Reviewer `newScope: true` returns to planning for fresh approval; canonical handoff sanitization strips terminal escape metadata consistently from the approval view, persisted snapshot, and executor handoff.
- **Configuration and setup.** `/trio setup` now selects optional per-role thinking levels (including Pi 1.10 `max`), and configuration resolves in layers: global `~/.pi/agent/trio.json`, trusted project `.pi/trio.json`, then session-scoped overrides via `/trio session` (with `/trio session clear`). `/trio config` shows effective settings and sources.
- **Tool behavior.** Trio leaves ordinary Pi tools as Pi provides them (including Bash/edit/write, overrides, and deferred/codemode dispatch) and only swaps its own phase controls. The approval gate controls the executor transition, not individual tool calls; planning is not technically read-only unless you restrict Pi's tools. See the privacy and setup warnings below.
- **Verification and docs.** Added pure policy/state, mocked orchestration, and real Pi TUI adapter tests (plus `npm run typecheck`), corrected GitHub/local install and trust guidance, documented the review-cap and scope limitations, and added credits/license notices and manual verification steps.

## Install

Install from GitHub into Pi's personal package settings:

```sh
pi install git:github.com/dlusson/trio-pi
```

Launch Pi in the repository you intend to work on. `/trio setup` replaces any existing global `~/.pi/agent/trio.json`, so back that file up first if you have custom settings. Run `/trio setup` to choose planner, executor, and reviewer models, then `/trio config` to confirm the effective configuration. Start a workflow with `/trio <task>`.

Inspect, update, or remove the Git package with:

```sh
pi list
pi update git:github.com/dlusson/trio-pi
pi remove git:github.com/dlusson/trio-pi
```

Installation and removal use Pi's personal settings by default. Pass `--local` (or `-l`) to `pi install` or `pi remove` to use a project-local package declaration, which Pi loads only after project trust is granted.

## What `/trio <task>` does

1. **Planning / interview.** The planner inherits your active Pi tools, including Bash, file-tool wrappers and search extensions. It is instructed to investigate the repository (including Git status and diffs when relevant) before asking for decisions and to leave changes for execution.
2. **Sensible rounds.** The planner asks every currently independent, material question in one numbered round, with a short title and a recommendation on a separate line. Questions that depend on an unanswered question wait for a later round. In the TUI, Trio opens the active `ask_user` wizard for the round. Without it, Trio pauses for a numbered chat reply.
3. **Replies reshape the plan.** After each reply, answered decisions are preserved, unanswered questions are carried forward, and questions made irrelevant by a changed answer are dropped. Silence, “I don’t know,” and model recommendations are not consent. A precise task skips unnecessary rounds.
4. **Explicit plan approval.** Once no material decisions remain, the planner proposes the complete handoff. Trio freezes a snapshot of the plan and shows the complete human-readable snapshot, including the actual executor provider/model, in Pi’s UI. The snapshot includes the task, scope, exclusions, agreed decisions, constraints, ordered steps, relevant files, observable acceptance criteria, and confirmation that no unresolved questions remain.
5. **Approve, revise, or cancel.** The approval dialog offers **Approve and execute**, **Revise**, and **Cancel**, with cancellation as the safe default. Long plans are scrollable in the TUI; RPC receives the complete text. The executor handoff waits for confirmation. Pi tools are already available during planning.
6. **Execution and review.** Only an explicit approval of that exact snapshot can switch to the executor. The executor receives the exact confirmed handoff once and keeps Trio’s existing reviewer workflow; routine reviewer corrections stay under the approved scope, while new scope returns to planning for fresh approval.

### Interview UI

With `pi-ask-herdr` active, `trio_plan_round` calls `ask_user` through Pi once per round. Answer each question with **Yes**, **No** or **Other (custom)**. The planner receives the batch and continues automatically; you don't need to repeat your answers in chat. Answering questions never approves the plan. The full plan still uses Trio’s separate **Approve and execute / Revise / Cancel** screen.

If the wizard is cancelled, unavailable, disabled, or returns incomplete answers, the round pauses for a chat reply instead of guessing. RPC and non-TUI sessions also use the chat fallback. Use `/trio stop` to abandon the workflow. Launch Pi in the repository you intend to work on. Do not use `-ne` if you want your installed extensions to load.

Example round and chat reply:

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
/trio config          Show the effective layered configuration and source paths
/trio setup           Choose global planner, executor, and reviewer models and thinking levels
/trio session         Override settings for this Pi session only (interactive menu)
/trio session clear   Clear all session-only overrides
/trio stop            Abort and restore previous model, thinking level, tools, and status
```

`/trio setup` selects the three role models and asks for an optional thinking level for each role. It offers only the levels Pi reports as supported for the selected model, plus **No override**, which omits `thinkingLevel` and leaves Pi's behavior unchanged. The reviewer's level is chosen independently even when the reviewer reuses the planner's model, and non-reasoning models skip the thinking-level prompt. Setup saves the resulting configuration to `~/.pi/agent/trio.json` and **replaces** any existing global `trio.json`; back that file up first if you have custom settings.

Configuration files also accept optional per-role `thinkingLevel` (Pi 1.10 includes `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`) and `systemPrompt` fields. The optional top-level `maxReviewRounds` field must be an integer between `0` and `20`. For example, to use `medium` thinking for planning and `max` for execution while leaving the reviewer on Pi's default:

```json
{
  "planner": { "provider": "openai-codex", "model": "gpt-6.3-astra", "thinkingLevel": "medium" },
  "executor": { "provider": "opencode-go", "model": "deepseek-v4.1-flash", "thinkingLevel": "max" },
  "reviewer": { "provider": "openai-codex", "model": "gpt-6.3-astra" }
}
```

A complete global configuration provides a provider and model for all three roles. Trio resolves configuration in layers: global `~/.pi/agent/trio.json` defaults, optional trusted project `.pi/trio.json` overrides, then session-only overrides stored in the current Pi session history. Each override layer only needs to specify the fields it changes; omitted fields inherit the layer below. `/trio config` prints the effective configuration, source paths, and any session overrides.

A project-local `.pi/trio.json` can override models, thinking levels, role prompts, or the review cap, but **only when the project is trusted** (`ctx.isProjectTrusted()`); untrusted project configuration is ignored. Preserve and review project trust decisions before starting a workflow in an untrusted checkout.

Run `/trio session` to fine-tune only the current Pi session without editing files or affecting other sessions. The interactive menu can override the planner, executor, or reviewer model, its thinking level, and the max review rounds. Choose **Inherit base** to remove an override, **No thinking level (Pi default)** to clear an inherited thinking level for this session, or **Uncapped (no cap)** to clear an inherited review-round cap. Session overrides are stored as branch-local `trio-session-config` entries in that session's history, survive resume/fork, and follow branch navigation; new sessions inherit the global/project defaults. `/trio session clear` removes all overrides for the current branch. Session configuration changes are refused while a Trio workflow is active; stop it first. Running `/trio setup` updates global defaults while existing session overrides remain layered on top until cleared.

The same conversation — including code, tool results, plans, and review findings — can be sent to every configured role provider, including providers chosen by a trusted project or session override. Inspect `/trio config` before use, check the reported config paths and overrides, and only use providers/credentials approved for that repository.

## Tool permissions and their limits

**Full Pi access in every phase.** Each role inherits the ordinary tools active when `/trio` starts, including `bash`, `edit`, `write`, `pi-tidy-tools` overrides, `ffgrep`, `fffind`, and `ask_user` when enabled. Trio does not automatically enable disabled tools. Pi’s normal nested dispatch to deferred and codemode tools remains available. Only Trio’s own controls change:

| Phase | Trio controls |
| --- | --- |
| Planning | `trio_plan_round`, `trio_plan_resolve`, `trio_delegate_to_executor` |
| Executing | `trio_submit_for_review` |
| Reviewing | `trio_request_changes`, `trio_approve` |
| Finalizing / idle | None |

**The approval gate controls the executor transition, not individual commands.** Planning and review are instructed not to edit, but they are not technically read-only. With Bash or other write-capable tools enabled, a model can change files, run Git commands or contact external services before approval. Cancel does not undo side effects. Use a disposable checkout or restrict Pi’s tools if that is not acceptable. When specifying Pi tools on the command line, prefer additive flags such as `--tools +grep,+find,+ls`; a fixed allowlist must also include `trio_*` and any extensions you want.

### Interview state, compaction, and resume

Planning uses a small substate (`investigating`, `awaiting_answers`, `ready_for_confirmation`) while keeping the top-level phases `idle → planning → executing → reviewing → finalizing`. Trio stores branch-local state entries (`customType: "trio-workflow"`) in Pi's session history containing the workflow identity, round, stable question IDs, open questions, settled decisions, plan revision, revision feedback, and the approved handoff snapshot when one is in force. These entries include the task text and related interview content. Trio creates no separate project-side interview files and does not automatically redact secrets from this state. Task text, questions, decisions, revision feedback, and approved handoffs may contain sensitive content, so do not enter secrets and review Pi's persisted session storage before sharing or backing it up.

- A planning-only state reminder is injected into each subsequent planning model request so open questions, settled decisions, the revision feedback, and the approval rule survive despite the one-time phase introduction. After compaction and session resume, both the short phase introduction and the reminder are restored. Reviewing and finalization never restart the interview.
- Saved state is validated on load. Legacy planning entries migrate as **unapproved** planning. Legacy non-planning phases, malformed state, missing/malformed approvals, and old executing/reviewing/finalizing sessions are never resumed as execution: Trio pauses them back into unapproved planning and requires fresh confirmation. If state cannot be safely reconstructed, Trio stays idle/fails safe and notices the problem.
- Resuming never uses an old saved tool list to broaden current permissions: the saved original tool list is narrowed to tools that are still available **and currently active** at resume. If resuming an older restricted session, stop Trio and start a new workflow in a fresh Pi session to inherit your usual tools.
- Pending UI callbacks are invalidated on stop, model change, branch/session change, reload, and revision. Revisions invalidate the previous snapshot by advancing the plan revision.
- **Without UI** (`-p`, JSON mode, or any context where `hasUI` is false): `/trio` can plan only until approval is needed; the approval dialog cannot be shown, so Trio stops the workflow with a clear reason and restores the previous state. `/trio setup` also requires an interactive UI.

## Optional local trial and development

The GitHub installation above is the normal way to use Trio. To try a local checkout for one session without changing your installed packages, use a disposable project fixture and isolated Pi agent and session directories:

```sh
TMP="$(mktemp -d)"
mkdir -p "$TMP/project" "$TMP/home" "$TMP/agent" "$TMP/sessions"
cd "$TMP/project"
# create a disposable project fixture here
HOME="$TMP/home" PI_CODING_AGENT_DIR="$TMP/agent" PI_CODING_AGENT_SESSION_DIR="$TMP/sessions" \
  pi -e /absolute/path/to/trio-pi
```

`-e` loads executable extension code from that checkout, exactly like a normal extension load; it is **not** a sandbox. Use a disposable fixture, isolated agent and session directories, and approved test credentials/models only. Run `/trio setup` inside that isolated session if needed (it writes only to the isolated agent directory).

To install a local checkout for ongoing development instead of the Git package:

```sh
pi install /absolute/path/to/trio-pi
```

Pi loads local packages in place, so later edits to the checkout affect subsequent loads. Review local code before loading it, keep the approved revision under version control, and re-review changes before reloading.

## Manual live verification (NOT RUN here)

No authorized live model environment or credentials were available while preparing this branch, so the two model-quality walkthroughs were **not run**. Mocked automated tests are not live results. Exact manual steps for an isolated disposable fixture, including the ambiguous CSV example with a changed answer and a fully specified task, are in [docs/manual-verification.md](docs/manual-verification.md).

Automated verification uses Node `22.24.0` and Pi `1.10.0`; run `npm test` from the checkout. The suites use pure policy/state tests, mocked Pi orchestration tests (fake UI, fake session state, and call logs for model/tool changes, persistence, notifications, and delegation), and adapter-level approval tests that import the real extension registration, invoke handlers through Pi’s `wrapRegisteredTool`, and render/drive the actual TUI approval component with the installed real Pi TUI library. Adapter tests locate installed Pi host packages (or `PI_NODE_MODULES`); no live credentials are required.

A production type-check step is available as `npm run typecheck` (or directly: `tsc --noEmit --strict --skipLibCheck --allowImportingTsExtensions --module NodeNext --target es2022 --types node src/*.ts`) using TypeScript 5.6.3 with Pi host packages and Node types resolvable in the development environment.

## Credits and license

Trio is MIT-licensed; see [LICENSE](LICENSE). The planning interview behavior is original Trio-specific implementation inspired by the behavioral references [grill-me](https://github.com/mattpocock/skills/blob/61703f8f71d668e40369940cc95e0d758d02e67b/skills/productivity/grill-me/SKILL.md) and [grilling](https://github.com/mattpocock/skills/blob/61703f8f71d668e40369940cc95e0d758d02e67b/skills/productivity/grilling/SKILL.md) at commit `61703f8f71d668e40369940cc95e0d758d02e67b`. Those skills are not installed, fetched, or invoked at runtime. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for attribution and license notice.
