import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	cleanup,
	connectAgent,
	connectApp,
	pairDevice,
	pairMachine,
	sleep,
	startRelay,
	type TestRelay,
} from "./helpers.js";

function makeEntry(idx: number, text = `entry-${idx}`) {
	return {
		eid: `e-${idx}`,
		kind: idx % 2 === 0 ? ("user" as const) : ("assistant" as const),
		at: 1_700_000_000_000 + idx * 1000,
		msg: {
			role: idx % 2 === 0 ? "user" : "assistant",
			content: [{ type: "text", text }],
		},
	};
}

describe("pre-compaction earlier history (agent.history.earlier)", () => {
	let t: TestRelay;

	beforeEach(async () => {
		t = await startRelay();
	});

	afterEach(async () => {
		await t.stop();
		cleanup(t);
	});

	it("advertises hasEarlierHistory and historyBefore at oldestEntryIndex=0 on truncated online snapshots without setting legacy hasMoreOlder=true", async () => {
		const m = await pairMachine(t);
		const dev = await pairDevice(t);
		const ag = await connectAgent(t, m, "earlier-trunc");

		const entries = Array.from({ length: 8 }, (_, i) => makeEntry(i + 10));
		ag.client.send("agent.snapshot", {
			epoch: ag.hello.epoch,
			seq: 0,
			entries,
			truncated: true,
			historyBefore: "cursor-before-e10",
		});
		await sleep(60);

		const { client: app } = await connectApp(t, dev);

		// 1) Initial paginated subscribe taking last 4 entries: still inside snapshot -> hasMoreOlder=true, no hasEarlierHistory yet
		app.send("agent.subscribe", { agentId: ag.agentId, sinceSeq: null, epoch: null, limit: 4 });
		const h1 = (await app.next("agent.history")).d as any;
		expect(h1.hasMoreOlder).toBe(true);
		expect(h1.oldestEntryIndex).toBe(4);
		expect(h1.hasEarlierHistory).toBeUndefined();

		// 2) Final snapshot page reaches oldestEntryIndex=0: MUST keep hasMoreOlder=false and advertise hasEarlierHistory=true + historyBefore
		app.send("agent.history.older", {
			agentId: ag.agentId,
			epoch: ag.hello.epoch,
			beforeEntryIndex: 4,
			limit: 10,
		});
		const p1 = (await app.next("agent.history.page")).d as any;
		expect(p1.oldestEntryIndex).toBe(0);
		expect(p1.hasMoreOlder).toBe(false);
		expect(p1.hasEarlierHistory).toBe(true);
		expect(p1.historyBefore).toBe("cursor-before-e10");

		// 3) Full initial subscribe (reaches index 0 immediately) also advertises hasEarlierHistory=true with hasMoreOlder=false
		app.send("agent.subscribe", { agentId: ag.agentId, sinceSeq: null, epoch: null });
		const hFull = (await app.next("agent.history")).d as any;
		expect(hFull.oldestEntryIndex).toBe(0);
		expect(hFull.hasMoreOlder).toBe(false);
		expect(hFull.hasEarlierHistory).toBe(true);
		expect(hFull.historyBefore).toBe("cursor-before-e10");

		// 4) When agent goes offline, hasEarlierHistory is omitted
		ag.client.close();
		await ag.client.waitClosed();
		app.send("agent.subscribe", { agentId: ag.agentId, sinceSeq: null, epoch: null });
		const hOffline = (await app.next("agent.history")).d as any;
		expect(hOffline.hasMoreOlder).toBe(false);
		expect(hOffline.hasEarlierHistory).toBeUndefined();

		app.close();
	});

	it("forwards beforeCursor to live agent with deviceId, caps entries to <= 180 KB and <= 200 items, and prevents cross-agent spoofing", async () => {
		const m = await pairMachine(t);
		const dev = await pairDevice(t);
		const agA = await connectAgent(t, m, "earlier-a");
		const agB = await connectAgent(t, m, "earlier-b");
		const { client: app } = await connectApp(t, dev);

		// Standard forwarding with deviceId
		const reqEnvId = app.send("agent.history.older", {
			agentId: agA.agentId,
			epoch: agA.hello.epoch,
			beforeCursor: "e-10",
			limit: 25,
		});
		const agentReq = await agA.client.next("agent.history.earlier");
		const reqD = agentReq.d as { reqId: string; deviceId?: string; beforeCursor: string; limit?: number };
		expect(reqD.deviceId).toBe(dev.deviceId);
		expect(reqD.beforeCursor).toBe("e-10");
		expect(reqD.limit).toBe(25);

		// Agent B attempts to spoof Agent A's reqId -> must be ignored
		agB.client.send("agent.history.earlier.result", {
			reqId: reqD.reqId,
			entries: [makeEntry(999, "spoofed")],
			historyBefore: null,
			hasMore: false,
		});
		await app.never((e) => e.t === "agent.history.page" && e.re === reqEnvId, 80);

		// Agent A replies with valid pre-compaction entries
		agA.client.send("agent.history.earlier.result", {
			reqId: reqD.reqId,
			entries: [makeEntry(8), makeEntry(9)],
			historyBefore: "e-8",
			hasMore: true,
		});
		const page = await app.next((e) => e.t === "agent.history.page" && e.re === reqEnvId);
		expect(page.d).toMatchObject({
			agentId: agA.agentId,
			epoch: agA.hello.epoch,
			events: [],
			hasMoreOlder: false,
			hasEarlierHistory: true,
			historyBefore: "e-8",
		});
		expect((page.d as any).entries.map((e: any) => e.eid)).toEqual(["e-8", "e-9"]);

		// Oversized response (>180 KB) is capped to <= 180 KB while keeping the newest tail entries
		const reqBigId = app.send("agent.history.older", {
			agentId: agA.agentId,
			epoch: agA.hello.epoch,
			beforeCursor: "e-8",
			limit: 50,
		});
		const bigReq = await agA.client.next("agent.history.earlier");
		const bigEntries = Array.from({ length: 30 }, (_, i) => makeEntry(i, `${i}:${"a".repeat(12_000)}`));
		agA.client.send("agent.history.earlier.result", {
			reqId: (bigReq.d as any).reqId,
			entries: bigEntries,
			historyBefore: "e-0",
			hasMore: false,
		});
		const bigPage = await app.next((e) => e.t === "agent.history.page" && e.re === reqBigId);
		const returned = (bigPage.d as any).entries;
		expect(returned.length).toBeGreaterThan(0);
		expect(returned.length).toBeLessThan(20);
		expect(Buffer.byteLength(JSON.stringify(returned), "utf8")).toBeLessThanOrEqual(180_000);
		expect(returned[returned.length - 1].eid).toBe("e-29");
		expect((bigPage.d as any).hasMoreOlder).toBe(false);
		expect((bigPage.d as any).hasEarlierHistory).toBe(true);
		expect((bigPage.d as any).historyBefore).toBe(returned[0].eid);

		agA.client.close();
		agB.client.close();
		app.close();
	});

	it("returns graceful empty page when agent is offline or disconnects mid-flight, and cleans up waiter when app disconnects", async () => {
		const m = await pairMachine(t);
		const dev = await pairDevice(t);
		const ag = await connectAgent(t, m, "earlier-offline");
		const { client: app } = await connectApp(t, dev);

		// 1) Agent disconnects mid-flight -> graceful empty page, waiter cleaned up
		const midId = app.send("agent.history.older", {
			agentId: ag.agentId,
			epoch: ag.hello.epoch,
			beforeCursor: "e-5",
		});
		await ag.client.next("agent.history.earlier");
		ag.client.close();
		const midPage = await app.next((e) => e.t === "agent.history.page" && e.re === midId);
		expect(midPage.d).toMatchObject({
			entries: [],
			events: [],
			hasMoreOlder: false,
			hasEarlierHistory: false,
			historyBefore: null,
		});
		expect((t.relay.ctx.messages as any).earlierHistoryWaiters.size).toBe(0);

		// 2) Agent already offline -> immediate graceful empty page
		const offId = app.send("agent.history.older", {
			agentId: ag.agentId,
			epoch: ag.hello.epoch,
			beforeCursor: "e-5",
		});
		const offPage = await app.next((e) => e.t === "agent.history.page" && e.re === offId);
		expect(offPage.d).toMatchObject({
			entries: [],
			events: [],
			hasMoreOlder: false,
			hasEarlierHistory: false,
			historyBefore: null,
		});

		// 3) App disconnects mid-flight -> waiter cleaned up immediately
		const ag2 = await connectAgent(t, m, "earlier-app-dc");
		const { client: app2 } = await connectApp(t, dev);
		app2.send("agent.history.older", {
			agentId: ag2.agentId,
			epoch: ag2.hello.epoch,
			beforeCursor: "e-5",
		});
		await ag2.client.next("agent.history.earlier");
		expect((t.relay.ctx.messages as any).earlierHistoryWaiters.size).toBe(1);
		app2.close();
		await app2.waitClosed();
		await sleep(50);
		expect((t.relay.ctx.messages as any).earlierHistoryWaiters.size).toBe(0);

		ag2.client.close();
		app.close();
	});

	it("preserves a single entry exceeding 180 KB within frame budget instead of collapsing to an empty page", async () => {
		const m = await pairMachine(t);
		const dev = await pairDevice(t);
		const ag = await connectAgent(t, m, "earlier-single-oversize");
		const { client: app } = await connectApp(t, dev);

		// 1) Single >180 KB entry with hasMore=true and an off: cursor preserves entry, hasMore, and cursor verbatim
		const reqSingleId = app.send("agent.history.older", {
			agentId: ag.agentId,
			epoch: ag.hello.epoch,
			beforeCursor: "e-50",
			limit: 10,
		});
		const singleReq = await ag.client.next("agent.history.earlier");
		const hugeText = "X".repeat(200_000);
		ag.client.send("agent.history.earlier.result", {
			reqId: (singleReq.d as any).reqId,
			entries: [makeEntry(49, hugeText)],
			historyBefore: "off:1024",
			hasMore: true,
		});
		const singlePage = await app.next((e) => e.t === "agent.history.page" && e.re === reqSingleId);
		expect((singlePage.d as any).entries).toHaveLength(1);
		expect((singlePage.d as any).entries[0].eid).toBe("e-49");
		expect((singlePage.d as any).hasEarlierHistory).toBe(true);
		expect((singlePage.d as any).historyBefore).toBe("off:1024");

		// 2) Multi-entry response where newest entry alone exceeds 180 KB keeps newest entry and points cursor at it
		const reqMultiId = app.send("agent.history.older", {
			agentId: ag.agentId,
			epoch: ag.hello.epoch,
			beforeCursor: "off:1024",
			limit: 10,
		});
		const multiReq = await ag.client.next("agent.history.earlier");
		ag.client.send("agent.history.earlier.result", {
			reqId: (multiReq.d as any).reqId,
			entries: [makeEntry(47, "small older"), makeEntry(48, hugeText)],
			historyBefore: "off:0",
			hasMore: false,
		});
		const multiPage = await app.next((e) => e.t === "agent.history.page" && e.re === reqMultiId);
		expect((multiPage.d as any).entries).toHaveLength(1);
		expect((multiPage.d as any).entries[0].eid).toBe("e-48");
		expect((multiPage.d as any).hasEarlierHistory).toBe(true);
		expect((multiPage.d as any).historyBefore).toBe("e-48");

		ag.client.close();
		app.close();
	});
});
