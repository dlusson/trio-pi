import assert from "node:assert/strict";
import test from "node:test";
import {
	ALL_CONTROL_TOOL_NAMES,
	PLANNING_TOOLS,
	TRIO_STATE_ENTRY,
	TRANSITION_TOOLS,
	createPlanningState,
	formatHandoffContent,
	formatPlanApprovalText,
	getToolsForPhase,
	mergeTrioConfig,
	type ApprovedHandoff,
	type TrioConfig,
	type TrioWorkflowState,
} from "../src/core.ts";
import {
	createTrioController,
	type BranchMessageEntry,
	type PlanApprovalResponse,
	type SessionIdentity,
	type ToolResultContent,
	type TrioRuntimeHost,
} from "../src/workflow.ts";

const MODEL_KEYS = ["planner", "executor", "reviewer", "original", "other"];

function builtin(name: string) {
	return { name, sourceInfo: { source: "builtin", path: `builtin:${name}` }, exposure: "direct" };
}
function extensionTool(name: string, extra: Record<string, unknown> = {}) {
	return { name, sourceInfo: { source: "extension", path: `/tmp/${name}.ts` }, exposure: "direct", ...extra };
}
function allStandardTools() {
	return [
		builtin("read"),
		builtin("grep"),
		builtin("find"),
		builtin("ls"),
		builtin("bash"),
		builtin("edit"),
		builtin("write"),
		extensionTool("custom_tool"),
		extensionTool("codemode", { exposure: "codemode", reachesTools: () => "all" }),
		...ALL_CONTROL_TOOL_NAMES.map((name) => extensionTool(name)),
	];
}

function testConfig(overrides: Record<string, unknown> = {}): TrioConfig {
	return mergeTrioConfig(
		undefined,
		{
			planner: { provider: "prov", model: "planner" },
			executor: { provider: "prov", model: "executor", thinkingLevel: "high" },
			reviewer: { provider: "prov", model: "reviewer" },
			...overrides,
		},
		"test config",
	);
}

interface DeferredApproval {
	snapshot: ApprovedHandoff;
	displayText: string;
	signal: AbortSignal;
	resolve: (response: PlanApprovalResponse) => void;
	reject: (error: Error) => void;
	settled: boolean;
}

class FakeUI {
	hasUI = true;
	presentCalls: Array<{ snapshot: ApprovedHandoff; displayText: string; signal: AbortSignal }> = [];
	pending: DeferredApproval[] = [];
	responses: Array<PlanApprovalResponse | Error | "defer"> = [];
	feedback: Array<string | undefined | Error> = [];
	resolveOnAbort: "none" | "cancel" = "none";

	nextApproval(response: PlanApprovalResponse | Error | "defer"): void {
		this.responses.push(response);
	}

	nextFeedback(feedback: string | undefined | Error): void {
		this.feedback.push(feedback);
	}

	async present(snapshot: ApprovedHandoff, displayText: string, signal: AbortSignal): Promise<PlanApprovalResponse> {
		this.presentCalls.push({ snapshot, displayText, signal });
		const queued = this.responses.shift();
		if (queued instanceof Error) throw queued;
		if (queued && queued !== "defer") return queued;
		return await new Promise<PlanApprovalResponse>((resolve, reject) => {
			const entry: DeferredApproval = {
				snapshot,
				displayText,
				signal,
				settled: false,
				resolve: (response) => {
					if (entry.settled) return;
					entry.settled = true;
					const at = this.pending.indexOf(entry);
					if (at >= 0) this.pending.splice(at, 1);
					resolve(response);
				},
				reject: (error) => {
					if (entry.settled) return;
					entry.settled = true;
					const at = this.pending.indexOf(entry);
					if (at >= 0) this.pending.splice(at, 1);
					reject(error);
				},
			};
			this.pending.push(entry);
			signal.addEventListener(
				"abort",
				() => {
					if (this.resolveOnAbort === "cancel") entry.resolve({ kind: "cancel" });
				},
				{ once: true },
			);
		});
	}

	async collectFeedback(_signal: AbortSignal): Promise<string | undefined> {
		const next = this.feedback.shift();
		if (next instanceof Error) throw next;
		return next;
	}
}

class FakeHost implements TrioRuntimeHost<Record<string, never>> {
	config: TrioConfig | undefined;
	ui = new FakeUI();
	calls: Array<Record<string, unknown>> = [];
	activeTools: string[];
	allTools: ReturnType<typeof allStandardTools>;
	activeModel: { provider: string; model: string } | undefined;
	thinkingLevel: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" = "medium";
	models = new Map<string, { provider: string; model: string; contextWindow: number }>();
	failModelKeys = new Set<string>();
	entries: BranchMessageEntry[] = [];
	sessionIdentity: SessionIdentity = { sessionId: "session-1", branchLeafId: "leaf-1" };
	notifications: Array<{ message: string; type: string }> = [];
	statuses: Array<string | undefined> = [];
	startMessages: string[] = [];
	abortedCount = 0;
	toolsRegistered = false;
	contextUsage: { tokens: number | null; contextWindow: number } | undefined;
	appendFailure: Error | undefined;
	toolsFailure: Error | undefined;
	modelRestoreFailure: Error | undefined;
	thinkingFailure: Error | undefined;

	constructor(options: { config?: TrioConfig; originalTools?: string[]; entries?: BranchMessageEntry[]; activeTools?: string[] } = {}) {
		this.config = options.config ?? testConfig();
		this.allTools = allStandardTools();
		this.activeTools = [...(options.activeTools ?? options.originalTools ?? ["read", "bash", "edit", "write"])];
		this.activeModel = { provider: "prov", model: "original" };
		for (const name of MODEL_KEYS) {
			this.models.set(`prov/${name}`, { provider: "prov", model: name, contextWindow: 100_000 });
		}
		if (options.entries) this.entries = options.entries.map((entry) => structuredClone(entry));
	}

	record(type: string, data: Record<string, unknown> = {}): void {
		this.calls.push({ type, ...data });
	}

	getConfig(): TrioConfig | undefined {
		return this.config;
	}
	ensureToolsRegistered(): void {
		if (this.toolsRegistered) return;
		this.toolsRegistered = true;
		this.record("register_tools");
	}
	getAllTools() {
		return this.allTools;
	}
	getActiveTools(): string[] {
		return [...this.activeTools];
	}
	setActiveTools(names: string[]): void {
		if (this.toolsFailure) throw this.toolsFailure;
		this.activeTools = [...names];
		this.record("set_tools", { names: [...names] });
	}
	getActiveModel() {
		return this.activeModel ? { ...this.activeModel } : undefined;
	}
	findModel(_ctx: unknown, provider: string, model: string) {
		return this.models.get(`${provider}/${model}`);
	}
	async setModel(_ctx: unknown, ref: { provider: string; model: string }): Promise<boolean> {
		const key = `${ref.provider}/${ref.model}`;
		this.record("set_model", { key, previous: this.activeModel ? `${this.activeModel.provider}/${this.activeModel.model}` : undefined });
		if (this.modelRestoreFailure && key === "prov/original") throw this.modelRestoreFailure;
		if (this.failModelKeys.has(key)) return false;
		if (!this.models.has(key)) return false;
		this.activeModel = { provider: ref.provider, model: ref.model };
		return true;
	}
	getThinkingLevel() {
		return this.thinkingLevel;
	}
	setThinkingLevel(level: typeof this.thinkingLevel): void {
		if (this.thinkingFailure) throw this.thinkingFailure;
		this.thinkingLevel = level;
		this.record("set_thinking", { level });
	}
	getContextUsage() {
		return this.contextUsage;
	}
	appendEntry(customType: string, data: unknown): void {
		if (this.appendFailure) throw this.appendFailure;
		this.entries.push({ type: "custom", customType, data: structuredClone(data) });
		this.record("persist", { customType, data: structuredClone(data) });
	}
	readBranchEntries() {
		return this.entries;
	}
	getSessionIdentity(): SessionIdentity {
		return { ...this.sessionIdentity };
	}
	notify(_ctx: unknown, message: string, type: "info" | "warning" | "error" = "info"): void {
		this.notifications.push({ message, type });
		this.record("notify", { message, notifyType: type });
	}
	setStatus(_ctx: unknown, label: string | undefined): void {
		this.statuses.push(label);
		this.record("status", { label });
	}
	hasUI(): boolean {
		return this.ui.hasUI;
	}
	presentPlanApproval(_ctx: unknown, snapshot: ApprovedHandoff, displayText: string, signal: AbortSignal) {
		this.record("approval_ui", { snapshotId: snapshot.snapshotId, destination: snapshot.destination, displayText });
		return this.ui.present(snapshot, displayText, signal);
	}
	collectRevisionFeedback(_ctx: unknown, signal: AbortSignal) {
		this.record("revision_feedback");
		return this.ui.collectFeedback(signal);
	}
	abortRun(): void {
		this.abortedCount += 1;
		this.record("abort");
	}
	sendWorkflowStart(task: string): void {
		this.startMessages.push(task);
		this.record("start_workflow", { task });
	}

	modelChangesTo(key: string): number {
		return this.calls.filter((call) => call.type === "set_model" && call.key === key).length;
	}
	lastStatus(): string | undefined {
		return this.statuses.length ? this.statuses[this.statuses.length - 1] : undefined;
	}
	lastNotification(): { message: string; type: string } | undefined {
		return this.notifications[this.notifications.length - 1];
	}
	lastPersistedState(): TrioWorkflowState | undefined {
		for (let index = this.entries.length - 1; index >= 0; index--) {
			const entry = this.entries[index];
			if (entry.type === "custom" && entry.customType === TRIO_STATE_ENTRY) {
				return structuredClone(entry.data as TrioWorkflowState);
			}
		}
		return undefined;
	}
	addAssistantToolCalls(ids: string[]): void {
		this.entries.push({
			type: "message",
			message: { role: "assistant", content: ids.map((id) => ({ type: "toolCall", id })) },
		});
	}
}

function setup(options: { config?: TrioConfig; originalTools?: string[]; activeTools?: string[]; entries?: BranchMessageEntry[] } = {}) {
	const host = new FakeHost(options);
	let sequence = 0;
	const controller = createTrioController(host, {
		now: () => 1_700_000_000_000 + sequence,
		newId: (prefix) => `${prefix}-${++sequence}`,
	});
	const ctx = {};
	return { host, controller, ctx };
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

async function startWorkflow(host: FakeHost, controller: ReturnType<typeof setup>["controller"], ctx: Record<string, never>, task = "Add CSV export to the orders table.") {
	const started = await controller.startWorkflow(task, ctx);
	assert.equal(started, true);
	return controller.getState()!;
}

async function delegateAndApprove(host: FakeHost, controller: ReturnType<typeof setup>["controller"], ctx: Record<string, never>, params = handoffParams({ decisions: [] })) {
	const promise = controller.handleDelegateTool(params, ctx);
	assert.equal(host.ui.pending.length, 1);
	host.ui.pending[0].resolve({ kind: "approve" });
	return await promise;
}

test("T1: restricted tools expose exact sets, block direct prohibited calls, and restore original tools", async () => {
	const { host, controller, ctx } = setup({ originalTools: ["read"] });
	await startWorkflow(host, controller, ctx);
	assert.deepEqual(host.activeTools, [
		"read",
		PLANNING_TOOLS.round,
		PLANNING_TOOLS.resolve,
		TRANSITION_TOOLS.delegate,
	]);
	for (const toolName of ["bash", "edit", "write", "custom_tool", "codemode"]) {
		const blocked = controller.handleToolCall({ toolName, toolCallId: "c1" }, ctx);
		assert.equal(blocked?.block, true, `${toolName} must be blocked in planning`);
		assert.match(blocked?.reason ?? "", /not permitted/);
	}
	assert.equal(controller.handleToolCall({ toolName: "read", toolCallId: "c2" }, ctx), undefined);
	assert.equal(controller.handleToolCall({ toolName: PLANNING_TOOLS.round, toolCallId: "c3" }, ctx), undefined);
	// Wrong phase controls and indirect dispatch are blocked at call time.
	assert.equal(controller.handleToolCall({ toolName: TRANSITION_TOOLS.submit, toolCallId: "c4" }, ctx)?.block, true);
	assert.equal(controller.handleToolCall({ toolName: TRANSITION_TOOLS.delegate, toolCallId: "c5", parentToolCallId: "parent" }, ctx)?.block, true);
	// Transition controls cannot share a response with another tool call.
	host.addAssistantToolCalls(["multi-1", "multi-2"]);
	assert.equal(controller.handleToolCall({ toolName: TRANSITION_TOOLS.delegate, toolCallId: "multi-1" }, ctx)?.block, true);
	assert.equal(controller.handleToolCall({ toolName: "read", toolCallId: "multi-2" }, ctx), undefined);

	// Approve a precise plan; execution still cannot gain bash/edit/write.
	await delegateAndApprove(host, controller, ctx);
	assert.equal(controller.getState()?.phase, "executing");
	assert.deepEqual(host.activeTools, ["read", TRANSITION_TOOLS.submit]);
	for (const toolName of ["bash", "edit", "write", "custom_tool"]) {
		assert.equal(controller.handleToolCall({ toolName, toolCallId: `exec-${toolName}` }, ctx)?.block, true, `${toolName} must remain blocked in execution`);
	}

	await controller.stopWorkflow(ctx);
	assert.deepEqual(host.activeTools, ["read"]);
	assert.equal(controller.getState()?.active, false);
	// Idle Trio controls are blocked; ordinary user tools are not gatekept by Trio.
	assert.equal(controller.handleToolCall({ toolName: TRANSITION_TOOLS.delegate, toolCallId: "idle-1" }, ctx)?.block, true);
	assert.equal(controller.handleToolCall({ toolName: "bash", toolCallId: "idle-2" }, ctx), undefined);
});

test("T1: planning excludes an unverified read override and execution never auto-adds standard tools", async () => {
	const { host, controller, ctx } = setup({ originalTools: ["read"] });
	host.allTools = host.allTools.map((tool) =>
		tool.name === "read" ? { ...tool, sourceInfo: { source: "extension", path: "/tmp/override-read.ts" } } : tool,
	);
	await startWorkflow(host, controller, ctx);
	assert.deepEqual(host.activeTools, [
		PLANNING_TOOLS.round,
		PLANNING_TOOLS.resolve,
		TRANSITION_TOOLS.delegate,
	]);
	assert.equal(controller.handleToolCall({ toolName: "read", toolCallId: "r" }, ctx)?.block, true);
	// Execution keeps only the originally active read tool plus its control; never adds bash/edit/write.
	await delegateAndApprove(host, controller, ctx);
	assert.deepEqual(host.activeTools, ["read", TRANSITION_TOOLS.submit]);
});

test("T2: ambiguous task groups independent questions, preserves partial and changed answers", async () => {
	const { host, controller, ctx } = setup();
	await startWorkflow(host, controller, ctx);

	const round1 = await controller.handlePlanRoundTool(
		{
			questions: [
				{ id: "Q1", title: "Rows", question: "Should the export include every row matching the current filters?", recommendation: "Yes — this matches the filtered results, not just the visible page." },
				{ id: "Q2", title: "Headers", question: "Should the first row contain column names?", recommendation: "Yes — this makes the file easier to use in a spreadsheet." },
			],
		},
		ctx,
	);
	assert.equal(round1.terminate, true);
	assert.match(round1.content[0].text, /Q1 — Rows/);
	assert.match(round1.content[0].text, /Q2 — Headers/);
	let state = controller.getState()!;
	assert.equal(state.planning?.round, 1);
	assert.equal(state.planning?.pendingReply, true);
	assert.deepEqual(state.planning?.openQuestions.map((q) => q.id), ["Q1", "Q2"]);

	// No genuine user turn yet: resolving or asking another round is blocked.
	await assert.rejects(
		() => controller.handlePlanResolveTool({ updates: [{ questionId: "Q1", status: "answered", decision: "All rows" }] }, ctx),
		/No new user reply/,
	);
	await assert.rejects(
		() => controller.handlePlanRoundTool({ questions: [{ id: "Q9", title: "Extra", question: "Extra?", recommendation: "Yes" }] }, ctx),
		/awaiting the user's reply/,
	);
	// A synthetic custom workflow-start message would not count; the helper has no such method, only the user before_agent_start event counts.
	controller.handleBeforeAgentStart({ messageType: "custom" }, ctx);
	await assert.rejects(
		() => controller.handlePlanResolveTool({ updates: [{ questionId: "Q1", status: "answered", decision: "All rows" }] }, ctx),
		/No new user reply/,
	);

	// Genuine user reply with a partial answer.
	controller.handleBeforeAgentStart({ messageType: "user" }, ctx);
	const resolved1 = await controller.handlePlanResolveTool(
		{
			updates: [
				{ questionId: "Q1", status: "answered", decision: "All rows matching current filters" },
				{ questionId: "Q2", status: "unanswered" },
			],
		},
		ctx,
	);
	assert.match(resolved1.content[0].text, /Outstanding questions:\nQ2/);
	state = controller.getState()!;
	assert.deepEqual(state.planning?.decisions.map((d) => [d.id, d.decision]), [["Q1", "All rows matching current filters"]]);
	assert.deepEqual(state.planning?.openQuestions.map((q) => q.id), ["Q2"]);

	// Dependent question waits; unanswered Q2 must be carried forward.
	await assert.rejects(
		() =>
			controller.handlePlanRoundTool(
				{ questions: [{ id: "Q3", title: "Large exports", question: "Stream large exports?", recommendation: "Yes", dependsOn: ["Q1"] }] },
				ctx,
			),
		/carried forward/,
	);
	await assert.rejects(
		() =>
			controller.handlePlanRoundTool(
				{
					questions: [
						{ id: "Q2", title: "Headers", question: "Include headers?", recommendation: "Yes" },
						{ id: "Q4", title: "Header order", question: "Which order?", recommendation: "Default", dependsOn: ["Q2"] },
					],
				},
				ctx,
			),
		/depends on unanswered/,
	);

	// Next round carries Q2 and adds Q3, now independent because Q1 is settled.
	await controller.handlePlanRoundTool(
		{
			questions: [
				{ id: "Q2", title: "Headers", question: "Include headers?", recommendation: "Yes" },
				{ id: "Q3", title: "Large exports", question: "Stream large exports?", recommendation: "Yes", dependsOn: ["Q1"] },
			],
		},
		ctx,
	);
	// Early delegation while questions remain is rejected with no UI or execution.
	const beforeUiCalls = host.ui.presentCalls.length;
	await assert.rejects(
		() => controller.handleDelegateTool(handoffParams({ openQuestions: [], approved: true }), ctx),
		/Open planning questions/,
	);
	assert.equal(host.ui.presentCalls.length, beforeUiCalls);
	assert.equal(host.modelChangesTo("prov/executor"), 0);
	assert.equal(controller.getState()?.phase, "planning");

	// User changes Q1 and makes Q3 obsolete, retains no-headers decision.
	controller.handleBeforeAgentStart({ messageType: "user" }, ctx);
	await controller.handlePlanResolveTool(
		{
			updates: [
				{ questionId: "Q1", status: "answered", decision: "Current page only" },
				{ questionId: "Q2", status: "answered", decision: "No headers" },
				{ questionId: "Q3", status: "obsolete" },
			],
		},
		ctx,
	);
	state = controller.getState()!;
	assert.deepEqual(state.planning?.decisions.map((d) => [d.id, d.decision]), [
		["Q1", "Current page only"],
		["Q2", "No headers"],
	]);
	assert.deepEqual(state.planning?.openQuestions, []);

	// New handler delegates with exact recorded decisions, still requiring explicit approval.
	const delegatePromise = controller.handleDelegateTool(
		handoffParams({
			decisions: [
				{ questionId: "Q1", decision: "Current page only" },
				{ questionId: "Q2", decision: "No headers" },
			],
		}),
		ctx,
	);
	assert.equal(host.ui.pending.length, 1);
	assert.equal(controller.getState()?.phase, "planning");
	assert.equal(host.modelChangesTo("prov/executor"), 0);
	host.ui.pending[0].resolve({ kind: "approve" });
	const result = await delegatePromise;
	assert.equal(controller.getState()?.phase, "executing");
	assert.match(result.content[0].text, /Current page only/);
	assert.match(result.content[0].text, /No headers/);
});

test("T3/T5: precise task skips interview; before UI resolves zero execution effects; after approval one exact transition", async () => {
	const { host, controller, ctx } = setup();
	await startWorkflow(host, controller, ctx, "Rename the helper in src/orders.ts and update its test.");
	assert.equal(host.ui.presentCalls.length, 0);

	const delegatePromise = controller.handleDelegateTool(handoffParams({ approved: true }), ctx);
	assert.equal(host.ui.pending.length, 1);
	const displayed = host.ui.pending[0];
	assert.equal(displayed.snapshot.workflowId, controller.getState()?.workflowId);
	assert.equal(displayed.snapshot.destination.provider, "prov");
	assert.equal(displayed.snapshot.destination.model, "executor");
	assert.match(displayed.displayText, /TRIO PLAN APPROVAL/);
	assert.equal(displayed.displayText, formatPlanApprovalText(displayed.snapshot));
	assert.match(displayed.displayText, /Destination: prov\/executor \(thinking: high\)/);
	assert.match(displayed.displayText, /src\/orders\.ts/);

	// While the approval dialog is pending, nothing execution-related has happened.
	assert.equal(controller.getState()?.phase, "planning");
	assert.equal(host.modelChangesTo("prov/executor"), 0);
	assert.equal(host.activeModel?.model, "planner");
	assert.deepEqual(host.activeTools, [
		"read",
		PLANNING_TOOLS.round,
		PLANNING_TOOLS.resolve,
		TRANSITION_TOOLS.delegate,
	]);
	assert.equal(host.activeTools.includes(TRANSITION_TOOLS.submit), false);
	assert.equal(host.entries.some((entry) => entry.type === "message"), false);
	// Calling delegate again while pending is rejected; no duplicate dialog.
	await assert.rejects(() => controller.handleDelegateTool(handoffParams(), ctx), /already pending/);
	assert.equal(host.ui.pending.length, 1);

	// A forged boolean in the payload did not grant consent: still pending.
	assert.equal(controller.getState()?.active, true);

	const modelCallsBefore = host.modelChangesTo("prov/executor");
	displayed.resolve({ kind: "approve" });
	const result = await delegatePromise;
	assert.equal(controller.getState()?.phase, "executing");
	assert.equal(host.activeModel?.model, "executor");
	assert.equal(host.modelChangesTo("prov/executor"), modelCallsBefore + 1);
	assert.deepEqual(host.activeTools, ["read", "bash", "edit", "write", TRANSITION_TOOLS.submit]);
	const approved = controller.getState()?.approvedHandoff;
	assert.deepEqual(approved, displayed.snapshot);
	assert.match(result.content[0].text, /TRIO APPROVED PLAN/);
	assert.equal(result.content[0].text.includes(formatHandoffContent(displayed.snapshot)), true);
	assert.equal(result.details?.snapshotId, displayed.snapshot.snapshotId);
	assert.equal(result.details?.executed, true);
	assert.equal(host.lastPersistedState()?.phase, "executing");
	assert.equal(host.lastPersistedState()?.approvedHandoff?.snapshotId, displayed.snapshot.snapshotId);
});

test("T4: early/mixed delegation, blank plans, open questions and forged approvals cannot execute", async () => {
	const { host, controller, ctx } = setup();
	await startWorkflow(host, controller, ctx);

	// Blank or incomplete plans are rejected before any UI.
	for (const bad of [
		handoffParams({ plan: [] }),
		handoffParams({ scope: " " }),
		handoffParams({ acceptanceCriteria: [] }),
		handoffParams({ openQuestions: ["Which columns?"] }),
		handoffParams({ decisions: [{ questionId: "Q404", decision: "Invented" }] }),
	]) {
		await assert.rejects(() => controller.handleDelegateTool(bad, ctx), /must|Unresolved|unrecorded/);
	}
	assert.equal(host.ui.presentCalls.length, 0);
	assert.equal(host.modelChangesTo("prov/executor"), 0);
	assert.equal(host.activeModel?.model, "planner");

	// Mixed response with another tool blocks the delegate call at call time.
	host.addAssistantToolCalls(["mix-del", "mix-read"]);
	const blocked = controller.handleToolCall({ toolName: TRANSITION_TOOLS.delegate, toolCallId: "mix-del" }, ctx);
	assert.equal(blocked?.block, true);
	assert.match(blocked?.reason ?? "", /only tool call/);
	assert.equal(host.ui.presentCalls.length, 0);

	// Mark a user reply available without asking any round; forged approved field still only opens UI.
	const pending = controller.handleDelegateTool(handoffParams({ approved: true }), ctx);
	assert.equal(host.ui.pending.length, 1);
	assert.equal(controller.getState()?.phase, "planning");
	assert.equal(host.modelChangesTo("prov/executor"), 0);
	assert.deepEqual(host.activeTools.includes(TRANSITION_TOOLS.submit), false);
	host.ui.pending[0].resolve({ kind: "cancel" });
	const result = await pending;
	assert.equal(result.terminate, true);
	assert.equal(controller.getState()?.active, false);
	assert.equal(host.modelChangesTo("prov/executor"), 0);
});

test("T6: revise keeps feedback and invalidates proposal; cancel, no UI, UI error, invalid response and abort clean up without retries", async () => {
	// Revise path
	{
		const { host, controller, ctx } = setup();
		await startWorkflow(host, controller, ctx);
		host.ui.nextFeedback("Use the current page only and keep the existing headers.");
		const pending = controller.handleDelegateTool(handoffParams(), ctx);
		host.ui.pending[0].resolve({ kind: "revise" });
		const result = await pending;
		assert.equal(result.terminate, undefined);
		assert.match(result.content[0].text, /NOT approved/);
		assert.match(result.content[0].text, /current page only/);
		const state = controller.getState()!;
		assert.equal(state.phase, "planning");
		assert.equal(state.planning?.substate, "investigating");
		assert.equal(state.planning?.planRevision, 1);
		assert.match(state.planning?.revisionFeedback ?? "", /current page only/);
		assert.equal(host.modelChangesTo("prov/executor"), 0);
		assert.ok(host.activeTools.includes(PLANNING_TOOLS.round));
		assert.ok(formatPlanningReminder(controller).includes("current page only"));
		assert.match(host.lastNotification()?.message ?? "", /revision/i);

		// Fresh revise requires a new dialog and new snapshot revision.
		const pending2 = controller.handleDelegateTool(handoffParams(), ctx);
		assert.equal(host.ui.pending.length, 1);
		assert.equal(host.ui.pending[0].snapshot.planRevision, 1);
		host.ui.pending[0].resolve({ kind: "cancel" });
		await pending2;
		assert.equal(controller.getState()?.active, false);
	}

	// Cancel path restores model, thinking, tools and status, aborting before restore.
	{
		const { host, controller, ctx } = setup();
		await startWorkflow(host, controller, ctx);
		host.thinkingLevel = "low";
		const pending = controller.handleDelegateTool(handoffParams(), ctx);
		host.ui.pending[0].resolve({ kind: "cancel" });
		const result = await pending;
		assert.equal(result.terminate, true);
		assert.equal(controller.getState()?.active, false);
		assert.equal(controller.getState()?.phase, "idle");
		assert.equal(host.activeModel?.model, "original");
		assert.equal(host.activeTools.includes(TRANSITION_TOOLS.delegate), false);
		assert.deepEqual(host.activeTools, ["read", "bash", "edit", "write"]);
		assert.equal(host.thinkingLevel, "medium");
		assert.equal(host.lastStatus(), undefined);
		assert.match(host.lastNotification()?.message ?? "", /cancelled.*No execution/i);
		assert.equal(host.abortedCount, 1);
		const abortIndex = host.calls.findIndex((call) => call.type === "abort");
		const restoreIndex = host.calls.findIndex((call, index) => index > abortIndex && call.type === "set_model" && call.key === "prov/original");
		assert.ok(abortIndex >= 0 && restoreIndex > abortIndex, "abort must precede model restoration");
	}

	// No UI path stops safely with clear reason and no retry loop.
	{
		const { host, controller, ctx } = setup();
		await startWorkflow(host, controller, ctx);
		host.ui.hasUI = false;
		const result = await controller.handleDelegateTool(handoffParams(), ctx);
		assert.equal(result.terminate, true);
		assert.equal(controller.getState()?.active, false);
		assert.equal(host.ui.presentCalls.length, 0);
		assert.equal(host.modelChangesTo("prov/executor"), 0);
		assert.match(host.lastNotification()?.message ?? "", /without an interactive UI/);
		assert.equal(host.lastStatus(), undefined);
		assert.deepEqual(host.activeTools, ["read", "bash", "edit", "write"]);
	}

	// UI error path
	{
		const { host, controller, ctx } = setup();
		await startWorkflow(host, controller, ctx);
		host.ui.nextApproval(new Error("dialog exploded"));
		const result = await controller.handleDelegateTool(handoffParams(), ctx);
		assert.equal(result.terminate, true);
		assert.equal(controller.getState()?.active, false);
		assert.equal(host.ui.presentCalls.length, 1);
		assert.equal(host.modelChangesTo("prov/executor"), 0);
		assert.match(host.lastNotification()?.message ?? "", /UI failed.*exploded/i);
	}

	// Invalid response path
	{
		const { host, controller, ctx } = setup();
		await startWorkflow(host, controller, ctx);
		host.ui.nextApproval({ kind: "invalid", message: "bogus" });
		const result = await controller.handleDelegateTool(handoffParams(), ctx);
		assert.equal(result.terminate, true);
		assert.equal(controller.getState()?.active, false);
		assert.equal(host.modelChangesTo("prov/executor"), 0);
		assert.match(host.lastNotification()?.message ?? "", /invalid response/i);
	}

	// Empty/unexpected host response (e.g. timeout translation bug) fails closed.
	{
		const { host, controller, ctx } = setup();
		await startWorkflow(host, controller, ctx);
		host.presentPlanApproval = async () => undefined as unknown as PlanApprovalResponse;
		const result = await controller.handleDelegateTool(handoffParams(), ctx);
		assert.equal(result.terminate, true);
		assert.equal(controller.getState()?.active, false);
		assert.equal(host.modelChangesTo("prov/executor"), 0);
		assert.match(host.lastNotification()?.message ?? "", /invalid or empty response/i);
	}

	// Abort signal while pending
	{
		const { host, controller, ctx } = setup();
		await startWorkflow(host, controller, ctx);
		host.ui.resolveOnAbort = "cancel";
		const abort = new AbortController();
		const pending = controller.handleDelegateTool(handoffParams(), ctx, abort.signal);
		assert.equal(host.ui.pending.length, 1);
		abort.abort();
		const result = await pending;
		assert.equal(result.terminate, true);
		assert.equal(controller.getState()?.active, false);
		assert.equal(host.modelChangesTo("prov/executor"), 0);
		assert.match(host.lastNotification()?.message ?? "", /aborted/i);
		assert.equal(host.lastStatus(), undefined);
	}
});

function formatPlanningReminder(controller: ReturnType<typeof setup>["controller"]): string {
	const state = controller.getState();
	return state?.planning?.revisionFeedback ?? "";
}

test("T7: stop, model change, session change while approval pending and late/duplicate approval are ignored", async () => {
	// Stop while pending then late approve
	{
		const { host, controller, ctx } = setup();
		await startWorkflow(host, controller, ctx);
		const pending = controller.handleDelegateTool(handoffParams(), ctx);
		assert.equal(host.ui.pending.length, 1);
		await controller.stopWorkflow(ctx);
		assert.equal(controller.getState()?.active, false);
		assert.equal(host.activeModel?.model, "original");
		host.ui.pending[0].resolve({ kind: "approve" });
		const result = await pending;
		assert.equal(result.details?.stale, true);
		assert.equal(result.details?.executed, false);
		assert.equal(host.modelChangesTo("prov/executor"), 0);
		assert.equal(controller.getState()?.phase, "idle");
		assert.deepEqual(host.activeTools, ["read", "bash", "edit", "write"]);
	}

	// Model change while pending invalidates proposal and ignores late approve
	{
		const { host, controller, ctx } = setup();
		await startWorkflow(host, controller, ctx);
		const pending = controller.handleDelegateTool(handoffParams(), ctx);
		const pendingEntry = host.ui.pending[0];
		host.activeModel = { provider: "prov", model: "other" };
		controller.handleModelChange(ctx);
		assert.equal(pendingEntry.signal.aborted, true);
		assert.equal(controller.getState()?.phase, "planning");
		assert.equal(controller.getState()?.planning?.substate, "investigating");
		assert.equal(controller.getState()?.planning?.planRevision, 1);
		pendingEntry.resolve({ kind: "approve" });
		const result = await pending;
		assert.equal(result.details?.stale, true);
		assert.equal(host.modelChangesTo("prov/executor"), 0);
		assert.equal(controller.getState()?.phase, "planning");
		assert.equal(host.activeModel?.model, "other");
		assert.ok(host.activeTools.includes(TRANSITION_TOOLS.delegate));
	}

	// Destination configuration change while pending invalidates the approval.
	{
		const { host, controller, ctx } = setup();
		await startWorkflow(host, controller, ctx);
		const pending = controller.handleDelegateTool(handoffParams(), ctx);
		host.config = testConfig({ executor: { provider: "prov", model: "other", thinkingLevel: "high" } });
		host.ui.pending[0].resolve({ kind: "approve" });
		const result = await pending;
		assert.equal(result.details?.stale, true);
		assert.equal(host.modelChangesTo("prov/executor"), 0);
		assert.equal(host.modelChangesTo("prov/other"), 0);
		assert.equal(controller.getState()?.phase, "planning");
		assert.equal(controller.getState()?.approvedHandoff, undefined);
		assert.equal(controller.getState()?.planning?.planRevision, 1);
	}

	// Session/branch change while pending
	{
		const { host, controller, ctx } = setup();
		await startWorkflow(host, controller, ctx);
		const pending = controller.handleDelegateTool(handoffParams(), ctx);
		host.sessionIdentity = { sessionId: "session-2", branchLeafId: "leaf-2" };
		host.ui.pending[0].resolve({ kind: "approve" });
		const result = await pending;
		assert.equal(result.details?.stale, true);
		assert.equal(host.modelChangesTo("prov/executor"), 0);
		assert.equal(controller.getState()?.phase, "planning");
		assert.equal(controller.getState()?.active, true);
	}

	// Session shutdown invalidates pending; late approval has no cross-session effect.
	{
		const { host, controller, ctx } = setup();
		await startWorkflow(host, controller, ctx);
		const pending = controller.handleDelegateTool(handoffParams(), ctx);
		controller.handleSessionShutdown();
		host.ui.pending[0].resolve({ kind: "approve" });
		const result = await pending;
		assert.equal(result.details?.stale, true);
		assert.equal(host.modelChangesTo("prov/executor"), 0);
		assert.equal(host.activeModel?.model, "planner");
	}

	// Duplicate UI callback approval executes exactly once.
	{
		const { host, controller, ctx } = setup();
		await startWorkflow(host, controller, ctx);
		const pending = controller.handleDelegateTool(handoffParams(), ctx);
		const entry = host.ui.pending[0];
		entry.resolve({ kind: "approve" });
		entry.resolve({ kind: "approve" });
		const result = await pending;
		assert.equal(result.details?.executed, true);
		assert.equal(controller.getState()?.phase, "executing");
		assert.equal(host.modelChangesTo("prov/executor"), 1);
		await assert.rejects(() => controller.handleDelegateTool(handoffParams(), ctx), /planning phase/);
	}
});

test("T8: compaction reminders, valid resume, legacy/malformed entries and stricter current tools preserve decisions without enabling execution", async () => {
	// Compaction re-announces phase + state reminder and preserves decisions.
	{
		const { host, controller, ctx } = setup();
		await startWorkflow(host, controller, ctx);
		await controller.handlePlanRoundTool(
			{ questions: [{ id: "Q1", title: "Rows", question: "All rows?", recommendation: "Yes" }] },
			ctx,
		);
		controller.handleBeforeAgentStart({ messageType: "user" }, ctx);
		await controller.handlePlanResolveTool(
			{ updates: [{ questionId: "Q1", status: "answered", decision: "Filtered rows" }] },
			ctx,
		);
		assert.ok(controller.handleContext([]));
		controller.handleCompaction();
		const afterCompaction = controller.handleContext([]);
		assert.ok(afterCompaction);
		const texts = afterCompaction.messages.map((message) => String(message.content ?? ""));
		assert.equal(texts.some((text) => text.includes("[TRIO PHASE: PLANNING]")), true);
		assert.equal(texts.some((text) => text.includes("[TRIO PLANNING STATE]") && text.includes("Filtered rows") && text.includes("Approval rule")), true);
		assert.deepEqual(controller.getState()?.planning?.decisions.map((d) => [d.id, d.decision]), [["Q1", "Filtered rows"]]);

		// Reminder appears on ordinary subsequent requests too, and reviewing/finalizing never get it.
		const second = controller.handleContext([])!;
		assert.equal(second.messages.some((message) => message.customType === "trio-planning-state"), true);
		assert.equal(second.messages.some((message) => message.customType === "trio-phase"), false);
	}

	// Resume a valid planning state with a valid approval present but stricter current tools: approval cleared, tools narrowed.
	{
		const original = setup();
		await startWorkflow(original.host, original.controller, original.ctx);
		await original.controller.handlePlanRoundTool(
			{ questions: [{ id: "Q1", title: "Rows", question: "All rows?", recommendation: "Yes" }] },
			original.ctx,
		);
		original.controller.handleBeforeAgentStart({ messageType: "user" }, original.ctx);
		await original.controller.handlePlanResolveTool(
			{ updates: [{ questionId: "Q1", status: "answered", decision: "Filtered rows" }] },
			original.ctx,
		);
		const persisted = original.host.lastPersistedState()!;
		// Create a saved state that claims execution + an approval; resume must pause in planning.
		const savedExecuting: TrioWorkflowState = {
			...persisted,
			phase: "executing",
			approvedHandoff: {
				snapshotId: "old-snap",
				workflowId: persisted.workflowId!,
				planRevision: persisted.planning!.planRevision,
				destination: { provider: "prov", model: "executor", thinkingLevel: "high" },
				task: persisted.task,
				scope: "scope",
				exclusions: [],
				decisions: [{ questionId: "Q1", decision: "Filtered rows" }],
				constraints: [],
				steps: ["step"],
				relevantFiles: [],
				acceptanceCriteria: ["done"],
				approvedAt: 1,
			},
		};
		const entries: BranchMessageEntry[] = [
			{ type: "custom", customType: TRIO_STATE_ENTRY, data: savedExecuting },
			{ type: "custom", customType: TRIO_STATE_ENTRY, data: { malformed: true } },
		];
		const resumed = setup({
			activeTools: ["read"], // stricter current tools than saved original read/bash/edit/write
			entries,
		});
		await resumed.controller.handleSessionStart(resumed.ctx);
		const state = resumed.controller.getState()!;
		assert.equal(state.phase, "planning");
		assert.equal(state.active, true);
		assert.equal(state.approvedHandoff, undefined);
		assert.deepEqual(state.planning?.decisions.map((d) => [d.id, d.decision]), [["Q1", "Filtered rows"]]);
		assert.deepEqual(state.original.tools, ["read"]);
		assert.deepEqual(resumed.host.activeTools, [
			"read",
			PLANNING_TOOLS.round,
			PLANNING_TOOLS.resolve,
			TRANSITION_TOOLS.delegate,
		]);
		assert.match((resumed.host.lastNotification()?.message ?? "") + " " + resumed.host.notifications.map((n) => n.message).join(" "), /fresh plan approval/);
		// Even after fresh approval, execution only has read + submit, never old bash/edit/write.
		const resumedDecisions = resumed.controller.getState()!.planning!.decisions.map((decision) => ({
			questionId: decision.id,
			decision: decision.decision,
		}));
		await delegateAndApprove(resumed.host, resumed.controller, resumed.ctx, handoffParams({ decisions: resumedDecisions }));
		assert.deepEqual(resumed.host.activeTools, ["read", TRANSITION_TOOLS.submit]);
		assert.equal(resumed.controller.handleToolCall({ toolName: "edit", toolCallId: "e" }, resumed.ctx)?.block, true);
	}

	// Valid active planning restore keeps settled decisions and open questions, but requires a fresh user reply.
	{
		const original = setup();
		await startWorkflow(original.host, original.controller, original.ctx);
		await original.controller.handlePlanRoundTool(
			{
				questions: [
					{ id: "Q1", title: "Rows", question: "All rows?", recommendation: "Yes" },
					{ id: "Q2", title: "Headers", question: "Include headers?", recommendation: "Yes" },
				],
			},
			original.ctx,
		);
		original.controller.handleBeforeAgentStart({ messageType: "user" }, original.ctx);
		await original.controller.handlePlanResolveTool(
			{
				updates: [
					{ questionId: "Q1", status: "answered", decision: "Filtered rows" },
					{ questionId: "Q2", status: "unanswered" },
				],
			},
			original.ctx,
		);
		await original.controller.handlePlanRoundTool(
			{
				questions: [
					{ id: "Q2", title: "Headers", question: "Include headers?", recommendation: "Yes" },
				],
			},
			original.ctx,
		);
		const persisted = original.host.lastPersistedState()!;
		const resumed = setup({
			activeTools: ["read", "grep", "bash"],
			entries: [{ type: "custom", customType: TRIO_STATE_ENTRY, data: persisted }],
		});
		await resumed.controller.handleSessionStart(resumed.ctx);
		const state = resumed.controller.getState()!;
		assert.equal(state.phase, "planning");
		assert.deepEqual(state.planning?.decisions.map((d) => [d.id, d.decision]), [["Q1", "Filtered rows"]]);
		assert.deepEqual(state.planning?.openQuestions.map((q) => q.id), ["Q2"]);
		assert.equal(state.planning?.pendingReply, true);
		assert.equal(state.planning?.replyReceived, false);
		assert.deepEqual(state.original.tools, ["read", "bash"]);
		assert.deepEqual(resumed.host.activeTools, [
			"read",
			PLANNING_TOOLS.round,
			PLANNING_TOOLS.resolve,
			TRANSITION_TOOLS.delegate,
		]);
		// The restored round cannot be answered until a genuine new user turn arrives.
		await assert.rejects(
			() => resumed.controller.handlePlanResolveTool({ updates: [{ questionId: "Q2", status: "answered", decision: "No headers" }] }, resumed.ctx),
			/No new user reply/,
		);
		resumed.controller.handleBeforeAgentStart({ messageType: "user" }, resumed.ctx);
		await resumed.controller.handlePlanResolveTool(
			{ updates: [{ questionId: "Q2", status: "answered", decision: "No headers" }] },
			resumed.ctx,
		);
		assert.deepEqual(resumed.controller.getState()?.planning?.decisions.map((d) => [d.id, d.decision]), [
			["Q1", "Filtered rows"],
			["Q2", "No headers"],
		]);
	}

	// Malformed-only history leaves Trio idle, clears active status and removes stale controls.
	{
		const { host, controller, ctx } = setup({
			activeTools: ["read", TRANSITION_TOOLS.delegate],
			entries: [{ type: "custom", customType: TRIO_STATE_ENTRY, data: { broken: true } }],
		});
		await controller.handleSessionStart(ctx);
		assert.equal(controller.getState(), undefined);
		assert.equal(host.lastStatus(), undefined);
		assert.deepEqual(host.activeTools, ["read"]);
	}

	// Legacy planning entry migrates as unapproved; malformed latest is ignored; old reviewing cannot execute.
	{
		const legacyPlanning: TrioWorkflowState = {
			version: 1,
			active: true,
			phase: "planning",
			task: "Legacy task",
			reviewRound: 0,
			original: { thinkingLevel: "medium", tools: ["read", "edit"] },
		};
		const legacyHost = setup({
			activeTools: ["read", "edit"],
			entries: [{ type: "custom", customType: TRIO_STATE_ENTRY, data: legacyPlanning }],
		});
		await legacyHost.controller.handleSessionStart(legacyHost.ctx);
		assert.equal(legacyHost.controller.getState()?.phase, "planning");
		assert.equal(legacyHost.controller.getState()?.approvedHandoff, undefined);
		assert.deepEqual(legacyHost.host.activeTools, [
			"read",
			PLANNING_TOOLS.round,
			PLANNING_TOOLS.resolve,
			TRANSITION_TOOLS.delegate,
		]);
		assert.match(legacyHost.host.notifications.map((n) => n.message).join("\n"), /old Trio planning state/i);
	}

	// Missing planner model on resume fails safe: no active status/controls, original state restored where possible.
	{
		const original = setup();
		await startWorkflow(original.host, original.controller, original.ctx);
		const persisted = original.host.lastPersistedState()!;
		const resumed = setup({
			activeTools: ["read", "bash", "edit", "write"],
			entries: [{ type: "custom", customType: TRIO_STATE_ENTRY, data: persisted }],
		});
		resumed.host.models.delete("prov/planner");
		await resumed.controller.handleSessionStart(resumed.ctx);
		assert.equal(resumed.controller.getState()?.active, false);
		assert.equal(resumed.host.lastStatus(), undefined);
		assert.equal(resumed.host.activeTools.includes(TRANSITION_TOOLS.delegate), false);
		assert.equal(resumed.host.notifications.some((n) => /Could not restore Trio workflow/.test(n.message)), true);
	}
});

test("T9: reviewer changes require approval, new scope returns to planning, cap reports not approved, finalization does not interview", async () => {
	// Routine correction under approved scope does not require a new UI and updates review round.
	{
		const { host, controller, ctx } = setup();
		await startWorkflow(host, controller, ctx);
		await delegateAndApprove(host, controller, ctx);
		await controller.handleSubmitTool(
			{ summary: "Implemented export", testsRun: ["npm test — pass"], unresolvedIssues: [] },
			ctx,
		);
		assert.equal(controller.getState()?.phase, "reviewing");
		assert.equal(host.activeModel?.model, "reviewer");
		assert.deepEqual(host.activeTools, [
			"read",
			TRANSITION_TOOLS.revise,
			TRANSITION_TOOLS.approve,
		]);
		assert.equal(host.activeTools.includes(TRANSITION_TOOLS.delegate), false);
		assert.equal(controller.handleToolCall({ toolName: TRANSITION_TOOLS.delegate, toolCallId: "rev-del" }, ctx)?.block, true);
		assert.equal(controller.handleToolCall({ toolName: "edit", toolCallId: "rev-edit" }, ctx)?.block, true);
		assert.equal(controller.handleToolCall({ toolName: TRANSITION_TOOLS.revise, toolCallId: "rev-rev" }, ctx), undefined);
		const approvalsBefore = host.ui.presentCalls.length;
		const revised = await controller.handleRequestChangesTool(
			{ issues: ["Missing CSV escaping"], requiredChanges: ["Escape quotes in CSV fields"], newScope: false },
			ctx,
		);
		assert.equal(approvalsBefore, host.ui.presentCalls.length);
		assert.equal(controller.getState()?.phase, "executing");
		assert.equal(controller.getState()?.reviewRound, 1);
		assert.equal(controller.getState()?.approvedHandoff?.snapshotId !== undefined, true);
		assert.match(revised.content[0].text, /within the previously approved scope/);

		// New scope returns to planning and clears approval; fresh UI approval is required.
		await controller.handleSubmitTool({ summary: "Revised", testsRun: [], unresolvedIssues: [] }, ctx);
		const newScope = await controller.handleRequestChangesTool(
			{ issues: ["Need scheduled exports"], requiredChanges: ["Add background scheduling"], newScope: true },
			ctx,
		);
		assert.equal(controller.getState()?.phase, "planning");
		assert.equal(controller.getState()?.approvedHandoff, undefined);
		assert.equal(controller.getState()?.planning?.planRevision, 1);
		assert.equal(host.activeModel?.model, "planner");
		assert.ok(host.activeTools.includes(PLANNING_TOOLS.round));
		assert.match(newScope.content[0].text, /fresh user approval/);
		// Asking to execute again requires the approval dialog (no alternate execution path).
		const pending = controller.handleDelegateTool(
			handoffParams({
				decisions: controller.getState()?.planning?.decisions.map((d) => ({ questionId: d.id, decision: d.decision })) ?? [],
			}),
			ctx,
		);
		assert.equal(host.ui.pending.length, 1);
		assert.equal(controller.getState()?.phase, "planning");
		host.ui.pending[0].resolve({ kind: "cancel" });
		await pending;
	}

	// Cap reached stops with NOT APPROVED and findings; no instruction to approve, no retry.
	{
		const { host, controller, ctx } = setup({ config: testConfig({ maxReviewRounds: 0 }) });
		await startWorkflow(host, controller, ctx);
		await delegateAndApprove(host, controller, ctx);
		await controller.handleSubmitTool({ summary: "Done", testsRun: ["check"], unresolvedIssues: [] }, ctx);
		assert.equal(controller.getState()?.reviewRound, 0);
		const reviewerChangesBeforeCap = host.modelChangesTo("prov/reviewer");
		const executorChangesBeforeCap = host.modelChangesTo("prov/executor");
		const capResult = await controller.handleRequestChangesTool(
			{ issues: ["Broken edge case"], requiredChanges: ["Fix edge case"], newScope: false },
			ctx,
		);
		assert.equal(capResult.terminate, true);
		const outcome = capResult.details?.outcome as Record<string, unknown>;
		assert.equal(outcome.status, "not_approved");
		assert.deepEqual(outcome.findings, ["Broken edge case"]);
		assert.equal(controller.getState()?.active, false);
		assert.equal(controller.getState()?.outcome?.status, "not_approved");
		assert.equal(controller.getState()?.phase, "idle");
		assert.equal(host.activeModel?.model, "original");
		assert.deepEqual(host.activeTools, ["read", "bash", "edit", "write"]);
		assert.equal(host.lastStatus(), undefined);
		const noticeText = host.notifications.map((n) => n.message).join("\n");
		assert.match(noticeText, /NOT APPROVED/);
		assert.match(noticeText, /Broken edge case/);
		assert.doesNotMatch(noticeText, /Call trio_approve|call trio_approve|approve and report/i);
		assert.equal(capResult.content[0].text.includes("NOT APPROVED"), true);
		assert.equal(host.modelChangesTo("prov/reviewer"), reviewerChangesBeforeCap);
		// Reviewer approval was never invoked; no transition back to execution.
		assert.equal(host.modelChangesTo("prov/executor"), executorChangesBeforeCap);
		assert.equal(host.ui.presentCalls.length, 1);
	}

	// Cap 1 allows one routine revision, then blocks the second with not approved.
	{
		const { host, controller, ctx } = setup({ config: testConfig({ maxReviewRounds: 1 }) });
		await startWorkflow(host, controller, ctx);
		await delegateAndApprove(host, controller, ctx);
		await controller.handleSubmitTool({ summary: "One", testsRun: [], unresolvedIssues: [] }, ctx);
		await controller.handleRequestChangesTool(
			{ issues: ["First"], requiredChanges: ["Fix first"], newScope: false },
			ctx,
		);
		assert.equal(controller.getState()?.phase, "executing");
		assert.equal(controller.getState()?.reviewRound, 1);
		await controller.handleSubmitTool({ summary: "Two", testsRun: [], unresolvedIssues: [] }, ctx);
		const capped = await controller.handleRequestChangesTool(
			{ issues: ["Second"], requiredChanges: ["Fix second"], newScope: false },
			ctx,
		);
		assert.equal((capped.details?.outcome as Record<string, unknown>).status, "not_approved");
		assert.equal(controller.getState()?.active, false);
	}

	// Successful review approval -> finalizing, no interview restart, agent_end restores original state.
	{
		const { host, controller, ctx } = setup();
		await startWorkflow(host, controller, ctx);
		await delegateAndApprove(host, controller, ctx);
		await controller.handleSubmitTool({ summary: "Done", testsRun: ["npm test — pass"], unresolvedIssues: [] }, ctx);
		const approved = await controller.handleApproveTool(
			{ summary: "Looks good", remainingConcerns: ["None"] },
			ctx,
		);
		assert.equal(controller.getState()?.phase, "finalizing");
		assert.equal(host.activeModel?.model, "planner");
		assert.deepEqual(host.activeTools, ["read"]);
		assert.equal(controller.handleToolCall({ toolName: TRANSITION_TOOLS.approve, toolCallId: "fin-approve" }, ctx)?.block, true);
		assert.equal(controller.handleToolCall({ toolName: "write", toolCallId: "fin-write" }, ctx)?.block, true);
		assert.match(approved.content[0].text, /final response/i);
		assert.doesNotMatch(approved.content[0].text, /Investigate first|trio_plan_round/);
		const context = controller.handleContext([])!;
		const phaseText = context.messages.filter((m) => m.customType === "trio-phase").map((m) => String(m.content)).join("\n");
		assert.match(phaseText, /FINAL RESPONSE/);
		assert.doesNotMatch(phaseText, /Investigate first|trio_plan_round|Ask all currently independent/);
		assert.equal(context.messages.some((m) => m.customType === "trio-planning-state"), false);
		await controller.handleAgentEnd(ctx);
		assert.equal(controller.getState()?.active, false);
		assert.equal(controller.getState()?.outcome?.status, "completed");
		assert.equal(host.activeModel?.model, "original");
		assert.deepEqual(host.activeTools, ["read", "bash", "edit", "write"]);
		assert.equal(host.lastStatus(), undefined);
	}
});

test("T10: model switch failures restore state without misleading status or leaked transition tools", async () => {
	// Planner switch fails at startup.
	{
		const { host, controller, ctx } = setup();
		host.failModelKeys.add("prov/planner");
		await assert.rejects(() => controller.startWorkflow("Task", ctx), /No credentials available for prov\/planner/);
		assert.equal(controller.getState(), undefined);
		assert.equal(host.activeModel?.model, "original");
		assert.deepEqual(host.activeTools, ["read", "bash", "edit", "write"]);
		assert.equal(host.lastStatus(), undefined);
		assert.equal(host.activeTools.includes(TRANSITION_TOOLS.delegate), false);
	}

	// Executor switch fails after approval; stay planning, invalidate proposal, no submit leak, no retry.
	{
		const { host, controller, ctx } = setup();
		await startWorkflow(host, controller, ctx);
		host.failModelKeys.add("prov/executor");
		const pending = controller.handleDelegateTool(handoffParams(), ctx);
		host.ui.pending[0].resolve({ kind: "approve" });
		await assert.rejects(() => pending, /No credentials available for prov\/executor/);
		const state = controller.getState()!;
		assert.equal(state.active, true);
		assert.equal(state.phase, "planning");
		assert.equal(state.planning?.substate, "investigating");
		assert.equal(state.planning?.planRevision, 1);
		assert.equal(state.approvedHandoff, undefined);
		assert.equal(host.activeModel?.model, "planner");
		assert.deepEqual(host.activeTools, [
			"read",
			PLANNING_TOOLS.round,
			PLANNING_TOOLS.resolve,
			TRANSITION_TOOLS.delegate,
		]);
		assert.equal(host.lastStatus(), "trio:planner");
		assert.equal(host.ui.presentCalls.length, 1, "must not retry approval automatically");
		assert.equal(host.ui.pending.length, 0);
		assert.match(host.lastNotification()?.message ?? "", /Could not start execution.*not executed/i);
	}

	// Reviewer switch fails midway on submit; stay in executing with no reviewer tools/status leak.
	{
		const { host, controller, ctx } = setup();
		await startWorkflow(host, controller, ctx);
		await delegateAndApprove(host, controller, ctx);
		host.failModelKeys.add("prov/reviewer");
		await assert.rejects(
			() => controller.handleSubmitTool({ summary: "Done", testsRun: ["check"], unresolvedIssues: [] }, ctx),
			/No credentials available for prov\/reviewer/,
		);
		assert.equal(controller.getState()?.phase, "executing");
		assert.equal(controller.getState()?.approvedHandoff?.snapshotId !== undefined, true);
		assert.equal(host.activeModel?.model, "executor");
		assert.deepEqual(host.activeTools, ["read", "bash", "edit", "write", TRANSITION_TOOLS.submit]);
		assert.equal(host.lastStatus(), "trio:executor");
	}

	// Stop midway with restoration failure reports it clearly and still clears active status/tools.
	{
		const { host, controller, ctx } = setup();
		await startWorkflow(host, controller, ctx);
		host.models.delete("prov/original");
		await controller.stopWorkflow(ctx);
		assert.equal(controller.getState()?.active, false);
		assert.equal(host.lastStatus(), undefined);
		assert.equal(host.activeTools.includes(TRANSITION_TOOLS.delegate), false);
		assert.match(host.notifications.map((n) => n.message).join("\n"), /could not fully restore.*model prov\/original: model not found/i);
	}
});
