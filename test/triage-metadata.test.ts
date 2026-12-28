import type { AgentSummary } from "@j3pf/rp-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	Client,
	cleanup,
	connectAgent,
	connectApp,
	pairDevice,
	pairMachine,
	sleep,
	startRelay,
	type TestRelay,
} from "./helpers.js";

function findUpsert(d: unknown, agentId: string): AgentSummary | undefined {
	const body = d as { upsert?: AgentSummary[] } | undefined;
	return body?.upsert?.find((a) => a.agentId === agentId);
}

describe("home triage metadata: lastError, lastSeq, lastDoneSeq, subagentSummaries, QuotaWindow.unlimited", () => {
	let t: TestRelay;

	beforeEach(async () => {
		t = await startRelay();
	});

	afterEach(async () => {
		await t.stop();
		cleanup(t);
	});

	it("tracks lastError (max 140 chars), clears it on agent_start and working status, and suppresses it when redacted", async () => {
		const dev = await pairDevice(t);
		const m = await pairMachine(t);
		const { client: app } = await connectApp(t, dev);

		const ag = await connectAgent(t, m, "err-agent");
		await app.next((e) => e.t === "agents.update" && Boolean(findUpsert(e.d, ag.agentId)));

		// 1) Long status error detail is truncated to 140 chars
		const longError = `Database failure: ${"x".repeat(200)}`;
		ag.client.send("agent.status", { status: "error", detail: longError });
		const errUpd = await app.next((e) => {
			if (e.t !== "agents.update") return false;
			const a = findUpsert(e.d, ag.agentId);
			return Boolean(a && a.status === "error" && typeof a.lastError === "string");
		});
		const errSummary = findUpsert(errUpd.d, ag.agentId)!;
		expect(errSummary.lastError?.length).toBeLessThanOrEqual(140);
		expect(errSummary.lastError?.startsWith("Database failure:")).toBe(true);

		// 2) agent_start clears lastError
		ag.event({ type: "agent_start" });
		const clearedByStart = await app.next((e) => {
			if (e.t !== "agents.update") return false;
			const a = findUpsert(e.d, ag.agentId);
			return Boolean(a && a.lastError === undefined);
		});
		expect(findUpsert(clearedByStart.d, ag.agentId)?.lastError).toBeUndefined();

		// 3) error event populates lastError, then working status clears it
		ag.event({ type: "error", message: "Upstream 502 Bad Gateway" });
		const evErr = await app.next((e) => {
			if (e.t !== "agents.update") return false;
			const a = findUpsert(e.d, ag.agentId);
			return a?.lastError === "Upstream 502 Bad Gateway";
		});
		expect(findUpsert(evErr.d, ag.agentId)?.lastError).toBe("Upstream 502 Bad Gateway");

		ag.client.send("agent.status", { status: "working", detail: "Retrying request" });
		const clearedByWorking = await app.next((e) => {
			if (e.t !== "agents.update") return false;
			const a = findUpsert(e.d, ag.agentId);
			return Boolean(a && a.status === "working" && a.lastError === undefined);
		});
		expect(findUpsert(clearedByWorking.d, ag.agentId)?.lastError).toBeUndefined();

		// 4) Redacted agent NEVER exposes or persists lastError
		const redactedAg = await connectAgent(t, m, "err-redacted", {
			redacted: true,
			status: "error",
			lastError: "secret stack trace",
		});
		const redactedWelcomeUpd = await app.next(
			(e) => e.t === "agents.update" && Boolean(findUpsert(e.d, redactedAg.agentId)),
		);
		expect(findUpsert(redactedWelcomeUpd.d, redactedAg.agentId)?.lastError).toBeUndefined();

		redactedAg.client.send("agent.status", { status: "error", detail: "secret token leak" });
		redactedAg.event({ type: "error", message: "another secret error" });
		await sleep(60);
		const row = t.relay.ctx.repos.agents.get(redactedAg.agentId)!;
		expect(row.last_error).toBeNull();
		expect(t.relay.ctx.summaries.agent(row).lastError).toBeUndefined();

		ag.client.close();
		redactedAg.client.close();
		app.close();
	});

	it("tracks lastSeq and lastDoneSeq on non-aborted agent_settled and status=done, ignores aborted turns, and resets on epoch change", async () => {
		const dev = await pairDevice(t);
		const m = await pairMachine(t);
		const { client: app } = await connectApp(t, dev);

		const ag = await connectAgent(t, m, "done-seq");
		await app.next((e) => e.t === "agents.update" && Boolean(findUpsert(e.d, ag.agentId)));

		// Aborted agent_settled must NOT set lastDoneSeq
		ag.event({ type: "agent_settled", aborted: true });
		await sleep(60);
		const afterAbort = t.relay.ctx.summaries.agent(t.relay.ctx.repos.agents.get(ag.agentId)!);
		expect(afterAbort.lastSeq).toBe(1);
		expect(afterAbort.lastDoneSeq).toBeUndefined();

		// Non-aborted agent_settled sets lastDoneSeq to seq
		ag.event({ type: "agent_settled", aborted: false });
		const settledUpd = await app.next((e) => {
			if (e.t !== "agents.update") return false;
			const a = findUpsert(e.d, ag.agentId);
			return a?.lastDoneSeq === 2;
		});
		expect(findUpsert(settledUpd.d, ag.agentId)?.lastSeq).toBe(2);
		expect(findUpsert(settledUpd.d, ag.agentId)?.lastDoneSeq).toBe(2);

		// Subsequent message_end + status=done advances lastDoneSeq to latest seq
		ag.event({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: "Finished" }] },
		});
		ag.client.send("agent.status", { status: "done" });
		const doneUpd = await app.next((e) => {
			if (e.t !== "agents.update") return false;
			const a = findUpsert(e.d, ag.agentId);
			return a?.status === "done" && a?.lastDoneSeq === 3;
		});
		expect(findUpsert(doneUpd.d, ag.agentId)?.lastSeq).toBe(3);
		expect(findUpsert(doneUpd.d, ag.agentId)?.lastDoneSeq).toBe(3);

		// Epoch change resets lastSeq and lastDoneSeq
		ag.client.close();
		await ag.client.waitClosed();
		const reconnected = await connectAgent(t, m, "done-seq");
		const resetUpd = await app.next((e) => {
			if (e.t !== "agents.update") return false;
			const a = findUpsert(e.d, reconnected.agentId);
			return Boolean(a?.online && a.lastSeq === 0 && a.lastDoneSeq === undefined);
		});
		expect(findUpsert(resetUpd.d, reconnected.agentId)?.lastDoneSeq).toBeUndefined();

		reconnected.client.close();
		app.close();
	});

	it("tracks subagentSummaries eagerly without mesh.subscribe, caps at 5 prioritizing active/error, and strips labels when redacted", async () => {
		const dev = await pairDevice(t);
		const m = await pairMachine(t);
		const { client: app } = await connectApp(t, dev);

		// Seeded via AgentHello.subagents without ever sending mesh.subscribe
		const ag = await connectAgent(t, m, "sub-eager", {
			subagents: [
				{ taskId: "t-done-1", agent: "explorer", label: "Scan repo", status: "done", startedAt: 100, endedAt: 200 },
				{ taskId: "t-done-2", agent: "explorer", label: "Scan docs", status: "done", startedAt: 110, endedAt: 210 },
			],
		});
		const initialUpd = await app.next((e) => {
			if (e.t !== "agents.update") return false;
			const a = findUpsert(e.d, ag.agentId);
			return Boolean(a && (a.subagentSummaries?.length ?? 0) === 2);
		});
		expect(findUpsert(initialUpd.d, ag.agentId)?.subagentSummaries?.map((s) => s.taskId)).toEqual([
			"t-done-2",
			"t-done-1",
		]);

		// Push 5 more subagent_update events -> total 7 tracked, capped at 5 with running > error > done
		ag.event({ type: "subagent_update", taskId: "t-done-3", agent: "builder", label: "Step 3", status: "done" });
		ag.event({ type: "subagent_update", taskId: "t-done-4", agent: "builder", label: "Step 4", status: "done" });
		ag.event({ type: "subagent_update", taskId: "t-err-1", agent: "verifier", label: "Check DB", status: "error" });
		ag.event({ type: "subagent_update", taskId: "t-run-1", agent: "coder", label: "Write tests", status: "running" });
		ag.event({ type: "subagent_update", taskId: "t-run-2", agent: "reviewer", label: "Audit E2E", status: "running" });

		const cappedUpd = await app.next((e) => {
			if (e.t !== "agents.update") return false;
			const a = findUpsert(e.d, ag.agentId);
			return Boolean(a?.subagentSummaries?.some((s) => s.taskId === "t-run-2"));
		});
		const summaries = findUpsert(cappedUpd.d, ag.agentId)!.subagentSummaries!;
		expect(summaries).toHaveLength(5);
		expect(summaries[0]).toMatchObject({ taskId: "t-run-2", status: "running", label: "Audit E2E" });
		expect(summaries[1]).toMatchObject({ taskId: "t-run-1", status: "running", label: "Write tests" });
		expect(summaries[2]).toMatchObject({ taskId: "t-err-1", status: "error", label: "Check DB" });

		// Redacted agent strips label from subagentSummaries
		const redactedAg = await connectAgent(t, m, "sub-redacted", {
			redacted: true,
			subagents: [{ taskId: "r-1", agent: "coder", label: "Secret task label", status: "running" }],
		});
		const redUpd = await app.next((e) => {
			if (e.t !== "agents.update") return false;
			const a = findUpsert(e.d, redactedAg.agentId);
			return Boolean(a && (a.subagentSummaries?.length ?? 0) === 1);
		});
		const redSub = findUpsert(redUpd.d, redactedAg.agentId)!.subagentSummaries![0]!;
		expect(redSub.taskId).toBe("r-1");
		expect(redSub.agent).toBe("coder");
		expect(redSub.label).toBeUndefined();

		redactedAg.event({
			type: "subagent_update",
			taskId: "r-2",
			agent: "verifier",
			label: "Another secret",
			status: "running",
		});
		const redUpd2 = await app.next((e) => {
			if (e.t !== "agents.update") return false;
			const a = findUpsert(e.d, redactedAg.agentId);
			return Boolean(a?.subagentSummaries?.some((s) => s.taskId === "r-2"));
		});
		expect(findUpsert(redUpd2.d, redactedAg.agentId)!.subagentSummaries!.every((s) => s.label === undefined)).toBe(
			true,
		);

		ag.client.close();
		redactedAg.client.close();
		app.close();
	});

	it("propagates QuotaWindow.unlimited through host.quotas and machines.update", async () => {
		const dev = await pairDevice(t);
		const m = await pairMachine(t);
		const { client: app } = await connectApp(t, dev);
		const host = await Client.connect(`${t.ws}/ws/host`, m.machineToken);
		host.send("host.hello", {
			machineId: m.machineId,
			hostname: "devbox",
			roots: ["/work"],
			backends: { herdr: null, tmux: "3.4" },
			launchers: ["pi"],
		});
		await app.next("hosts.update");

		host.send("host.quotas", {
			quotas: [
				{
					family: "claude",
					label: "Claude Max",
					ok: true,
					windows: [
						{
							id: "5h",
							label: "5h",
							usedPercent: 0,
							remainingPercent: 100,
							note: "unlimited",
							unlimited: true,
						},
					],
				},
			],
		});

		const mu = await app.next((e) => {
			if (e.t !== "machines.update") return false;
			const mach = (
				e.d as { upsert?: Array<{ machineId: string; quotas?: Array<{ windows: Array<{ unlimited?: boolean }> }> }> }
			).upsert?.find((x) => x.machineId === m.machineId);
			return Boolean(mach?.quotas?.[0]?.windows?.[0]?.unlimited === true);
		});
		const mach = (mu.d as any).upsert.find((x: any) => x.machineId === m.machineId);
		expect(mach.quotas[0].windows[0].unlimited).toBe(true);

		host.close();
		app.close();
	});
});
