import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import {
	TRIO_SESSION_CONFIG_ENTRY,
	TRIO_STATE_ENTRY,
	formatExecutorHandoff,
	formatHandoffContent,
	formatPlanApprovalText,
	sanitizeHandoffText,
} from "../src/core.ts";

function isUsablePiNodeModules(dir: string): boolean {
	return (
		existsSync(join(dir, "@earendil-works/pi-coding-agent/package.json")) &&
		existsSync(join(dir, "@earendil-works/pi-tui/package.json")) &&
		existsSync(join(dir, "typebox/package.json"))
	);
}

function findPiNodeModules(): string {
	const candidates: string[] = [];
	const add = (dir: string | undefined) => {
		if (dir) candidates.push(dir);
	};
	add(process.env.PI_NODE_MODULES);
	if (process.env.PI_PACKAGE_DIR) add(resolve(process.env.PI_PACKAGE_DIR, "..", ".."));
	const installRoots: string[] = [];
	if (process.env.PI_MANAGED_INSTALL_ROOT) installRoots.push(process.env.PI_MANAGED_INSTALL_ROOT);
	try {
		const piPath = execFileSync("sh", ["-c", "command -v pi"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (piPath) {
			let resolved = piPath;
			try {
				resolved = realpathSync(piPath);
			} catch {
				// The launcher may be a shell script rather than a symlink.
			}
			const agentDir = dirname(dirname(resolved));
			installRoots.push(join(agentDir, "install"));
		}
	} catch {
		// pi may not be on PATH; the homedir fallback below covers managed installs.
	}
	const home = process.env.HOME ?? homedir();
	installRoots.push(join(home, ".pi", "agent", "install"));
	for (const root of installRoots) {
		try {
			const version = readFileSync(join(root, "current-version"), "utf8").trim();
			if (version) add(join(root, "releases", version, "node_modules"));
		} catch {
			// No managed current-version marker.
		}
		try {
			const releasesDir = join(root, "releases");
			for (const entry of readdirSync(releasesDir).sort().reverse()) {
				add(join(releasesDir, entry, "node_modules"));
			}
		} catch {
			// No releases directory.
		}
	}
	for (let dir = process.cwd(); ; dir = dirname(dir)) {
		add(join(dir, "node_modules"));
		if (dir === dirname(dir)) break;
	}
	for (const candidate of candidates) {
		if (isUsablePiNodeModules(candidate)) return candidate;
	}
	throw new Error(
		"Adapter tests require the installed Pi 1.10 host packages (@earendil-works/pi-coding-agent and @earendil-works/pi-tui) and typebox. Set PI_NODE_MODULES to a node_modules directory containing them.",
	);
}

let cachedPiNodeModules: string | undefined;
function piNodeModules(): string {
	if (!cachedPiNodeModules) cachedPiNodeModules = findPiNodeModules();
	return cachedPiNodeModules;
}

function piParentUrl(): string {
	return pathToFileURL(join(piNodeModules(), "@earendil-works/pi-coding-agent/package.json")).href;
}

registerHooks({
	resolve(specifier, context, nextResolve) {
		try {
			return nextResolve(specifier, context);
		} catch (error) {
			if (specifier.startsWith("@earendil-works/") || specifier === "typebox") {
				return nextResolve(specifier, { ...context, parentURL: piParentUrl() });
			}
			throw error;
		}
	},
});

const { default: trioExtension } = await import("../src/index.ts");
const piTui = await import("@earendil-works/pi-tui");
const piCoding = await import("@earendil-works/pi-coding-agent");
const { wrapRegisteredTool } = piCoding;
const { matchesKey, visibleWidth, Key, KeybindingsManager, TUI_KEYBINDINGS } = piTui;

const CONFIG = {
	planner: { provider: "prov", model: "planner" },
	executor: { provider: "prov", model: "executor" },
	reviewer: { provider: "prov", model: "reviewer" },
};

const tempRoot = mkdtempSync(join(tmpdir(), "trio-adapter-test-"));
const agentDir = join(tempRoot, "agent");
mkdirSync(agentDir, { recursive: true });
function writeAdapterConfig(value: unknown): string {
	const text = `${JSON.stringify(value, null, 2)}\n`;
	writeFileSync(join(agentDir, "trio.json"), text, "utf8");
	return text;
}
writeAdapterConfig(CONFIG);
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(tempRoot, { recursive: true, force: true });
});

function makeModel(id: string, overrides: Record<string, unknown> = {}) {
	return {
		id,
		name: id,
		provider: "prov",
		api: "openai-completions",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 8192,
		...overrides,
	};
}

function builtinTool(name: string) {
	return {
		name,
		description: `${name} tool`,
		parameters: { type: "object", properties: {} },
		sourceInfo: { source: "builtin", path: `builtin:${name}`, scope: "temporary", origin: "top-level" },
		exposure: "direct",
	};
}

function handoffParams(overrides: Record<string, unknown> = {}) {
	return {
		task: "Add CSV export to the orders table.",
		scope: "Add a CSV export action to the orders table using the current filters.",
		exclusions: ["No scheduled exports"],
		decisions: [],
		constraints: ["Use existing permission checks"],
		plan: [
			"Add export button to the orders toolbar",
			"Generate CSV from current filtered rows",
			"Add tests for filtered rows and permission checks",
		],
		acceptanceCriteria: ["CSV download matches filtered rows"],
		relevantFiles: ["src/orders.ts", "test/orders.test.ts"],
		...overrides,
	};
}

type SelectResponse =
	| string
	| undefined
	| Error
	| ((title: string, options: string[]) => string | undefined);

function createHarness(options: {
	mode?: "tui" | "rpc";
	rpcChoice?: string;
	selectResults?: SelectResponse[];
	modelOptions?: Record<string, Record<string, unknown>>;
	initialEntries?: Array<Record<string, unknown>>;
} = {}) {
	const mode = options.mode ?? "tui";
	const rpcChoice = options.rpcChoice ?? "Cancel";
	const selectResults = options.selectResults ? [...options.selectResults] : undefined;
	const selectCalls: Array<{ title: string; options: string[] }> = [];
	const projectDir = join(tempRoot, `project-${Math.random().toString(36).slice(2, 10)}`);
	mkdirSync(join(projectDir, "src"), { recursive: true });
	mkdirSync(join(projectDir, "test"), { recursive: true });
	const models = new Map<string, ReturnType<typeof makeModel>>();
	for (const id of ["planner", "executor", "reviewer", "original", "other"]) {
		const model = makeModel(id, options.modelOptions?.[id]);
		models.set(`prov/${id}`, model);
	}

	const logs: Array<Record<string, unknown>> = [];
	const entries: Array<Record<string, unknown>> = options.initialEntries
		? options.initialEntries.map((entry) => structuredClone(entry))
		: [];
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	const registeredTools = new Map<string, any>();
	const registeredCommands = new Map<string, any>();
	const allTools: any[] = [
		builtinTool("read"),
		builtinTool("grep"),
		builtinTool("find"),
		builtinTool("ls"),
		builtinTool("bash"),
		builtinTool("edit"),
		builtinTool("write"),
		{
			name: "custom_tool",
			description: "custom",
			parameters: { type: "object", properties: {} },
			sourceInfo: { source: "extension", path: "/tmp/custom.ts", scope: "user", origin: "top-level" },
			exposure: "direct",
		},
	];
	let activeTools = ["read", "bash", "edit", "write"];
	let thinkingLevel = "medium";
	let revisionFeedback = "Keep headers and export the current page only.";
	let activeComponent: any;
	let componentResolve: (() => void) | undefined;
	let componentPromise = Promise.resolve();
	let componentWaiters: Array<(component: any) => void> = [];
	let renderRequests = 0;

	const keybindings = new KeybindingsManager(TUI_KEYBINDINGS);
	const theme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	};
	const tui = {
		terminal: { rows: 24, columns: 80 },
		requestRender() {
			renderRequests += 1;
		},
	};

	const ctx: any = {
		cwd: projectDir,
		mode,
		hasUI: true,
		isProjectTrusted: () => false,
		model: models.get("prov/original"),
		modelRegistry: {
			find(provider: string, id: string) {
				return models.get(`${provider}/${id}`);
			},
			getAvailable() {
				return [...models.values()];
			},
		},
		getContextUsage: () => undefined,
		isIdle: () => false,
		waitForIdle: async () => {},
		abort: () => {
			logs.push({ type: "abort" });
		},
		sessionManager: {
			getBranch: () => entries,
			getEntries: () => entries,
			getSessionId: () => "adapter-session",
			getLeafId: () => "adapter-leaf",
		},
		ui: {
			theme,
			notify(message: string, type = "info") {
				logs.push({ type: "notify", message, notifyType: type });
			},
			setStatus(key: string, text: string | undefined) {
				logs.push({ type: "status", key, text });
			},
			async select(title: string, choices: string[]) {
				selectCalls.push({ title, options: [...choices] });
				logs.push({ type: "select", title, options: [...choices] });
				if (selectResults) {
					if (selectResults.length === 0) throw new Error(`Unexpected UI select call: ${title}`);
					const next = selectResults.shift();
					const response = typeof next === "function" ? next(title, [...choices]) : next;
					if (response instanceof Error) throw response;
					return response;
				}
				return rpcChoice;
			},
			async editor(_title: string, _prefill?: string) {
				logs.push({ type: "editor" });
				return revisionFeedback;
			},
			custom(factory: any) {
				logs.push({ type: "custom" });
				componentPromise = new Promise<void>((resolveComponent) => {
					componentResolve = resolveComponent;
				});
				return new Promise((resolveDialog) => {
					const done = (value: unknown) => {
						logs.push({ type: "customDone", value });
						if (activeComponent?.dispose) {
							try {
								activeComponent.dispose();
							} catch {
								// dispose is best-effort in Pi too
							}
						}
						resolveDialog(value);
					};
					const maybe = factory(tui, theme, keybindings, done);
					Promise.resolve(maybe).then((component) => {
						activeComponent = component;
						const waiters = componentWaiters;
						componentWaiters = [];
						for (const resolve of waiters) resolve(component);
						componentResolve?.();
						componentResolve = undefined;
					});
				});
			},
		},
	};

	const pi: any = {
		registerTool(definition: any) {
			registeredTools.set(definition.name, definition);
			allTools.push({
				name: definition.name,
				description: definition.description,
				parameters: definition.parameters,
				sourceInfo: { source: "extension", path: `/tmp/${definition.name}.ts`, scope: "user", origin: "top-level" },
				exposure: definition.exposure ?? "direct",
				reachesTools: definition.reachesTools,
			});
			logs.push({ type: "registerTool", name: definition.name, defaultActive: definition.defaultActive });
		},
		registerCommand(name: string, options: any) {
			registeredCommands.set(name, options);
		},
		on(event: string, handler: (...args: any[]) => any) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {
				const index = list.indexOf(handler);
				if (index >= 0) list.splice(index, 1);
			};
		},
		getAllTools: () => allTools,
		getActiveTools: () => [...activeTools],
		setActiveTools(names: string[]) {
			activeTools = [...names];
			logs.push({ type: "setActiveTools", names: [...names] });
		},
		getThinkingLevel: () => thinkingLevel,
		setThinkingLevel(level: string) {
			thinkingLevel = level;
			logs.push({ type: "setThinkingLevel", level });
		},
		appendEntry(customType: string, data: unknown) {
			entries.push({ type: "custom", customType, data: structuredClone(data) });
			logs.push({ type: "persist", customType, data: structuredClone(data) });
		},
		sendMessage(message: unknown, options?: unknown) {
			logs.push({ type: "sendMessage", message, options });
		},
		sendUserMessage() {},
		async setModel(model: any) {
			const previousModel = ctx.model;
			ctx.model = model;
			logs.push({ type: "setModel", key: `${model.provider}/${model.id}` });
			for (const handler of handlers.get("model_select") ?? []) {
				await handler({ type: "model_select", model, previousModel, source: "set" }, ctx);
			}
			return true;
		},
		onModelSelect() {},
		getFlag: () => undefined,
	};
	trioExtension(pi);

	async function fire(event: string, payload: Record<string, unknown> = {}) {
		for (const handler of handlers.get(event) ?? []) {
			await handler({ type: event, ...payload }, ctx);
		}
	}

	async function start(task: string) {
		const command = registeredCommands.get("trio");
		assert.ok(command, "/trio command was not registered");
		await command.handler(`start ${task}`, ctx);
	}

	async function setup() {
		const command = registeredCommands.get("trio");
		assert.ok(command, "/trio command was not registered");
		await command.handler("setup", ctx);
	}

	async function session(args = "") {
		const command = registeredCommands.get("trio");
		assert.ok(command, "/trio command was not registered");
		await command.handler(args ? `session ${args}` : "session", ctx);
	}

	async function showConfig() {
		const command = registeredCommands.get("trio");
		assert.ok(command, "/trio command was not registered");
		await command.handler("config", ctx);
	}

	async function stop() {
		const command = registeredCommands.get("trio");
		assert.ok(command, "/trio command was not registered");
		await command.handler("stop", ctx);
	}

	function waitForPicker(previous?: any): Promise<any> {
		if (activeComponent && activeComponent !== previous) return Promise.resolve(activeComponent);
		return new Promise((resolve, reject) => {
			const waiter = (component: any) => {
				clearTimeout(timer);
				resolve(component);
			};
			const timer = setTimeout(() => {
				componentWaiters = componentWaiters.filter((entry) => entry !== waiter);
				reject(new Error("Timed out waiting for Trio picker"));
			}, 2000);
			componentWaiters.push(waiter);
		});
	}

	async function invokeTool(name: string, params: Record<string, unknown>) {
		const definition = registeredTools.get(name);
		assert.ok(definition, `${name} was not registered by workflow startup`);
		assert.equal(definition.defaultActive, false);
		const wrapped = wrapRegisteredTool(
			{ definition, sourceInfo: { source: "extension", path: "/tmp/trio.ts", scope: "user", origin: "top-level" } },
			{ createToolContext: () => ctx },
		);
		return await wrapped.execute("adapter-call", params, undefined, undefined);
	}

	function invokeDelegate(params: Record<string, unknown>) {
		return invokeTool("trio_delegate_to_executor", params);
	}

	async function beginApproval(params: Record<string, unknown>) {
		const resultPromise = invokeDelegate(params);
		await componentPromise;
		assert.ok(activeComponent, "approval component was not created");
		return { resultPromise, component: activeComponent };
	}

	function pressedKey(id: string): string {
		const sequences: Record<string, string> = {
			enter: "\r",
			escape: "\x1b",
			up: "\x1b[A",
			down: "\x1b[B",
			end: "\x1b[F",
			home: "\x1b[H",
			pageDown: "\x1b[6~",
			pageUp: "\x1b[5~",
		};
		const sequence = sequences[id];
		assert.ok(sequence, `no test sequence for ${id}`);
		assert.equal(matchesKey(sequence, id), true, `real Pi key matcher rejected ${id}`);
		return sequence;
	}

	function currentState() {
		for (let index = entries.length - 1; index >= 0; index--) {
			const entry = entries[index];
			if (entry.type === "custom" && entry.customType === TRIO_STATE_ENTRY) {
				return entry.data as any;
			}
		}
		return undefined;
	}

	return {
		ctx,
		pi,
		logs,
		entries,
		get activeTools() {
			return activeTools;
		},
		get thinkingLevel() {
			return thinkingLevel;
		},
		get activeComponent() {
			return activeComponent;
		},
		get renderRequests() {
			return renderRequests;
		},
		get revisionFeedback() {
			return revisionFeedback;
		},
		set revisionFeedback(value: string) {
			revisionFeedback = value;
		},
		selectCalls,
		fire,
		start,
		setup,
		session,
		showConfig,
		stop,
		waitForPicker,
		invokeDelegate,
		invokeTool,
		beginApproval,
		pressedKey,
		currentState,
		tui,
		keybindings,
	};
}

function assertLinesFit(lines: string[], width: number) {
	assert.ok(lines.length > 0, "component returned no lines");
	for (const line of lines) {
		assert.ok(visibleWidth(line) <= width, `line exceeds width ${width}: ${JSON.stringify(line)} (width ${visibleWidth(line)})`);
	}
}

test("Pi adapter TUI approval dialog renders, wraps, scrolls, sanitizes and enforces choices", async (t) => {
	const longSteps = Array.from({ length: 14 }, (_, index) => `Step ${index + 1}: implement carefully with validation and tests`);
	const longAcceptance = [
		"CSV matches filtered rows",
		"Permissions remain enforced",
		"Existing orders table behavior is unchanged",
		"Tests cover empty result and quoting",
		"CSV download filename is deterministic",
		"Large export messaging is clear",
		"Ancillary toolbar layout stays intact",
		"Final acceptance marker: ZZZ-LAST-ACCEPTANCE",
	];
	const taskWithTerminalText = "Add CSV export with \u001b[31mred-alert\u001b[0m and \u0007bell text.";
	const params = handoffParams({
		task: taskWithTerminalText,
		scope: "Export using \u001b[32mgreen-scope\u001b[0m styling and \u001b]8;;https://evil.invalid\u0007link-text\u001b]8;;\u0007 plain text.",
		plan: longSteps,
		acceptanceCriteria: longAcceptance,
	});

	await t.test("first render at 80, narrow widths, resize, scroll to last acceptance criterion, and deliberate approval", async () => {
		const harness = createHarness();
		await harness.start(taskWithTerminalText);
		assert.equal(harness.currentState()?.phase, "planning");
		const { resultPromise, component } = await harness.beginApproval(params);

		const at80 = component.render(80);
		assertLinesFit(at80, 80);
		const text80 = at80.join("\n");
		assert.match(text80, /Trio plan approval/);
		assert.match(text80, /Destination: prov\/executor/);
		assert.equal(text80.includes("\u001b"), false, "untrusted terminal escapes must be stripped");
		assert.match(text80, /red-alert/);
		assert.match(text80, /green-scope/);
		assert.match(text80, /link-text/);
		assert.equal(text80.includes("red-alert\u001b"), false);
		assert.match(text80, /→ Cancel/, "Cancel must be the safe default selection");
		assert.ok(component.render(1).length > 0);
		assertLinesFit(component.render(1), 1);

		const narrow = component.render(29);
		assertLinesFit(narrow, 29);
		assert.equal(narrow.join("\n").includes("\u001b[31m"), false);
		assert.equal(narrow.join("\n").includes("\u001b[32m"), false);
		assert.equal(narrow.join("\n").includes("\u001b]"), false);
		assert.equal(narrow.join("\n").includes("\u0007"), false);
		const narrowText = narrow.join("\n");
		assert.match(narrowText, /Trio plan approval/);
		assert.match(narrowText, /Cancel/);
		assert.ok(narrowText.length > 0);
		const resized = component.render(72);
		assertLinesFit(resized, 72);

		const beforeScroll = component.render(60).join("\n");
		assert.equal(beforeScroll.includes("ZZZ-LAST-ACCEPTANCE"), false, "long plan starts before the last acceptance criterion");
		for (let index = 0; index < 30; index++) component.handleInput(harness.pressedKey("pageDown"));
		const scrolled = component.render(60);
		assertLinesFit(scrolled, 60);
		const scrolledText = scrolled.join("\n");
		assert.match(scrolledText, /ZZZ-LAST-ACCEPTANCE/);
		assert.ok(harness.renderRequests > 0);
		const atEnd = component.render(60).join("\n");
		assert.match(atEnd, /ZZZ-LAST-ACCEPTANCE/);
		component.handleInput(harness.pressedKey("home"));
		assert.match(component.render(60).join("\n"), /Trio plan approval/);

		// Cancel is selected by default: moving up twice reaches deliberate approval.
		component.handleInput(harness.pressedKey("up"));
		assert.match(component.render(60).join("\n"), /→ Revise/);
		component.handleInput(harness.pressedKey("up"));
		const approveView = component.render(60).join("\n");
		assert.match(approveView, /→ Approve and execute/);
		const modelSwitchesBefore = harness.logs.filter((entry) => entry.type === "setModel" && entry.key === "prov/executor").length;
		component.handleInput(harness.pressedKey("enter"));
		const result = await resultPromise;

		assert.equal(result.details.executed, true);
		assert.equal(harness.currentState().phase, "executing");
		assert.equal(harness.ctx.model.id, "executor");
		assert.ok(harness.activeTools.includes("trio_submit_for_review"));
		assert.equal(
			harness.logs.filter((entry) => entry.type === "setModel" && entry.key === "prov/executor").length,
			modelSwitchesBefore + 1,
		);
		const persistedExecuting = harness.logs.filter(
			(entry) => entry.type === "persist" && entry.data?.phase === "executing",
		);
		assert.equal(persistedExecuting.length, 1);
		assert.match(result.content[0].text, /TRIO APPROVED PLAN/);
		assert.match(result.content[0].text, /ZZZ-LAST-ACCEPTANCE/);
	});

	await t.test("Enter on the default cancels safely with no execution", async () => {
		const harness = createHarness();
		await harness.start("Add CSV export to the orders table.");
		const { resultPromise, component } = await harness.beginApproval(handoffParams());
		assert.match(component.render(60).join("\n"), /→ Cancel/);
		component.handleInput(harness.pressedKey("enter"));
		const result = await resultPromise;
		assert.equal(result.terminate, true);
		assert.notEqual(result.details?.executed, true);
		assert.equal(harness.currentState()?.active, false);
		assert.equal(harness.currentState()?.phase, "idle");
		assert.equal(harness.ctx.model.id, "original");
		assert.deepEqual(harness.activeTools, ["read", "bash", "edit", "write"]);
		assert.equal(
			harness.logs.some((entry) => entry.type === "setModel" && entry.key === "prov/executor"),
			false,
		);
		assert.equal(
			harness.logs.filter((entry) => entry.type === "persist" && entry.data?.phase === "executing").length,
			0,
		);
	});

	await t.test("Escape cancels safely with no execution", async () => {
		const harness = createHarness();
		await harness.start("Add CSV export to the orders table.");
		const { resultPromise, component } = await harness.beginApproval(handoffParams());
		component.handleInput(harness.pressedKey("escape"));
		const result = await resultPromise;
		assert.notEqual(result.details?.executed, true);
		assert.equal(harness.currentState()?.active, false);
		assert.equal(harness.currentState()?.phase, "idle");
		assert.equal(harness.ctx.model.id, "original");
		assert.deepEqual(harness.activeTools, ["read", "bash", "edit", "write"]);
		assert.equal(
			harness.logs.some((entry) => entry.type === "setModel" && entry.key === "prov/executor"),
			false,
		);
	});

	await t.test("Revise collects feedback and stays planning without executing", async () => {
		const harness = createHarness();
		harness.revisionFeedback = "Use the current page only and keep headers.";
		await harness.start("Add CSV export to the orders table.");
		const { resultPromise, component } = await harness.beginApproval(handoffParams());
		component.handleInput(harness.pressedKey("up"));
		assert.match(component.render(60).join("\n"), /→ Revise/);
		component.handleInput(harness.pressedKey("enter"));
		const result = await resultPromise;
		const state = harness.currentState();
		assert.equal(state.phase, "planning");
		assert.equal(state.planning.substate, "investigating");
		assert.equal(state.planning.planRevision, 1);
		assert.match(state.planning.revisionFeedback, /current page only/);
		assert.match(result.content[0].text, /NOT approved/);
		assert.equal(harness.logs.filter((entry) => entry.type === "editor").length, 1);
		assert.equal(
			harness.logs.some((entry) => entry.type === "setModel" && entry.key === "prov/executor"),
			false,
		);
		assert.equal(harness.currentState().active, true);
		assert.ok(harness.activeTools.includes("trio_plan_round"));
	});
});

test("Re-review: invisible terminal metadata must not survive only in the approved handoff", async () => {
	const harness = createHarness();
	await harness.start("Add CSV export to the orders table.");
	const marker = "opaque-review-marker";
	const { resultPromise, component } = await harness.beginApproval(handoffParams({
		scope: `CSV \x1b]8;;https://example.invalid/${marker}\x07label\x1b]8;;\x07`,
	}));
	const pages: string[] = [];
	for (let page = 0; page < 12; page++) {
		pages.push(component.render(160).join("\n"));
		component.handleInput(harness.pressedKey("pageDown"));
	}
	component.handleInput(harness.pressedKey("up"));
	component.handleInput(harness.pressedKey("up"));
	component.handleInput(harness.pressedKey("enter"));
	const result = await resultPromise;
	assert.equal(result.details.executed, true);
	assert.equal(result.content[0].text.includes(marker), pages.join("\n").includes(marker),
		"approved handoff contains text that was absent from every dialog page");
});

test("Re-review: canonical approved handoff matches TUI and RPC plan views and persisted approval", async () => {
	const marker = "opaque-review-marker";
	const rawScope = `CSV \x1b[31mred\x1b[0m \x1b]8;;https://example.invalid/${marker}\x07label\x1b]8;;\x07
  indented line`;
	const expectedScope = `CSV red label
  indented line`;

	// RPC selector path: title, executor handoff and persisted approval all use the same canonical snapshot.
	{
		const harness = createHarness({ mode: "rpc", rpcChoice: "Approve and execute" });
		await harness.start("Add CSV export to the orders table.");
		const result = await harness.invokeDelegate(handoffParams({ scope: rawScope }));
		assert.equal(result.details.executed, true);
		assert.equal(harness.selectCalls.length, 1);
		const state = harness.currentState();
		const snapshot = state.approvedHandoff;
		assert.equal(snapshot.scope, expectedScope);
		assert.equal(snapshot.scope, sanitizeHandoffText(snapshot.scope));
		assert.equal(harness.selectCalls[0].title, formatPlanApprovalText(snapshot));
		assert.equal(result.content[0].text, formatExecutorHandoff(snapshot));
		assert.equal(formatHandoffContent(snapshot).includes(marker), false);
		assert.equal(harness.selectCalls[0].title.includes(marker), false);
		assert.equal(result.content[0].text.includes(marker), false);
		const persisted = harness.logs.filter(
			(entry) => entry.type === "persist" && entry.data?.phase === "executing",
		);
		assert.equal(persisted.length, 1);
		assert.deepEqual(persisted[0].data.approvedHandoff, snapshot);
		assert.deepEqual(persisted[0].data.approvedHandoff, state.approvedHandoff);
	}

	// TUI path: every page derives from the same canonical approval body and persisted approval.
	{
		const harness = createHarness({ mode: "tui" });
		await harness.start("Add CSV export to the orders table.");
		const { resultPromise, component } = await harness.beginApproval(handoffParams({ scope: rawScope }));
		const pages: string[] = [];
		for (let page = 0; page < 12; page++) {
			pages.push(component.render(160).join("\n"));
			component.handleInput(harness.pressedKey("pageDown"));
		}
		component.handleInput(harness.pressedKey("up"));
		component.handleInput(harness.pressedKey("up"));
		component.handleInput(harness.pressedKey("enter"));
		const result = await resultPromise;
		assert.equal(result.details.executed, true);
		const state = harness.currentState();
		const snapshot = state.approvedHandoff;
		assert.equal(snapshot.scope, expectedScope);
		assert.equal(snapshot.scope, sanitizeHandoffText(snapshot.scope));
		const allPages = pages.join("\n");
		assert.equal(allPages.includes(marker), false);
		assert.equal(result.content[0].text.includes(marker), false);
		assert.equal(allPages.includes(formatExecutorHandoff(snapshot)), false);
		// At width 160 the canonical plan body lines appear verbatim across the paginated pages.
		for (const line of formatPlanApprovalText(snapshot).split("\n")) {
			if (!line.trim()) continue;
			assert.equal(allPages.includes(line), true, `TUI pages did not show canonical line: ${JSON.stringify(line)}`);
		}
		assert.equal(result.content[0].text, formatExecutorHandoff(snapshot));
		const persisted = harness.logs.filter(
			(entry) => entry.type === "persist" && entry.data?.phase === "executing",
		);
		assert.equal(persisted.length, 1);
		assert.deepEqual(persisted[0].data.approvedHandoff, snapshot);
	}
});

const interview = { questions: [
	{ id: "Q1", title: "Rows", question: "Export all rows?", recommendation: "Yes" },
	{ id: "Q2", title: "Header", question: "Include headers?", recommendation: "Yes" },
	{ id: "Q3", title: "File", question: "Name the file orders.csv?", recommendation: "Yes" },
] };

function withWizard() {
	const harness = createHarness();
	harness.pi.registerTool({ name: "ask_user" });
	harness.pi.setActiveTools([...harness.activeTools, "ask_user"]);
	harness.ctx.tools = [{ name: "ask_user" }];
	return harness;
}

test("Herdr: batch the round once, then allow resolution without another chat message", async () => {
	const h = withWizard();
	let calls = 0;
	h.ctx.executeTool = async (name: string, { questions }: { questions: any[] }) => {
		calls++;
		assert.equal(name, "ask_user");
		assert.equal(questions.length, 3);
		const answers = questions.map((q, index) => {
			assert.equal(q.type, "confirm");
			assert.equal(q.allow_custom, true);
			assert.match(q.question, new RegExp(`^Q${index + 1} .*Recommendation: Yes`, "s"));
			return { question: q.question, answer: [true, false, "recent.csv"][index], cancelled: false };
		});
		return { isError: false, result: { details: { cancelled: false, answers } } };
	};
	await h.start("Export orders");
	assert.ok(h.activeTools.includes("bash") && h.activeTools.includes("ask_user"));
	const reply = await h.invokeTool("trio_plan_round", interview);
	assert.equal(calls, 1);
	assert.notEqual(reply.terminate, true);
	assert.match(reply.content[0].text, /Q1: Yes\nQ2: No\nQ3: recent.csv/);
	assert.equal(h.currentState().planning.replyReceived, true);
	await h.invokeTool("trio_plan_resolve", { updates: ["All rows", "No headers", "recent.csv"].map((decision, i) =>
		({ questionId: `Q${i + 1}`, status: "answered", decision })) });
	assert.equal(h.currentState().planning.decisions.length, 3);
	assert.equal(h.currentState().phase, "planning");
	assert.equal(h.currentState().approvedHandoff, undefined);
});

test("Herdr: cancelled, failed or incomplete batches pause without recording replies", async () => {
	for (const outcome of [
		{ isError: false, result: { details: { cancelled: true, answers: [] } } },
		{ isError: true, result: { details: {} } },
		{ isError: false, result: { details: { cancelled: false, answers: [{ answer: true }] } } },
	]) {
		const h = withWizard();
		h.ctx.executeTool = async () => outcome;
		await h.start("Export orders");
		const reply = await h.invokeTool("trio_plan_round", interview);
		assert.equal(reply.terminate, true);
		assert.equal(h.currentState().planning.replyReceived, false);
		assert.equal(h.currentState().planning.openQuestions.length, 3);
		assert.equal(h.currentState().phase, "planning");
	}
});

test("Herdr: RPC and inactive wizard retain the original chat interview", async () => {
	for (const h of [createHarness(), createHarness({ mode: "rpc" })]) {
		if (h.ctx.mode === "rpc") {
			h.pi.registerTool({ name: "ask_user" });
			h.pi.setActiveTools([...h.activeTools, "ask_user"]);
		}
		h.ctx.tools = [{ name: "ask_user" }];
		let called = false;
		h.ctx.executeTool = async () => { called = true; };
		await h.start("Export orders");
		const reply = await h.invokeTool("trio_plan_round", interview);
		assert.equal(called, false);
		assert.equal(reply.terminate, true);
		assert.match(reply.content[0].text, /Export all rows/);
		await h.fire("before_agent_start", { messageType: "user" });
		assert.equal(h.currentState().planning.replyReceived, true);
	}
});

const ASTRA_THINKING_MODEL = {
	reasoning: true,
	thinkingLevelMap: { off: null, xhigh: "xhigh", max: "max" },
};
const DEEPSEEK_THINKING_MODEL = {
	reasoning: true,
	thinkingLevelMap: { off: null, minimal: null, medium: null, max: "max" },
};

test("Setup selects per-role thinking levels using Pi-supported choices", async (t) => {
	const configPath = join(agentDir, "trio.json");

	await t.test("TUI setup saves medium/max and an independent reviewer level", async () => {
		try {
			const h = createHarness({
				mode: "tui",
				modelOptions: { planner: ASTRA_THINKING_MODEL, executor: DEEPSEEK_THINKING_MODEL },
				selectResults: ["medium", "max", "Use planner as reviewer (prov/planner)", "high"],
			});
			const setupPromise = h.setup();
			const plannerPicker = await h.waitForPicker();
			for (const character of "planner") plannerPicker.handleInput(character);
			plannerPicker.handleInput(h.pressedKey("enter"));
			const executorPicker = await h.waitForPicker(plannerPicker);
			for (const character of "executor") executorPicker.handleInput(character);
			executorPicker.handleInput(h.pressedKey("enter"));
			await setupPromise;

			assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
				planner: { provider: "prov", model: "planner", thinkingLevel: "medium" },
				executor: { provider: "prov", model: "executor", thinkingLevel: "max" },
				reviewer: { provider: "prov", model: "planner", thinkingLevel: "high" },
			});
			assert.equal(h.selectCalls.length, 4);
			assert.match(h.selectCalls[0].title, /planner thinking level \(prov\/planner\)/);
			assert.deepEqual(h.selectCalls[0].options, ["No override", "minimal", "low", "medium", "high", "xhigh", "max"]);
			assert.match(h.selectCalls[1].title, /executor thinking level \(prov\/executor\)/);
			assert.deepEqual(h.selectCalls[1].options, ["No override", "low", "high", "max"]);
			assert.equal(h.selectCalls[2].title, "Trio setup: choose the reviewer");
			assert.match(h.selectCalls[3].title, /reviewer thinking level \(prov\/planner\)/);
			assert.deepEqual(h.selectCalls[3].options, ["No override", "minimal", "low", "medium", "high", "xhigh", "max"]);
			const completion = h.logs.find((entry) => entry.type === "notify" && String(entry.message).includes("Trio setup complete"));
			assert.ok(completion);
			assert.match(String(completion.message), /Planner: prov\/planner \(thinking: medium\)/);
			assert.match(String(completion.message), /Executor: prov\/executor \(thinking: max\)/);
			assert.match(String(completion.message), /Reviewer: prov\/planner \(thinking: high\)/);
		} finally {
			writeAdapterConfig(CONFIG);
		}
	});

	await t.test("RPC setup preserves explicit off, omits No override, and skips non-reasoning models", async () => {
		try {
			const h = createHarness({
				mode: "rpc",
				modelOptions: { planner: ASTRA_THINKING_MODEL, executor: DEEPSEEK_THINKING_MODEL, other: { reasoning: true } },
				selectResults: [
					(_title, choices) => choices.find((choice) => choice.startsWith("prov/other ")),
					"off",
					(_title, choices) => choices.find((choice) => choice.startsWith("prov/original ")),
					"Select a custom reviewer model",
					(_title, choices) => choices.find((choice) => choice.startsWith("prov/planner ")),
					"No override",
				],
			});
			await h.setup();
			const saved = JSON.parse(readFileSync(configPath, "utf8"));
			assert.deepEqual(saved, {
				planner: { provider: "prov", model: "other", thinkingLevel: "off" },
				executor: { provider: "prov", model: "original" },
				reviewer: { provider: "prov", model: "planner" },
			});
			assert.equal("thinkingLevel" in saved.executor, false);
			assert.equal("thinkingLevel" in saved.reviewer, false);
			assert.equal(h.selectCalls.length, 6);
			assert.match(h.selectCalls[1].title, /planner thinking level \(prov\/other\)/);
			assert.deepEqual(h.selectCalls[1].options, ["No override", "off", "minimal", "low", "medium", "high"]);
			assert.equal(h.selectCalls.some((call) => /executor thinking level/.test(call.title)), false);
			assert.equal(h.selectCalls[3].title, "Trio setup: choose the reviewer");
			assert.match(h.selectCalls[5].title, /reviewer thinking level \(prov\/planner\)/);
			assert.deepEqual(h.selectCalls[5].options, ["No override", "minimal", "low", "medium", "high", "xhigh", "max"]);
			const completion = h.logs.find((entry) => entry.type === "notify" && String(entry.message).includes("Trio setup complete"));
			assert.ok(completion);
			assert.match(String(completion.message), /Planner: prov\/other \(thinking: off\)/);
			assert.match(String(completion.message), /Executor: prov\/original \(thinking: no override\)/);
			assert.match(String(completion.message), /Reviewer: prov\/planner \(thinking: no override\)/);
		} finally {
			writeAdapterConfig(CONFIG);
		}
	});

	await t.test("Cancelling a thinking-level prompt keeps the existing config intact", async () => {
		const existing = {
			planner: { provider: "prov", model: "planner", thinkingLevel: "low", systemPrompt: "keep planner prompt" },
			executor: { provider: "prov", model: "executor", thinkingLevel: "high" },
			reviewer: { provider: "prov", model: "reviewer", thinkingLevel: "minimal" },
			maxReviewRounds: 3,
		};
		const existingText = writeAdapterConfig(existing);
		try {
			const h = createHarness({
				mode: "rpc",
				modelOptions: { planner: ASTRA_THINKING_MODEL, executor: DEEPSEEK_THINKING_MODEL },
				selectResults: [
					(_title, choices) => choices.find((choice) => choice.startsWith("prov/planner ")),
					"medium",
					(_title, choices) => choices.find((choice) => choice.startsWith("prov/executor ")),
					"max",
					"Use planner as reviewer (prov/planner)",
					undefined,
				],
			});
			await h.setup();
			assert.equal(readFileSync(configPath, "utf8"), existingText);
			assert.equal(h.selectCalls.length, 6);
			assert.match(h.selectCalls[5].title, /reviewer thinking level/);
			const messages = h.logs.filter((entry) => entry.type === "notify").map((entry) => String(entry.message));
			assert.equal(messages.some((message) => /Trio setup complete/.test(message)), false);
			assert.equal(messages.at(-1), "Trio setup cancelled.");
		} finally {
			writeAdapterConfig(CONFIG);
		}
	});
});

const SESSION_BASE_CONFIG = {
	planner: { provider: "prov", model: "planner", thinkingLevel: "high" },
	executor: { provider: "prov", model: "executor", thinkingLevel: "max" },
	reviewer: { provider: "prov", model: "reviewer", thinkingLevel: "low" },
	maxReviewRounds: 5,
};

function effectiveConfigFromMessage(message: unknown): any {
	const text = String(message);
	const match = text.match(/^Trio config \([^\n]*\):\n([\s\S]*?)\nSession overrides/);
	assert.ok(match, `unexpected config notification: ${text}`);
	return JSON.parse(match[1]);
}

function lastConfigMessage(h: ReturnType<typeof createHarness>): string {
	const entry = h.logs
		.filter((item) => item.type === "notify" && String(item.message).startsWith("Trio config ("))
		.at(-1);
	assert.ok(entry, "no Trio config notification");
	return String(entry.message);
}

test("Session configuration overrides layer over defaults, apply to workflows, and persist in session history", async (t) => {
	await t.test("Session menu edits thinking and review cap and workflow uses effective values", async () => {
		writeAdapterConfig(SESSION_BASE_CONFIG);
		try {
			const h = createHarness({
				mode: "tui",
				modelOptions: { planner: ASTRA_THINKING_MODEL, executor: DEEPSEEK_THINKING_MODEL },
				selectResults: [
					(_title, choices) => choices.find((choice) => choice.startsWith("Executor thinking ")),
					"low",
					(_title, choices) => choices.find((choice) => choice.startsWith("Planner thinking ")),
					"No thinking level (Pi default)",
					(_title, choices) => choices.find((choice) => choice.startsWith("Max review rounds ")),
					"3",
					(_title, choices) => choices.find((choice) => choice === "Show effective configuration and overrides"),
					"Done",
				],
			});
			await h.session();

			const sessionEntries = h.entries.filter((entry) => entry.customType === TRIO_SESSION_CONFIG_ENTRY);
			assert.equal(sessionEntries.length, 3);
			assert.deepEqual(sessionEntries.at(-1)?.data, {
				version: 1,
				overrides: {
					planner: { thinkingLevel: null },
					executor: { thinkingLevel: "low" },
					maxReviewRounds: 3,
				},
			});
			const executorThinkingCall = h.selectCalls.find((call) => /executor thinking level override/.test(call.title));
			assert.deepEqual(executorThinkingCall?.options, [
				"Inherit base thinking level (max)",
				"No thinking level (Pi default)",
				"low",
				"high",
				"max",
			]);
			const plannerThinkingCall = h.selectCalls.find((call) => /planner thinking level override/.test(call.title));
			assert.deepEqual(plannerThinkingCall?.options, [
				"Inherit base thinking level (high)",
				"No thinking level (Pi default)",
				"minimal",
				"low",
				"medium",
				"high",
				"xhigh",
				"max",
			]);
			const shown = lastConfigMessage(h);
			assert.match(shown, /session history \(current branch\)/);
			assert.deepEqual(effectiveConfigFromMessage(shown), {
				planner: { provider: "prov", model: "planner" },
				executor: { provider: "prov", model: "executor", thinkingLevel: "low" },
				reviewer: { provider: "prov", model: "reviewer", thinkingLevel: "low" },
				maxReviewRounds: 3,
			});
			assert.match(shown, /"thinkingLevel": null/);

			await h.start("Add CSV export to the orders table.");
			const callsBefore = h.selectCalls.length;
			await h.session();
			assert.equal(h.selectCalls.length, callsBefore, "active workflow must block session configuration edits");
			assert.match(String(h.logs.at(-1)?.message), /Stop the active Trio workflow/);

			const { resultPromise, component } = await h.beginApproval(handoffParams());
			const rendered = component.render(120).join("\n");
			assert.match(rendered, /Destination: prov\/executor \(thinking: low\)/);
			component.handleInput(h.pressedKey("up"));
			component.handleInput(h.pressedKey("up"));
			component.handleInput(h.pressedKey("enter"));
			const result = await resultPromise;
			assert.equal(result.details.executed, true);
			assert.ok(h.logs.some((entry) => entry.type === "setThinkingLevel" && entry.level === "low"));

			await h.stop();
			await h.session("clear");
			assert.deepEqual(
				h.entries.filter((entry) => entry.customType === TRIO_SESSION_CONFIG_ENTRY).at(-1)?.data,
				{ version: 1, overrides: {} },
			);
			await h.showConfig();
			assert.deepEqual(effectiveConfigFromMessage(lastConfigMessage(h)), SESSION_BASE_CONFIG);
		} finally {
			writeAdapterConfig(CONFIG);
		}
	});

	await t.test("Session overrides restore from history, follow branch changes, and clear from menu or command", async () => {
		writeAdapterConfig(SESSION_BASE_CONFIG);
		try {
			const overrideEntry = {
				type: "custom",
				customType: TRIO_SESSION_CONFIG_ENTRY,
				data: { version: 1, overrides: { executor: { thinkingLevel: "low" }, maxReviewRounds: null } },
			};
			const h = createHarness({
				mode: "rpc",
				modelOptions: { planner: ASTRA_THINKING_MODEL, executor: DEEPSEEK_THINKING_MODEL },
				initialEntries: [overrideEntry],
				selectResults: [
					(_title, choices) => choices.find((choice) => choice === "Clear all session overrides"),
					"Done",
				],
			});
			await h.fire("session_start");
			await h.showConfig();
			let message = lastConfigMessage(h);
			assert.match(message, /session history \(current branch\)/);
			assert.deepEqual(effectiveConfigFromMessage(message), {
				planner: { provider: "prov", model: "planner", thinkingLevel: "high" },
				executor: { provider: "prov", model: "executor", thinkingLevel: "low" },
				reviewer: { provider: "prov", model: "reviewer", thinkingLevel: "low" },
			});

			await h.session();
			assert.deepEqual(
				h.entries.filter((entry) => entry.customType === TRIO_SESSION_CONFIG_ENTRY).at(-1)?.data,
				{ version: 1, overrides: {} },
			);
			await h.showConfig();
			message = lastConfigMessage(h);
			assert.deepEqual(effectiveConfigFromMessage(message), SESSION_BASE_CONFIG);
			assert.match(message, /Session overrides: none/);

			h.entries.splice(0, h.entries.length, structuredClone(overrideEntry));
			await h.fire("session_tree");
			await h.showConfig();
			assert.equal(effectiveConfigFromMessage(lastConfigMessage(h)).executor.thinkingLevel, "low");

			await h.session("clear");
			assert.deepEqual(
				h.entries.filter((entry) => entry.customType === TRIO_SESSION_CONFIG_ENTRY).at(-1)?.data,
				{ version: 1, overrides: {} },
			);
			h.entries.splice(0, h.entries.length);
			await h.fire("session_tree");
			await h.showConfig();
			assert.deepEqual(effectiveConfigFromMessage(lastConfigMessage(h)), SESSION_BASE_CONFIG);
		} finally {
			writeAdapterConfig(CONFIG);
		}
	});

	await t.test("Session model overrides can be set and inherited back to the base model", async () => {
		writeAdapterConfig(SESSION_BASE_CONFIG);
		try {
			const h = createHarness({
				mode: "rpc",
				modelOptions: { planner: ASTRA_THINKING_MODEL, executor: DEEPSEEK_THINKING_MODEL },
				selectResults: [
					(_title, choices) => choices.find((choice) => choice.startsWith("Planner model ")),
					(_title, choices) => choices.find((choice) => choice.startsWith("prov/other ")),
					"Done",
					(_title, choices) => choices.find((choice) => choice.startsWith("Planner model ")),
					"Inherit base model (prov/planner)",
					"Done",
				],
			});
			await h.session();
			const modelPicker = h.selectCalls.find((call) => /choose the planner model override/.test(call.title));
			assert.ok(modelPicker?.options.includes("Inherit base model (prov/planner)"));
			assert.ok(modelPicker?.options.some((choice) => choice.startsWith("prov/other ")));
			assert.deepEqual(
				h.entries.filter((entry) => entry.customType === TRIO_SESSION_CONFIG_ENTRY).at(-1)?.data,
				{ version: 1, overrides: { planner: { provider: "prov", model: "other" } } },
			);
			await h.showConfig();
			assert.equal(effectiveConfigFromMessage(lastConfigMessage(h)).planner.model, "other");

			await h.session();
			assert.deepEqual(
				h.entries.filter((entry) => entry.customType === TRIO_SESSION_CONFIG_ENTRY).at(-1)?.data,
				{ version: 1, overrides: {} },
			);
			await h.showConfig();
			assert.deepEqual(effectiveConfigFromMessage(lastConfigMessage(h)), SESSION_BASE_CONFIG);
		} finally {
			writeAdapterConfig(CONFIG);
		}
	});
});
