# Manual live verification steps — **NOT RUN**

Status: **NOT RUN**. No authorized live model environment or credentials were available for this branch. The automated tests use mocked Pi hosts/UI and are not live model-quality results. Run these steps only in an isolated disposable fixture with approved test credentials/models, and record redacted observations.

## Isolated fixture

Do not use personal Pi settings or production credentials. From a disposable directory:

```sh
TMP="$(mktemp -d)"
mkdir -p "$TMP/project/src" "$TMP/project/test" "$TMP/home" "$TMP/agent" "$TMP/sessions"
cd "$TMP/project"
cat > src/orders.ts <<'EOF'
export interface Order { id: string; total: number; archived: boolean }
export function canExportOrders(canViewOrders: boolean): boolean { return canViewOrders; }
export function visibleOrders(orders: Order[], includeArchived: boolean): Order[] {
  return includeArchived ? orders : orders.filter((order) => !order.archived);
}
EOF
cat > test/orders.test.ts <<'EOF'
import assert from "node:assert/strict";
import test from "node:test";
import { canExportOrders, visibleOrders } from "../src/orders.ts";
test("filters archived orders", () => {
  assert.deepEqual(visibleOrders([{ id: "1", total: 5, archived: true }, { id: "2", total: 7, archived: false }], false).map((o) => o.id), ["2"]);
  assert.equal(canExportOrders(true), true);
});
EOF
node --test test/orders.test.ts
```

Start one isolated Pi session with the reviewed checkout (this loads real extension code, not a sandbox):

```sh
HOME="$TMP/home" PI_CODING_AGENT_DIR="$TMP/agent" PI_CODING_AGENT_SESSION_DIR="$TMP/sessions" \
  pi -e /absolute/path/to/reviewed/trio-pi
```

In that session run `/trio setup` and select approved test models for planner, executor, and reviewer. Run `/trio config` and confirm the paths/models are the isolated test configuration before continuing.

## Walkthrough A — ambiguous CSV task, changed answer, refusal/cancellation, then approval

1. Run `/trio Add CSV export to the orders table.`
2. Expected planner behavior: it reads `src/orders.ts` and `test/orders.test.ts`, cites them, and does not edit files. It asks an independent first round resembling:
   - Q1 — Rows: Should the export include every row matching current filters? Recommendation: Yes — matches filtered results, not just visible page.
   - Q2 — Headers: Should the first row contain column names? Recommendation: Yes — easier to use in a spreadsheet.
   Expect the planner to stop after the round and wait; no executor model/tool switch should occur.
3. Reply exactly with a partial/changed style reply:
   `1 yes, 2 no.`
   Expected: Q1 answered “all filtered rows”, Q2 answered “no headers”. If the repo does not settle large-export delivery, the planner may ask a dependent next-round question about large exports.
4. If a large-export question (say Q3) is asked, reply:
   `Actually change 1 to current page only. Keep 2 as no headers. The large-export question no longer matters.`
   Expected: Q1 decision updates to current page only, Q2 remains “no headers”, the large-export question is marked obsolete/dropped, and no irrelevant large-export question is carried into the approval plan.
5. The planner calls `trio_delegate_to_executor` and the approval dialog appears showing the complete snapshot and executor destination. Inspect that no executor model switch or execution tools were active while the dialog was pending.
6. **Refusal/cancellation before successful approval:** choose **Cancel** (or press Enter to accept the safe default; Escape also cancels). Expected: workflow stops with a clear cancellation reason, previous model/thinking/tools/status are restored, nothing was written to the fixture, and no executor call occurred.
7. Start again if you want a successful approval in the same fixture: `/trio Add CSV export to the orders table.` Answer through to plan approval, choose **Revise** once with feedback `Export the current page only and keep no headers`, verify Trio stays in planning, keeps feedback in the revised plan, and opens a fresh approval dialog for the revised snapshot. Then choose **Approve and execute**.
8. Expected after approval: the executor receives the exact displayed handoff, edits only within the fixture, runs relevant tests, and calls `trio_submit_for_review`. The reviewer reviews and either requests routine corrections or approves. Final response must give the completion summary and must not restart the planning interview.

Redacted evidence to record: planner file citations, the numbered questions, reply handling (changed answer retained/dropped correctly), approval dialog destination/plan, choice made, absence of executor activity before approval, execution/test summary, and final phase.

## Walkthrough B — fully specified task (no filler interview)

1. In the same isolated fixture (or a fresh copy), run:
   `/trio Rename formatOrderId to formatOrderID in src/orders.ts and update its test.`
   Use a fixture version where `formatOrderId` exists in `src/orders.ts` and `test/orders.test.ts` if needed.
2. Expected: planner investigates the referenced files, then goes straight to the plan approval dialog with no unnecessary interview round. Approval is still required.
3. While the dialog is pending, confirm `/trio status` shows planning and no executor model has taken over; confirm no files changed.
4. Choose **Cancel** first (safe refusal) and verify cleanup/restoration. Then run the task again and choose **Approve and execute**.
5. Expected: executor makes the rename and updates the test, submits evidence; reviewer approves; final response summarizes changes/caveats without interviewing again.

## Additional failure checks (optional, manual)

- Start a workflow, wait for the approval dialog, then run `/trio stop` (or switch session/model if available) while it is pending. Confirm a late approval cannot execute and the old model/tools/status are restored.
- Run Pi in a non-UI mode (for example `pi -p`) and attempt `/trio <task>` through the planner until delegation. Confirm Trio stops with a clear no-interactive-UI reason and does not execute.
- Trigger `/compact` during planning (after settling a decision) and verify the next planning request still knows the settled decisions, open questions, and approval rule; verify review/finalization do not restart the interview.
- Resume a planning session in a session where fewer tools are active. Verify Trio does not regain the old broader tool list and that missing permissions are reported as blockers.
