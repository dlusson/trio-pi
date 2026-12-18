import {
	PLANNING_TOOLS,
	TRIO_STATE_ENTRY,
	TRIO_STATE_VERSION,
	TRANSITION_TOOLS,
	applyQuestionResolve,
	applyQuestionRound,
	buildApprovedHandoffSnapshot,
	countToolCallsInResponse,
	createPlanningState,
	formatExecutorHandoff,
	formatPlanApprovalText,
	formatPlanningStateReminder,
	formatQuestionRound,
	getPhaseInstructions,
	getToolsForPhase,
	isTrioControlTool,
	markUserReplyReceived,
	prepareRestoredWorkflowState,
	readLatestWorkflowState,
	validateApprovedHandoff,
	type ApprovedHandoff,
	type AvailableTool,
	type DelegateHandoffParams,
	type PlanningState,
	type PlanDestination,
	type ResolveQuestionUpdate,
	type TrioConfig,
	type TrioOutcome,
	type TrioPhase,
	type TrioWorkflowState,
	type ThinkingLevel,
	type OriginalSessionState,
	type ModelReference,
} from "./core.ts";

export interface ModelLike {
	provider: string;
	model: string;
	contextWindow: number;
}

export interface SessionIdentity {
	sessionId?: string;
	branchLeafId?: string | null;
}

export type PlanApprovalResponse =
	| { kind: "approve" }
	| { kind: "revise" }
	| { kind: "cancel" }
	| { kind: "no_ui" }
	| { kind: "invalid"; message?: string }
	| { kind: "error"; message?: string };

export interface ToolCallEventLike {
	toolName: string;
	toolCallId: string;
	parentToolCallId?: string;
}

export interface ToolCallBlock {
	block: true;
	reason: string;
}

export interface ToolResultContent {
	content: Array<{ type: "text"; text: string }>;
	details?: Record<string, unknown>;
	terminate?: boolean;
	isError?: boolean;
}

export interface ContextMessageLike {
	role?: string;
	customType?: string;
	content?: unknown;
	display?: boolean;
	timestamp?: number;
}

export interface BranchMessageEntry {
	type?: string;
	customType?: string;
	data?: unknown;
	message?: {
		role?: string;
		content?: Array<{ type?: string; id?: string }>;
	};
}

export interface TrioRuntimeHost<C = unknown> {
	getConfig(): TrioConfig | undefined;
	ensureToolsRegistered(): void;
	getAllTools(): Array<{ name: string; sourceInfo?: { source?: string; path?: string }; exposure?: string; reachesTools?: unknown }>;
	getActiveTools(): string[];
	setActiveTools(names: string[]): void;
	getActiveModel(ctx: C): ModelReference | undefined;
	findModel(ctx: C, provider: string, model: string): ModelLike | undefined;
	setModel(ctx: C, ref: ModelReference): Promise<boolean>;
	getThinkingLevel(): ThinkingLevel;
	setThinkingLevel(level: ThinkingLevel): void;
	getContextUsage(ctx: C): { tokens: number | null; contextWindow: number } | undefined;
	appendEntry(customType: string, data: unknown): void;
	readBranchEntries(ctx: C): BranchMessageEntry[];
	getSessionIdentity(ctx: C): SessionIdentity;
	notify(ctx: C, message: string, type?: "info" | "warning" | "error"): void;
	setStatus(ctx: C, label: string | undefined): void;
	hasUI(ctx: C): boolean;
	presentPlanApproval(ctx: C, snapshot: ApprovedHandoff, displayText: string, signal: AbortSignal): Promise<PlanApprovalResponse>;
	collectRevisionFeedback(ctx: C, signal: AbortSignal): Promise<string | undefined>;
	abortRun(ctx: C): void;
	sendWorkflowStart(task: string): void;
}

export interface ControllerOptions {
	now?: () => number;
	newId?: (prefix: string) => string;
}

interface PendingApproval {
	token: number;
	ownershipEpoch: number;
	workflowId: string;
	planRevision: number;
	session: SessionIdentity;
	snapshot: ApprovedHandoff;
	abort: AbortController;
}

interface TransitionToken {
	id: number;
	epoch: number;
	label: string;
	cancelled?: string;
}

interface TransitionGuard {
	expectedEpoch: number;
	workflowId?: string;
	phase?: TrioPhase;
	planRevision?: number;
	session?: SessionIdentity;
	destination?: PlanDestination;
}

class TransitionInterruptedError extends Error {
	constructor(reason: string) {
		super(`Trio transition interrupted before completion: ${reason}`);
		this.name = "TransitionInterruptedError";
	}
}

function defaultNewId(prefix: string): string {
	return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function cloneJson<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function textResult(text: string, details?: Record<string, unknown>, terminate?: boolean): ToolResultContent {
	return {
		content: [{ type: "text", text }],
		...(details === undefined ? {} : { details }),
		...(terminate ? { terminate: true } : {}),
	};
}

function phaseRoleConfig(phase: Exclude<TrioPhase, "idle">, config: TrioConfig) {
	if (phase === "executing") return config.executor;
	if (phase === "reviewing") return config.reviewer;
	return config.planner;
}

function phaseLabel(phase: TrioPhase): string {
	if (phase === "planning") return "planner";
	if (phase === "executing") return "executor";
	if (phase === "reviewing") return "review";
	if (phase === "finalizing") return "finalizing";
	return "idle";
}

function controlPhase(toolName: string): TrioPhase | undefined {
	if (toolName === TRANSITION_TOOLS.delegate || toolName === PLANNING_TOOLS.round || toolName === PLANNING_TOOLS.resolve) {
		return "planning";
	}
	if (toolName === TRANSITION_TOOLS.submit) return "executing";
	if (toolName === TRANSITION_TOOLS.revise || toolName === TRANSITION_TOOLS.approve) return "reviewing";
	return undefined;
}

function sameSessionIdentity(left: SessionIdentity, right: SessionIdentity): boolean {
	return left.sessionId === right.sessionId && left.branchLeafId === right.branchLeafId;
}

function sameSessionOwner(left: SessionIdentity, right: SessionIdentity): boolean {
	// Pi advances the branch leaf for Trio's own state/model persistence entries. Session ownership
	// is the stable session id; branch navigation is separately invalidated by session_tree events.
	if (left.sessionId !== undefined || right.sessionId !== undefined) return left.sessionId === right.sessionId;
	return left.branchLeafId === right.branchLeafId;
}

function sameModelReference(left: ModelReference | undefined, right: ModelReference | undefined): boolean {
	return !!left && !!right && left.provider === right.provider && left.model === right.model;
}

function sameDestination(left: PlanDestination, right: PlanDestination): boolean {
	return (
		left.provider === right.provider &&
		left.model === right.model &&
		left.thinkingLevel === right.thinkingLevel
	);
}

function destinationFromConfig(config: TrioConfig): PlanDestination {
	return {
		provider: config.executor.provider,
		model: config.executor.model,
		...(config.executor.thinkingLevel === undefined ? {} : { thinkingLevel: config.executor.thinkingLevel }),
	};
}

function stringListParam(value: unknown, label: string, options: { allowEmpty?: boolean } = {}): string[] {
	if (!Array.isArray(value)) throw new Error(`${label} must be an array of strings`);
	const result = value.map((entry, index) => {
		if (typeof entry !== "string" || entry.trim() === "") throw new Error(`${label}[${index}] must be a non-empty string`);
		return entry.trim();
	});
	if (!options.allowEmpty && result.length === 0) throw new Error(`${label} must not be empty`);
	return result;
}

function nonBlankParam(value: unknown, label: string): string {
	if (typeof value !== "string" || value.trim() === "") throw new Error(`${label} must be a non-empty string`);
	return value.trim();
}

export function createTrioController<C = unknown>(host: TrioRuntimeHost<C>, options: ControllerOptions = {}) {
	const now = options.now ?? (() => Date.now());
	const newId = options.newId ?? defaultNewId;

	let state: TrioWorkflowState | undefined;
	let announcedPhaseKey: string | undefined;
	let pendingApproval: PendingApproval | undefined;
	let approvalSequence = 0;
	let transitionLock = false;
	let disposed = false;
	let ownershipEpoch = 0;
	let transitionSequence = 0;
	let activeTransition: TransitionToken | undefined;
	let mutationQueue: Promise<void> = Promise.resolve();
	let expectedModelTarget: ModelReference | undefined;
	let hardBlockTools = false;
	let workflowStopping = false;
	let activeStopPromise: Promise<void> | undefined;

	function requireConfig(): TrioConfig {
		const config = host.getConfig();
		if (!config) throw new Error("Trio is not configured. Run /trio setup.");
		return config;
	}

	function requirePhase(expected: TrioPhase): TrioWorkflowState {
		if (!state?.active || state.phase !== expected) {
			throw new Error(`Trio tool is only valid during the ${expected} phase`);
		}
		return state;
	}

	function persistState(): void {
		if (!state) return;
		host.appendEntry(TRIO_STATE_ENTRY, cloneJson(state));
	}

	function updateStatus(ctx: C): void {
		if (!state?.active) {
			host.setStatus(ctx, undefined);
			return;
		}
		host.setStatus(ctx, `trio:${phaseLabel(state.phase)}`);
	}

	function resolveRole(ctx: C, role: { provider: string; model: string }) {
		const model = host.findModel(ctx, role.provider, role.model);
		if (!model) throw new Error(`Configured Trio model not found: ${role.provider}/${role.model}`);
		return model;
	}

	function withHostLock<T>(operation: () => Promise<T> | T): Promise<T> {
		const run = mutationQueue.then(operation, operation);
		mutationQueue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	function beginTransition(label: string): TransitionToken {
		const token: TransitionToken = {
			id: ++transitionSequence,
			epoch: ownershipEpoch,
			label,
		};
		activeTransition = token;
		transitionLock = true;
		return token;
	}

	function isTransitionCurrent(token: TransitionToken): boolean {
		return !disposed && activeTransition === token && token.epoch === ownershipEpoch && token.cancelled === undefined;
	}

	function endTransition(token: TransitionToken): void {
		if (activeTransition === token) {
			activeTransition = undefined;
			transitionLock = false;
		}
	}

	function invalidateActiveTransition(reason: string): void {
		ownershipEpoch += 1;
		if (activeTransition) {
			activeTransition.cancelled = reason;
			activeTransition = undefined;
		}
		transitionLock = false;
	}

	function beginOwnershipChange(reason: string): void {
		invalidateActiveTransition(reason);
	}

	async function hostSetModel(ctx: C, ref: ModelReference, token?: TransitionToken): Promise<boolean> {
		if (token && !isTransitionCurrent(token)) {
			throw new TransitionInterruptedError(token.cancelled ?? "stale transition");
		}
		const previousExpected = expectedModelTarget;
		expectedModelTarget = { provider: ref.provider, model: ref.model };
		try {
			const selected = await host.setModel(ctx, ref);
			if (token && !isTransitionCurrent(token)) {
				throw new TransitionInterruptedError(token.cancelled ?? "transition invalidated");
			}
			return selected;
		} finally {
			if (sameModelReference(expectedModelTarget, { provider: ref.provider, model: ref.model })) {
				expectedModelTarget = previousExpected;
			}
		}
	}

	async function selectRole(
		ctx: C,
		role: { provider: string; model: string; thinkingLevel?: ThinkingLevel },
		token?: TransitionToken,
	): Promise<void> {
		if (token && !isTransitionCurrent(token)) {
			throw new TransitionInterruptedError(token.cancelled ?? "stale transition");
		}
		const model = resolveRole(ctx, role);
		const usage = host.getContextUsage(ctx);
		if (usage && usage.tokens !== null && usage.tokens !== undefined && usage.tokens >= model.contextWindow * 0.95) {
			throw new Error(
				`Cannot switch to ${role.provider}/${role.model}: current context uses ${usage.tokens} tokens, near its ${model.contextWindow}-token limit`,
			);
		}
		const current = host.getActiveModel(ctx);
		if (!current || current.provider !== role.provider || current.model !== role.model) {
			if (token && !isTransitionCurrent(token)) {
				throw new TransitionInterruptedError(token.cancelled ?? "stale transition");
			}
			const selected = await hostSetModel(ctx, { provider: role.provider, model: role.model }, token);
			if (!selected) throw new Error(`No credentials available for ${role.provider}/${role.model}`);
		}
		if (token && !isTransitionCurrent(token)) {
			throw new TransitionInterruptedError(token.cancelled ?? "transition invalidated");
		}
		if (role.thinkingLevel !== undefined) host.setThinkingLevel(role.thinkingLevel);
	}

	async function restoreModelThinkingTools(
		ctx: C,
		model: ModelReference | undefined,
		thinkingLevel: ThinkingLevel,
		tools: string[],
	): Promise<string[]> {
		const failures: string[] = [];
		try {
			host.setActiveTools(tools);
		} catch (error) {
			failures.push(`tools: ${errorText(error)}`);
		}
		if (model) {
			const found = host.findModel(ctx, model.provider, model.model);
			if (!found) {
				failures.push(`model ${model.provider}/${model.model}: model not found`);
			} else {
				try {
					const selected = await hostSetModel(ctx, model);
					if (!selected) failures.push(`model ${model.provider}/${model.model}: credentials unavailable`);
				} catch (error) {
					failures.push(`model ${model.provider}/${model.model}: ${errorText(error)}`);
				}
			}
		}
		try {
			host.setThinkingLevel(thinkingLevel);
		} catch (error) {
			failures.push(`thinking level: ${errorText(error)}`);
		}
		return failures;
	}

	function activateToolsForPhase(phase: TrioPhase): void {
		if (!state) return;
		host.setActiveTools(getToolsForPhase(phase, state.original.tools, host.getAllTools()));
	}

	function reassertActiveTools(): void {
		if (!state?.active || transitionLock) return;
		const expected = getToolsForPhase(state.phase, state.original.tools, host.getAllTools());
		const current = host.getActiveTools();
		const same =
			expected.length === current.length &&
			expected.every((name) => current.includes(name));
		if (!same) host.setActiveTools(expected);
	}

	async function restoreOriginalState(
		ctx: C,
		message?: string,
		outcome?: TrioOutcome,
		messageType: "info" | "warning" | "error" = "info",
	): Promise<void> {
		if (!state) return;
		announcedPhaseKey = undefined;
		invalidatePendingApproval("workflow stopped");
		const original = state.original;
		const planning = state.planning;
		state = {
			...state,
			active: false,
			phase: "idle",
			approvedHandoff: undefined,
			...(planning
				? {
						planning: {
							...planning,
							substate: planning.openQuestions.length > 0 ? "awaiting_answers" : "investigating",
							pendingReply: false,
							replyReceived: false,
						},
					}
				: {}),
			...(outcome ? { outcome } : {}),
		};

		const failures: string[] = [];
		try {
			host.setActiveTools(getToolsForPhase("idle", original.tools, host.getAllTools()));
		} catch (error) {
			failures.push(`tools: ${errorText(error)}`);
		}
		if (original.model) {
			const model = host.findModel(ctx, original.model.provider, original.model.model);
			if (!model) {
				failures.push(`model ${original.model.provider}/${original.model.model}: model not found`);
			} else {
				try {
					const selected = await hostSetModel(ctx, original.model);
					if (!selected) {
						failures.push(`model ${original.model.provider}/${original.model.model}: credentials unavailable`);
					}
				} catch (error) {
					failures.push(`model ${original.model.provider}/${original.model.model}: ${errorText(error)}`);
				}
			}
		}
		try {
			host.setThinkingLevel(original.thinkingLevel);
		} catch (error) {
			failures.push(`thinking level: ${errorText(error)}`);
		}
		try {
			host.setStatus(ctx, undefined);
		} catch (error) {
			failures.push(`status: ${errorText(error)}`);
		}
		try {
			persistState();
		} catch (error) {
			failures.push(`session state: ${errorText(error)}`);
		}
		if (failures.length > 0) {
			host.notify(ctx, `Trio could not fully restore the previous state: ${failures.join("; ")}`, "warning");
		}
		if (message) host.notify(ctx, message, messageType);
	}

	function requestWorkflowStop(
		ctx: C,
		message: string | undefined,
		outcome?: TrioOutcome,
		messageType: "info" | "warning" | "error" = "info",
		abortRun = true,
	): Promise<void> {
		if (activeStopPromise) return activeStopPromise;
		if (!state?.active) return Promise.resolve();

		beginOwnershipChange("workflow stop");
		invalidatePendingApproval("workflow stopped");
		hardBlockTools = true;
		workflowStopping = true;
		const stoppingState = state;
		state = {
			...stoppingState,
			active: false,
			phase: "idle",
			approvedHandoff: undefined,
			...(stoppingState.planning
				? {
						planning: {
							...stoppingState.planning,
							substate: stoppingState.planning.openQuestions.length > 0 ? "awaiting_answers" : "investigating",
							pendingReply: false,
							replyReceived: false,
						},
					}
				: {}),
			...(outcome ? { outcome } : {}),
		};
		if (abortRun) {
			try {
				host.abortRun(ctx);
			} catch {
				// Aborting is best-effort; state authorization is already revoked.
			}
		}

		const restore = withHostLock(() => restoreOriginalState(ctx, message, outcome, messageType));
		const tracked = restore.finally(() => {
			workflowStopping = false;
			hardBlockTools = false;
			if (activeStopPromise === tracked) activeStopPromise = undefined;
		});
		activeStopPromise = tracked;
		return tracked;
	}

	function guardFailure(ctx: C, guard: TransitionGuard): string | undefined {
		if (ownershipEpoch !== guard.expectedEpoch) return "workflow ownership changed";
		if (guard.workflowId !== undefined && state?.workflowId !== guard.workflowId) return "workflow identity changed";
		if (guard.phase !== undefined && state?.phase !== guard.phase) return "workflow phase changed";
		if (guard.planRevision !== undefined && state?.planning?.planRevision !== guard.planRevision) {
			return "plan revision changed";
		}
		if (guard.session && !sameSessionOwner(host.getSessionIdentity(ctx), guard.session)) return "session changed";
		if (guard.destination) {
			const config = host.getConfig();
			if (!config || !sameDestination(destinationFromConfig(config), guard.destination)) {
				return "executor destination changed";
			}
		}
		return undefined;
	}

	async function transitionToState(
		ctx: C,
		nextState: TrioWorkflowState,
		phase: Exclude<TrioPhase, "idle">,
		guard: TransitionGuard,
		signal?: AbortSignal,
	): Promise<void> {
		let signalAborted = signal?.aborted === true;
		const onAbort = () => {
			signalAborted = true;
			if (activeTransition) beginOwnershipChange("aborted");
		};
		if (signal && !signal.aborted) signal.addEventListener("abort", onAbort, { once: true });
		try {
			return await withHostLock(async () => {
				const previousState = state;
				if (!previousState) throw new Error("Trio workflow state is unavailable");
				if (disposed) throw new TransitionInterruptedError("Trio workflow is no longer active");
				if (signalAborted) throw new TransitionInterruptedError("aborted");
				const initialGuardFailure = guardFailure(ctx, guard);
				if (initialGuardFailure) throw new TransitionInterruptedError(initialGuardFailure);
				const token = beginTransition(`phase:${phase}`);
				const previousModel = host.getActiveModel(ctx);
				const previousThinking = host.getThinkingLevel();
				const previousTools = host.getActiveTools();
				let committedState: TrioWorkflowState | undefined;

				try {
					const config = requireConfig();
					const role = phaseRoleConfig(phase, config);
					await selectRole(ctx, role, token);
					if (!isTransitionCurrent(token) || signalAborted) {
						throw new TransitionInterruptedError(token.cancelled ?? "aborted");
					}
					const postModelGuardFailure = guardFailure(ctx, guard);
					if (postModelGuardFailure) throw new TransitionInterruptedError(postModelGuardFailure);
					if (state !== previousState) {
						throw new TransitionInterruptedError("workflow state changed during transition");
					}
					committedState = { ...nextState, active: true, phase };
					state = committedState;
					activateToolsForPhase(phase);
					if (!isTransitionCurrent(token) || signalAborted) {
						throw new TransitionInterruptedError(token.cancelled ?? "aborted");
					}
					persistState();
					updateStatus(ctx);
				} catch (error) {
					if (isTransitionCurrent(token)) {
						state = previousState;
						const failures = await restoreModelThinkingTools(ctx, previousModel, previousThinking, previousTools);
						try {
							updateStatus(ctx);
						} catch (statusError) {
							failures.push(`status: ${errorText(statusError)}`);
						}
						if (failures.length > 0) {
							host.notify(ctx, `Trio transition failed and some state could not be restored: ${failures.join("; ")}`, "error");
						}
					} else if (committedState && state === committedState) {
						// Ownership was invalidated after we started mutating; never clobber a stop/session replacement.
						state = previousState;
					}
					throw error;
				} finally {
					endTransition(token);
				}
			});
		} finally {
			if (signal) signal.removeEventListener("abort", onAbort);
		}
	}

	function buildTransitionGuard(ctx: C): TransitionGuard {
		const config = host.getConfig();
		return {
			expectedEpoch: ownershipEpoch,
			workflowId: state?.workflowId,
			phase: state?.phase,
			planRevision: state?.planning?.planRevision,
			session: host.getSessionIdentity(ctx),
			...(config ? { destination: destinationFromConfig(config) } : {}),
		};
	}

	async function transitionFromTool(
		ctx: C,
		nextState: TrioWorkflowState,
		phase: Exclude<TrioPhase, "idle">,
		signal: AbortSignal | undefined,
	): Promise<ToolResultContent | undefined> {
		const guard = buildTransitionGuard(ctx);
		try {
			await transitionToState(ctx, nextState, phase, guard, signal);
		} catch (error) {
			if (signal?.aborted) {
				await requestWorkflowStop(
					ctx,
					"Trio transition was aborted; the workflow was stopped without executing.",
					{ status: "cancelled", reason: "aborted" },
					"warning",
				);
				return textResult("Trio transition was aborted; the workflow was stopped without executing.", {
					stale: true,
					executed: false,
					phase: "idle",
				}, true);
			}
			throw error;
		}
		if (signal?.aborted) {
			await requestWorkflowStop(
				ctx,
				"Trio transition was aborted; the workflow was stopped without executing.",
				{ status: "cancelled", reason: "aborted" },
				"warning",
			);
			return textResult("Trio transition was aborted; the workflow was stopped without executing.", {
				stale: true,
				executed: false,
				phase: "idle",
			}, true);
		}
		return undefined;
	}

	function expectedRoleModelForPhase(phase: TrioPhase, config: TrioConfig): ModelReference | undefined {
		if (phase === "planning" || phase === "finalizing") {
			return { provider: config.planner.provider, model: config.planner.model };
		}
		if (phase === "executing") {
			return { provider: config.executor.provider, model: config.executor.model };
		}
		if (phase === "reviewing") {
			return { provider: config.reviewer.provider, model: config.reviewer.model };
		}
		return undefined;
	}

	function checkActiveRoleModel(
		ctx: C,
		current: TrioWorkflowState,
	): { ok: true } | { ok: false; reason: string } {
		if (!current.active) return { ok: true };
		const config = host.getConfig();
		if (!config) return { ok: false, reason: "Trio configuration is unavailable" };
		const expected = expectedRoleModelForPhase(current.phase, config);
		if (!expected) return { ok: true };
		const actual = host.getActiveModel(ctx);
		if (!actual) return { ok: false, reason: `there is no active model for the Trio ${current.phase} role` };
		if (actual.provider !== expected.provider || actual.model !== expected.model) {
			return {
				ok: false,
				reason: `active model ${actual.provider}/${actual.model} does not match the Trio ${current.phase} role ${expected.provider}/${expected.model}`,
			};
		}
		if (current.phase === "executing") {
			const approved = validateApprovedHandoff(current, config);
			if (!approved.ok) {
				return { ok: false, reason: `the approved execution destination is invalid (${approved.reason})` };
			}
			if (
				approved.handoff.destination.provider !== actual.provider ||
				approved.handoff.destination.model !== actual.model
			) {
				return {
					ok: false,
					reason: `active model ${actual.provider}/${actual.model} does not match the approved executor destination ${approved.handoff.destination.provider}/${approved.handoff.destination.model}`,
				};
			}
		}
		return { ok: true };
	}

	function modelDriftStopMessage(reason: string): string {
		return `Trio stopped: ${reason}. The plan approval was invalidated; fresh confirmation of the destination is required.`;
	}

	function invalidatePendingApproval(reason: string): boolean {
		if (!pendingApproval) return false;
		const pending = pendingApproval;
		pendingApproval = undefined;
		approvalSequence += 1;
		try {
			pending.abort.abort(reason);
		} catch {
			// AbortController.abort should not throw, but fail closed if it does.
		}
		return true;
	}

	function staleApprovalResult(message = "The plan approval request is no longer current; no execution started."): ToolResultContent {
		return textResult(message, { stale: true, executed: false, phase: state?.active ? state.phase : "idle" });
	}

	function resetProposalAfterInvalidation(ctx: C, reason: string): void {
		if (!state?.active || state.phase !== "planning" || !state.planning) return;
		const planning = state.planning;
		state = {
			...state,
			approvedHandoff: undefined,
			planning: {
				...planning,
				substate: planning.openQuestions.length > 0 ? "awaiting_answers" : "investigating",
				pendingReply: false,
				replyReceived: false,
				planRevision: planning.planRevision + 1,
			},
		};
		persistState();
		updateStatus(ctx);
		host.notify(ctx, `Plan approval invalidated (${reason}); fresh approval is required before execution.`, "warning");
	}

	async function failClosedApproval(
		ctx: C,
		message: string,
		status: TrioOutcome["status"],
		reason: string,
	): Promise<ToolResultContent> {
		await requestWorkflowStop(ctx, message, { status, reason }, "warning");
		return textResult(`Trio workflow stopped without executing: ${message}`, {
			phase: "idle",
			executed: false,
			outcome: { status, reason },
		}, true);
	}

	async function stopNotApproved(ctx: C, current: TrioWorkflowState, issues: string[], requiredChanges: string[]): Promise<ToolResultContent> {
		const config = requireConfig();
		const findings = [...issues];
		const changes = [...requiredChanges];
		const outcome: TrioOutcome = {
			status: "not_approved",
			reason: "review_round_cap",
			reviewRound: current.reviewRound,
			findings,
			requiredChanges: changes,
		};
		const message = [
			`Trio review round cap (${config.maxReviewRounds}) reached. Outcome: NOT APPROVED — unresolved findings remain.`,
			`Review round: ${current.reviewRound}`,
			"Unresolved findings:",
			...findings.map((finding) => `- ${finding}`),
			...(changes.length > 0 ? ["Required changes not completed:", ...changes.map((change) => `- ${change}`)] : []),
		].join("\n");
		await requestWorkflowStop(ctx, message, outcome, "warning");
		return textResult(message, {
			phase: "idle",
			executed: false,
			outcome,
		}, true);
	}

	function checkApprovalStillValid(pending: PendingApproval, token: number, ctx: C): { ok: true } | { ok: false; reason: string } {
		try {
			if (disposed) return { ok: false, reason: "Trio was shut down" };
			if (pendingApproval !== pending || pending.token !== token) {
				return { ok: false, reason: "The approval request was superseded or cancelled" };
			}
			if (pending.ownershipEpoch !== ownershipEpoch) {
				return { ok: false, reason: "The workflow ownership changed" };
			}
			if (!state?.active || state.phase !== "planning" || !state.planning) {
				return { ok: false, reason: "The workflow is no longer in planning" };
			}
			if (
				state.workflowId !== pending.workflowId ||
				state.planning.planRevision !== pending.planRevision ||
				state.planning.substate !== "ready_for_confirmation"
			) {
				return { ok: false, reason: "The workflow or plan revision changed" };
			}
			const identity = host.getSessionIdentity(ctx);
			if (!sameSessionOwner(identity, pending.session)) {
				return { ok: false, reason: "The session changed" };
			}
			const config = host.getConfig();
			if (!config) return { ok: false, reason: "Trio configuration is unavailable" };
			const destination = destinationFromConfig(config);
			if (!sameDestination(destination, pending.snapshot.destination)) {
				return { ok: false, reason: "The executor destination changed" };
			}
			resolveRole(ctx, config.executor);
			return { ok: true };
		} catch (error) {
			return { ok: false, reason: errorText(error) };
		}
	}

	async function startWorkflow(task: string, ctx: C): Promise<boolean> {
		if (activeStopPromise) await activeStopPromise;
		return withHostLock(async () => {
			if (workflowStopping || state?.active) {
				host.notify(ctx, `Trio is already active${state?.phase ? ` in the ${state.phase} phase` : ""}. Use /trio stop first.`, "warning");
				return false;
			}
			const trimmedTask = nonBlankParam(task, "task");
			const config = requireConfig();
			resolveRole(ctx, config.planner);
			resolveRole(ctx, config.executor);
			resolveRole(ctx, config.reviewer);

			// Capture the user's original authorization before registering or activating any Trio controls.
			const activeBefore = host.getActiveTools();
			const availableBefore = host.getAllTools();
			const availableNames = new Set(
				availableBefore
					.filter((tool) => tool.exposure !== "hidden")
					.map((tool) => tool.name),
			);
			const originalTools = [...new Set(activeBefore)].filter(
				(name) => !isTrioControlTool(name) && availableNames.has(name),
			);
			const activeModel = host.getActiveModel(ctx);
			const original: OriginalSessionState = {
				...(activeModel ? { model: activeModel } : {}),
				thinkingLevel: host.getThinkingLevel(),
				tools: originalTools,
			};
			const previousModel = activeModel;
			const previousThinking = original.thinkingLevel;
			const previousTools = [...activeBefore];

			host.ensureToolsRegistered();
			announcedPhaseKey = undefined;
			disposed = false;
			pendingApproval = undefined;
			approvalSequence += 1;
			hardBlockTools = false;
			workflowStopping = false;
			beginOwnershipChange("new workflow");
			const token = beginTransition("start-workflow");
			const workflowId = newId("workflow");
			state = {
				version: TRIO_STATE_VERSION,
				active: true,
				phase: "planning",
				task: trimmedTask,
				reviewRound: 0,
				original,
				workflowId,
				planning: createPlanningState(),
			};

			let persistedActive = false;
			try {
				await selectRole(ctx, config.planner, token);
				if (!isTransitionCurrent(token)) {
					throw new TransitionInterruptedError(token.cancelled ?? "start interrupted");
				}
				activateToolsForPhase("planning");
				if (!isTransitionCurrent(token)) {
					throw new TransitionInterruptedError(token.cancelled ?? "start interrupted");
				}
				persistState();
				persistedActive = true;
				updateStatus(ctx);
				host.sendWorkflowStart(trimmedTask);
				return true;
			} catch (error) {
				if (!isTransitionCurrent(token)) {
					// Stop/session replacement owns restoration; never clobber its state or model.
					throw error instanceof TransitionInterruptedError
						? error
						: new TransitionInterruptedError(errorText(error));
				}
				if (persistedActive && state) {
					state = {
						...state,
						active: false,
						phase: "idle",
						approvedHandoff: undefined,
						outcome: { status: "cancelled", reason: "start_failed" },
					};
					try {
						persistState();
					} catch {
						// Restoration below still clears in-memory authorization.
					}
				}
				state = undefined;
				announcedPhaseKey = undefined;
				pendingApproval = undefined;
				const failures = await restoreModelThinkingTools(ctx, previousModel, previousThinking, previousTools);
				try {
					host.setStatus(ctx, undefined);
				} catch (statusError) {
					failures.push(`status: ${errorText(statusError)}`);
				}
				if (failures.length > 0) {
					host.notify(ctx, `Trio setup failed and some previous state could not be restored: ${failures.join("; ")}`, "error");
				}
				throw error;
			} finally {
				endTransition(token);
			}
		});
	}

	async function stopWorkflow(ctx: C): Promise<void> {
		if (workflowStopping || activeStopPromise) {
			await activeStopPromise;
			return;
		}
		if (!state?.active) {
			host.notify(ctx, "Trio is already idle.", "info");
			return;
		}
		await requestWorkflowStop(
			ctx,
			"Trio stopped; previous model and tools restored.",
			{ status: "cancelled", reason: "stopped" },
			"info",
		);
	}

	async function handlePlanRoundTool(
		params: unknown,
		ctx: C,
		ask?: (questions: string[]) => Promise<string[] | undefined>,
		signal?: AbortSignal,
	): Promise<ToolResultContent> {
		const current = requirePhase("planning");
		if (pendingApproval) throw new Error("Cannot record a new interview round while plan approval is pending.");
		const input = params as { questions?: unknown };
		if (!Array.isArray(input.questions)) throw new Error("questions must be an array");
		const planning = current.planning ?? createPlanningState();
		const nextPlanning = applyQuestionRound(
			planning,
			input.questions as Parameters<typeof applyQuestionRound>[1],
		);
		const roundState = { ...current, planning: nextPlanning };
		state = roundState;
		persistState();
		updateStatus(ctx);
		const questions = nextPlanning.openQuestions;
		const details = {
			phase: "planning",
			workflowId: current.workflowId,
			round: nextPlanning.round,
			questionIds: questions.map((question) => question.id),
		};
		if (ask && !signal?.aborted) {
			const guard = buildTransitionGuard(ctx);
			let answers: string[] | undefined;
			try {
				answers = await ask(questions.map((question) => formatQuestionRound([question])));
			} catch {
				// A failed wizard must not stand in for an actual user reply.
			}
			if (signal?.aborted || state !== roundState || guardFailure(ctx, guard)) {
				return textResult("Interview interrupted; no answers recorded.", { stale: true }, true);
			}
			if (answers && answers.length === questions.length && answers.every((text) => text.trim())) {
				state = { ...roundState, planning: markUserReplyReceived(nextPlanning) };
				persistState();
				const replies = questions.map(({ id }, index) => `${id}: ${answers[index]}`).join("\n");
				return textResult(
					`User replies from ask_user (not plan approval):\n${replies}\nRecord these with ${PLANNING_TOOLS.resolve} now. Do not ask again.`,
					details,
				);
			}
		}
		const notice = ask ? "The question wizard was cancelled or unavailable. " : "";
		return textResult(
			`${notice}Interview round ${nextPlanning.round} — reply by question ID to continue.\n\n${formatQuestionRound(questions)}`,
			details,
			true,
		);
	}

	async function handlePlanResolveTool(params: unknown, ctx: C): Promise<ToolResultContent> {
		const current = requirePhase("planning");
		if (pendingApproval) throw new Error("Cannot update interview answers while plan approval is pending.");
		const input = params as { updates?: unknown };
		if (!Array.isArray(input.updates)) throw new Error("updates must be an array");
		const planning = current.planning ?? createPlanningState();
		const nextPlanning = applyQuestionResolve(planning, input.updates as ResolveQuestionUpdate[]);
		state = { ...current, planning: nextPlanning };
		persistState();
		updateStatus(ctx);
		const open = nextPlanning.openQuestions.length
			? nextPlanning.openQuestions.map((question) => `${question.id} — ${question.title}`).join("\n")
			: "None";
		const decisions = nextPlanning.decisions.length
			? nextPlanning.decisions.map((decision) => `${decision.id} — ${decision.title}: ${decision.decision}`).join("\n")
			: "None";
		return textResult(
			`Interview updates recorded.\n\nOutstanding questions:\n${open}\n\nSettled decisions:\n${decisions}`,
			{
				phase: "planning",
				workflowId: state.workflowId,
				round: nextPlanning.round,
				openQuestionIds: nextPlanning.openQuestions.map((question) => question.id),
				decisionIds: nextPlanning.decisions.map((decision) => decision.id),
			},
		);
	}

	async function handleDelegateTool(params: unknown, ctx: C, signal?: AbortSignal): Promise<ToolResultContent> {
		if (disposed) throw new Error("Trio workflow is no longer active.");
		const current = requirePhase("planning");
		const config = requireConfig();
		if (pendingApproval || transitionLock) {
			throw new Error("A plan approval request is already pending for this workflow.");
		}
		const snapshot = buildApprovedHandoffSnapshot(
			current,
			params as DelegateHandoffParams,
			config,
			newId("plan"),
			now(),
		);
		// Verify the destination model exists before showing the dialog; still never switch before approval.
		resolveRole(ctx, config.executor);

		const planning = current.planning ?? createPlanningState();
		state = { ...current, planning: { ...planning, substate: "ready_for_confirmation" } };
		persistState();
		updateStatus(ctx);

		const token = ++approvalSequence;
		const abortController = new AbortController();
		const pending: PendingApproval = {
			token,
			ownershipEpoch,
			workflowId: current.workflowId!,
			planRevision: planning.planRevision,
			session: host.getSessionIdentity(ctx),
			snapshot,
			abort: abortController,
		};
		pendingApproval = pending;
		const onOuterAbort = () => abortController.abort("run aborted");
		if (signal) {
			if (signal.aborted) abortController.abort("run aborted");
			else signal.addEventListener("abort", onOuterAbort, { once: true });
		}

		const displayText = formatPlanApprovalText(snapshot);
		let response: PlanApprovalResponse;
		try {
			if (!host.hasUI(ctx)) {
				response = { kind: "no_ui" };
			} else {
				response = await host.presentPlanApproval(ctx, snapshot, displayText, abortController.signal);
			}
		} catch (error) {
			if (signal) signal.removeEventListener("abort", onOuterAbort);
			if (pendingApproval?.token === token) {
				invalidatePendingApproval("approval ui error");
				return failClosedApproval(
					ctx,
					`Plan approval UI failed: ${errorText(error)}. The workflow was stopped without executing.`,
					"cancelled",
					"approval_ui_error",
				);
			}
			return staleApprovalResult();
		}
		if (signal) signal.removeEventListener("abort", onOuterAbort);

		if (pendingApproval?.token !== token) return staleApprovalResult();
		if (response === undefined || response === null || typeof response !== "object" || typeof (response as { kind?: unknown }).kind !== "string") {
			return failClosedApproval(
				ctx,
				"Plan approval returned an invalid or empty response; the workflow was stopped without executing.",
				"cancelled",
				"invalid_response",
			);
		}
		if (signal?.aborted || abortController.signal.aborted) {
			return failClosedApproval(
				ctx,
				"Plan approval was aborted; the workflow was stopped without executing.",
				"cancelled",
				"aborted",
			);
		}

		if (response.kind === "cancel") {
			return failClosedApproval(
				ctx,
				"Trio cancelled at plan approval; previous model and tools restored. No execution started.",
				"cancelled",
				"user_cancelled",
			);
		}
		if (response.kind === "no_ui") {
			return failClosedApproval(
				ctx,
				"Trio cannot obtain explicit plan approval without an interactive UI; the workflow was stopped without executing.",
				"cancelled",
				"no_ui",
			);
		}
		if (response.kind === "error") {
			return failClosedApproval(
				ctx,
				`Plan approval UI error: ${response.message ?? "unknown error"}. The workflow was stopped without executing.`,
				"cancelled",
				"approval_ui_error",
			);
		}
		if (response.kind === "invalid") {
			return failClosedApproval(
				ctx,
				`Plan approval returned an invalid response${response.message ? `: ${response.message}` : ""}; the workflow was stopped without executing.`,
				"cancelled",
				"invalid_response",
			);
		}

		if (response.kind === "revise") {
			let feedback: string | undefined;
			try {
				feedback = await host.collectRevisionFeedback(ctx, abortController.signal);
			} catch (error) {
				host.notify(ctx, `Could not collect revision feedback: ${errorText(error)}. The plan remains unapproved.`, "warning");
				feedback = undefined;
			}
			if (pendingApproval?.token !== token) return staleApprovalResult();
			if (signal?.aborted || abortController.signal.aborted) {
				return failClosedApproval(
					ctx,
					"Plan revision was aborted; the workflow was stopped without executing.",
					"cancelled",
					"aborted",
				);
			}
			invalidatePendingApproval("revision recorded");
			const currentState = state;
			if (!currentState?.active || currentState.phase !== "planning" || !currentState.planning) {
				return staleApprovalResult();
			}
			const currentPlanning = currentState.planning;
			const trimmed = feedback?.trim();
			state = {
				...currentState,
				approvedHandoff: undefined,
				planning: {
					...currentPlanning,
					substate: "investigating",
					pendingReply: false,
					replyReceived: false,
					planRevision: currentPlanning.planRevision + 1,
					...(trimmed ? { revisionFeedback: trimmed } : {}),
				},
			};
			if (!trimmed && state.planning) delete state.planning.revisionFeedback;
			persistState();
			updateStatus(ctx);
			host.notify(
				ctx,
				trimmed ? "Plan revision requested; the plan was not approved and execution did not start." : "Plan revision requested without feedback; execution did not start.",
				"info",
			);
			return textResult(
				trimmed
					? `The user chose Revise. The plan was NOT approved and execution did not start. Address this feedback, revisit affected questions with ${PLANNING_TOOLS.round} if needed, then call ${TRANSITION_TOOLS.delegate} again for fresh approval.\n\nFeedback:\n${trimmed}`
					: `The user chose Revise but gave no feedback. The plan was NOT approved and execution did not start. Ask what to change or continue investigating, then request fresh approval.`,
				{
					phase: "planning",
					workflowId: state.workflowId,
					planRevision: state.planning?.planRevision,
					revised: true,
					executed: false,
				},
			);
		}

		if (response.kind !== "approve") {
			return failClosedApproval(
				ctx,
				"Plan approval returned an unrecognized response; the workflow was stopped without executing.",
				"cancelled",
				"invalid_response",
			);
		}

		const validity = checkApprovalStillValid(pending, token, ctx);
		if (!validity.ok) {
			if (pendingApproval?.token === token) {
				invalidatePendingApproval("approval stale");
				resetProposalAfterInvalidation(ctx, validity.reason);
			}
			return staleApprovalResult(`Plan approval could not be completed (${validity.reason}); no execution started.`);
		}
		if (signal?.aborted) {
			return failClosedApproval(
				ctx,
				"Plan approval was aborted; the workflow was stopped without executing.",
				"cancelled",
				"aborted",
			);
		}

		// Check that the effective destination is still the snapshot destination right before switching.
		const configNow = requireConfig();
		if (!sameDestination(destinationFromConfig(configNow), snapshot.destination)) {
			invalidatePendingApproval("destination changed");
			resetProposalAfterInvalidation(ctx, "executor destination changed");
			return staleApprovalResult("The executor destination changed; fresh approval is required and no execution started.");
		}

		// Consume the dialog token; execution is still protected by the pending ownership generation guard.
		const transitionGuard: TransitionGuard = {
			expectedEpoch: pending.ownershipEpoch,
			workflowId: pending.workflowId,
			phase: "planning",
			planRevision: pending.planRevision,
			session: pending.session,
			destination: destinationFromConfig(requireConfig()),
		};
		pendingApproval = undefined;
		approvalSequence += 1;
		const currentState = state!;
		const nextPlanning = currentState.planning ? { ...currentState.planning } : createPlanningState();
		delete nextPlanning.revisionFeedback;
		const nextState: TrioWorkflowState = {
			...currentState,
			active: true,
			phase: "executing",
			approvedHandoff: cloneJson(snapshot),
			planning: { ...nextPlanning, substate: "investigating", pendingReply: false, replyReceived: false },
		};
		const transitionEpoch = transitionGuard.expectedEpoch;
		let abortStopPromise: Promise<void> | undefined;
		const onTransitionAbort = () => {
			if (abortStopPromise) return;
			abortStopPromise = requestWorkflowStop(
				ctx,
				"Plan approval was aborted; the workflow was stopped without executing.",
				{ status: "cancelled", reason: "aborted" },
				"warning",
			);
		};
		if (signal) {
			if (signal.aborted) onTransitionAbort();
			else signal.addEventListener("abort", onTransitionAbort, { once: true });
		}
		try {
			await transitionToState(ctx, nextState, "executing", transitionGuard);
			if (signal?.aborted || abortStopPromise) {
				if (!abortStopPromise) onTransitionAbort();
				await abortStopPromise;
				return textResult("Plan approval was aborted before execution started; the workflow was stopped.", {
					stale: true,
					executed: false,
					phase: "idle",
				}, true);
			}
			if (
				ownershipEpoch !== transitionEpoch ||
				!state?.active ||
				state.phase !== "executing" ||
				state.workflowId !== snapshot.workflowId ||
				state.approvedHandoff?.snapshotId !== snapshot.snapshotId
			) {
				return staleApprovalResult("The workflow changed before execution could start; no execution started.");
			}
			return textResult(formatExecutorHandoff(snapshot), {
				phase: "executing",
				workflowId: snapshot.workflowId,
				planRevision: snapshot.planRevision,
				snapshotId: snapshot.snapshotId,
				destination: snapshot.destination,
				executed: true,
			});
		} catch (error) {
			if (signal?.aborted || abortStopPromise) {
				if (!abortStopPromise) onTransitionAbort();
				await abortStopPromise;
				return textResult("Plan approval was aborted before execution started; the workflow was stopped.", {
					stale: true,
					executed: false,
					phase: "idle",
				}, true);
			}
			if (error instanceof TransitionInterruptedError) {
				return staleApprovalResult("The plan approval transition was interrupted before execution started.");
			}
			if (state?.active && state.workflowId === snapshot.workflowId && state.phase === "planning" && state.planning) {
				const planningState = state.planning;
				state = {
					...state,
					approvedHandoff: undefined,
					planning: {
						...planningState,
						substate: "investigating",
						pendingReply: false,
						replyReceived: false,
						planRevision: planningState.planRevision + 1,
					},
				};
				try {
					persistState();
					updateStatus(ctx);
				} catch (persistError) {
					host.notify(ctx, `Trio could not persist the failed transition state: ${errorText(persistError)}`, "warning");
				}
			}
			host.notify(
				ctx,
				`Could not start execution: ${errorText(error)}. The plan was not executed; fresh confirmation is required.`,
				"error",
			);
			throw error;
		} finally {
			if (signal) signal.removeEventListener("abort", onTransitionAbort);
		}
	}

	async function handleSubmitTool(params: unknown, ctx: C, signal?: AbortSignal): Promise<ToolResultContent> {
		const current = requirePhase("executing");
		const config = requireConfig();
		const approved = validateApprovedHandoff(current, config);
		if (!approved.ok) throw new Error(`Cannot submit work: ${approved.reason}`);
		const input = params as { summary?: unknown; testsRun?: unknown; unresolvedIssues?: unknown };
		const summary = nonBlankParam(input.summary, "summary");
		const testsRun = stringListParam(input.testsRun, "testsRun", { allowEmpty: true });
		const unresolvedIssues =
			input.unresolvedIssues === undefined
				? []
				: stringListParam(input.unresolvedIssues, "unresolvedIssues", { allowEmpty: true });
		const nextState: TrioWorkflowState = { ...current };
		const aborted = await transitionFromTool(ctx, nextState, "reviewing", signal);
		if (aborted) return aborted;
		return textResult(
			`Executor submitted work for review.\n\nSummary:\n${summary}\n\nValidation:\n${
				testsRun.length ? testsRun.map((test) => `- ${test}`).join("\n") : "- None reported"
			}${unresolvedIssues.length ? `\n\nUnresolved issues:\n${unresolvedIssues.map((issue) => `- ${issue}`).join("\n")}` : ""}`,
			{
				phase: "reviewing",
				reviewRound: state?.reviewRound ?? 0,
				snapshotId: approved.handoff.snapshotId,
			},
		);
	}

	async function handleRequestChangesTool(params: unknown, ctx: C, signal?: AbortSignal): Promise<ToolResultContent> {
		const current = requirePhase("reviewing");
		const config = requireConfig();
		const approved = validateApprovedHandoff(current, config);
		if (!approved.ok) throw new Error(`Cannot request changes: ${approved.reason}`);
		const input = params as { issues?: unknown; requiredChanges?: unknown; newScope?: unknown };
		const issues = stringListParam(input.issues, "issues");
		const requiredChanges = stringListParam(input.requiredChanges, "requiredChanges");
		if (input.newScope !== undefined && typeof input.newScope !== "boolean") {
			throw new Error("newScope must be a boolean");
		}
		const newScope = input.newScope === true;
		if (config.maxReviewRounds !== undefined && current.reviewRound >= config.maxReviewRounds) {
			return stopNotApproved(ctx, current, issues, requiredChanges);
		}

		if (newScope) {
			const planning = current.planning ?? createPlanningState();
			const feedback = `Review requested changes outside the approved scope.\nIssues:\n${issues
				.map((issue) => `- ${issue}`)
				.join("\n")}\nRequired changes:\n${requiredChanges.map((change) => `- ${change}`).join("\n")}`;
			const nextState: TrioWorkflowState = {
				...current,
				approvedHandoff: undefined,
				planning: {
					...planning,
					substate: "investigating",
					pendingReply: false,
					replyReceived: false,
					planRevision: planning.planRevision + 1,
					revisionFeedback: feedback,
				},
			};
			const aborted = await transitionFromTool(ctx, nextState, "planning", signal);
			if (aborted) return aborted;
			host.notify(ctx, "Review requested new scope; Trio returned to planning for fresh approval.", "info");
			return textResult(
				`Review requested changes that require new scope. Execution did not resume; Trio returned to planning for fresh user approval. Revisit the plan and questions, then call ${TRANSITION_TOOLS.delegate} for a fresh approval dialog.\n\n${feedback}`,
				{
					phase: "planning",
					workflowId: nextState.workflowId,
					planRevision: nextState.planning?.planRevision,
					newScope: true,
					executed: false,
				},
			);
		}

		const nextState: TrioWorkflowState = { ...current, reviewRound: current.reviewRound + 1 };
		const aborted = await transitionFromTool(ctx, nextState, "executing", signal);
		if (aborted) return aborted;
		return textResult(
			`Review requested another implementation pass within the previously approved scope. The approved plan snapshot remains in force; address every required change, re-run validation, then call ${TRANSITION_TOOLS.submit}.\n\nIssues:\n${issues
				.map((issue) => `- ${issue}`)
				.join("\n")}\n\nRequired changes:\n${requiredChanges.map((change) => `- ${change}`).join("\n")}`,
			{
				phase: "executing",
				reviewRound: state?.reviewRound ?? 0,
				snapshotId: approved.handoff.snapshotId,
				newScope: false,
			},
		);
	}

	async function handleApproveTool(params: unknown, ctx: C, signal?: AbortSignal): Promise<ToolResultContent> {
		const current = requirePhase("reviewing");
		const config = requireConfig();
		const approved = validateApprovedHandoff(current, config);
		if (!approved.ok) throw new Error(`Cannot approve work: ${approved.reason}`);
		const input = params as { summary?: unknown; remainingConcerns?: unknown };
		const summary = nonBlankParam(input.summary, "summary");
		const remainingConcerns =
			input.remainingConcerns === undefined
				? []
				: stringListParam(input.remainingConcerns, "remainingConcerns", { allowEmpty: true });
		const nextState: TrioWorkflowState = { ...current };
		const aborted = await transitionFromTool(ctx, nextState, "finalizing", signal);
		if (aborted) return aborted;
		return textResult(
			`Review approved. Now provide the final response to the user.\n\nReview conclusion:\n${summary}${
				remainingConcerns.length ? `\n\nRemaining concerns:\n${remainingConcerns.map((concern) => `- ${concern}`).join("\n")}` : ""
			}`,
			{
				phase: "finalizing",
				reviewRound: state?.reviewRound ?? 0,
				snapshotId: approved.handoff.snapshotId,
			},
		);
	}

	function handleToolCall(event: ToolCallEventLike, ctx: C): ToolCallBlock | undefined {
		if (!event || typeof event.toolName !== "string") return undefined;
		const name = event.toolName;
		if (hardBlockTools) {
			return { block: true, reason: "Trio is stopping and restoring the previous state; tool calls are blocked until restoration finishes." };
		}
		if (state?.active) {
			const modelCheck = checkActiveRoleModel(ctx, state);
			if (!modelCheck.ok) {
				void requestWorkflowStop(
					ctx,
					modelDriftStopMessage(modelCheck.reason),
					{ status: "cancelled", reason: "model_drift" },
					"warning",
				);
				return {
					block: true,
					reason: `Tool ${name} blocked: ${modelCheck.reason}. Trio stopped and requires fresh plan confirmation.`,
				};
			}
		}
		if (isTrioControlTool(name)) {
			if (event.parentToolCallId) {
				return { block: true, reason: `${name} cannot be invoked through another tool.` };
			}
			if (!state?.active) {
				return { block: true, reason: "Trio controls are inactive while Trio is idle." };
			}
			const expected = controlPhase(name);
			if (expected !== state.phase) {
				return {
					block: true,
					reason: `${name} is only valid during the ${expected ?? "appropriate"} phase (current phase: ${state.phase}).`,
				};
			}
			const count = countToolCallsInResponse(host.readBranchEntries(ctx), event.toolCallId);
			if (count !== undefined && count > 1) {
				return {
					block: true,
					reason: `${name} must be the only tool call in its response. Finish the other calls, then retry the transition alone.`,
				};
			}
			return undefined;
		}
		if (!state?.active) return undefined;
		const available = host.getAllTools();
		// Pi also permits active dispatchers to call deferred tools not declared directly.
		if (event.parentToolCallId && available.some((tool) => tool.name === name &&
			(tool.exposure === "codemode" || tool.exposure === "deferred"))) return undefined;
		const allowed = getToolsForPhase(state.phase, state.original.tools, available);
		if (!allowed.includes(name)) {
			return {
				block: true,
				reason: `Tool ${name} is not permitted during Trio's ${state.phase} phase. Only originally authorized tools allowed for this phase are available; missing permissions are a blocker to explain, not a reason to grant them.`,
			};
		}
		return undefined;
	}

	function handleContext(messages: ContextMessageLike[], ctx?: C): { messages: ContextMessageLike[] } | undefined {
		if (!state?.active || hardBlockTools || workflowStopping) return undefined;
		const config = host.getConfig();
		if (!config) return undefined;
		const modelCheck = checkActiveRoleModel(ctx as C, state);
		if (!modelCheck.ok) {
			void requestWorkflowStop(
				ctx as C,
				modelDriftStopMessage(modelCheck.reason),
				{ status: "cancelled", reason: "model_drift" },
				"warning",
			);
			return undefined;
		}
		reassertActiveTools();
		let output = messages;
		const phaseKey = `${state.workflowId ?? "legacy"}:${state.phase}:${state.reviewRound}`;
		if (phaseKey !== announcedPhaseKey) {
			const instructions = getPhaseInstructions(state, config);
			if (instructions) {
				announcedPhaseKey = phaseKey;
				output = [
					...output,
					{
						role: "custom",
						customType: "trio-phase",
						content: instructions,
						display: false,
						timestamp: now(),
					},
				];
			}
		}
		if (state.phase === "planning") {
			const reminder = formatPlanningStateReminder(state);
			if (reminder) {
				output = [
					...output,
					{
						role: "custom",
						customType: "trio-planning-state",
						content: reminder,
						display: false,
						timestamp: now(),
					},
				];
			}
		}
		return output === messages ? undefined : { messages: output };
	}

	async function handleBeforeAgentStart(event: { messageType?: string; prompt?: string }, ctx: C): Promise<void> {
		if (!state?.active || hardBlockTools || workflowStopping) return;
		const modelCheck = checkActiveRoleModel(ctx, state);
		if (!modelCheck.ok) {
			await requestWorkflowStop(
				ctx,
				modelDriftStopMessage(modelCheck.reason),
				{ status: "cancelled", reason: "model_drift" },
				"warning",
			);
			return;
		}
		reassertActiveTools();
		if (
			state.phase === "planning" &&
			state.planning &&
			event.messageType === "user" &&
			state.planning.pendingReply &&
			!state.planning.replyReceived
		) {
			state = { ...state, planning: markUserReplyReceived(state.planning) };
			persistState();
			updateStatus(ctx);
		}
	}

	function handleCompaction(): void {
		announcedPhaseKey = undefined;
	}

	async function handleAgentEnd(ctx: C): Promise<void> {
		if (state?.active && state.phase === "finalizing") {
			await requestWorkflowStop(ctx, undefined, { status: "completed" }, "info", false);
		}
	}

	async function handleModelChange(ctx: C): Promise<void> {
		const actual = host.getActiveModel(ctx);
		if (actual && expectedModelTarget && sameModelReference(actual, expectedModelTarget)) return;
		if (!state?.active) return;
		if (pendingApproval) {
			invalidatePendingApproval("model changed");
			if (state.phase === "planning") {
				resetProposalAfterInvalidation(ctx, "the model changed while approval was pending");
				return;
			}
		}
		const modelCheck = checkActiveRoleModel(ctx, state);
		if (modelCheck.ok) return;
		await requestWorkflowStop(
			ctx,
			modelDriftStopMessage(modelCheck.reason),
			{ status: "cancelled", reason: "model_drift" },
			"warning",
		);
	}

	function handleSessionChange(reason: string): void {
		beginOwnershipChange(reason);
		invalidatePendingApproval(reason);
	}

	function handleSessionShutdown(): void {
		disposed = true;
		beginOwnershipChange("session shutdown");
		invalidatePendingApproval("session shutdown");
		hardBlockTools = true;
		workflowStopping = true;
	}

	async function activateRestoredPlanning(ctx: C, token: TransitionToken): Promise<void> {
		if (!state?.active) return;
		const config = requireConfig();
		const previousModel = host.getActiveModel(ctx);
		const previousThinking = host.getThinkingLevel();
		const previousTools = host.getActiveTools();
		try {
			await selectRole(ctx, config.planner, token);
			if (!isTransitionCurrent(token)) {
				throw new TransitionInterruptedError(token.cancelled ?? "restore interrupted");
			}
			activateToolsForPhase("planning");
			if (!isTransitionCurrent(token)) {
				throw new TransitionInterruptedError(token.cancelled ?? "restore interrupted");
			}
			persistState();
			updateStatus(ctx);
		} catch (error) {
			if (isTransitionCurrent(token)) {
				const failures = await restoreModelThinkingTools(ctx, previousModel, previousThinking, previousTools);
				try {
					updateStatus(ctx);
				} catch (statusError) {
					failures.push(`status: ${errorText(statusError)}`);
				}
				if (failures.length > 0) {
					host.notify(ctx, `Trio restore failed and some state could not be restored: ${failures.join("; ")}`, "error");
				}
			}
			throw error;
		}
	}

	async function restoreFromBranch(ctx: C, reason: string): Promise<void> {
		beginOwnershipChange(reason);
		invalidatePendingApproval(reason);
		if (activeStopPromise) {
			try {
				await activeStopPromise;
			} catch {
				// A failed restoration is reported by the stop itself; continue reloading the branch.
			}
		}
		disposed = false;
		workflowStopping = false;
		hardBlockTools = false;
		announcedPhaseKey = undefined;
		await withHostLock(async () => {
			const activeBeforeRegistration = host.getActiveTools();
			const saved = readLatestWorkflowState(host.readBranchEntries(ctx));
			if (!saved) {
				if (state?.active) {
					const availableNames = new Set(
						host
							.getAllTools()
							.filter((tool) => tool.exposure !== "hidden")
							.map((tool) => tool.name),
					);
					const currentAllowed = new Set(
						activeBeforeRegistration.filter((name) => !isTrioControlTool(name) && availableNames.has(name)),
					);
					state = {
						...state,
						original: {
							...state.original,
							tools: state.original.tools.filter((name) => currentAllowed.has(name)),
						},
					};
					beginOwnershipChange(reason);
					invalidatePendingApproval(reason);
					hardBlockTools = true;
					workflowStopping = true;
					state = { ...state, active: false, phase: "idle", approvedHandoff: undefined };
					try {
						await restoreOriginalState(ctx, "Trio branch/session changed; the workflow is now idle.");
					} finally {
						hardBlockTools = false;
						workflowStopping = false;
					}
				} else {
					state = undefined;
					const currentTools = host.getActiveTools();
					const filtered = currentTools.filter((name) => !isTrioControlTool(name));
					if (filtered.length !== currentTools.length) host.setActiveTools(filtered);
					host.setStatus(ctx, undefined);
				}
				return;
			}
			host.ensureToolsRegistered();
			const prepared = prepareRestoredWorkflowState(saved, {
				currentActiveTools: activeBeforeRegistration,
				availableTools: host.getAllTools() as AvailableTool[],
				newWorkflowId: newId("workflow"),
			});
			state = prepared.state;
			if (!state?.active) {
				const currentTools = host.getActiveTools();
				const filtered = currentTools.filter((name) => !isTrioControlTool(name));
				if (filtered.length !== currentTools.length) host.setActiveTools(filtered);
				host.setStatus(ctx, undefined);
				return;
			}
			const token = beginTransition("restore-planning");
			try {
				await activateRestoredPlanning(ctx, token);
				if (!isTransitionCurrent(token)) {
					throw new TransitionInterruptedError(token.cancelled ?? "restore interrupted");
				}
				if (prepared.notice) host.notify(ctx, prepared.notice, "warning");
			} catch (error) {
				const stillCurrent = isTransitionCurrent(token);
				endTransition(token);
				if (!stillCurrent || error instanceof TransitionInterruptedError) {
					return;
				}
				host.notify(
					ctx,
					`Could not restore Trio workflow: ${errorText(error)}. The workflow was stopped and previous state restored where possible.`,
					"error",
				);
				beginOwnershipChange("restore failed");
				invalidatePendingApproval("restore failed");
				hardBlockTools = true;
				workflowStopping = true;
				state = { ...state, active: false, phase: "idle", approvedHandoff: undefined };
				try {
					await restoreOriginalState(ctx, undefined, { status: "cancelled", reason: "restore_failed" });
				} finally {
					hardBlockTools = false;
					workflowStopping = false;
				}
				return;
			}
			endTransition(token);
		});
	}

	async function handleSessionStart(ctx: C): Promise<void> {
		await restoreFromBranch(ctx, "session started");
	}

	async function handleSessionTree(ctx: C): Promise<void> {
		await restoreFromBranch(ctx, "branch changed");
	}

	return {
		startWorkflow,
		stopWorkflow,
		handlePlanRoundTool,
		handlePlanResolveTool,
		handleDelegateTool,
		handleSubmitTool,
		handleRequestChangesTool,
		handleApproveTool,
		handleToolCall,
		handleContext,
		handleBeforeAgentStart,
		handleCompaction,
		handleAgentEnd,
		handleModelChange,
		handleSessionChange,
		handleSessionShutdown,
		handleSessionStart,
		handleSessionTree,
		invalidatePendingApproval,
		reassertActiveTools,
		getState: () => state,
	};
}
