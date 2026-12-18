import assert from "node:assert/strict";
import test from "node:test";
import {
	PLANNING_TOOLS,
	TRIO_STATE_ENTRY,
	TRANSITION_TOOLS,
	applyQuestionResolve,
	applyQuestionRound,
	buildApprovedHandoffSnapshot,
	createPlanningState,
	formatHandoffContent,
	formatPlanApprovalText,
	formatPlanningStateReminder,
	getPhaseInstructions,
	markUserReplyReceived,
	mergeTrioConfig,
	parsePersistedWorkflowState,
	prepareRestoredWorkflowState,
	readLatestWorkflowState,
	validateApprovedHandoff,
	type PlanningState,
	type TrioWorkflowState,
} from "../src/core.ts";

const CONFIG = mergeTrioConfig(
	undefined,
	{
		planner: { provider: "prov", model: "planner" },
		executor: { provider: "prov", model: "executor", thinkingLevel: "high" },
		reviewer: { provider: "prov", model: "reviewer" },
	},
	"test config",
);

function planningState(state?: Partial<PlanningState>): PlanningState {
	return { ...createPlanningState(), ...state };
}

function workflow(overrides: Partial<TrioWorkflowState> = {}): TrioWorkflowState {
	return {
		version: 2,
		active: true,
		phase: "planning",
		task: "Add CSV export to the orders table.",
		reviewRound: 0,
		original: {
			model: { provider: "prov", model: "original" },
			thinkingLevel: "medium",
			tools: ["read", "bash", "edit", "write"],
		},
		workflowId: "wf-1",
		planning: createPlanningState(),
		...overrides,
	};
}

function handoffParams(overrides: Record<string, unknown> = {}) {
	return {
		task: "Add CSV export to the orders table.",
		scope: "Add a CSV export action to the orders table using the current filters.",
		exclusions: ["No scheduled exports"],
		decisions: [],
		constraints: ["Use existing permission checks"],
		plan: ["Add export button", "Generate CSV from current filtered rows", "Add tests"],
		acceptanceCriteria: ["CSV download matches filtered rows"],
		relevantFiles: ["src/orders.ts"],
		...overrides,
	};
}

test("T2: independent questions are grouped in one round and wait for the user", () => {
	const first = applyQuestionRound(planningState(), [
		{
			id: "Q1",
			title: "Rows",
			question: "Should the export include every row matching the current filters?",
			recommendation: "Yes — this matches the filtered results, not just the visible page.",
		},
		{
			id: "Q2",
			title: "Headers",
			question: "Should the first row contain column names?",
			recommendation: "Yes — this makes the file easier to use in a spreadsheet.",
		},
	]);
	assert.equal(first.round, 1);
	assert.equal(first.substate, "awaiting_answers");
	assert.equal(first.pendingReply, true);
	assert.equal(first.replyReceived, false);
	assert.deepEqual(first.openQuestions.map((question) => question.id), ["Q1", "Q2"]);

	// A question depending on a question in the same round must wait for a later round.
	assert.throws(
		() =>
			applyQuestionRound(planningState(), [
				{
					id: "Q1",
					title: "Rows",
					question: "All filtered rows?",
					recommendation: "Yes",
				},
				{
					id: "Q3",
					title: "Large exports",
					question: "Should large exports stream?",
					recommendation: "Yes",
					dependsOn: ["Q1"],
				},
			]),
		/same round/,
	);

	// The model cannot answer its own questions before a genuine user turn.
	assert.throws(
		() => applyQuestionResolve(first, [{ questionId: "Q1", status: "answered", decision: "Current filters" }]),
		/No new user reply/,
	);
});

test("T2: partial replies retain settled choices and carry unanswered questions forward", () => {
	const asked = applyQuestionRound(planningState(), [
		{ id: "Q1", title: "Rows", question: "All filtered rows?", recommendation: "Yes" },
		{ id: "Q2", title: "Headers", question: "Include headers?", recommendation: "Yes" },
	]);
	const received = markUserReplyReceived(asked);
	const resolved = applyQuestionResolve(received, [
		{ questionId: "Q1", status: "answered", decision: "All rows matching current filters" },
		{ questionId: "Q2", status: "unanswered" },
	]);
	assert.equal(resolved.substate, "investigating");
	assert.equal(resolved.pendingReply, false);
	assert.equal(resolved.replyReceived, false);
	assert.deepEqual(resolved.decisions.map((decision) => [decision.id, decision.decision]), [
		["Q1", "All rows matching current filters"],
	]);
	assert.deepEqual(resolved.openQuestions.map((question) => question.id), ["Q2"]);

	// Dropping an unanswered question is rejected.
	assert.throws(
		() =>
			applyQuestionRound(resolved, [
				{ id: "Q3", title: "Large exports", question: "Should large exports stream?", recommendation: "Yes", dependsOn: ["Q1"] },
			]),
		/must be carried forward/,
	);
	// A new question cannot depend on an unanswered question.
	assert.throws(
		() =>
			applyQuestionRound(resolved, [
				{ id: "Q2", title: "Headers", question: "Include headers?", recommendation: "Yes" },
				{ id: "Q4", title: "Header order", question: "Which order?", recommendation: "Default", dependsOn: ["Q2"] },
			]),
		/depends on unanswered/,
	);

	const next = applyQuestionRound(resolved, [
		{ id: "Q2", title: "Headers", question: "Include headers?", recommendation: "Yes" },
		{ id: "Q3", title: "Large exports", question: "Should large exports stream?", recommendation: "Yes", dependsOn: ["Q1"] },
	]);
	assert.equal(next.round, 2);
	assert.deepEqual(next.openQuestions.map((question) => question.id), ["Q2", "Q3"]);
	assert.deepEqual(next.decisions.map((decision) => decision.id), ["Q1"]);
});

test("T2: changed answers update settled decisions and obsolete branches are dropped", () => {
	let planning = applyQuestionRound(planningState(), [
		{ id: "Q1", title: "Rows", question: "All filtered rows?", recommendation: "Yes" },
		{ id: "Q2", title: "Headers", question: "Include headers?", recommendation: "Yes" },
	]);
	planning = applyQuestionResolve(markUserReplyReceived(planning), [
		{ questionId: "Q1", status: "answered", decision: "All filtered rows" },
		{ questionId: "Q2", status: "answered", decision: "No headers" },
	]);
	planning = applyQuestionRound(planning, [
		{ id: "Q3", title: "Large exports", question: "Should large exports stream?", recommendation: "Yes", dependsOn: ["Q1"] },
	]);
	// The user changes Q1 to current page only, making the large-export question irrelevant.
	planning = applyQuestionResolve(markUserReplyReceived(planning), [
		{ questionId: "Q1", status: "answered", decision: "Current page only" },
		{ questionId: "Q3", status: "obsolete" },
	]);
	assert.deepEqual(planning.decisions.map((decision) => [decision.id, decision.decision]), [
		["Q1", "Current page only"],
		["Q2", "No headers"],
	]);
	assert.deepEqual(planning.openQuestions, []);
	assert.equal(planning.pendingReply, false);
});

test("T2: obsolete/reopened branches and unknown or duplicate updates are rejected safely", () => {
	const asked = applyQuestionRound(planningState(), [
		{ id: "Q1", title: "Rows", question: "All filtered rows?", recommendation: "Yes" },
	]);
	const received = markUserReplyReceived(asked);
	assert.throws(
		() => applyQuestionResolve(received, [{ questionId: "Q9", status: "answered", decision: "x" }]),
		/Unknown question/,
	);
	assert.throws(
		() =>
			applyQuestionResolve(received, [
				{ questionId: "Q1", status: "answered", decision: "x" },
				{ questionId: "Q1", status: "obsolete" },
			]),
		/Duplicate update/,
	);
	const leftOpen = applyQuestionResolve(received, [{ questionId: "Q1", status: "unanswered" }]);
	assert.deepEqual(leftOpen.openQuestions.map((question) => question.id), ["Q1"]);
	const resolved = applyQuestionResolve(received, [{ questionId: "Q1", status: "answered", decision: "All rows" }]);
	// Settled decisions cannot be marked unanswered as if open.
	assert.throws(
		() => applyQuestionResolve(markUserReplyReceived({ ...resolved, substate: "awaiting_answers", pendingReply: true }), [{ questionId: "Q1", status: "unanswered" }]),
		/Only an outstanding/,
	);
});

test("T3: precise requests skip filler interviews but still require explicit approval", () => {
	const state = workflow();
	const instructions = getPhaseInstructions(state, CONFIG) ?? "";
	assert.match(instructions, /Investigate first/);
	assert.match(instructions, /Skip unnecessary rounds/);
	assert.match(instructions, new RegExp(PLANNING_TOOLS.round));
	assert.match(instructions, new RegExp(PLANNING_TOOLS.resolve));
	assert.match(instructions, new RegExp(TRANSITION_TOOLS.delegate));
	assert.match(instructions, /Never treat a reply to an interview question as permission to execute/);
	assert.match(instructions, /Only an explicit Approve and execute choice/);
	assert.doesNotMatch(instructions, /When the plan is ready, call trio_delegate_to_executor with the task, ordered plan/);

	// No questions asked: delegate proposal validates immediately, but is not approved by calling the tool.
	const snapshot = buildApprovedHandoffSnapshot(state, handoffParams({ approved: true }), CONFIG, "snap-1", 123);
	assert.equal(snapshot.destination.provider, "prov");
	assert.equal(snapshot.destination.model, "executor");
	assert.equal(snapshot.destination.thinkingLevel, "high");
	assert.equal(snapshot.approvedAt, 123);
	assert.equal(state.approvedHandoff, undefined);
	assert.equal(validateApprovedHandoff(state, CONFIG).ok, false);
	assert.match(validateApprovedHandoff(state, CONFIG).reason ?? "", /No approved plan snapshot/);

	// The validated proposal itself is not persisted as approval, even with a forged approved field.
	assert.equal(snapshot.decisions.length, 0);
	assert.equal(Object.isFrozen(snapshot), true);
	assert.equal(Object.isFrozen(snapshot.steps), true);
});

test("T4/T3: handoff validation rejects blank, open, conflicting, or incomplete proposals", () => {
	const snapshot = buildApprovedHandoffSnapshot(workflow(), handoffParams(), CONFIG, "snap-1");
	assert.match(formatPlanApprovalText(snapshot), /Destination: prov\/executor \(thinking: high\)/);

	assert.throws(() => buildApprovedHandoffSnapshot(workflow(), handoffParams({ scope: "   " }), CONFIG, "s"), /scope/);
	assert.throws(() => buildApprovedHandoffSnapshot(workflow(), handoffParams({ plan: [] }), CONFIG, "s"), /plan/);
	assert.throws(
		() => buildApprovedHandoffSnapshot(workflow(), handoffParams({ acceptanceCriteria: [] }), CONFIG, "s"),
		/acceptanceCriteria/,
	);
	assert.throws(
		() => buildApprovedHandoffSnapshot(workflow(), handoffParams({ openQuestions: ["Which columns?"] }), CONFIG, "s"),
		/Unresolved questions/,
	);
	assert.throws(
		() => buildApprovedHandoffSnapshot(workflow(), handoffParams({ workflowId: "other" }), CONFIG, "s"),
		/conflicts/,
	);

	let state = workflow();
	state = { ...state, planning: applyQuestionRound(state.planning!, [{ id: "Q1", title: "Rows", question: "All rows?", recommendation: "Yes" }]) };
	assert.throws(() => buildApprovedHandoffSnapshot(state, handoffParams(), CONFIG, "s"), /Open planning questions/);

	state = {
		...workflow(),
		planning: planningState({
			decisions: [{ id: "Q1", title: "Rows", decision: "Filtered rows", round: 1 }],
		}),
	};
	assert.throws(
		() => buildApprovedHandoffSnapshot(state, handoffParams({ decisions: [] }), CONFIG, "s"),
		/missing from the handoff/,
	);
	assert.throws(
		() =>
			buildApprovedHandoffSnapshot(
				state,
				handoffParams({ decisions: [{ questionId: "Q1", decision: "Everything ever" }] }),
				CONFIG,
				"s",
			),
		/conflicts with the recorded user decision/,
	);
	assert.throws(
		() =>
			buildApprovedHandoffSnapshot(
				state,
				handoffParams({
					decisions: [
						{ questionId: "Q1", decision: "Filtered rows" },
						{ questionId: "Q9", decision: "Invented" },
					],
				}),
				CONFIG,
				"s",
			),
		/unrecorded question/,
	);
	const valid = buildApprovedHandoffSnapshot(
		state,
		handoffParams({ decisions: [{ questionId: "Q1", decision: "Filtered rows" }] }),
		CONFIG,
		"s",
	);
	assert.deepEqual(valid.decisions, [{ questionId: "Q1", title: "Rows", decision: "Filtered rows" }]);
});

test("T3/T8: restored planning keeps decisions, pauses execution, and never widens tools", () => {
	const asked = applyQuestionRound(planningState(), [
		{ id: "Q1", title: "Rows", question: "All rows?", recommendation: "Yes" },
	]);
	const resolved = applyQuestionResolve(markUserReplyReceived(asked), [
		{ questionId: "Q1", status: "answered", decision: "Filtered rows" },
	]);
	const validPlanning = workflow({ planning: resolved });
	const prepared = prepareRestoredWorkflowState(validPlanning, {
		currentActiveTools: ["read", "grep", "bash"],
		availableTools: [
			{ name: "read", sourceInfo: { source: "builtin", path: "builtin:read" }, exposure: "direct" },
			{ name: "grep", sourceInfo: { source: "builtin", path: "builtin:grep" }, exposure: "direct" },
			{ name: "bash", sourceInfo: { source: "builtin", path: "builtin:bash" }, exposure: "direct" },
			{ name: "edit", sourceInfo: { source: "builtin", path: "builtin:edit" }, exposure: "direct" },
		],
		newWorkflowId: "new",
	});
	assert.equal(prepared.state?.phase, "planning");
	assert.deepEqual(prepared.state?.planning?.decisions, resolved.decisions);
	assert.deepEqual(prepared.state?.original.tools, ["read", "bash"]);

	// A stricter current tool set narrows the saved original list.
	const stricter = prepareRestoredWorkflowState(validPlanning, {
		currentActiveTools: ["read"],
		availableTools: [
			{ name: "read", sourceInfo: { source: "builtin", path: "builtin:read" }, exposure: "direct" },
			{ name: "bash", sourceInfo: { source: "builtin", path: "builtin:bash" }, exposure: "direct" },
		],
		newWorkflowId: "new",
	});
	assert.deepEqual(stricter.state?.original.tools, ["read"]);
	assert.deepEqual(stricter.state?.planning?.decisions, resolved.decisions);

	// An old executing/reviewing state cannot resume execution or carry an old approval.
	const approvedState = workflow({
		phase: "executing",
		planning: { ...resolved, planRevision: 1 },
		approvedHandoff: buildApprovedHandoffSnapshot(
			workflow({ planning: { ...resolved, planRevision: 1 } }),
			handoffParams({ decisions: [{ questionId: "Q1", decision: "Filtered rows" }] }),
			CONFIG,
			"snap-old",
		),
	});
	const paused = prepareRestoredWorkflowState(approvedState, {
		currentActiveTools: ["read", "bash", "edit"],
		availableTools: [
			{ name: "read", sourceInfo: { source: "builtin", path: "builtin:read" }, exposure: "direct" },
			{ name: "bash", sourceInfo: { source: "builtin", path: "builtin:bash" }, exposure: "direct" },
			{ name: "edit", sourceInfo: { source: "builtin", path: "builtin:edit" }, exposure: "direct" },
		],
		newWorkflowId: "new",
	});
	assert.equal(paused.state?.phase, "planning");
	assert.equal(paused.state?.approvedHandoff, undefined);
	assert.equal(paused.state?.planning?.planRevision, 2);
	assert.match(paused.notice ?? "", /fresh plan approval/);
	assert.equal(validateApprovedHandoff(paused.state!, CONFIG).ok, false);

	// Legacy planning entries migrate as unapproved planning.
	const legacy: TrioWorkflowState = {
		version: 1,
		active: true,
		phase: "planning",
		task: "Old task",
		reviewRound: 0,
		original: { thinkingLevel: "medium", tools: ["read"] },
	};
	const migrated = prepareRestoredWorkflowState(legacy, {
		currentActiveTools: ["read"],
		availableTools: [{ name: "read", sourceInfo: { source: "builtin", path: "builtin:read" }, exposure: "direct" }],
		newWorkflowId: "legacy-new",
	});
	assert.equal(migrated.state?.phase, "planning");
	assert.equal(migrated.state?.version, 2);
	assert.equal(migrated.state?.approvedHandoff, undefined);
	assert.match(migrated.notice ?? "", /old Trio planning|unapproved/i);
});

test("T8: persisted v2 state survives valid restore and malformed entries are ignored", () => {
	const state = workflow({
		planning: planningState({
			round: 1,
			decisions: [{ id: "Q1", title: "Rows", decision: "Filtered rows", round: 1 }],
		}),
	});
	const restored = readLatestWorkflowState([
		{ type: "custom", customType: TRIO_STATE_ENTRY, data: state },
		{ type: "custom", customType: TRIO_STATE_ENTRY, data: { invalid: true } },
	]);
	assert.deepEqual(restored, state);
	assert.equal(parsePersistedWorkflowState({ ...state, planning: { invalid: true } }), undefined);
	// Malformed approval is dropped rather than trusted.
	assert.equal(parsePersistedWorkflowState({ ...state, approvedHandoff: { bogus: true } })?.approvedHandoff, undefined);
});

test("T8/T9: reminders carry open questions, decisions and the approval rule; review/finalizing never interview", () => {
	const planning = planningState({
		substate: "awaiting_answers",
		round: 1,
		pendingReply: true,
		openQuestions: [
			{ id: "Q1", title: "Rows", question: "All rows?", recommendation: "Yes", dependsOn: [] },
		],
		decisions: [{ id: "Q0", title: "Format", decision: "CSV", round: 1 }],
	});
	const state = workflow({ planning });
	const reminder = formatPlanningStateReminder(state);
	assert.match(reminder, /Q1 Rows: All rows\?/);
	assert.match(reminder, /Approval rule/);
	assert.match(reminder, /Only an explicit Approve and execute/);
	assert.match(reminder, /Waiting for the user's reply/);

	const reviewing = getPhaseInstructions({ ...state, phase: "reviewing" }, CONFIG) ?? "";
	assert.doesNotMatch(reviewing, /Investigate first/);
	assert.doesNotMatch(reviewing, new RegExp(PLANNING_TOOLS.round));
	assert.doesNotMatch(reviewing, new RegExp(PLANNING_TOOLS.resolve));
	assert.match(reviewing, /not-approved outcome/);
	assert.equal(formatPlanningStateReminder({ ...state, phase: "reviewing" }), "");

	const finalizing = getPhaseInstructions({ ...state, phase: "finalizing" }, CONFIG) ?? "";
	assert.doesNotMatch(finalizing, /Investigate first/);
	assert.doesNotMatch(finalizing, /Ask all currently independent|Skip unnecessary rounds/);
	assert.doesNotMatch(finalizing, new RegExp(PLANNING_TOOLS.round));
	assert.match(finalizing, /Do not restart the planning interview/);
	assert.equal(formatPlanningStateReminder({ ...state, phase: "finalizing" }), "");
});

test("T5: complete long approval snapshot is present without truncation", () => {
	const steps = Array.from({ length: 120 }, (_, index) => `Step ${index + 1}: implement part ${index + 1} with careful validation`);
	const snapshot = buildApprovedHandoffSnapshot(
		workflow(),
		handoffParams({ plan: steps, relevantFiles: ["src/a.ts", "test/a.test.ts"] }),
		CONFIG,
		"snap-long",
	);
	const text = formatPlanApprovalText(snapshot);
	const content = formatHandoffContent(snapshot);
	assert.match(text, /prov\/executor/);
	assert.match(text, /Task: Add CSV export/);
	assert.match(text, /Scope: Add a CSV export action/);
	assert.match(text, /Exclusions:/);
	assert.match(text, /No scheduled exports/);
	assert.match(text, /Constraints:/);
	assert.match(text, /Use existing permission checks/);
	assert.match(text, /Acceptance criteria:/);
	assert.match(text, /CSV download matches filtered rows/);
	assert.match(text, /Relevant files:/);
	assert.match(text, /src\/a\.ts/);
	assert.match(content, /step 1|Step 1/i);
	assert.match(content, /Step 120: implement part 120/);
	assert.equal(text.includes(content), true);
});

test("Re-review: canonical handoff sanitization preserves multiline text and rejects unsafe destinations", async () => {
	const { parsePersistedWorkflowState, sanitizeHandoffText, validateApprovedHandoff } = await import("../src/core.ts");
	const marker = "opaque-review-marker";
	const rawScope = `CSV \x1b[31mred\x1b[0m and \x1b]8;;https://example.invalid/${marker}\x07label\x1b]8;;\x07
  indented line
\tTabbed line`;
	const snapshot = buildApprovedHandoffSnapshot(
		workflow(),
		handoffParams({
			scope: rawScope,
			plan: ["First\x1b[32m step\x1b[0m", "Second\x1b]8;;https://example.invalid/${marker}\x07 step\x1b]8;;\x07"],
			acceptanceCriteria: ["Visible\x1b[31m result\x1b[0m"],
		}),
		CONFIG,
		"snap-safe",
	);
	const expectedScope = `CSV red and label
  indented line
    Tabbed line`;
	assert.equal(snapshot.scope, expectedScope);
	assert.equal(snapshot.scope, sanitizeHandoffText(snapshot.scope));
	assert.deepEqual(snapshot.steps, ["First step", "Second step"]);
	assert.deepEqual(snapshot.acceptanceCriteria, ["Visible result"]);
	const forbidden = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;
	assert.equal(forbidden.test(snapshot.scope), false);
	assert.equal(formatHandoffContent(snapshot).includes(marker), false);
	assert.equal(formatPlanApprovalText(snapshot).includes(marker), false);
	assert.equal(formatPlanApprovalText(snapshot).includes(expectedScope), true);
	const state = workflow({ phase: "executing", approvedHandoff: snapshot });
	assert.equal(validateApprovedHandoff(state, CONFIG).ok, true);
	const persisted = parsePersistedWorkflowState({
		...state,
		active: true,
		phase: "executing",
		planning: state.planning,
	});
	assert.deepEqual(persisted?.approvedHandoff, snapshot);

	// Unsafe destination identifiers are rejected rather than stripped/rewritten.
	assert.throws(
		() =>
			mergeTrioConfig(
				undefined,
				{
					planner: { provider: "prov\x1b[31m", model: "planner" },
					executor: { provider: "prov", model: "executor" },
					reviewer: { provider: "prov", model: "reviewer" },
				},
				"bad config",
			),
		/provider.*control|terminal escape/i,
	);
	assert.throws(
		() =>
			mergeTrioConfig(
				undefined,
				{
					planner: { provider: "prov", model: "planner" },
					executor: { provider: "prov", model: "executor\nline" },
					reviewer: { provider: "prov", model: "reviewer" },
				},
				"bad config",
			),
		/model.*control|terminal escape/i,
	);
	const mutatedConfig = {
		...CONFIG,
		executor: { ...CONFIG.executor, model: "executor\x1b[31m" },
	};
	assert.throws(
		() => buildApprovedHandoffSnapshot(workflow(), handoffParams(), mutatedConfig, "snap-bad-dest"),
		/destination model.*control|terminal escape/i,
	);
	// A persisted approval carrying control metadata is rejected as malformed.
	const tampered = { ...state, approvedHandoff: { ...snapshot, scope: `bad \x1b[31m${marker}` } };
	assert.equal(validateApprovedHandoff(tampered as TrioWorkflowState, CONFIG).ok, false);
});

test("Approval: multiline question titles survive handoff validation and persistence", () => {
	const round = applyQuestionRound(createPlanningState(), [
		{ id: "Q1", title: "Rows\r\nfor CSV", question: "Export all rows?", recommendation: "Yes" },
	]);
	const planning = applyQuestionResolve(markUserReplyReceived(round), [
		{ questionId: "Q1", status: "answered", decision: "All rows" },
	]);
	const snapshot = buildApprovedHandoffSnapshot(
		workflow({ planning }),
		handoffParams({ decisions: [{ questionId: "Q1", decision: "All rows" }] }),
		CONFIG,
		"multiline-title",
	);
	const executing = workflow({ planning, phase: "executing", approvedHandoff: snapshot });
	assert.equal(snapshot.decisions[0].title, "Rows\nfor CSV");
	assert.equal(validateApprovedHandoff(executing, CONFIG).ok, true);
	assert.deepEqual(parsePersistedWorkflowState(executing)?.approvedHandoff, snapshot);
	const unsafe = { ...snapshot, decisions: [{ ...snapshot.decisions[0], title: "Rows\x07" }] };
	assert.equal(validateApprovedHandoff({ ...executing, approvedHandoff: unsafe }, CONFIG).ok, false);
});
