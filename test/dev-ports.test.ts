import type { AgentSummary } from "@j3pf/rp-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseDevPortsSpec } from "../src/domain/summaries.js";
import { cleanup, connectAgent, connectApp, pairDevice, pairMachine, startRelay, type TestRelay } from "./helpers.js";

function findUpsert(d: unknown, agentId: string): AgentSummary | undefined {
	const body = d as { upsert?: AgentSummary[] } | undefined;
	return body?.upsert?.find((a) => a.agentId === agentId);
}

describe("parseDevPortsSpec", () => {
	it("parses valid ports with optional labels, deduplicates, and caps at 16", () => {
		expect(parseDevPortsSpec("5173:vite, 3000:node, 8080, 5173:dup, 0:bad, 70000:bad, abc:x")).toEqual([
			{ port: 5173, label: "vite" },
			{ port: 3000, label: "node" },
			{ port: 8080, label: null },
		]);
		const twenty = Array.from({ length: 20 }, (_, i) => `${3000 + i}:srv${i}`).join(",");
		expect(parseDevPortsSpec(twenty)).toHaveLength(16);
	});

	it("returns empty array for null/empty/malformed specs", () => {
		expect(parseDevPortsSpec(null)).toEqual([]);
		expect(parseDevPortsSpec("")).toEqual([]);
		expect(parseDevPortsSpec("not-a-port,:foo")).toEqual([]);
	});
});

describe("devPorts propagation via agent.statuses", () => {
	let t: TestRelay;
	beforeEach(async () => {
		t = await startRelay();
	});
	afterEach(async () => {
		await t.stop();
		cleanup(t);
	});

	it("exposes devPorts on agents.update and clears them when rp:ports is removed", async () => {
		const device = await pairDevice(t);
		const machine = await pairMachine(t);
		const { client: app } = await connectApp(t, device);
		const agent = await connectAgent(t, machine);
		await app.next((env) => env.t === "agents.update" && Boolean(findUpsert(env.d, agent.agentId)));

		agent.client.send("agent.statuses", {
			items: { "rp:context": "12000/200000", "rp:ports": "5173:vite,3000:node" },
		});
		const withPorts = await app.next((env) => {
			if (env.t !== "agents.update") return false;
			const a = findUpsert(env.d, agent.agentId);
			return Boolean(a && Array.isArray(a.devPorts));
		});
		const summary = findUpsert(withPorts.d, agent.agentId);
		expect(summary?.contextTokens).toBe(12000);
		expect(summary?.devPorts).toEqual([
			{ port: 5173, label: "vite" },
			{ port: 3000, label: "node" },
		]);

		agent.client.send("agent.statuses", {
			items: { "rp:context": "12000/200000" },
		});
		const cleared = await app.next((env) => {
			if (env.t !== "agents.update") return false;
			const a = findUpsert(env.d, agent.agentId);
			return Boolean(a && a.contextTokens === 12000 && a.devPorts === undefined);
		});
		const clearedSummary = findUpsert(cleared.d, agent.agentId);
		expect(clearedSummary?.devPorts).toBeUndefined();
		expect(clearedSummary?.contextTokens).toBe(12000);

		agent.client.close();
		app.close();
	});

	it("omits devPorts when agent is redacted", async () => {
		const device = await pairDevice(t);
		const machine = await pairMachine(t);
		const { client: app } = await connectApp(t, device);
		const agent = await connectAgent(t, machine, "sess-redacted", { redacted: true });
		await app.next((env) => env.t === "agents.update" && Boolean(findUpsert(env.d, agent.agentId)));

		agent.client.send("agent.statuses", {
			items: { "rp:context": "5000/200000", "rp:ports": "5173:vite" },
		});
		const upd = await app.next((env) => {
			if (env.t !== "agents.update") return false;
			const a = findUpsert(env.d, agent.agentId);
			return Boolean(a && a.contextTokens === 5000);
		});
		const summary = findUpsert(upd.d, agent.agentId);
		expect(summary?.redacted).toBe(true);
		expect(summary?.devPorts).toBeUndefined();

		agent.client.close();
		app.close();
	});
});
