import type { AgentSummary } from "@j3pf/rp-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseProgressSpec } from "../src/domain/summaries.js";
import { cleanup, connectAgent, connectApp, pairDevice, pairMachine, startRelay, type TestRelay } from "./helpers.js";

function findUpsert(d: unknown, agentId: string): AgentSummary | undefined {
	const body = d as { upsert?: AgentSummary[] } | undefined;
	return body?.upsert?.find((a) => a.agentId === agentId);
}

describe("parseProgressSpec", () => {
	it("parses valid integer progress values between 0 and 100", () => {
		expect(parseProgressSpec("0")).toBe(0);
		expect(parseProgressSpec("50")).toBe(50);
		expect(parseProgressSpec("100")).toBe(100);
		expect(parseProgressSpec(" 75 ")).toBe(75);
	});

	it("returns null for out-of-range, non-integer, or malformed specs", () => {
		expect(parseProgressSpec("-1")).toBeNull();
		expect(parseProgressSpec("101")).toBeNull();
		expect(parseProgressSpec("999")).toBeNull();
		expect(parseProgressSpec("50.5")).toBeNull();
		expect(parseProgressSpec("abc")).toBeNull();
		expect(parseProgressSpec("NaN")).toBeNull();
		expect(parseProgressSpec("")).toBeNull();
		expect(parseProgressSpec("   ")).toBeNull();
		expect(parseProgressSpec(null)).toBeNull();
		expect(parseProgressSpec(undefined)).toBeNull();
	});
});

describe("progress propagation via agent.statuses", () => {
	let t: TestRelay;
	beforeEach(async () => {
		t = await startRelay();
	});
	afterEach(async () => {
		await t.stop();
		cleanup(t);
	});

	it("exposes valid progress (0, 50, 100), ignores invalid values, and clears when rp:progress is removed", async () => {
		const device = await pairDevice(t);
		const machine = await pairMachine(t);
		const { client: app } = await connectApp(t, device);
		const agent = await connectAgent(t, machine);
		await app.next((env) => env.t === "agents.update" && Boolean(findUpsert(env.d, agent.agentId)));

		// Valid boundary 0
		agent.client.send("agent.statuses", {
			items: { "rp:context": "1000/200000", "rp:progress": "0" },
		});
		const atZero = await app.next((env) => {
			if (env.t !== "agents.update") return false;
			const a = findUpsert(env.d, agent.agentId);
			return Boolean(a && a.progress === 0);
		});
		expect(findUpsert(atZero.d, agent.agentId)?.progress).toBe(0);
		expect(findUpsert(atZero.d, agent.agentId)?.contextTokens).toBe(1000);

		// Valid mid value 50
		agent.client.send("agent.statuses", {
			items: { "rp:context": "2000/200000", "rp:progress": "50" },
		});
		const atFifty = await app.next((env) => {
			if (env.t !== "agents.update") return false;
			const a = findUpsert(env.d, agent.agentId);
			return Boolean(a && a.progress === 50);
		});
		expect(findUpsert(atFifty.d, agent.agentId)?.progress).toBe(50);

		// Valid boundary 100
		agent.client.send("agent.statuses", {
			items: { "rp:context": "3000/200000", "rp:progress": "100" },
		});
		const atHundred = await app.next((env) => {
			if (env.t !== "agents.update") return false;
			const a = findUpsert(env.d, agent.agentId);
			return Boolean(a && a.progress === 100);
		});
		expect(findUpsert(atHundred.d, agent.agentId)?.progress).toBe(100);

		// Invalid values (-1, 101, "abc") are ignored -> progress omitted
		for (const [tokens, bad] of [
			["4000/200000", "-1"],
			["5000/200000", "101"],
			["6000/200000", "abc"],
		] as const) {
			const expectedTokens = Number.parseInt(tokens.split("/")[0]!, 10);
			agent.client.send("agent.statuses", {
				items: { "rp:context": tokens, "rp:progress": bad },
			});
			const upd = await app.next((env) => {
				if (env.t !== "agents.update") return false;
				const a = findUpsert(env.d, agent.agentId);
				return Boolean(a && a.contextTokens === expectedTokens);
			});
			expect(findUpsert(upd.d, agent.agentId)?.progress).toBeUndefined();
		}

		// Absent rp:progress omits progress while keeping rp:context
		agent.client.send("agent.statuses", {
			items: { "rp:context": "7000/200000" },
		});
		const cleared = await app.next((env) => {
			if (env.t !== "agents.update") return false;
			const a = findUpsert(env.d, agent.agentId);
			return Boolean(a && a.contextTokens === 7000);
		});
		expect(findUpsert(cleared.d, agent.agentId)?.progress).toBeUndefined();

		agent.client.close();
		app.close();
	});

	it("preserves numeric progress for redacted online agents", async () => {
		const device = await pairDevice(t);
		const machine = await pairMachine(t);
		const { client: app } = await connectApp(t, device);
		const agent = await connectAgent(t, machine, "sess-redacted-progress", { redacted: true });
		await app.next((env) => env.t === "agents.update" && Boolean(findUpsert(env.d, agent.agentId)));

		agent.client.send("agent.statuses", {
			items: { "rp:context": "5000/200000", "rp:progress": "42" },
		});
		const upd = await app.next((env) => {
			if (env.t !== "agents.update") return false;
			const a = findUpsert(env.d, agent.agentId);
			return Boolean(a && a.contextTokens === 5000);
		});
		const summary = findUpsert(upd.d, agent.agentId);
		expect(summary?.redacted).toBe(true);
		expect(summary?.progress).toBe(42);

		agent.client.close();
		app.close();
	});

	it("propagates progress-only updates to /ws/app?mode=direct subscribers (W-04)", async () => {
		t.relay.ctx.publisher.setDirectCosmeticMs(10);
		const device = await pairDevice(t);
		const machine = await pairMachine(t);
		const { client: direct } = await connectApp(t, device, "direct");
		const agent = await connectAgent(t, machine, "sess-direct-progress");
		await direct.next((env) => env.t === "agents.update" && Boolean(findUpsert(env.d, agent.agentId)));

		agent.client.send("agent.statuses", { items: { "rp:progress": "35" } });
		const first = await direct.next((env) => {
			if (env.t !== "agents.update") return false;
			return findUpsert(env.d, agent.agentId)?.progress === 35;
		});
		expect(findUpsert(first.d, agent.agentId)?.progress).toBe(35);

		agent.client.send("agent.statuses", { items: { "rp:progress": "80" } });
		const second = await direct.next((env) => {
			if (env.t !== "agents.update") return false;
			return findUpsert(env.d, agent.agentId)?.progress === 80;
		});
		expect(findUpsert(second.d, agent.agentId)?.progress).toBe(80);

		agent.client.close();
		direct.close();
	});
});
