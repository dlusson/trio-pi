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
	TRIO_SESSION_CONFIG_ENTRY,
	TRIO_SESSION_CONFIG_VERSION,
	TRANSITION_TOOLS,
	applySessionConfig,
	hasSessionConfigOverrides,
	mergeTrioConfig,
	normalizeSessionConfigPatch,
	readLatestSessionConfig,
	sanitizeHandoffText,
	type ThinkingLevel,
	type TrioConfig,
	type TrioConfigPatch,
	type TrioRoleConfig,
	type TrioRoleConfigPatch,
} from "./core.ts";
import {
	createTrioController,
	type PlanApprovalResponse,
	type ToolResultContent,
	type TrioRuntimeHost,
} from "./workflow.ts";

const CONFIG_FILE_NAME = "trio.json";
const NO_THINKING_OVERRIDE = "No override";
const SESSION_ROLE_NAMES = ["planner", "executor", "reviewer"] as const;
const SESSION_ROLE_LABELS: Record<(typeof SESSION_ROLE_NAMES)[number], string> = {
	planner: "Planner",
	executor: "Executor",
	reviewer: "Reviewer",
};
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

interface LoadedTrioConfig {
	config: TrioConfig | undefined;
	baseConfig: TrioConfig | undefined;
	paths: string[];
	sessionOverrides: TrioConfigPatch;
}

function loadConfig(ctx: ExtensionContext): LoadedTrioConfig {
	let baseConfig: TrioConfig | undefined;
	const paths: string[] = [];
	const globalPath = join(getAgentDir(), CONFIG_FILE_NAME);
	const projectPath = join(ctx.cwd, CONFIG_DIR_NAME, CONFIG_FILE_NAME);

	if (existsSync(globalPath)) {
		baseConfig = mergeTrioConfig(undefined, readJsonFile(globalPath), globalPath);
		paths.push(globalPath);
	}
	if (ctx.isProjectTrusted() && existsSync(projectPath)) {
		baseConfig = mergeTrioConfig(baseConfig, readJsonFile(projectPath), projectPath);
		paths.push(projectPath);
	}

	const sessionOverrides = readLatestSessionConfig(ctx.sessionManager.getBranch()) ?? {};
	const hasSessionOverrides = hasSessionConfigOverrides(sessionOverrides);
	if (baseConfig && hasSessionOverrides) paths.push("session history (current branch)");
	const config = baseConfig && hasSessionOverrides ? applySessionConfig(baseConfig, sessionOverrides) : baseConfig;
	return { config, baseConfig, paths, sessionOverrides };
}

function formatConfigDetails(loaded: LoadedTrioConfig): string {
	if (!loaded.config) {
		const pending = hasSessionConfigOverrides(loaded.sessionOverrides)
			? "\nSession overrides exist but need a complete global or project configuration first."
			: "";
		return `Trio is not configured. Run /trio setup. Config will be saved to ${join(getAgentDir(), CONFIG_FILE_NAME)}.${pending}`;
	}
	const sources = loaded.paths.length > 0 ? loaded.paths.join(", ") : "current session";
	const overrides = hasSessionConfigOverrides(loaded.sessionOverrides)
		? `\nSession overrides (this session only):\n${JSON.stringify(loaded.sessionOverrides, null, 2)}`
		: "\nSession overrides: none";
	return `Trio config (${sources}):\n${JSON.stringify(loaded.config, null, 2)}${overrides}`;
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

	function applyLoadedConfig(loaded: LoadedTrioConfig): LoadedTrioConfig {
		config = loaded.config;
		configPaths = loaded.paths;
		return loaded;
	}

	function refreshConfig(ctx: ExtensionContext): LoadedTrioConfig {
		return applyLoadedConfig(loadConfig(ctx));
	}

	function persistSessionOverrides(ctx: ExtensionContext, overrides: TrioConfigPatch): LoadedTrioConfig {
		const normalized = normalizeSessionConfigPatch(overrides, "session config");
		pi.appendEntry(TRIO_SESSION_CONFIG_ENTRY, {
			version: TRIO_SESSION_CONFIG_VERSION,
			overrides: normalized,
		});
		return refreshConfig(ctx);
	}

	function pruneSessionRolePatch(
		overrides: TrioConfigPatch,
		role: (typeof SESSION_ROLE_NAMES)[number],
	): void {
		const rolePatch = overrides[role];
		if (rolePatch && Object.keys(rolePatch).length === 0) delete overrides[role];
	}

	async function chooseSessionModel(
		ctx: ExtensionContext,
		models: Model<any>[],
		title: string,
		inheritLabel: string,
		currentKey: string,
	): Promise<{ kind: "inherit" } | { kind: "model"; model: Model<any> } | undefined> {
		const sorted = [...models].sort((left, right) => modelKey(left).localeCompare(modelKey(right)));
		const optionToChoice = new Map<string, { kind: "inherit" } | { kind: "model"; model: Model<any> }>();
		optionToChoice.set(inheritLabel, { kind: "inherit" });
		for (const model of sorted) optionToChoice.set(formatModelOption(model, currentKey), { kind: "model", model });
		const selected = await ctx.ui.select(title, [...optionToChoice.keys()]);
		return selected === undefined ? undefined : optionToChoice.get(selected);
	}

	async function editSessionRoleModel(
		ctx: ExtensionContext,
		loaded: LoadedTrioConfig,
		role: (typeof SESSION_ROLE_NAMES)[number],
	): Promise<LoadedTrioConfig> {
		const base = loaded.baseConfig;
		const effective = loaded.config;
		if (!base || !effective) return loaded;
		const models = await ctx.modelRegistry.getAvailable();
		if (models.length === 0) {
			ctx.ui.notify("No authenticated models are available. Configure a model with /login first.", "error");
			return loaded;
		}
		const baseRole = base[role];
		const effectiveRole = effective[role];
		const inheritLabel = `Inherit base model (${baseRole.provider}/${baseRole.model})`;
		const choice = await chooseSessionModel(
			ctx,
			models,
			`Trio session: choose the ${role} model override`,
			inheritLabel,
			`${effectiveRole.provider}/${effectiveRole.model}`,
		);
		if (!choice) return loaded;
		const next: TrioConfigPatch = JSON.parse(JSON.stringify(loaded.sessionOverrides)) as TrioConfigPatch;
		const rolePatch: TrioRoleConfigPatch = next[role] ?? {};
		if (choice.kind === "inherit") {
			delete rolePatch.provider;
			delete rolePatch.model;
		} else {
			rolePatch.provider = choice.model.provider;
			rolePatch.model = choice.model.id;
			if (rolePatch.thinkingLevel !== undefined && rolePatch.thinkingLevel !== null) {
				const supported = getSupportedThinkingLevels(choice.model);
				if (!supported.includes(rolePatch.thinkingLevel)) delete rolePatch.thinkingLevel;
			}
		}
		next[role] = rolePatch;
		pruneSessionRolePatch(next, role);
		const updated = persistSessionOverrides(ctx, next);
		ctx.ui.notify(
			choice.kind === "inherit"
				? `Trio session ${role} model override cleared; inheriting base model.`
				: `Trio session ${role} model override set to ${choice.model.provider}/${choice.model.id}.`,
			"info",
		);
		return updated;
	}

	async function editSessionRoleThinking(
		ctx: ExtensionContext,
		loaded: LoadedTrioConfig,
		role: (typeof SESSION_ROLE_NAMES)[number],
	): Promise<LoadedTrioConfig> {
		const base = loaded.baseConfig;
		const effective = loaded.config;
		if (!base || !effective) return loaded;
		const baseRole = base[role];
		const effectiveRole = effective[role];
		const model = ctx.modelRegistry.find(effectiveRole.provider, effectiveRole.model);
		if (!model) {
			ctx.ui.notify(`Configured Trio model not found: ${effectiveRole.provider}/${effectiveRole.model}`, "error");
			return loaded;
		}
		const inheritLabel = `Inherit base thinking level (${baseRole.thinkingLevel ?? "no override"})`;
		const noLevelLabel = "No thinking level (Pi default)";
		const optionToChoice = new Map<string, "inherit" | "clear" | ThinkingLevel>([
			[inheritLabel, "inherit"],
			[noLevelLabel, "clear"],
		]);
		for (const level of getSupportedThinkingLevels(model)) {
			optionToChoice.set(String(level), level as ThinkingLevel);
		}
		const selected = await ctx.ui.select(
			`Trio session: choose the ${role} thinking level override (${effectiveRole.provider}/${effectiveRole.model})`,
			[...optionToChoice.keys()],
		);
		const choice = selected === undefined ? undefined : optionToChoice.get(selected);
		if (!choice) return loaded;
		const next: TrioConfigPatch = JSON.parse(JSON.stringify(loaded.sessionOverrides)) as TrioConfigPatch;
		const rolePatch: TrioRoleConfigPatch = next[role] ?? {};
		if (choice === "inherit") delete rolePatch.thinkingLevel;
		else if (choice === "clear") rolePatch.thinkingLevel = null;
		else rolePatch.thinkingLevel = choice;
		next[role] = rolePatch;
		pruneSessionRolePatch(next, role);
		const updated = persistSessionOverrides(ctx, next);
		ctx.ui.notify(
			choice === "inherit"
				? `Trio session ${role} thinking override cleared; inheriting base thinking level.`
				: choice === "clear"
					? `Trio session ${role} thinking set to Pi default for this session.`
					: `Trio session ${role} thinking override set to ${choice}.`,
			"info",
		);
		return updated;
	}

	async function editSessionMaxReviewRounds(
		ctx: ExtensionContext,
		loaded: LoadedTrioConfig,
	): Promise<LoadedTrioConfig> {
		if (!loaded.baseConfig || !loaded.config) return loaded;
		const baseCap = loaded.baseConfig.maxReviewRounds;
		const effectiveCap = loaded.config.maxReviewRounds;
		const optionToChoice = new Map<string, "inherit" | number | null>([
			[`Inherit base review-round cap (${baseCap ?? "uncapped"})`, "inherit"],
			["Uncapped (no cap)", null],
		]);
		for (let index = 0; index <= 20; index++) optionToChoice.set(String(index), index);
		const selected = await ctx.ui.select(
			`Trio session: choose the max review rounds override (current: ${effectiveCap ?? "uncapped"})`,
			[...optionToChoice.keys()],
		);
		if (selected === undefined || !optionToChoice.has(selected)) return loaded;
		const choice = optionToChoice.get(selected) as "inherit" | number | null;
		const next: TrioConfigPatch = JSON.parse(JSON.stringify(loaded.sessionOverrides)) as TrioConfigPatch;
		if (choice === "inherit") delete next.maxReviewRounds;
		else if (choice === null) next.maxReviewRounds = null;
		else next.maxReviewRounds = choice;
		const updated = persistSessionOverrides(ctx, next);
		ctx.ui.notify(
			choice === "inherit"
				? "Trio session review-round cap override cleared; inheriting base cap."
				: choice === null
					? "Trio session review-round cap set to uncapped."
					: `Trio session review-round cap override set to ${choice}.`,
			"info",
		);
		return updated;
	}

	async function runSessionConfigMenu(ctx: ExtensionContext): Promise<void> {
		if (!ctx.hasUI) {
			ctx.ui.notify("Trio session configuration needs an interactive UI. Run /trio session in the TUI, or use /trio session clear.", "error");
			return;
		}
		let loaded = refreshConfig(ctx);
		if (!loaded.baseConfig) {
			ctx.ui.notify("Trio is not configured. Run /trio setup first to create the global or project defaults.", "error");
			return;
		}
		while (true) {
			const current = loaded.config!;
			const menu: Array<[string, string]> = [];
			for (const role of SESSION_ROLE_NAMES) {
				const roleConfig = current[role];
				menu.push([`${SESSION_ROLE_LABELS[role]} model (current: ${roleConfig.provider}/${roleConfig.model})`, `model:${role}`]);
				menu.push([`${SESSION_ROLE_LABELS[role]} thinking (current: ${roleConfig.thinkingLevel ?? NO_THINKING_OVERRIDE})`, `thinking:${role}`]);
			}
			menu.push([`Max review rounds (current: ${current.maxReviewRounds ?? "uncapped"})`, "rounds"]);
			menu.push(["Show effective configuration and overrides", "show"]);
			menu.push(["Clear all session overrides", "clear"]);
			menu.push(["Done", "done"]);
			const selected = await ctx.ui.select(
				"Trio session config — choose a setting to override for this Pi session",
				menu.map(([label]) => label),
			);
			if (selected === undefined) break;
			const action = menu.find(([label]) => label === selected)?.[1];
			if (!action || action === "done") break;
			if (action === "show") {
				ctx.ui.notify(formatConfigDetails(loaded), "info");
				continue;
			}
			if (action === "clear") {
				if (!hasSessionConfigOverrides(loaded.sessionOverrides)) {
					ctx.ui.notify("Trio has no session overrides to clear.", "info");
					continue;
				}
				loaded = persistSessionOverrides(ctx, {});
				ctx.ui.notify("Trio session overrides cleared; global/project defaults are active again.", "info");
				continue;
			}
			if (action === "rounds") {
				loaded = await editSessionMaxReviewRounds(ctx, loaded);
				continue;
			}
			const [field, role] = action.split(":") as ["model" | "thinking", (typeof SESSION_ROLE_NAMES)[number]];
			loaded =
				field === "model"
					? await editSessionRoleModel(ctx, loaded, role)
					: await editSessionRoleThinking(ctx, loaded, role);
		}
	}

	function clearSessionOverrides(ctx: ExtensionContext): boolean {
		const loaded = refreshConfig(ctx);
		if (!hasSessionConfigOverrides(loaded.sessionOverrides)) return false;
		persistSessionOverrides(ctx, {});
		return true;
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
		const loaded = refreshConfig(ctx);
		const sessionNote = hasSessionConfigOverrides(loaded.sessionOverrides)
			? "\nSession overrides remain active for this session; run /trio config to see the effective configuration."
			: "";
		ctx.ui.notify(
			`Trio setup complete.\nPlanner: ${formatRoleSummary(selectedConfig.planner)}\nExecutor: ${formatRoleSummary(selectedConfig.executor)}\nReviewer: ${formatRoleSummary(selectedConfig.reviewer)}\nSaved to ${configPath}. Edit the configuration there or run /trio setup again.${sessionNote}`,
			"info",
		);
		return loaded.config ?? selectedConfig;
	}

	async function ensureConfigured(ctx: ExtensionContext): Promise<TrioConfig | undefined> {
		const loaded = refreshConfig(ctx);
		if (loaded.config) return loaded.config;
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
			const items = ["status", "config", "setup", "session", "session clear", "stop", "start "].map((value) => ({
				value,
				label: value,
			}));
			const filtered = items.filter((item) => item.value.startsWith(prefix));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			const input = args.trim();
			if (!input) {
				ctx.ui.notify("Usage: /trio <task> | /trio status | /trio config | /trio setup | /trio session [clear] | /trio stop", "info");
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
				try {
					const loaded = refreshConfig(ctx);
					ctx.ui.notify(formatConfigDetails(loaded), "info");
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				}
				return;
			}

			if (input === "session" || input.startsWith("session ")) {
				if (controller.getState()?.active) {
					ctx.ui.notify("Stop the active Trio workflow before changing its configuration.", "warning");
					return;
				}
				const action = input.slice("session".length).trim();
				try {
					if (action === "clear") {
						const cleared = clearSessionOverrides(ctx);
						ctx.ui.notify(
							cleared
								? "Trio session overrides cleared; global/project defaults are active again."
								: "Trio has no session overrides to clear.",
							"info",
						);
						return;
					}
					if (action !== "") {
						ctx.ui.notify("Usage: /trio session | /trio session clear", "info");
						return;
					}
					await runSessionConfigMenu(ctx);
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				}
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
		try {
			refreshConfig(ctx);
		} catch (error) {
			ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			config = undefined;
			configPaths = [];
		}
		await controller.handleSessionTree(ctx);
	});

	pi.on("session_shutdown", () => {
		controller.handleSessionShutdown();
	});

	pi.on("session_start", async (_event, ctx) => {
		try {
			refreshConfig(ctx);
		} catch (error) {
			ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			config = undefined;
			configPaths = [];
		}
		await controller.handleSessionStart(ctx);
	});
}
