import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME, DynamicBorder, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	Container,
	fuzzyFilter,
	getKeybindings,
	Input,
	Key,
	matchesKey,
	Spacer,
	Text,
	truncateToWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	PLANNING_TOOLS,
	TRANSITION_TOOLS,
	mergeTrioConfig,
	sanitizeHandoffText,
	type ThinkingLevel,
	type TrioConfig,
	type TrioRoleConfig,
} from "./core.ts";
import {
	createTrioController,
	type PlanApprovalResponse,
	type ToolResultContent,
	type TrioRuntimeHost,
} from "./workflow.ts";

const CONFIG_FILE_NAME = "trio.json";
const NO_THINKING_OVERRIDE = "No override";
const APPROVAL_OPTIONS = ["Approve and execute", "Revise", "Cancel"] as const;
// Non-TUI selectors start on their first option, so put the safe cancellation default first there.
const RPC_APPROVAL_OPTIONS = ["Cancel", "Revise", "Approve and execute"] as const;

function readJsonFile(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		throw new Error(`Failed to read ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function loadConfig(ctx: ExtensionContext): { config: TrioConfig | undefined; paths: string[] } {
	let config: TrioConfig | undefined;
	const paths: string[] = [];
	const globalPath = join(getAgentDir(), CONFIG_FILE_NAME);
	const projectPath = join(ctx.cwd, CONFIG_DIR_NAME, CONFIG_FILE_NAME);

	if (existsSync(globalPath)) {
		config = mergeTrioConfig(undefined, readJsonFile(globalPath), globalPath);
		paths.push(globalPath);
	}
	if (ctx.isProjectTrusted() && existsSync(projectPath)) {
		config = mergeTrioConfig(config, readJsonFile(projectPath), projectPath);
		paths.push(projectPath);
	}

	return { config, paths };
}

function modelKey(model: Model<any>): string {
	return `${model.provider}/${model.id}`;
}

function formatTokenCount(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
	return `${Math.round(tokens / 1_000)}K`;
}

function formatModelOption(model: Model<any>, currentModelKey?: string): string {
	const details: string[] = [];
	if (model.name && model.name !== model.id) details.push(model.name);
	if (model.reasoning) details.push("reasoning");
	details.push(`${formatTokenCount(model.contextWindow)} context`);
	if (modelKey(model) === currentModelKey) details.push("current");
	return `${modelKey(model)} — ${details.join(" · ")}`;
}

function modelSearchText(model: Model<any>): string {
	return `${model.provider}/${model.id} ${model.name ?? ""}`.toLowerCase();
}

async function chooseModel(
	ctx: ExtensionContext,
	models: Model<any>[],
	title: string,
): Promise<Model<any> | undefined> {
	const currentKey = ctx.model ? modelKey(ctx.model) : undefined;
	const sorted = [...models].sort((left, right) => modelKey(left).localeCompare(modelKey(right)));

	// Non-interactive fallback (RPC etc.): a plain select list.
	if (ctx.mode !== "tui") {
		const optionToModel = new Map(sorted.map((model) => [formatModelOption(model, currentKey), model]));
		const selected = await ctx.ui.select(title, [...optionToModel.keys()]);
		return selected ? optionToModel.get(selected) : undefined;
	}

	const result = await ctx.ui.custom<Model<any> | null>((tui, theme, _kb, done) => {
		const maxVisible = 10;
		const search = new Input();
		search.focused = true;
		const listContainer = new Container();
		let filtered = sorted;
		let selectedIndex = 0;

		function renderList(): void {
			listContainer.clear();
			if (filtered.length === 0) {
				listContainer.addChild(new Text(theme.fg("muted", "  No matching models"), 0, 0));
				return;
			}
			const start = Math.max(0, Math.min(selectedIndex - Math.floor(maxVisible / 2), filtered.length - maxVisible));
			const end = Math.min(start + maxVisible, filtered.length);
			for (let index = start; index < end; index++) {
				const model = filtered[index];
				const isSelected = index === selectedIndex;
				const key = modelKey(model);
				const prefix = isSelected ? theme.fg("accent", "→ ") : "  ";
				const label = isSelected ? theme.fg("accent", key) : key;
				const name = model.name && model.name !== model.id ? theme.fg("muted", ` — ${model.name}`) : "";
				const current = key === currentKey ? theme.fg("success", " ✓") : "";
				listContainer.addChild(new Text(`${prefix}${label}${name}${current}`, 0, 0));
			}
			if (start > 0 || end < filtered.length) {
				listContainer.addChild(new Text(theme.fg("dim", `  (${selectedIndex + 1}/${filtered.length})`), 0, 0));
			}
		}

		function applyFilter(): void {
			const query = search.getValue().trim();
			filtered = query ? fuzzyFilter(sorted, query, modelSearchText) : sorted;
			selectedIndex = 0;
			renderList();
		}

		const container = new Container();
		const border = () => new DynamicBorder((line: string) => theme.fg("accent", line));
		container.addChild(border());
		container.addChild(new Spacer(1));
		container.addChild(new Text(theme.fg("accent", theme.bold(title)), 1, 0));
		container.addChild(new Spacer(1));
		container.addChild(search);
		container.addChild(new Spacer(1));
		container.addChild(listContainer);
		container.addChild(new Spacer(1));
		container.addChild(new Text(theme.fg("dim", "type to search · ↑↓ navigate · enter select · esc cancel"), 1, 0));
		container.addChild(border());

		renderList();

		const kb = getKeybindings();
		return {
			render: (width: number) => container.render(width),
			invalidate: () => container.invalidate(),
			handleInput: (data: string) => {
				if (kb.matches(data, "tui.select.up")) {
					if (filtered.length > 0) {
						selectedIndex = selectedIndex === 0 ? filtered.length - 1 : selectedIndex - 1;
						renderList();
					}
				} else if (kb.matches(data, "tui.select.down")) {
					if (filtered.length > 0) {
						selectedIndex = selectedIndex === filtered.length - 1 ? 0 : selectedIndex + 1;
						renderList();
					}
				} else if (kb.matches(data, "tui.select.confirm")) {
					const model = filtered[selectedIndex];
					if (model) done(model);
				} else if (kb.matches(data, "tui.select.cancel")) {
					done(null);
				} else {
					search.handleInput(data);
					applyFilter();
				}
				tui.requestRender();
			},
		};
	});

	return result ?? undefined;
}

async function chooseThinkingLevel(
	ctx: ExtensionContext,
	model: Model<any>,
	roleLabel: string,
): Promise<ThinkingLevel | null | undefined> {
	// Non-reasoning models have no meaningful choice; keep the optional override unset.
	if (!model.reasoning) return null;
	const supportedLevels = getSupportedThinkingLevels(model);
	if (supportedLevels.length === 0) return null;
	const options: Array<[string, ThinkingLevel | null]> = [[NO_THINKING_OVERRIDE, null]];
	for (const level of supportedLevels) options.push([level, level as ThinkingLevel]);
	const optionToLevel = new Map(options);
	const selected = await ctx.ui.select(
		`Trio setup: choose the ${roleLabel} thinking level (${modelKey(model)})`,
		[...optionToLevel.keys()],
	);
	if (selected === undefined || !optionToLevel.has(selected)) return undefined;
	return optionToLevel.get(selected) ?? null;
}

async function chooseRoleConfig(
	ctx: ExtensionContext,
	model: Model<any>,
	roleLabel: string,
): Promise<TrioRoleConfig | undefined> {
	const thinkingLevel = await chooseThinkingLevel(ctx, model, roleLabel);
	if (thinkingLevel === undefined) return undefined;
	return {
		provider: model.provider,
		model: model.id,
		...(thinkingLevel === null ? {} : { thinkingLevel }),
	};
}

function formatRoleSummary(role: TrioRoleConfig): string {
	return `${role.provider}/${role.model} (thinking: ${role.thinkingLevel ?? "no override"})`;
}

// Use the installed pi-ask-herdr tool through Pi's own permission and event pipeline.
// Do not parse rendered prose or treat a dismissed/partial wizard as assent.
async function askInterviewRound(ctx: ExtensionToolContext, prompts: string[], signal?: AbortSignal): Promise<string[] | undefined> {
	const questions = prompts.map((prompt) => ({
		question: sanitizeHandoffText(prompt).trim(), type: "confirm", allow_custom: true,
	}));
	const outcome = await ctx.executeTool("ask_user", { questions }, { signal });
	const details = outcome.result?.details;
	if (outcome.isError || details?.cancelled !== false || !Array.isArray(details.answers) ||
		details.answers.length !== questions.length) return undefined;
	const replies: string[] = [];
	for (const [index, prompt] of questions.entries()) {
		const row = details.answers[index];
		if (row?.cancelled !== false || row.question !== prompt.question) return undefined;
		if (typeof row.answer === "boolean") replies.push(row.answer ? "Yes" : "No");
		else if (typeof row.answer === "string" && row.answer.trim()) replies.push(sanitizeHandoffText(row.answer).trim());
		else return undefined;
	}
	return replies;
}

export default function trioExtension(pi: ExtensionAPI) {
	let config: TrioConfig | undefined;
	let configPaths: string[] = [];
	let toolsRegistered = false;

	function requireConfig(): TrioConfig {
		if (!config) throw new Error("Trio is not configured. Run /trio setup.");
		return config;
	}

	async function runOnboarding(ctx: ExtensionContext): Promise<TrioConfig | undefined> {
		const configPath = join(getAgentDir(), CONFIG_FILE_NAME);
		if (!ctx.hasUI) {
			ctx.ui.notify(`Trio needs interactive setup. Run /trio setup in the TUI, or create ${configPath}.`, "error");
			return undefined;
		}

		const models = await ctx.modelRegistry.getAvailable();
		if (models.length === 0) {
			ctx.ui.notify("No authenticated models are available. Configure a model with /login first.", "error");
			return undefined;
		}

		const planner = await chooseModel(ctx, models, "Trio setup: choose the planner model");
		if (!planner) {
			ctx.ui.notify("Trio setup cancelled.", "info");
			return undefined;
		}
		const plannerConfig = await chooseRoleConfig(ctx, planner, "planner");
		if (!plannerConfig) {
			ctx.ui.notify("Trio setup cancelled.", "info");
			return undefined;
		}
		const executor = await chooseModel(ctx, models, "Trio setup: choose the executor model");
		if (!executor) {
			ctx.ui.notify("Trio setup cancelled.", "info");
			return undefined;
		}
		const executorConfig = await chooseRoleConfig(ctx, executor, "executor");
		if (!executorConfig) {
			ctx.ui.notify("Trio setup cancelled.", "info");
			return undefined;
		}

		const usePlannerOption = `Use planner as reviewer (${modelKey(planner)})`;
		const customReviewerOption = "Select a custom reviewer model";
		const reviewerChoice = await ctx.ui.select("Trio setup: choose the reviewer", [
			usePlannerOption,
			customReviewerOption,
		]);
		if (!reviewerChoice) {
			ctx.ui.notify("Trio setup cancelled.", "info");
			return undefined;
		}
		let reviewer = planner;
		if (reviewerChoice === customReviewerOption) {
			const selectedReviewer = await chooseModel(ctx, models, "Trio setup: choose the reviewer model");
			if (!selectedReviewer) {
				ctx.ui.notify("Trio setup cancelled.", "info");
				return undefined;
			}
			reviewer = selectedReviewer;
		}
		const reviewerConfig = await chooseRoleConfig(ctx, reviewer, "reviewer");
		if (!reviewerConfig) {
			ctx.ui.notify("Trio setup cancelled.", "info");
			return undefined;
		}

		const selectedConfig: TrioConfig = {
			planner: plannerConfig,
			executor: executorConfig,
			reviewer: reviewerConfig,
		};
		mkdirSync(getAgentDir(), { recursive: true });
		writeFileSync(configPath, `${JSON.stringify(selectedConfig, null, 2)}\n`, "utf8");
		config = selectedConfig;
		configPaths = [configPath];
		ctx.ui.notify(
			`Trio setup complete.\nPlanner: ${formatRoleSummary(selectedConfig.planner)}\nExecutor: ${formatRoleSummary(selectedConfig.executor)}\nReviewer: ${formatRoleSummary(selectedConfig.reviewer)}\nSaved to ${configPath}. Edit the configuration there or run /trio setup again.`,
			"info",
		);
		return selectedConfig;
	}

	async function ensureConfigured(ctx: ExtensionContext): Promise<TrioConfig | undefined> {
		const loaded = loadConfig(ctx);
		config = loaded.config;
		configPaths = loaded.paths;
		if (config) return config;
		return runOnboarding(ctx);
	}

	function setTrioStatus(ctx: ExtensionContext, label: string | undefined): void {
		if (!label) {
			ctx.ui.setStatus("trio", undefined);
			return;
		}
		ctx.ui.setStatus("trio", ctx.ui.theme.fg("accent", label));
	}

	function mapApprovalChoice(choice: string | undefined): PlanApprovalResponse {
		if (choice === RPC_APPROVAL_OPTIONS[0]) return { kind: "cancel" };
		if (choice === RPC_APPROVAL_OPTIONS[1]) return { kind: "revise" };
		if (choice === RPC_APPROVAL_OPTIONS[2]) return { kind: "approve" };
		if (choice === undefined) return { kind: "cancel" };
		return { kind: "invalid", message: `Unexpected choice: ${choice}` };
	}

	async function presentPlanApproval(
		ctx: ExtensionToolContext | ExtensionContext,
		displayText: string,
		signal: AbortSignal,
	): Promise<PlanApprovalResponse> {
		if (!ctx.hasUI) return { kind: "no_ui" };
		const safeDisplayText = sanitizeHandoffText(displayText);
		if (ctx.mode === "tui") {
			try {
				const result = await ctx.ui.custom<PlanApprovalResponse | null>((tui, theme, keybindings, done) => {
					const options: Array<{ label: string; response: PlanApprovalResponse }> = [
						{ label: APPROVAL_OPTIONS[0], response: { kind: "approve" } },
						{ label: APPROVAL_OPTIONS[1], response: { kind: "revise" } },
						{ label: APPROVAL_OPTIONS[2], response: { kind: "cancel" } },
					];
					let selected = 2; // Cancellation is the safe default.
					let wrappedLines: string[] = [];
					let wrappedWidth = 0;
					let scroll = 0;
					const terminalRows = (tui as { terminal?: { rows?: number } }).terminal?.rows ?? 24;
					const maxPlanLines = Math.max(1, Math.min(16, terminalRows - 8));
					let finished = false;
					const finish = (response: PlanApprovalResponse | null) => {
						if (finished) return;
						finished = true;
						signal.removeEventListener("abort", onAbort);
						done(response);
					};
					const onAbort = () => finish({ kind: "cancel" });
					signal.addEventListener("abort", onAbort, { once: true });
					if (signal.aborted) queueMicrotask(onAbort);

					const ensureWrapped = (width: number) => {
						if (width === wrappedWidth) return;
						wrappedWidth = width;
						const wrapWidth = Math.max(1, width);
						wrappedLines = wrapTextWithAnsi(safeDisplayText, wrapWidth).map((line) => truncateToWidth(line, wrapWidth));
					};
					return {
						render(width: number): string[] {
							const safeWidth = Math.max(1, width);
							ensureWrapped(safeWidth);
							const fit = (line: string) => truncateToWidth(line, safeWidth);
							const maxScroll = Math.max(0, wrappedLines.length - maxPlanLines);
							if (scroll > maxScroll) scroll = maxScroll;
							const lines: string[] = [];
							lines.push(fit(theme.fg("accent", theme.bold("Trio plan approval"))));
							if (wrappedLines.length > maxPlanLines) {
								lines.push(
									fit(
										theme.fg(
											"dim",
											`Plan lines ${scroll + 1}-${Math.min(wrappedLines.length, scroll + maxPlanLines)} of ${wrappedLines.length} — PgUp/PgDn to scroll`,
										),
									),
								);
							}
							for (const line of wrappedLines.slice(scroll, scroll + maxPlanLines)) lines.push(fit(line));
							lines.push("");
							lines.push(fit(theme.fg("dim", "Choose an action (Cancel is the safe default):")));
							for (let index = 0; index < options.length; index++) {
								const prefix = index === selected ? "→ " : "  ";
								const label = index === selected ? theme.fg("accent", options[index].label) : options[index].label;
								lines.push(fit(`${prefix}${label}`));
							}
							lines.push(fit(theme.fg("dim", "↑↓ select · Enter confirm · Esc cancel · PgUp/PgDn scroll plan")));
							return lines;
						},
						invalidate() {
							wrappedLines = [];
							wrappedWidth = 0;
						},
						dispose() {
							signal.removeEventListener("abort", onAbort);
						},
						handleInput(data: string) {
							if (keybindings.matches(data, "tui.select.up")) {
								selected = selected === 0 ? options.length - 1 : selected - 1;
							} else if (keybindings.matches(data, "tui.select.down")) {
								selected = selected === options.length - 1 ? 0 : selected + 1;
							} else if (keybindings.matches(data, "tui.select.confirm")) {
								finish(options[selected].response);
								return;
							} else if (keybindings.matches(data, "tui.select.cancel")) {
								finish({ kind: "cancel" });
								return;
							} else if (matchesKey(data, Key.pageDown)) {
								const maxScroll = Math.max(0, wrappedLines.length - maxPlanLines);
								scroll = Math.min(maxScroll, scroll + maxPlanLines);
							} else if (matchesKey(data, Key.pageUp)) {
								scroll = Math.max(0, scroll - maxPlanLines);
							} else if (matchesKey(data, Key.home)) {
								scroll = 0;
							} else if (matchesKey(data, Key.end)) {
								scroll = Math.max(0, wrappedLines.length - maxPlanLines);
							}
							tui.requestRender();
						},
					};
				});
				if (!result) return { kind: "cancel" };
				if (result.kind === "approve" || result.kind === "revise" || result.kind === "cancel") return result;
				return { kind: "invalid", message: "Unknown approval selection" };
			} catch (error) {
				return { kind: "error", message: error instanceof Error ? error.message : String(error) };
			}
		}

		try {
			const choice = await ctx.ui.select(safeDisplayText, [...RPC_APPROVAL_OPTIONS], {
				blockedKind: "permission",
				signal,
			});
			return mapApprovalChoice(choice);
		} catch (error) {
			return { kind: "error", message: error instanceof Error ? error.message : String(error) };
		}
	}

	async function collectRevisionFeedback(ctx: ExtensionContext, signal: AbortSignal): Promise<string | undefined> {
		if (signal.aborted || !ctx.hasUI) return undefined;
		try {
			const feedback = await ctx.ui.editor("Trio plan revision — describe what to change", "");
			if (signal.aborted) return undefined;
			return feedback;
		} catch {
			return undefined;
		}
	}

	function toPiToolResult(result: ToolResultContent) {
		return {
			content: result.content,
			details: result.details ?? {},
			...(result.terminate ? { terminate: true } : {}),
			...(result.isError ? { isError: true } : {}),
		};
	}

	const host: TrioRuntimeHost<ExtensionContext> = {
		getConfig: () => config,
		ensureToolsRegistered: () => ensureToolsRegistered(),
		getAllTools: () => pi.getAllTools(),
		getActiveTools: () => pi.getActiveTools(),
		setActiveTools: (names) => pi.setActiveTools(names),
		getActiveModel: (ctx) => (ctx.model ? { provider: ctx.model.provider, model: ctx.model.id } : undefined),
		findModel: (ctx, provider, model) => {
			const found = ctx.modelRegistry.find(provider, model);
			if (!found) return undefined;
			return { provider: found.provider, model: found.id, contextWindow: found.contextWindow };
		},
		setModel: async (ctx, ref) => {
			const model = ctx.modelRegistry.find(ref.provider, ref.model);
			if (!model) return false;
			return await pi.setModel(model);
		},
		getThinkingLevel: () => pi.getThinkingLevel() as ReturnType<typeof pi.getThinkingLevel>,
		setThinkingLevel: (level) => pi.setThinkingLevel(level as Parameters<typeof pi.setThinkingLevel>[0]),
		getContextUsage: (ctx) => {
			const usage = ctx.getContextUsage();
			return usage ? { tokens: usage.tokens, contextWindow: usage.contextWindow } : undefined;
		},
		appendEntry: (customType, data) => pi.appendEntry(customType, data),
		readBranchEntries: (ctx) => ctx.sessionManager.getBranch() as unknown as ReturnType<TrioRuntimeHost<ExtensionContext>["readBranchEntries"]>,
		getSessionIdentity: (ctx) => ({
			sessionId: ctx.sessionManager.getSessionId(),
			branchLeafId: ctx.sessionManager.getLeafId(),
		}),
		notify: (ctx, message, type = "info") => ctx.ui.notify(message, type),
		setStatus: (ctx, label) => setTrioStatus(ctx, label),
		hasUI: (ctx) => ctx.hasUI,
		presentPlanApproval: (ctx, _snapshot, displayText, signal) => presentPlanApproval(ctx, displayText, signal),
		collectRevisionFeedback: (ctx, signal) => collectRevisionFeedback(ctx, signal),
		abortRun: (ctx) => {
			try {
				if (!ctx.isIdle()) ctx.abort();
			} catch {
				// Aborting an already-idle run is a no-op.
			}
		},
		sendWorkflowStart: (task) => {
			pi.sendMessage(
				{
					customType: "trio-workflow-start",
					content: `[TRIO WORKFLOW REQUEST]\n${task}`,
					display: true,
					details: { task },
				},
				{ triggerTurn: true },
			);
		},
	};

	const controller = createTrioController<ExtensionContext>(host);

	function ensureToolsRegistered(): void {
		if (toolsRegistered) return;
		toolsRegistered = true;

		pi.registerTool({
			name: PLANNING_TOOLS.round,
			label: "Ask Trio Planning Questions",
			description:
				"Ask one round of independent planning questions with stable IDs. Calls ask_user automatically in the TUI, otherwise waits for a chat reply. Never approves a plan.",
			promptSnippet: "Run the planning interview via ask_user and record the round.",
			promptGuidelines: [
				`Use ${PLANNING_TOOLS.round} as the only call for an interview round. It invokes ask_user for you. Do not also ask in chat or call ask_user separately.`,
			],
			parameters: Type.Object({
				questions: Type.Array(
					Type.Object({
						id: Type.String({ description: "Stable question ID such as Q1" }),
						title: Type.String(),
						question: Type.String(),
						recommendation: Type.String({ description: "Recommendation phrased so yes accepts it, plus the trade-off" }),
						dependsOn: Type.Optional(Type.Array(Type.String())),
					}),
					{ minItems: 1 },
				),
			}),
			defaultActive: false,
			executionMode: "sequential",
			reachesTools: () => ["ask_user"],
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				const canAsk = ctx.mode === "tui" && ctx.hasUI && pi.getActiveTools().includes("ask_user") &&
					ctx.tools?.some((tool) => tool.name === "ask_user");
				const ask = canAsk ? (prompts: string[]) => askInterviewRound(ctx, prompts, signal) : undefined;
				return toPiToolResult(await controller.handlePlanRoundTool(params, ctx, ask, signal));
			},
		});

		pi.registerTool({
			name: PLANNING_TOOLS.resolve,
			label: "Record Trio Interview Answers",
			description:
				"After wizard answers or a new chat reply, record the user's answered, unanswered and obsolete decisions for the current round. Never invent or simulate answers.",
			promptSnippet: "Record the user's answers to the current Trio interview round.",
			promptGuidelines: [
				`Use ${PLANNING_TOOLS.resolve} only after ${PLANNING_TOOLS.round} returns wizard answers or the user replies in chat; preserve unanswered questions and mark obsolete branches.`,
			],
			parameters: Type.Object({
				updates: Type.Array(
					Type.Object({
						questionId: Type.String(),
						status: Type.String({ description: 'One of "answered", "unanswered", or "obsolete"' }),
						decision: Type.Optional(Type.String({ description: "Required when status is answered" })),
						note: Type.Optional(Type.String()),
					}),
					{ minItems: 1 },
				),
			}),
			defaultActive: false,
			executionMode: "sequential",
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				return toPiToolResult(await controller.handlePlanResolveTool(params, ctx));
			},
		});

		pi.registerTool({
			name: TRANSITION_TOOLS.delegate,
			label: "Propose Trio Plan for Approval",
			description:
				"Validate the complete plan and show the frozen handoff snapshot to the user in Pi's UI for explicit Approve and execute, Revise, or Cancel. Calling this tool never executes anything without deliberate user approval.",
			promptSnippet: "Propose the complete implementation plan and wait for explicit user approval in the Trio approval dialog.",
			promptGuidelines: [
				`Use ${TRANSITION_TOOLS.delegate} as the only tool call in its response once no material planning decisions remain; a chat reply is not approval.`,
			],
			parameters: Type.Object({
				task: Type.String({ description: "The concrete implementation task" }),
				scope: Type.String({ description: "Agreed scope of the implementation" }),
				exclusions: Type.Array(Type.String(), { description: "Work explicitly excluded from this plan" }),
				decisions: Type.Array(
					Type.Object({
						questionId: Type.String(),
						decision: Type.String({ description: "Copy the recorded user decision exactly" }),
					}),
					{ description: "Every recorded settled decision" },
				),
				constraints: Type.Array(Type.String(), { description: "Constraints the executor must respect" }),
				plan: Type.Array(Type.String(), { minItems: 1, description: "Ordered implementation steps" }),
				acceptanceCriteria: Type.Array(Type.String(), {
					minItems: 1,
					description: "Observable conditions that must be satisfied",
				}),
				relevantFiles: Type.Array(Type.String(), { description: "Likely relevant file paths" }),
				openQuestions: Type.Optional(Type.Array(Type.String(), { description: "Must be empty when requesting approval" })),
				workflowId: Type.Optional(Type.String()),
			}),
			defaultActive: false,
			executionMode: "sequential",
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				return toPiToolResult(await controller.handleDelegateTool(params, ctx, signal));
			},
		});

		pi.registerTool({
			name: TRANSITION_TOOLS.submit,
			label: "Submit Trio Work for Review",
			description:
				"Return completed executor work to the configured Trio reviewer model. Call this as the only tool in the response.",
			promptSnippet: "Switch from Trio execution to review with implementation and test evidence.",
			promptGuidelines: [
				`Use ${TRANSITION_TOOLS.submit} after implementation and validation, and call it as the only tool in the response.`,
			],
			parameters: Type.Object({
				summary: Type.String({ description: "Factual summary of changes made" }),
				testsRun: Type.Array(Type.String(), { description: "Tests or checks run, including outcomes" }),
				unresolvedIssues: Type.Optional(Type.Array(Type.String(), { description: "Known blockers or remaining risks" })),
			}),
			defaultActive: false,
			executionMode: "sequential",
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				return toPiToolResult(await controller.handleSubmitTool(params, ctx, signal));
			},
		});

		pi.registerTool({
			name: TRANSITION_TOOLS.revise,
			label: "Request Trio Changes",
			description:
				"Send concrete review findings back to the Trio executor for another implementation pass under the existing approved scope, or return to planning for fresh approval when the required work changes scope. Call this as the only tool in the response.",
			promptSnippet: "Switch from Trio review back to execution with required corrections, or back to planning for new scope.",
			promptGuidelines: [
				`Use ${TRANSITION_TOOLS.revise} only for verified review findings, and call it as the only tool in the response. Set newScope true when the changes alter the approved scope, decisions or acceptance criteria.`,
			],
			parameters: Type.Object({
				issues: Type.Array(Type.String(), { minItems: 1, description: "Specific review findings" }),
				requiredChanges: Type.Array(Type.String(), { minItems: 1, description: "Concrete corrections required" }),
				newScope: Type.Optional(
					Type.Boolean({
						description: "True when corrections change the approved scope, decisions or acceptance criteria; requires fresh user approval in planning.",
					}),
				),
			}),
			defaultActive: false,
			executionMode: "sequential",
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				return toPiToolResult(await controller.handleRequestChangesTool(params, ctx, signal));
			},
		});

		pi.registerTool({
			name: TRANSITION_TOOLS.approve,
			label: "Approve Trio Work",
			description:
				"Record the reviewer's verdict that the reviewed implementation is approved and move to the planner's final user-facing response. Call this as the only tool in the response.",
			promptSnippet: "Approve Trio implementation and prepare the final response.",
			promptGuidelines: [
				`Use ${TRANSITION_TOOLS.approve} only after reviewing the actual changes, and call it as the only tool in the response.`,
			],
			parameters: Type.Object({
				summary: Type.String({ description: "Review conclusion" }),
				remainingConcerns: Type.Optional(Type.Array(Type.String(), { description: "Caveats to disclose to the user" })),
			}),
			defaultActive: false,
			executionMode: "sequential",
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				return toPiToolResult(await controller.handleApproveTool(params, ctx, signal));
			},
		});
	}

	pi.registerCommand("trio", {
		description: "Run an explicit planner → executor → reviewer workflow",
		getArgumentCompletions(prefix) {
			const items = ["status", "config", "setup", "stop", "start "].map((value) => ({ value, label: value }));
			const filtered = items.filter((item) => item.value.startsWith(prefix));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			const input = args.trim();
			if (!input) {
				ctx.ui.notify("Usage: /trio <task> | /trio status | /trio config | /trio setup | /trio stop", "info");
				return;
			}

			if (input === "status") {
				const current = controller.getState();
				if (!current?.active) {
					ctx.ui.notify("Trio is idle. Transition tools are not active.", "info");
					return;
				}
				const maxReviewRounds = requireConfig().maxReviewRounds;
				const reviewRounds =
					maxReviewRounds === undefined ? `${current.reviewRound}` : `${current.reviewRound}/${maxReviewRounds}`;
				const planningInfo =
					current.phase === "planning" && current.planning
						? `; planning: ${current.planning.substate} (round ${current.planning.round}, ${current.planning.openQuestions.length} open, ${current.planning.decisions.length} settled)`
						: "";
				ctx.ui.notify(`Trio phase: ${current.phase}${planningInfo}; review rounds used: ${reviewRounds}`, "info");
				return;
			}

			if (input === "config") {
				const loaded = loadConfig(ctx);
				config = loaded.config;
				configPaths = loaded.paths;
				if (!config) {
					ctx.ui.notify(
						`Trio is not configured. Run /trio setup. Config will be saved to ${join(getAgentDir(), CONFIG_FILE_NAME)}.`,
						"info",
					);
					return;
				}
				ctx.ui.notify(`Trio config (${configPaths.join(", ")}):\n${JSON.stringify(config, null, 2)}`, "info");
				return;
			}

			if (input === "setup") {
				if (controller.getState()?.active) {
					ctx.ui.notify("Stop the active Trio workflow before changing its models.", "warning");
					return;
				}
				try {
					await runOnboarding(ctx);
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				}
				return;
			}

			if (input === "stop") {
				const wasActive = controller.getState()?.active === true;
				await controller.stopWorkflow(ctx);
				if (wasActive && !ctx.isIdle()) await ctx.waitForIdle();
				return;
			}

			const task = input.startsWith("start ") ? input.slice("start ".length).trim() : input;
			if (!task) {
				ctx.ui.notify("Usage: /trio start <task>", "error");
				return;
			}

			try {
				await ctx.waitForIdle();
				const currentConfig = await ensureConfigured(ctx);
				if (!currentConfig) return;
				const started = await controller.startWorkflow(task, ctx);
				if (started) await ctx.waitForIdle();
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	pi.on("tool_call", (event, ctx) => controller.handleToolCall(event, ctx));

	pi.on("context", async (event, ctx) => {
		const result = controller.handleContext(event.messages as Parameters<typeof controller.handleContext>[0], ctx);
		return result ? { messages: result.messages as unknown as typeof event.messages } : undefined;
	});

	pi.on("before_agent_start", async (event, ctx) => {
		await controller.handleBeforeAgentStart({ messageType: event.messageType }, ctx);
	});

	pi.on("session_compact", () => {
		controller.handleCompaction();
	});

	pi.on("agent_end", async (_event, ctx) => {
		await controller.handleAgentEnd(ctx);
	});

	pi.on("model_select", async (_event, ctx) => {
		await controller.handleModelChange(ctx);
	});

	pi.on("session_before_switch", () => {
		controller.handleSessionChange("session switch");
	});

	pi.on("session_before_fork", () => {
		controller.handleSessionChange("session fork");
	});

	pi.on("session_tree", async (_event, ctx) => {
		await controller.handleSessionTree(ctx);
	});

	pi.on("session_shutdown", () => {
		controller.handleSessionShutdown();
	});

	pi.on("session_start", async (_event, ctx) => {
		try {
			const loaded = loadConfig(ctx);
			config = loaded.config;
			configPaths = loaded.paths;
		} catch (error) {
			ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			config = undefined;
			configPaths = [];
		}
		await controller.handleSessionStart(ctx);
	});
}
