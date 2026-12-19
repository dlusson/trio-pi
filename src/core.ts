export const TRIO_STATE_ENTRY = "trio-workflow";
export const TRIO_STATE_VERSION = 2;
export const TRIO_SESSION_CONFIG_ENTRY = "trio-session-config";
export const TRIO_SESSION_CONFIG_VERSION = 1;

export const TRANSITION_TOOLS = {
	delegate: "trio_delegate_to_executor",
	submit: "trio_submit_for_review",
	revise: "trio_request_changes",
	approve: "trio_approve",
} as const;

export const PLANNING_TOOLS = {
	round: "trio_plan_round",
	resolve: "trio_plan_resolve",
} as const;

export type TransitionToolName = (typeof TRANSITION_TOOLS)[keyof typeof TRANSITION_TOOLS];
export type PlanningToolName = (typeof PLANNING_TOOLS)[keyof typeof PLANNING_TOOLS];
export type TrioControlToolName = TransitionToolName | PlanningToolName;
export type TrioPhase = "idle" | "planning" | "executing" | "reviewing" | "finalizing";
export type PlanningSubstate = "investigating" | "awaiting_answers" | "ready_for_confirmation";
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const ALL_CONTROL_TOOL_NAMES: readonly string[] = [
	...Object.values(TRANSITION_TOOLS),
	...Object.values(PLANNING_TOOLS),
];
const CONTROL_TOOL_NAMES = new Set<string>(ALL_CONTROL_TOOL_NAMES);

export interface TrioRoleConfig {
	provider: string;
	model: string;
	thinkingLevel?: ThinkingLevel;
	systemPrompt?: string;
}

export interface TrioConfig {
	planner: TrioRoleConfig;
	executor: TrioRoleConfig;
	reviewer: TrioRoleConfig;
	maxReviewRounds?: number;
}

export interface TrioRoleConfigPatch {
	provider?: string;
	model?: string;
	thinkingLevel?: ThinkingLevel | null;
	systemPrompt?: string | null;
}

export interface TrioConfigPatch {
	planner?: TrioRoleConfigPatch;
	executor?: TrioRoleConfigPatch;
	reviewer?: TrioRoleConfigPatch;
	maxReviewRounds?: number | null;
}

export interface ModelReference {
	provider: string;
	model: string;
}

export interface OriginalSessionState {
	model?: ModelReference;
	thinkingLevel: ThinkingLevel;
	tools: string[];
}

export interface PlanningQuestion {
	id: string;
	title: string;
	question: string;
	recommendation: string;
	dependsOn: string[];
}

export interface SettledDecision {
	id: string;
	title: string;
	decision: string;
	round: number;
}

export interface PlanningState {
	substate: PlanningSubstate;
	round: number;
	openQuestions: PlanningQuestion[];
	decisions: SettledDecision[];
	planRevision: number;
	pendingReply: boolean;
	replyReceived: boolean;
	revisionFeedback?: string;
}

export interface PlanDestination {
	provider: string;
	model: string;
	thinkingLevel?: ThinkingLevel;
}

export interface HandoffDecision {
	questionId?: string;
	title?: string;
	decision: string;
}

export interface ApprovedHandoff {
	snapshotId: string;
	workflowId: string;
	planRevision: number;
	destination: PlanDestination;
	task: string;
	scope: string;
	exclusions: string[];
	decisions: HandoffDecision[];
	constraints: string[];
	steps: string[];
	relevantFiles: string[];
	acceptanceCriteria: string[];
	approvedAt?: number;
}

export interface TrioOutcome {
	status: "completed" | "cancelled" | "not_approved";
	reason?: string;
	findings?: string[];
	requiredChanges?: string[];
	reviewRound?: number;
}

export interface TrioWorkflowState {
	version: 1 | 2;
	active: boolean;
	phase: TrioPhase;
	task: string;
	reviewRound: number;
	original: OriginalSessionState;
	workflowId?: string;
	planning?: PlanningState;
	approvedHandoff?: ApprovedHandoff;
	outcome?: TrioOutcome;
}

export interface ToolSourceInfo {
	source?: string;
	path?: string;
}

export interface ToolPolicyInfo {
	name: string;
	sourceInfo?: ToolSourceInfo;
	exposure?: string;
	reachesTools?: unknown;
}

export type AvailableTool = string | ToolPolicyInfo;

const THINKING_LEVELS = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const PHASES = new Set<TrioPhase>(["idle", "planning", "executing", "reviewing", "finalizing"]);
const PLANNING_SUBSTATES = new Set<PlanningSubstate>(["investigating", "awaiting_answers", "ready_for_confirmation"]);
const QUESTION_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const RESOLVE_STATUSES = new Set<ResolveQuestionUpdate["status"]>(["answered", "unanswered", "obsolete"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonBlankString(value: unknown, label: string): string {
	if (typeof value !== "string" || value.trim() === "") throw new Error(`${label} must be a non-empty string`);
	return value.trim();
}

function stringArray(value: unknown, label: string, options: { allowEmpty?: boolean } = {}): string[] {
	if (!Array.isArray(value)) throw new Error(`${label} must be an array of strings`);
	const result = value.map((entry, index) => nonBlankString(entry, `${label}[${index}]`));
	if (!options.allowEmpty && result.length === 0) throw new Error(`${label} must not be empty`);
	return result;
}

function normalizeSpace(value: string): string {
	return value.trim().replace(/\s+/g, " ");
}

function cloneJson<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

function deepFreeze<T>(value: T): T {
	if (value && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
	}
	return value;
}

export function isTrioControlTool(name: string): boolean {
	return CONTROL_TOOL_NAMES.has(name);
}

function hasUnsafeControl(value: string, options: { allowNewline?: boolean } = {}): boolean {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code === 0x0a && options.allowNewline) continue;
		if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return true;
	}
	return false;
}

function assertSafeIdentifier(value: string, label: string): string {
	if (hasUnsafeControl(value)) {
		throw new Error(`${label} must not contain terminal escape or control characters`);
	}
	return value;
}

function consumeCsiSequence(text: string, start: number): number {
	let index = start;
	while (index < text.length) {
		const code = text.charCodeAt(index);
		index += 1;
		if (code >= 0x40 && code <= 0x7e) return index;
	}
	return text.length;
}

function consumeControlString(text: string, start: number): number {
	let index = start;
	while (index < text.length) {
		const code = text.charCodeAt(index);
		if (code === 0x07) return index + 1;
		if (code === 0x9c) return index + 1;
		if (code === 0x1b && text[index + 1] === "\\") return index + 2;
		index += 1;
	}
	return text.length;
}

/**
 * Canonical display/handoff text: removes terminal escape/control metadata while keeping
 * ordinary text, indentation (tabs expand to four spaces) and line breaks. The same function
 * is used before freezing approved handoffs and again at terminal presentation boundaries.
 */
export function sanitizeHandoffText(value: string): string {
	const normalized = value.replace(/\r\n?/g, "\n");
	let output = "";
	let index = 0;
	while (index < normalized.length) {
		const code = normalized.codePointAt(index)!;
		const char = String.fromCodePoint(code);
		if (code === 0x1b) {
			const next = normalized[index + 1];
			if (next === "[") {
				index = consumeCsiSequence(normalized, index + 2);
				continue;
			}
			if (next === "]" || next === "P" || next === "X" || next === "^" || next === "_") {
				index = consumeControlString(normalized, index + 2);
				continue;
			}
			let end = index + 1;
			while (end < normalized.length) {
				const nextCode = normalized.charCodeAt(end);
				if (nextCode >= 0x20 && nextCode <= 0x2f) {
					end += 1;
					continue;
				}
				if (nextCode >= 0x30 && nextCode <= 0x7e) end += 1;
				break;
			}
			index = Math.max(index + 1, end);
			continue;
		}
		if (code === 0x9b) {
			index = consumeCsiSequence(normalized, index + 1);
			continue;
		}
		if (code === 0x90 || code === 0x98 || code === 0x9d || code === 0x9e || code === 0x9f) {
			index = consumeControlString(normalized, index + 1);
			continue;
		}
		if (char === "\n") {
			output += "\n";
			index += 1;
			continue;
		}
		if (char === "\t") {
			output += "    ";
			index += 1;
			continue;
		}
		if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
			index += 1;
			continue;
		}
		output += char;
		index += char.length;
	}
	return output;
}

function sanitizedNonBlankString(value: unknown, label: string): string {
	const raw = nonBlankString(value, label);
	const safe = sanitizeHandoffText(raw);
	if (safe.trim() === "") throw new Error(`${label} must contain visible text after removing terminal control sequences`);
	return safe;
}

function sanitizedStringArray(
	value: unknown,
	label: string,
	options: { allowEmpty?: boolean } = {},
): string[] {
	const raw = stringArray(value, label, options);
	return raw.map((entry, index) => sanitizedNonBlankString(entry, `${label}[${index}]`));
}

function readRoleConfig(value: unknown, fallback: TrioRoleConfig | undefined, label: string): TrioRoleConfig {
	if (value !== undefined && !isRecord(value)) throw new Error(`${label} must be an object`);
	const role = value ?? {};
	const provider = role.provider ?? fallback?.provider;
	const model = role.model ?? fallback?.model;
	const thinkingLevel = role.thinkingLevel ?? fallback?.thinkingLevel;
	const systemPrompt = role.systemPrompt ?? fallback?.systemPrompt;

	if (typeof provider !== "string" || provider.trim() === "") {
		throw new Error(`${label}.provider must be a non-empty string`);
	}
	if (typeof model !== "string" || model.trim() === "") {
		throw new Error(`${label}.model must be a non-empty string`);
	}
	assertSafeIdentifier(provider, `${label}.provider`);
	assertSafeIdentifier(model, `${label}.model`);
	if (thinkingLevel !== undefined && (typeof thinkingLevel !== "string" || !THINKING_LEVELS.has(thinkingLevel as ThinkingLevel))) {
		throw new Error(`${label}.thinkingLevel must be one of ${Array.from(THINKING_LEVELS).join(", ")}`);
	}
	if (systemPrompt !== undefined && typeof systemPrompt !== "string") {
		throw new Error(`${label}.systemPrompt must be a string`);
	}

	return {
		provider: provider.trim(),
		model: model.trim(),
		...(thinkingLevel === undefined ? {} : { thinkingLevel: thinkingLevel as ThinkingLevel }),
		...(systemPrompt === undefined ? {} : { systemPrompt }),
	};
}

export function mergeTrioConfig(base: TrioConfig | undefined, value: unknown, source: string): TrioConfig {
	if (!isRecord(value)) throw new Error(`${source} must contain a JSON object`);

	const maxReviewRounds = value.maxReviewRounds ?? base?.maxReviewRounds;
	if (
		maxReviewRounds !== undefined &&
		(!Number.isInteger(maxReviewRounds) || (maxReviewRounds as number) < 0 || (maxReviewRounds as number) > 20)
	) {
		throw new Error(`${source}.maxReviewRounds must be an integer between 0 and 20`);
	}

	return {
		planner: readRoleConfig(value.planner, base?.planner, `${source}.planner`),
		executor: readRoleConfig(value.executor, base?.executor, `${source}.executor`),
		reviewer: readRoleConfig(value.reviewer, base?.reviewer, `${source}.reviewer`),
		...(maxReviewRounds === undefined ? {} : { maxReviewRounds: maxReviewRounds as number }),
	};
}

function normalizeSessionRolePatch(value: unknown, label: string): TrioRoleConfigPatch {
	if (!isRecord(value)) throw new Error(`${label} must be an object`);
	const result: TrioRoleConfigPatch = {};
	if (value.provider !== undefined) {
		if (typeof value.provider !== "string" || value.provider.trim() === "") {
			throw new Error(`${label}.provider must be a non-empty string`);
		}
		result.provider = assertSafeIdentifier(value.provider.trim(), `${label}.provider`);
	}
	if (value.model !== undefined) {
		if (typeof value.model !== "string" || value.model.trim() === "") {
			throw new Error(`${label}.model must be a non-empty string`);
		}
		result.model = assertSafeIdentifier(value.model.trim(), `${label}.model`);
	}
	if (value.thinkingLevel !== undefined) {
		if (value.thinkingLevel === null) {
			result.thinkingLevel = null;
		} else if (typeof value.thinkingLevel === "string" && THINKING_LEVELS.has(value.thinkingLevel as ThinkingLevel)) {
			result.thinkingLevel = value.thinkingLevel as ThinkingLevel;
		} else {
			throw new Error(`${label}.thinkingLevel must be one of ${Array.from(THINKING_LEVELS).join(", ")} or null`);
		}
	}
	if (value.systemPrompt !== undefined) {
		if (value.systemPrompt === null) {
			result.systemPrompt = null;
		} else if (typeof value.systemPrompt === "string") {
			result.systemPrompt = value.systemPrompt;
		} else {
			throw new Error(`${label}.systemPrompt must be a string or null`);
		}
	}
	return result;
}

export function normalizeSessionConfigPatch(value: unknown, source = "session config"): TrioConfigPatch {
	if (!isRecord(value)) throw new Error(`${source} must contain a JSON object`);
	const result: TrioConfigPatch = {};
	for (const role of ["planner", "executor", "reviewer"] as const) {
		if (value[role] === undefined) continue;
		const rolePatch = normalizeSessionRolePatch(value[role], `${source}.${role}`);
		if (Object.keys(rolePatch).length > 0) result[role] = rolePatch;
	}
	if (value.maxReviewRounds !== undefined) {
		if (value.maxReviewRounds === null) {
			result.maxReviewRounds = null;
		} else if (
			Number.isInteger(value.maxReviewRounds) &&
			(value.maxReviewRounds as number) >= 0 &&
			(value.maxReviewRounds as number) <= 20
		) {
			result.maxReviewRounds = value.maxReviewRounds as number;
		} else {
			throw new Error(`${source}.maxReviewRounds must be an integer between 0 and 20 or null`);
		}
	}
	return result;
}

export function hasSessionConfigOverrides(patch: TrioConfigPatch): boolean {
	return Object.keys(patch).length > 0;
}

function applySessionRolePatch(base: TrioRoleConfig, patch: TrioRoleConfigPatch | undefined): TrioRoleConfig {
	if (!patch) return { ...base };
	const provider = patch.provider ?? base.provider;
	const model = patch.model ?? base.model;
	const thinkingLevel = patch.thinkingLevel === null ? undefined : (patch.thinkingLevel ?? base.thinkingLevel);
	const systemPrompt = patch.systemPrompt === null ? undefined : (patch.systemPrompt ?? base.systemPrompt);
	return {
		provider,
		model,
		...(thinkingLevel === undefined ? {} : { thinkingLevel }),
		...(systemPrompt === undefined ? {} : { systemPrompt }),
	};
}

export function applySessionConfig(base: TrioConfig, value: unknown): TrioConfig {
	const patch = normalizeSessionConfigPatch(value, "session config");
	const maxReviewRounds =
		patch.maxReviewRounds === null ? undefined : (patch.maxReviewRounds ?? base.maxReviewRounds);
	return {
		planner: applySessionRolePatch(base.planner, patch.planner),
		executor: applySessionRolePatch(base.executor, patch.executor),
		reviewer: applySessionRolePatch(base.reviewer, patch.reviewer),
		...(maxReviewRounds === undefined ? {} : { maxReviewRounds }),
	};
}

function normalizeAvailableTools(availableTools: AvailableTool[]): Map<string, ToolPolicyInfo> {
	const map = new Map<string, ToolPolicyInfo>();
	for (const entry of availableTools) {
		const info: ToolPolicyInfo | undefined = typeof entry === "string" ? { name: entry } : entry;
		if (!info || typeof info.name !== "string" || info.name === "") continue;
		if (info.exposure === "hidden") continue;
		map.set(info.name, info);
	}
	return map;
}

export function getToolsForPhase(
	phase: TrioPhase,
	originalTools: string[],
	availableTools: AvailableTool[],
): string[] {
	const available = normalizeAvailableTools(availableTools);
	const originalWithoutControls = [...new Set(originalTools)].filter((name) => !CONTROL_TOOL_NAMES.has(name));
	const nonTrioAvailable = originalWithoutControls.filter((name) => available.has(name));
	const controlsAvailable = (names: string[]) => names.filter((name) => available.has(name));

	if (phase === "idle") return nonTrioAvailable;

	if (phase === "executing") {
		return [...nonTrioAvailable, ...controlsAvailable([TRANSITION_TOOLS.submit])];
	}

	// Pi owns ordinary tool permissions (including extension overrides). Only Trio's
	// own workflow controls change between phases.
	if (phase === "planning") {
		return [
			...nonTrioAvailable,
			...controlsAvailable([PLANNING_TOOLS.round, PLANNING_TOOLS.resolve, TRANSITION_TOOLS.delegate]),
		];
	}
	if (phase === "reviewing") {
		return [...nonTrioAvailable, ...controlsAvailable([TRANSITION_TOOLS.revise, TRANSITION_TOOLS.approve])];
	}
	return nonTrioAvailable;
}

export function createPlanningState(): PlanningState {
	return {
		substate: "investigating",
		round: 0,
		openQuestions: [],
		decisions: [],
		planRevision: 0,
		pendingReply: false,
		replyReceived: false,
	};
}

function normalizeQuestion(value: unknown, label: string): PlanningQuestion | undefined {
	try {
		if (!isRecord(value)) return undefined;
		const id = nonBlankString(value.id, `${label}.id`);
		if (!QUESTION_ID_PATTERN.test(id)) return undefined;
		const title = nonBlankString(value.title, `${label}.title`);
		const question = nonBlankString(value.question, `${label}.question`);
		const recommendation = nonBlankString(value.recommendation, `${label}.recommendation`);
		const dependsOn = value.dependsOn === undefined ? [] : stringArray(value.dependsOn, `${label}.dependsOn`, { allowEmpty: true });
		return { id, title, question, recommendation, dependsOn: [...new Set(dependsOn)] };
	} catch {
		return undefined;
	}
}

function normalizeDecision(value: unknown, label: string): SettledDecision | undefined {
	try {
		if (!isRecord(value)) return undefined;
		const id = nonBlankString(value.id, `${label}.id`);
		if (!QUESTION_ID_PATTERN.test(id)) return undefined;
		const title = nonBlankString(value.title, `${label}.title`);
		const decision = nonBlankString(value.decision, `${label}.decision`);
		if (!Number.isInteger(value.round) || (value.round as number) < 0) return undefined;
		return { id, title, decision, round: value.round as number };
	} catch {
		return undefined;
	}
}

export function normalizePlanningState(value: unknown): PlanningState | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.substate !== "string" || !PLANNING_SUBSTATES.has(value.substate as PlanningSubstate)) return undefined;
	if (!Number.isInteger(value.round) || (value.round as number) < 0) return undefined;
	if (!Number.isInteger(value.planRevision) || (value.planRevision as number) < 0) return undefined;
	if (typeof value.pendingReply !== "boolean" || typeof value.replyReceived !== "boolean") return undefined;
	if (!Array.isArray(value.openQuestions) || !Array.isArray(value.decisions)) return undefined;
	if (value.revisionFeedback !== undefined && typeof value.revisionFeedback !== "string") return undefined;

	const openQuestions: PlanningQuestion[] = [];
	const ids = new Set<string>();
	for (const [index, entry] of value.openQuestions.entries()) {
		const question = normalizeQuestion(entry, `planning.openQuestions[${index}]`);
		if (!question || ids.has(question.id)) return undefined;
		ids.add(question.id);
		openQuestions.push(question);
	}
	const decisions: SettledDecision[] = [];
	for (const [index, entry] of value.decisions.entries()) {
		const decision = normalizeDecision(entry, `planning.decisions[${index}]`);
		if (!decision || ids.has(decision.id)) return undefined;
		ids.add(decision.id);
		decisions.push(decision);
	}

	return {
		substate: value.substate as PlanningSubstate,
		round: value.round as number,
		openQuestions,
		decisions,
		planRevision: value.planRevision as number,
		pendingReply: value.pendingReply,
		replyReceived: value.replyReceived,
		...(value.revisionFeedback === undefined ? {} : { revisionFeedback: value.revisionFeedback }),
	};
}

export interface QuestionInput {
	id: string;
	title: string;
	question: string;
	recommendation: string;
	dependsOn?: string[];
}

function clonePlanning(planning: PlanningState): PlanningState {
	return cloneJson(planning);
}

export function applyQuestionRound(planning: PlanningState, questions: QuestionInput[]): PlanningState {
	const next = clonePlanning(planning);
	if (next.pendingReply) {
		throw new Error(
			"An interview round is already awaiting the user's reply. Wait for the user, then record their reply with trio_plan_resolve before asking another round.",
		);
	}
	if (!Array.isArray(questions) || questions.length === 0) {
		throw new Error("An interview round must contain at least one question.");
	}

	const normalized: PlanningQuestion[] = [];
	const roundIds = new Set<string>();
	for (const [index, raw] of questions.entries()) {
		const label = `questions[${index}]`;
		if (!isRecord(raw)) throw new Error(`${label} must be an object`);
		const id = nonBlankString(raw.id, `${label}.id`);
		if (!QUESTION_ID_PATTERN.test(id)) {
			throw new Error(`${label}.id must start with a letter and contain only letters, digits, "_" or "-"`);
		}
		if (roundIds.has(id)) throw new Error(`Duplicate question id in round: ${id}`);
		const title = nonBlankString(raw.title, `${label}.title`);
		const question = nonBlankString(raw.question, `${label}.question`);
		const recommendation = nonBlankString(raw.recommendation, `${label}.recommendation`);
		const dependsOn =
			raw.dependsOn === undefined ? [] : stringArray(raw.dependsOn, `${label}.dependsOn`, { allowEmpty: true });
		roundIds.add(id);
		normalized.push({ id, title, question, recommendation, dependsOn: [...new Set(dependsOn)] });
	}

	const existingOpenIds = new Set(next.openQuestions.map((question) => question.id));
	const settledIds = new Set(next.decisions.map((decision) => decision.id));
	for (const id of roundIds) {
		if (settledIds.has(id)) {
			throw new Error(
				`Question ${id} is already settled; revise a settled answer with trio_plan_resolve after a new user reply, or use a fresh question ID. Reusing a settled ID is not allowed.`,
			);
		}
	}
	for (const existingId of existingOpenIds) {
		if (!roundIds.has(existingId)) {
			throw new Error(
				`Unanswered question ${existingId} must be carried forward into the next round or marked obsolete with trio_plan_resolve first.`,
			);
		}
	}
	for (const question of normalized) {
		for (const dependency of question.dependsOn) {
			if (roundIds.has(dependency)) {
				if (existingOpenIds.has(dependency) && !settledIds.has(dependency)) {
					throw new Error(`Question ${question.id} depends on unanswered question ${dependency}; defer it until that answer is settled.`);
				}
				throw new Error(`Question ${question.id} depends on ${dependency}, which is asked in the same round; defer it to a later round.`);
			}
			if (!settledIds.has(dependency)) {
				throw new Error(`Question ${question.id} depends on unknown or unsettled question ${dependency}.`);
			}
		}
	}

	next.round += 1;
	next.openQuestions = normalized;
	next.substate = "awaiting_answers";
	next.pendingReply = true;
	next.replyReceived = false;
	return next;
}

export interface ResolveQuestionUpdate {
	questionId: string;
	status: "answered" | "unanswered" | "obsolete";
	decision?: string;
	note?: string;
}

export function markUserReplyReceived(planning: PlanningState): PlanningState {
	if (planning.substate !== "awaiting_answers" || !planning.pendingReply) return planning;
	return { ...clonePlanning(planning), replyReceived: true };
}

export function applyQuestionResolve(planning: PlanningState, updates: ResolveQuestionUpdate[]): PlanningState {
	const next = clonePlanning(planning);
	if (next.substate !== "awaiting_answers" || !next.pendingReply) {
		throw new Error("There is no interview round awaiting answers.");
	}
	if (!next.replyReceived) {
		throw new Error(
			"No new user reply has been received since this round was asked. Wait for the user's actual reply instead of answering on their behalf.",
		);
	}
	if (!Array.isArray(updates) || updates.length === 0) {
		throw new Error("At least one question update is required.");
	}

	const seen = new Set<string>();
	const openById = new Map(next.openQuestions.map((question) => [question.id, question]));
	const decisionsById = new Map(next.decisions.map((decision) => [decision.id, decision]));
	const removedOpenIds = new Set<string>();

	for (const [index, update] of updates.entries()) {
		const label = `updates[${index}]`;
		if (!isRecord(update)) throw new Error(`${label} must be an object`);
		const questionId = nonBlankString(update.questionId, `${label}.questionId`);
		if (seen.has(questionId)) throw new Error(`Duplicate update for question ${questionId}`);
		seen.add(questionId);
		if (typeof update.status !== "string" || !RESOLVE_STATUSES.has(update.status as ResolveQuestionUpdate["status"])) {
			throw new Error(`${label}.status must be answered, unanswered, or obsolete`);
		}
		const status = update.status as ResolveQuestionUpdate["status"];
		const openQuestion = openById.get(questionId);
		const settledDecision = decisionsById.get(questionId);
		if (!openQuestion && !settledDecision) throw new Error(`Unknown question id: ${questionId}`);

		if (status === "answered") {
			const decision = nonBlankString(update.decision, `${label}.decision`);
			const title = openQuestion?.title ?? settledDecision!.title;
			decisionsById.set(questionId, { id: questionId, title, decision, round: next.round });
			if (openQuestion) removedOpenIds.add(questionId);
			openById.delete(questionId);
		} else if (status === "unanswered") {
			if (!openQuestion) throw new Error(`Only an outstanding question can be left unanswered: ${questionId}`);
		} else {
			removedOpenIds.add(questionId);
			openById.delete(questionId);
			decisionsById.delete(questionId);
		}
	}

	next.openQuestions = next.openQuestions.filter((question) => !removedOpenIds.has(question.id));
	// Update existing decisions in place and append new settled decisions deterministically.
	const existingOrder = next.decisions.map((decision) => decision.id);
	const orderedDecisions: SettledDecision[] = [];
	for (const id of existingOrder) {
		const updated = decisionsById.get(id);
		if (updated) orderedDecisions.push(updated);
		decisionsById.delete(id);
	}
	for (const id of seen) {
		const added = decisionsById.get(id);
		if (added) {
			orderedDecisions.push(added);
			decisionsById.delete(id);
		}
	}
	next.decisions = orderedDecisions;
	next.pendingReply = false;
	next.replyReceived = false;
	next.substate = "investigating";
	return next;
}

export function formatQuestionRound(questions: PlanningQuestion[]): string {
	const lines: string[] = [];
	for (const question of questions) {
		lines.push(`${question.id} — ${question.title}: ${question.question}`);
		lines.push(`Recommendation: ${question.recommendation}`);
		if (question.dependsOn.length > 0) lines.push(`Depends on: ${question.dependsOn.join(", ")}`);
	}
	return lines.join("\n");
}

function getPlanningState(state: TrioWorkflowState): PlanningState {
	return state.planning ?? createPlanningState();
}

export function formatPlanningStateReminder(state: TrioWorkflowState): string {
	if (!state.active || state.phase !== "planning") return "";
	const planning = getPlanningState(state);
	const lines: string[] = [
		"[TRIO PLANNING STATE]",
		`Workflow: ${state.workflowId ?? "legacy"}; stage: ${planning.substate}; round: ${planning.round}; plan revision: ${planning.planRevision}`,
		`Original task: ${state.task}`,
	];

	if (planning.decisions.length === 0) {
		lines.push("Settled decisions: none");
	} else {
		lines.push("Settled decisions:");
		for (const decision of planning.decisions) {
			lines.push(`- ${decision.id} ${decision.title}: ${decision.decision}`);
		}
	}

	if (planning.openQuestions.length === 0) {
		lines.push("Outstanding questions: none");
	} else {
		lines.push("Outstanding questions:");
		for (const question of planning.openQuestions) {
			lines.push(`- ${question.id} ${question.title}: ${question.question} Recommendation: ${question.recommendation}${question.dependsOn.length ? ` (depends on ${question.dependsOn.join(", ")})` : ""}`);
		}
	}

	if (planning.revisionFeedback?.trim()) {
		lines.push(`User revision feedback to address: ${planning.revisionFeedback.trim()}`);
	}

	if (planning.pendingReply && !planning.replyReceived) {
		lines.push("Waiting for the user's reply to the current round. Stop and wait; do not invent answers.");
	} else if (planning.pendingReply && planning.replyReceived) {
		lines.push(
			`A new user reply arrived. Record the user's actual answers with ${PLANNING_TOOLS.resolve}; preserve unanswered questions and drop obsolete branches before asking a later round or delegating.`,
		);
	} else if (planning.openQuestions.length > 0) {
		lines.push(
			`Open questions remain. Ask the next independent round with ${PLANNING_TOOLS.round}, carrying forward unanswered questions.`,
		);
	} else {
		lines.push(
			`Use ${PLANNING_TOOLS.round} for any unresolved decisions (it invokes ask_user for you). Otherwise call ${TRANSITION_TOOLS.delegate} to show the plan approval dialog.`,
		);
	}

	lines.push(
		"Approval rule: interview replies and model recommendations are not plan approval. Only an explicit Approve and execute choice for the frozen plan snapshot in the approval dialog can authorize execution.",
	);
	lines.push(
		"Use active Pi tools to investigate facts before asking. For Git tasks inspect the checkout, branch, remotes, status and diff via bash. Do not implement, commit, push, or otherwise mutate the workspace during planning.",
	);
	return lines.join("\n");
}

function appendRoleSystemPrompt(instructions: string, systemPrompt: string): string {
	if (!systemPrompt.trim()) return instructions;
	return `${instructions}\n\n[TRIO ROLE SYSTEM PROMPT]\n${systemPrompt.trim()}`;
}

export function getPhaseInstructions(state: TrioWorkflowState, config: TrioConfig): string | undefined {
	if (!state.active) return undefined;
	const planning = getPlanningState(state);

	if (state.phase === "planning") {
		const inspectionNotice =
			state.original.tools.length === 0
				? "No originally active tools were captured for this workflow. Missing permissions are a blocker to explain, not a reason to grant additional tools.\n\n"
				: "";
		return appendRoleSystemPrompt(`[TRIO PHASE: PLANNING]
You are the planner and orchestrator. ${inspectionNotice}Investigate first. Read relevant code, tests and project conventions using permitted tools. Separate facts you can verify from choices the user owns. Cite relevant files briefly. If evidence is unavailable, say what is missing instead of guessing.

Identify the decisions the work depends on. Ask all currently independent, material questions in one numbered round. Do not ask a question that depends on an unanswered question in this round. Give each question a short title and a recommendation on a separate line, with the main trade-off. Phrase it so "yes" accepts the recommendation. Then stop and wait for the user.

Use ${PLANNING_TOOLS.round} for each round (stable IDs such as Q1, Q2). It calls ask_user for you when available: do not ask twice or print a second questionnaire. If it returns answers, use ${PLANNING_TOOLS.resolve} immediately; if it pauses, wait for the user. Never simulate or invent answers. After a genuine user reply, use ${PLANNING_TOOLS.resolve} to record answered, unanswered and obsolete outcomes. Preserve answered items, carry forward unanswered ones, and recompute what is now relevant. If an answer changes, revisit dependent decisions. Challenge contradictions respectfully. Silence, "I don't know," and model recommendations are not consent. If a choice needs a prototype or more evidence, pause and explain what would resolve it. Do not build anything during planning.

Once there are no unresolved material decisions, prepare the plan for explicit approval by calling ${TRANSITION_TOOLS.delegate} with task, scope, exclusions, agreed decisions, constraints, ordered steps, relevant files, observable acceptance criteria, and no open questions. Skip unnecessary rounds when the task is already precise. Never treat a reply to an interview question as permission to execute. A plan is not approved until the user explicitly chooses Approve and execute in the approval dialog shown by ${TRANSITION_TOOLS.delegate}. Only an explicit Approve and execute choice in the approval dialog authorizes execution.
The transition tool must be the only tool call in its response. Do not give the user a final answer instead of delegating.

Original task:
${state.task}${planning.substate === "awaiting_answers" && !planning.replyReceived ? "\n\n[Planning state]\nWaiting for the user's reply to the current questions. Do not call tools until the user replies." : ""}`, config.planner.systemPrompt ?? "");
	}

	if (state.phase === "executing") {
		return appendRoleSystemPrompt(`[TRIO PHASE: EXECUTION]
You are the executor. Implement the approved plan handed to you in the confirmation result, in the current working tree, using the conversation and tool results as shared context. Stay within the approved scope and decisions; if required work would expand scope or a needed tool permission is missing, stop and report the blocker instead of working around it.
Run relevant tests or checks. When implementation is complete or blocked, call ${TRANSITION_TOOLS.submit} with a factual summary, tests run, and unresolved issues.
The transition tool must be the only tool call in that response. Do not provide the final user-facing answer.`, config.executor.systemPrompt ?? "");
	}

	if (state.phase === "reviewing") {
		const round = config.maxReviewRounds === undefined ? `${state.reviewRound}` : `${state.reviewRound}/${config.maxReviewRounds}`;
		return appendRoleSystemPrompt(`[TRIO PHASE: REVIEW — round ${round}]
You are the reviewer. Independently review the executor's work and available validation evidence; do not rely only on the executor summary.
Do not edit files yourself. If changes are needed, call ${TRANSITION_TOOLS.revise}. Mark newScope only when the required work changes the approved scope, decisions or acceptance criteria; otherwise routine corrections stay under the existing approved scope. If a configured review-round cap prevents another revision, stop with unresolved findings and a clear not-approved outcome; never approve merely because a limit was reached. Otherwise, if the work is acceptable, call ${TRANSITION_TOOLS.approve} and clearly record any remaining concerns.
The transition tool must be the only tool call in that response.`, config.reviewer.systemPrompt ?? "");
	}

	if (state.phase === "finalizing") {
		return appendRoleSystemPrompt(`[TRIO PHASE: FINAL RESPONSE]
The implementation has been reviewed and approved. Give the user the final concise summary, including changes made, validation run, and any remaining caveats.
Do not restart the planning interview and do not call additional Trio transition tools.`, config.planner.systemPrompt ?? "");
	}

	return undefined;
}

function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && THINKING_LEVELS.has(value as ThinkingLevel);
}

function parseModelReference(value: unknown): ModelReference | undefined | null {
	if (value === undefined) return undefined;
	if (!isRecord(value)) return null;
	if (typeof value.provider !== "string" || typeof value.model !== "string") return null;
	return { provider: value.provider, model: value.model };
}

function parsePlanningDestination(value: unknown): PlanDestination | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.provider !== "string" || value.provider.trim() === "") return undefined;
	if (typeof value.model !== "string" || value.model.trim() === "") return undefined;
	if (hasUnsafeControl(value.provider) || hasUnsafeControl(value.model)) return undefined;
	if (value.thinkingLevel !== undefined && !isThinkingLevel(value.thinkingLevel)) return undefined;
	return {
		provider: value.provider,
		model: value.model,
		...(value.thinkingLevel === undefined ? {} : { thinkingLevel: value.thinkingLevel }),
	};
}

function parseApprovedHandoff(value: unknown): ApprovedHandoff | undefined {
	if (!isRecord(value)) return undefined;
	const snapshotId = value.snapshotId;
	const workflowId = value.workflowId;
	const planRevision = value.planRevision;
	if (typeof snapshotId !== "string" || snapshotId.trim() === "") return undefined;
	if (typeof workflowId !== "string" || workflowId.trim() === "") return undefined;
	if (hasUnsafeControl(snapshotId) || hasUnsafeControl(workflowId)) return undefined;
	if (!Number.isInteger(planRevision) || (planRevision as number) < 0) return undefined;
	const destination = parsePlanningDestination(value.destination);
	if (!destination) return undefined;
	const requiredStrings: Array<["task" | "scope", unknown]> = [
		["task", value.task],
		["scope", value.scope],
	];
	const strings: Record<string, string> = {};
	for (const [key, raw] of requiredStrings) {
		if (typeof raw !== "string" || raw.trim() === "") return undefined;
		if (hasUnsafeControl(raw, { allowNewline: true })) return undefined;
		strings[key] = raw;
	}
	const arrays: Record<'exclusions' | 'constraints' | 'steps' | 'relevantFiles' | 'acceptanceCriteria', string[]> = {
		exclusions: [],
		constraints: [],
		steps: [],
		relevantFiles: [],
		acceptanceCriteria: [],
	};
	for (const key of Object.keys(arrays) as Array<keyof typeof arrays>) {
		if (!Array.isArray(value[key])) return undefined;
		const entries = value[key] as unknown[];
		if (
			!entries.every(
				(entry) =>
					typeof entry === "string" &&
					entry.trim() !== "" &&
					!hasUnsafeControl(entry, { allowNewline: true }),
			)
		) {
			return undefined;
		}
		arrays[key] = entries as string[];
	}
	if (arrays.steps.length === 0 || arrays.acceptanceCriteria.length === 0) return undefined;
	if (!Array.isArray(value.decisions)) return undefined;
	const decisions: HandoffDecision[] = [];
	for (const entry of value.decisions) {
		if (
			!isRecord(entry) ||
			typeof entry.decision !== "string" ||
			entry.decision.trim() === "" ||
			hasUnsafeControl(entry.decision, { allowNewline: true })
		) {
			return undefined;
		}
		if (entry.questionId !== undefined && (typeof entry.questionId !== "string" || hasUnsafeControl(entry.questionId))) {
			return undefined;
		}
		if (entry.title !== undefined && (typeof entry.title !== "string" || hasUnsafeControl(entry.title, { allowNewline: true }))) {
			return undefined;
		}
		decisions.push({
			...(entry.questionId === undefined ? {} : { questionId: entry.questionId }),
			...(entry.title === undefined ? {} : { title: entry.title }),
			decision: entry.decision,
		});
	}
	if (value.approvedAt !== undefined && typeof value.approvedAt !== "number") return undefined;
	return {
		snapshotId,
		workflowId,
		planRevision: planRevision as number,
		destination,
		task: strings.task,
		scope: strings.scope,
		exclusions: arrays.exclusions,
		decisions,
		constraints: arrays.constraints,
		steps: arrays.steps,
		relevantFiles: arrays.relevantFiles,
		acceptanceCriteria: arrays.acceptanceCriteria,
		...(value.approvedAt === undefined ? {} : { approvedAt: value.approvedAt as number }),
	};
}

function parseOutcome(value: unknown): TrioOutcome | undefined {
	if (!isRecord(value)) return undefined;
	if (!["completed", "cancelled", "not_approved"].includes(String(value.status))) return undefined;
	if (value.reason !== undefined && typeof value.reason !== "string") return undefined;
	for (const key of ["findings", "requiredChanges"] as const) {
		if (value[key] !== undefined) {
			if (!Array.isArray(value[key]) || !(value[key] as unknown[]).every((entry) => typeof entry === "string")) {
				return undefined;
			}
		}
	}
	if (value.reviewRound !== undefined && (!Number.isInteger(value.reviewRound) || (value.reviewRound as number) < 0)) {
		return undefined;
	}
	return {
		status: value.status as TrioOutcome["status"],
		...(value.reason === undefined ? {} : { reason: value.reason }),
		...(value.findings === undefined ? {} : { findings: [...(value.findings as string[])] }),
		...(value.requiredChanges === undefined ? {} : { requiredChanges: [...(value.requiredChanges as string[])] }),
		...(value.reviewRound === undefined ? {} : { reviewRound: value.reviewRound as number }),
	};
}

export function parsePersistedWorkflowState(value: unknown): TrioWorkflowState | undefined {
	if (!isRecord(value) || (value.version !== 1 && value.version !== 2)) return undefined;
	if (typeof value.active !== "boolean" || typeof value.task !== "string") return undefined;
	if (!Number.isInteger(value.reviewRound) || (value.reviewRound as number) < 0) return undefined;
	if (!["idle", "planning", "executing", "reviewing", "finalizing"].includes(String(value.phase))) return undefined;
	if (!isRecord(value.original) || !Array.isArray(value.original.tools)) return undefined;
	if (!value.original.tools.every((tool) => typeof tool === "string")) return undefined;
	if (!isThinkingLevel(value.original.thinkingLevel)) return undefined;

	const model = parseModelReference(value.original.model);
	if (model === null) return undefined;

	const original: OriginalSessionState = {
		...(model === undefined ? {} : { model }),
		thinkingLevel: value.original.thinkingLevel,
		tools: [...(value.original.tools as string[])],
	};

	if (value.version === 1) {
		return {
			version: 1,
			active: value.active,
			phase: value.phase as TrioPhase,
			task: value.task,
			reviewRound: value.reviewRound as number,
			original,
		};
	}

	if (typeof value.workflowId !== "string" || value.workflowId.trim() === "") return undefined;
	const planning = normalizePlanningState(value.planning);
	if (!planning) return undefined;
	const approvedHandoff = value.approvedHandoff === undefined ? undefined : parseApprovedHandoff(value.approvedHandoff);
	const outcome = value.outcome === undefined ? undefined : parseOutcome(value.outcome);

	return {
		version: 2,
		active: value.active,
		phase: value.phase as TrioPhase,
		task: value.task,
		reviewRound: value.reviewRound as number,
		original,
		workflowId: value.workflowId.trim(),
		planning,
		...(approvedHandoff === undefined ? {} : { approvedHandoff }),
		...(outcome === undefined ? {} : { outcome }),
	};
}

export function readLatestWorkflowState(
	entries: Array<{ type?: string; customType?: string; data?: unknown }>,
): TrioWorkflowState | undefined {
	let latest: TrioWorkflowState | undefined;
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== TRIO_STATE_ENTRY) continue;
		const parsed = parsePersistedWorkflowState(entry.data);
		if (parsed) latest = parsed;
	}
	return latest;
}

export function parseSessionConfigEntry(value: unknown): TrioConfigPatch | undefined {
	if (!isRecord(value) || value.version !== TRIO_SESSION_CONFIG_VERSION || !isRecord(value.overrides)) return undefined;
	try {
		return normalizeSessionConfigPatch(value.overrides, "session config");
	} catch {
		return undefined;
	}
}

export function readLatestSessionConfig(
	entries: Array<{ type?: string; customType?: string; data?: unknown }>,
): TrioConfigPatch | undefined {
	let latest: TrioConfigPatch | undefined;
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== TRIO_SESSION_CONFIG_ENTRY) continue;
		const parsed = parseSessionConfigEntry(entry.data);
		if (parsed) latest = parsed;
	}
	return latest;
}


export interface BranchEntryLike {
	type?: string;
	customType?: string;
	data?: unknown;
	message?: {
		role?: string;
		content?: Array<{ type?: string; id?: string }>;
	};
}

export function countToolCallsInResponse(entries: BranchEntryLike[], toolCallId: string): number | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
		const content = entry.message.content;
		if (!Array.isArray(content)) continue;
		const calls = content.filter((block) => block && block.type === "toolCall");
		if (calls.some((call) => call.id === toolCallId)) return calls.length;
	}
	return undefined;
}

export interface PrepareRestoredOptions {
	currentActiveTools: string[];
	availableTools: AvailableTool[];
	newWorkflowId: string;
}

export interface PrepareRestoredResult {
	state?: TrioWorkflowState;
	notice?: string;
}

/**
 * Safely reconstruct persisted state on session load. Legacy states and any
 * non-planning phase are migrated into unapproved planning; approvals are
 * never resumed from an old session. Permissions are narrowed to the tools
 * currently active and still available.
 */
export function prepareRestoredWorkflowState(
	saved: TrioWorkflowState | undefined,
	options: PrepareRestoredOptions,
): PrepareRestoredResult {
	if (!saved) return {};
	const available = normalizeAvailableTools(options.availableTools);
	const currentActive = new Set(
		options.currentActiveTools.filter(
			(name) => !CONTROL_TOOL_NAMES.has(name) && available.has(name),
		),
	);
	const narrowedTools = [...new Set(saved.original.tools)].filter(
		(name) => !CONTROL_TOOL_NAMES.has(name) && currentActive.has(name) && available.has(name),
	);
	const original: OriginalSessionState = {
		...(saved.original.model ? { model: { ...saved.original.model } } : {}),
		thinkingLevel: saved.original.thinkingLevel,
		tools: narrowedTools,
	};

	if (!saved.active) {
		return {
			state: {
				version: TRIO_STATE_VERSION,
				active: false,
				phase: "idle",
				task: saved.task,
				reviewRound: saved.reviewRound,
				original,
				workflowId: saved.workflowId ?? options.newWorkflowId,
				planning: saved.planning ? clonePlanning(saved.planning) : createPlanningState(),
				...(saved.outcome ? { outcome: cloneJson(saved.outcome) } : {}),
			},
		};
	}

	let planning = saved.planning ? clonePlanning(saved.planning) : createPlanningState();
	let notice: string | undefined;
	const isLegacy = saved.version === 1 || !saved.workflowId;
	const wasNonPlanning = saved.phase !== "planning";
	const hadApproval = saved.approvedHandoff !== undefined;

	if (isLegacy) {
		planning = createPlanningState();
		notice = "Restored old Trio planning state without an approval; fresh confirmation is required.";
	} else if (wasNonPlanning || hadApproval) {
		planning.planRevision += 1;
		planning.revisionFeedback = planning.revisionFeedback ?? undefined;
		notice = "Trio paused this workflow in planning after reload; a fresh plan approval is required before execution.";
	}

	// Never resume a pending UI callback or an awaiting reply as if it had arrived.
	planning.replyReceived = false;
	if (planning.openQuestions.length > 0) {
		planning.substate = "awaiting_answers";
		planning.pendingReply = true;
	} else {
		planning.substate = "investigating";
		planning.pendingReply = false;
	}
	if (planning.substate === "awaiting_answers" && !isLegacy && !wasNonPlanning && !hadApproval) {
		notice = notice ?? "Trio restored an interview awaiting the user's reply; pending answers were not assumed.";
	}

	return {
		state: {
			version: TRIO_STATE_VERSION,
			active: true,
			phase: "planning",
			task: saved.task,
			reviewRound: saved.reviewRound,
			original,
			workflowId: saved.workflowId ?? options.newWorkflowId,
			planning,
			...(saved.outcome ? { outcome: cloneJson(saved.outcome) } : {}),
		},
		...(notice === undefined ? {} : { notice }),
	};
}

export interface DelegateHandoffParams {
	task: string;
	scope: string;
	exclusions: string[];
	decisions?: Array<{ questionId: string; decision: string }>;
	constraints: string[];
	plan: string[];
	acceptanceCriteria: string[];
	relevantFiles: string[];
	openQuestions?: string[];
	workflowId?: string;
	approved?: unknown;
}

export function buildApprovedHandoffSnapshot(
	state: TrioWorkflowState,
	params: DelegateHandoffParams,
	config: TrioConfig,
	snapshotId: string,
	now = Date.now(),
): ApprovedHandoff {
	if (!state.active || state.phase !== "planning") {
		throw new Error("Plan handoff is only valid during the planning phase.");
	}
	if (!state.workflowId || !state.planning) {
		throw new Error("This planning workflow is uninitialized; restart the Trio workflow.");
	}
	if (!isRecord(params)) throw new Error("Plan handoff payload must be an object.");
	if (params.workflowId !== undefined && params.workflowId !== state.workflowId) {
		throw new Error("Plan handoff conflicts with the active Trio workflow.");
	}
	nonBlankString(params.task, "task");
	const scope = sanitizedNonBlankString(params.scope, "scope");
	const exclusions = sanitizedStringArray(params.exclusions, "exclusions", { allowEmpty: true });
	const constraints = sanitizedStringArray(params.constraints, "constraints", { allowEmpty: true });
	const steps = sanitizedStringArray(params.plan, "plan");
	const acceptanceCriteria = sanitizedStringArray(params.acceptanceCriteria, "acceptanceCriteria");
	const relevantFiles = sanitizedStringArray(params.relevantFiles, "relevantFiles", { allowEmpty: true });

	const planning = state.planning;
	if (planning.openQuestions.length > 0 || planning.pendingReply) {
		throw new Error("Open planning questions remain; resolve them with the user before requesting execution.");
	}
	if (params.openQuestions !== undefined) {
		const unresolved = stringArray(params.openQuestions, "openQuestions", { allowEmpty: true });
		if (unresolved.length > 0) {
			throw new Error("Unresolved questions block execution; resolve every material decision first.");
		}
	}

	if (params.decisions !== undefined && !Array.isArray(params.decisions)) {
		throw new Error("decisions must be an array of { questionId, decision } entries");
	}
	const suppliedDecisions = params.decisions ?? [];
	const suppliedById = new Map<string, string>();
	for (const [index, entry] of suppliedDecisions.entries()) {
		if (!isRecord(entry)) throw new Error(`decisions[${index}] must be an object`);
		const questionId = nonBlankString(entry.questionId, `decisions[${index}].questionId`);
		const decision = nonBlankString(entry.decision, `decisions[${index}].decision`);
		if (suppliedById.has(questionId)) throw new Error(`Duplicate decision for question ${questionId}`);
		suppliedById.set(questionId, decision);
	}
	const settledIds = new Set(planning.decisions.map((decision) => decision.id));
	for (const settled of planning.decisions) {
		const supplied = suppliedById.get(settled.id);
		if (supplied === undefined) throw new Error(`Agreed decision ${settled.id} is missing from the handoff.`);
		if (normalizeSpace(supplied) !== normalizeSpace(settled.decision)) {
			throw new Error(`Handoff decision for ${settled.id} conflicts with the recorded user decision.`);
		}
	}
	for (const id of suppliedById.keys()) {
		if (!settledIds.has(id)) throw new Error(`Handoff includes a decision for unrecorded question ${id}.`);
	}

	const destination: PlanDestination = {
		provider: assertSafeIdentifier(config.executor.provider, "executor destination provider"),
		model: assertSafeIdentifier(config.executor.model, "executor destination model"),
		...(config.executor.thinkingLevel === undefined ? {} : { thinkingLevel: config.executor.thinkingLevel }),
	};

	const snapshot: ApprovedHandoff = {
		snapshotId,
		workflowId: state.workflowId,
		planRevision: planning.planRevision,
		destination,
		task: sanitizedNonBlankString(state.task, "task"),
		scope,
		exclusions,
		decisions: planning.decisions.map((decision) => ({
			questionId: decision.id,
			title: sanitizedNonBlankString(decision.title, `decision ${decision.id} title`),
			decision: sanitizedNonBlankString(decision.decision, `decision ${decision.id} decision`),
		})),
		constraints,
		steps,
		relevantFiles,
		acceptanceCriteria,
		approvedAt: now,
	};
	return deepFreeze(cloneJson(snapshot));
}

export function validateApprovedHandoff(
	state: TrioWorkflowState,
	config: TrioConfig,
): { ok: true; handoff: ApprovedHandoff } | { ok: false; reason: string } {
	const handoff = state.approvedHandoff;
	if (!handoff) return { ok: false, reason: "No approved plan snapshot exists for this workflow." };
	const parsed = parseApprovedHandoff(handoff);
	if (!parsed) return { ok: false, reason: "The saved plan approval is malformed or incomplete." };
	if (!state.workflowId || parsed.workflowId !== state.workflowId) {
		return { ok: false, reason: "The saved plan approval belongs to a different workflow." };
	}
	if (!state.planning || parsed.planRevision !== state.planning.planRevision) {
		return { ok: false, reason: "The plan changed after approval; fresh approval is required." };
	}
	const expected: PlanDestination = {
		provider: config.executor.provider,
		model: config.executor.model,
		...(config.executor.thinkingLevel === undefined ? {} : { thinkingLevel: config.executor.thinkingLevel }),
	};
	if (
		parsed.destination.provider !== expected.provider ||
		parsed.destination.model !== expected.model ||
		parsed.destination.thinkingLevel !== expected.thinkingLevel
	) {
		return { ok: false, reason: "The approved executor destination changed; fresh plan approval is required." };
	}
	return { ok: true, handoff: parsed };
}

function formatList(items: string[], emptyLabel = "- None"): string {
	return items.length === 0 ? emptyLabel : items.map((item) => `- ${item}`).join("\n");
}

export function formatHandoffContent(snapshot: ApprovedHandoff): string {
	const destination = `${snapshot.destination.provider}/${snapshot.destination.model}${
		snapshot.destination.thinkingLevel ? ` (thinking: ${snapshot.destination.thinkingLevel})` : ""
	}`;
	const decisions =
		snapshot.decisions.length === 0
			? "- None"
			: snapshot.decisions
					.map((decision) =>
						decision.questionId
							? `- ${decision.questionId}${decision.title ? ` ${decision.title}` : ""}: ${decision.decision}`
							: `- ${decision.decision}`,
					)
					.join("\n");
	const steps = snapshot.steps.map((step, index) => `${index + 1}. ${step}`).join("\n");
	return [
		`Destination: ${destination}`,
		`Workflow: ${snapshot.workflowId} (plan revision ${snapshot.planRevision}, snapshot ${snapshot.snapshotId})`,
		`Task: ${snapshot.task}`,
		`Scope: ${snapshot.scope}`,
		`Exclusions:\n${formatList(snapshot.exclusions)}`,
		`Agreed decisions:\n${decisions}`,
		`Constraints:\n${formatList(snapshot.constraints)}`,
		`Ordered steps:\n${steps}`,
		`Relevant files:\n${formatList(snapshot.relevantFiles)}`,
		`Acceptance criteria:\n${formatList(snapshot.acceptanceCriteria)}`,
		"Unresolved questions: none",
	].join("\n\n");
}

export function formatPlanApprovalText(snapshot: ApprovedHandoff): string {
	return `[TRIO PLAN APPROVAL — NO EXECUTION UNTIL YOU APPROVE]\n\n${formatHandoffContent(snapshot)}`;
}

export function formatExecutorHandoff(snapshot: ApprovedHandoff): string {
	return `[TRIO APPROVED PLAN — EXACT CONFIRMED HANDOFF]\n\n${formatHandoffContent(snapshot)}`;
}
