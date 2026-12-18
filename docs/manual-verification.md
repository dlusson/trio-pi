# Manual live verification steps — **NOT RUN**

Status: **NOT RUN**. No authorized live model environment or credentials were available for this branch. The automated tests use mocked Pi hosts/UI plus adapter tests of the real TUI component; they are not live model-quality results. Run these steps only in an isolated disposable fixture with approved test credentials/models, and record redacted observations.

Do not use personal Pi settings or production credentials. Use a separate disposable project fixture for each walkthrough. While a modal approval dialog has focus, do not assume the slash-command editor is accessible: choose **Cancel** (or **Revise**/Enter as applicable), wait for the dialog to close and state restoration to finish, and only then type `/trio` commands such as status or restart.

To test Herdr in the isolated environment, add a second `-e` pointing to the reviewed `pi-ask-herdr/index.ts` on your machine. The isolated agent directory does not auto-load your personal extensions. Test without it as well to verify the chat fallback. In a disposable Git checkout, check that the planner can run `git status --short --branch` using Bash before opening the wizard. The approval dialog gates the handoff, not individual shell commands.

## Walkthrough A fixture — CSV export

Create a disposable root and project A:

```sh
TMP="$(mktemp -d)"
mkdir -p "$TMP/project-a/src" "$TMP/project-a/test" "$TMP/home" "$TMP/agent-a" "$TMP/sessions-a"
cd "$TMP/project-a"
cat > src/orders.ts <<'FIXTURE_A_SRC'
export interface Order { id: string; total: number; archived: boolean }
export function canExportOrders(canViewOrders: boolean): boolean { return canViewOrders; }
export function visibleOrders(orders: Order[], includeArchived: boolean): Order[] {
  return includeArchived ? orders : orders.filter((order) => !order.archived);
}
FIXTURE_A_SRC
cat > test/orders.test.ts <<'FIXTURE_A_TEST'
import assert from "node:assert/strict";
import test from "node:test";
import { canExportOrders, visibleOrders } from "../src/orders.ts";
test("filters archived orders", () => {
  assert.deepEqual(visibleOrders([{ id: "1", total: 5, archived: true }, { id: "2", total: 7, archived: false }], false).map((o) => o.id), ["2"]);
  assert.equal(canExportOrders(true), true);
});
FIXTURE_A_TEST
node --test test/orders.test.ts
```

Start one isolated Pi session with the reviewed checkout (this loads real extension code, not a sandbox):

```sh
HOME="$TMP/home" PI_CODING_AGENT_DIR="$TMP/agent-a" PI_CODING_AGENT_SESSION_DIR="$TMP/sessions-a" \
  pi -e /absolute/path/to/reviewed/trio-pi
```

In that session run `/trio setup` and select approved test models for planner, executor, and reviewer. Run `/trio config` and confirm the paths/models are the isolated test configuration before continuing.

## Walkthrough A — ambiguous CSV task, changed answer, refusal/cancellation, then approval

1. Run `/trio Add CSV export to the orders table.`
2. Expected planner behavior: it reads `src/orders.ts` and `test/orders.test.ts`, cites them, and does not edit files. It asks an independent first round resembling:
   - Q1 — Rows: Should the export include every row matching current filters? Recommendation: Yes — matches filtered results, not just visible page.
   - Q2 — Headers: Should the first row contain column names? Recommendation: Yes — easier to use in a spreadsheet.
   With `pi-ask-herdr` active in the TUI, expect one `ask_user` wizard with one step per question. Otherwise expect a pause for a chat reply. No executor model switch should occur.
3. Choose Yes, then No in the wizard (no extra chat message needed), or reply in chat:
   `1 yes, 2 no.`
   Expected: Q1 answered “all filtered rows”, Q2 answered “no headers”. If the repo does not settle large-export delivery, the planner may ask a dependent next-round question about large exports.
4. If a large-export question (say Q3) is asked, use Other (custom) or reply in chat:
   `Actually change 1 to current page only. Keep 2 as no headers. The large-export question no longer matters.`
   Expected: Q1 decision updates to current page only, Q2 remains “no headers”, the large-export question is marked obsolete/dropped, and no irrelevant large-export question is carried into the approval plan.
5. The planner calls `trio_delegate_to_executor` and the approval dialog appears showing the complete snapshot and executor destination. Scroll if needed to verify all sections. Confirm no executor switch or implementation edits occurred while the dialog was pending. Bash and write tools are available throughout.
6. **Refusal/cancellation before successful approval:** choose **Cancel** (press Enter immediately to accept the safe default, or Escape). Expected: workflow stops with a clear cancellation reason, previous model/thinking/tools/status are restored, nothing was written to the fixture, and no executor call occurred. Do not try to type `/trio` while the dialog is open; wait until it closes.
7. After cancellation returns to idle, start a fresh attempt in the fixture: `/trio Add CSV export to the orders table.` Answer through to plan approval, choose **Revise** once with feedback `Export the current page only and keep no headers`, wait for the feedback editor/dialog to close, verify Trio stays in planning and keeps feedback in the revised plan, then choose **Approve and execute** in the fresh approval dialog for the revised snapshot.
8. Expected after approval: the executor receives the exact displayed handoff, edits only within the fixture, runs relevant tests, and calls `trio_submit_for_review`. The reviewer reviews and either requests routine corrections or approves. Final response must give the completion summary and must not restart the planning interview.

Redacted evidence to record: planner file citations, the numbered questions, reply handling (changed answer retained/dropped correctly), approval dialog destination/plan, choice made, absence of executor activity before approval, execution/test summary, and final phase.

## Walkthrough B fixture — fully specified rename (separate disposable project)

Use a separate isolated project directory and agent/session directory (do not reuse project A):

```sh
mkdir -p "$TMP/project-b/src" "$TMP/project-b/test" "$TMP/agent-b" "$TMP/sessions-b"
cd "$TMP/project-b"
cat > src/orders.ts <<'FIXTURE_B_SRC'
export interface Order { id: string; total: number; archived: boolean }
export function formatOrderId(id: string): string { return `ORD-${id}`; }
export function canExportOrders(canViewOrders: boolean): boolean { return canViewOrders; }
FIXTURE_B_SRC
cat > test/orders.test.ts <<'FIXTURE_B_TEST'
import assert from "node:assert/strict";
import test from "node:test";
import { canExportOrders, formatOrderId } from "../src/orders.ts";
test("formats order identifiers", () => {
  assert.equal(formatOrderId("42"), "ORD-42");
  assert.equal(canExportOrders(true), true);
});
FIXTURE_B_TEST
node --test test/orders.test.ts
```

Start a fresh isolated Pi session for project B:

```sh
HOME="$TMP/home" PI_CODING_AGENT_DIR="$TMP/agent-b" PI_CODING_AGENT_SESSION_DIR="$TMP/sessions-b" \
  pi -e /absolute/path/to/reviewed/trio-pi
```

Run `/trio setup` and `/trio config` in that isolated session.

## Walkthrough B — fully specified task (no filler interview)

1. Run: `/trio Rename formatOrderId to formatOrderID in src/orders.ts and update its test.`
2. Expected: planner investigates the referenced files, then goes straight to the plan approval dialog with no unnecessary interview round. Approval is still required.
3. While the dialog is pending, verify the rendered plan and error-free UI (no crash on first render, scroll/resize if desired). Do not type slash commands while the modal dialog is open.
4. Choose **Cancel** first (safe refusal) and verify cleanup/restoration after the dialog closes. Then run the task again and choose **Approve and execute**.
5. Expected: executor makes the rename and updates the test, submits evidence; reviewer approves; final response summarizes changes/caveats without interviewing again.

## Additional failure checks (optional, manual)

- Start a workflow, wait for the approval dialog, then use the dialog's **Cancel** choice (or Escape). A late approval cannot execute and the old model/tools/status are restored.
- Change the active model externally (for example model cycling/selector if available) while executing. Confirm Trio stops before another request/tool call, invalidates approval, and restores original model/tools/status.
- Run Pi in a non-UI mode (for example `pi -p`) and attempt `/trio <task>` through the planner until delegation. Confirm Trio stops with a clear no-interactive-UI reason and does not execute.
- Trigger `/compact` during planning (after settling a decision) when no modal is open, and verify the next planning request still knows the settled decisions, open questions, and approval rule; verify review/finalization do not restart the interview.
- Resume a planning session in a session where fewer tools are active. Verify Trio does not regain the old broader tool list and that missing permissions are reported as blockers.
