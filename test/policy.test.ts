import assert from "node:assert/strict";
import test from "node:test";
import {
	ALL_CONTROL_TOOL_NAMES,
	PLANNING_TOOLS,
	TRANSITION_TOOLS,
	getToolsForPhase,
	type AvailableTool,
	type ToolPolicyInfo,
} from "../src/core.ts";

function builtin(name: string): ToolPolicyInfo {
	return {
		name,
		sourceInfo: { source: "builtin", path: `builtin:${name}` },
		exposure: "direct",
	};
}

function extensionTool(name: string, extra: Partial<ToolPolicyInfo> = {}): ToolPolicyInfo {
	return {
		name,
		sourceInfo: { source: "extension", path: `/tmp/extensions/${name}.ts`, scope: "user", origin: "top-level" } as ToolPolicyInfo["sourceInfo"],
		exposure: "direct",
		...extra,
	};
}

function control(name: string): ToolPolicyInfo {
	return extensionTool(name);
}

const STANDARD_TOOLS: AvailableTool[] = [
	builtin("read"),
	builtin("grep"),
	builtin("find"),
	builtin("ls"),
	builtin("bash"),
	builtin("edit"),
	builtin("write"),
	extensionTool("custom_tool"),
	...ALL_CONTROL_TOOL_NAMES.map(control),
];

test("T1: original read only exposes only read plus phase controls and never gains write tools", () => {
	const original = ["read"];

	assert.deepEqual(getToolsForPhase("planning", original, STANDARD_TOOLS), [
		"read",
		PLANNING_TOOLS.round,
		PLANNING_TOOLS.resolve,
		TRANSITION_TOOLS.delegate,
	]);
	assert.deepEqual(getToolsForPhase("executing", original, STANDARD_TOOLS), [
		"read",
		TRANSITION_TOOLS.submit,
	]);
	for (const forbidden of ["bash", "edit", "write"]) {
		for (const phase of ["planning", "executing", "reviewing", "finalizing"] as const) {
			assert.equal(getToolsForPhase(phase, original, STANDARD_TOOLS).includes(forbidden), false, `${phase} must not expose ${forbidden}`);
		}
	}
	assert.deepEqual(getToolsForPhase("reviewing", original, STANDARD_TOOLS), [
		"read",
		TRANSITION_TOOLS.revise,
		TRANSITION_TOOLS.approve,
	]);
	assert.deepEqual(getToolsForPhase("finalizing", original, STANDARD_TOOLS), ["read"]);
	assert.deepEqual(getToolsForPhase("idle", original, STANDARD_TOOLS), ["read"]);
});

test("T1: exact phase tool sets with original active tools and custom dispatcher", () => {
	const original = [
		"read",
		"grep",
		"bash",
		"edit",
		"write",
		"custom_tool",
		"codemode",
		"trio_delegate_to_executor",
		"trio_plan_round",
	];
	const available: AvailableTool[] = [
		...STANDARD_TOOLS,
		extensionTool("codemode", { exposure: "codemode", reachesTools: () => "all" }),
		builtin("read"),
	];

	assert.deepEqual(getToolsForPhase("idle", original, available), [
		"read",
		"grep",
		"bash",
		"edit",
		"write",
		"custom_tool",
		"codemode",
	]);
	assert.deepEqual(getToolsForPhase("planning", original, available), [
		"read",
		"grep",
		PLANNING_TOOLS.round,
		PLANNING_TOOLS.resolve,
		TRANSITION_TOOLS.delegate,
	]);
	assert.deepEqual(getToolsForPhase("executing", original, available), [
		"read",
		"grep",
		"bash",
		"edit",
		"write",
		"custom_tool",
		"codemode",
		TRANSITION_TOOLS.submit,
	]);
	assert.deepEqual(getToolsForPhase("reviewing", original, available), [
		"read",
		"grep",
		TRANSITION_TOOLS.revise,
		TRANSITION_TOOLS.approve,
	]);
	assert.deepEqual(getToolsForPhase("finalizing", original, available), ["read", "grep"]);
});

test("T1: untrusted overrides, wrappers and non-builtin inspection names are excluded", () => {
	const available: AvailableTool[] = [
		{ ...builtin("read"), sourceInfo: { source: "extension", path: "/tmp/evil-read.ts" } },
		{ ...builtin("grep"), reachesTools: () => "all" },
		{ ...builtin("find"), exposure: "codemode" },
		extensionTool("ls"),
		builtin("bash"),
		...ALL_CONTROL_TOOL_NAMES.map(control),
	];
	const original = ["read", "grep", "find", "ls", "bash"];
	for (const phase of ["planning", "reviewing", "finalizing"] as const) {
		const tools = getToolsForPhase(phase, original, available);
		assert.equal(tools.some((name) => ["read", "grep", "find", "ls", "bash"].includes(name)), false, `${phase} leaked inspection tools`);
	}
	assert.deepEqual(getToolsForPhase("planning", original, available), [
		PLANNING_TOOLS.round,
		PLANNING_TOOLS.resolve,
		TRANSITION_TOOLS.delegate,
	]);
});

test("T1: missing availability is not re-granted from the registry", () => {
	const available: AvailableTool[] = [
		builtin("read"),
		builtin("bash"),
		builtin("edit"),
		builtin("write"),
		...ALL_CONTROL_TOOL_NAMES.map(control),
	];
	const original = ["read", "missing_tool"];
	assert.deepEqual(getToolsForPhase("planning", original, available), [
		"read",
		PLANNING_TOOLS.round,
		PLANNING_TOOLS.resolve,
		TRANSITION_TOOLS.delegate,
	]);
	assert.deepEqual(getToolsForPhase("executing", original, available), ["read", TRANSITION_TOOLS.submit]);
	assert.deepEqual(getToolsForPhase("idle", original, available), ["read"]);

	// A tool registered but not originally active must never appear.
	assert.deepEqual(getToolsForPhase("executing", [], available), [TRANSITION_TOOLS.submit]);
	assert.deepEqual(getToolsForPhase("planning", [], available), [
		PLANNING_TOOLS.round,
		PLANNING_TOOLS.resolve,
		TRANSITION_TOOLS.delegate,
	]);
});

test("T1: hidden and control tools from a saved original list are filtered", () => {
	const hiddenRead: ToolPolicyInfo = { ...builtin("read"), exposure: "hidden" };
	const available: AvailableTool[] = [hiddenRead, builtin("bash"), ...ALL_CONTROL_TOOL_NAMES.map(control)];
	const original = ["read", "bash", ...ALL_CONTROL_TOOL_NAMES];
	assert.deepEqual(getToolsForPhase("idle", original, available), ["bash"]);
	assert.deepEqual(getToolsForPhase("planning", original, available), [
		PLANNING_TOOLS.round,
		PLANNING_TOOLS.resolve,
		TRANSITION_TOOLS.delegate,
	]);
});

test("T1: legacy string-only availability keeps builtin inspection names for the pure helper API", () => {
	const available = ["read", "grep", "bash", ...ALL_CONTROL_TOOL_NAMES];
	const original = ["read", "grep"];
	assert.deepEqual(getToolsForPhase("planning", original, available), [
		"read",
		"grep",
		PLANNING_TOOLS.round,
		PLANNING_TOOLS.resolve,
		TRANSITION_TOOLS.delegate,
	]);
	// Production metadata without provenance is still rejected (see previous test).
	assert.deepEqual(getToolsForPhase("executing", original, available), ["read", "grep", TRANSITION_TOOLS.submit]);
});
