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
		kind: idx % 2 === 0 ? "user" : "assistant",
		at: 1_700_000_000_000 + idx * 1000,
		msg: {
			role: idx % 2 === 0 ? "user" : "assistant",
			content: [{ type: "text", text }],
			timestamp: 1_700_000_000_000 + idx * 1000,
		},
	};
}

function makeMessageEvent(seq: number, text = `ev-${seq}`) {
	return {
		type: "message_end",
		message: {
			role: seq % 2 === 0 ? "assistant" : "user",
			content: [{ type: "text", text }],
			timestamp: 1_700_001_000_000 + seq * 1000,
		},
	};
}

describe("tail-first history pagination (S1 & S2)", () => {
	let t: TestRelay;

	beforeEach(async () => {
		t = await startRelay();
	});

	afterEach(async () => {
		await t.stop();
		cleanup(t);
	});

	it("returns only tail window on agent.subscribe with limit, preserves legacy full frame without limit, and paginates events -> snapshot entries via agent.history.older", async () => {
		const m = await pairMachine(t);
		const dev = await pairDevice(t);
		const ag = await connectAgent(t, m, "paginated-1");

		const entries = Array.from({ length: 20 }, (_, i) => makeEntry(i));
		ag.client.send("agent.snapshot", { epoch: ag.hello.epoch, seq: 0, entries, truncated: false });
		for (let s = 1; s <= 12; s++) {
			ag.event(makeMessageEvent(s));
		}
		await sleep(80);

		const { client: app } = await connectApp(t, dev);

		// 1) Legacy subscribe (no limit): returns all 20 snapshot entries + all 12 events
		app.send("agent.subscribe", { agentId: ag.agentId, sinceSeq: null, epoch: null });
		const legacy = await app.next("agent.history");
		const legacyD = legacy.d as any;
		expect(legacyD.entries).toHaveLength(20);
		expect(legacyD.events).toHaveLength(12);
		expect(legacyD.hasMoreOlder).toBe(false);

		// 2) Tail-first subscribe with limit=5: returns only the last 5 events (seq 8..12) and no entries
		app.send("agent.subscribe", { agentId: ag.agentId, sinceSeq: null, epoch: null, limit: 5 });
		const tail = await app.next("agent.history");
		const tailD = tail.d as any;
		expect(tailD.entries).toHaveLength(0);
		expect(tailD.events.map((e: any) => e.seq)).toEqual([8, 9, 10, 11, 12]);
		expect(tailD.hasMoreOlder).toBe(true);
		expect(tailD.oldestSeq).toBe(8);
		expect(tailD.oldestEntryIndex ?? null).toBeNull();

		// 3) First older page (beforeSeq=8, limit=10): gets remaining 7 events (1..7) + last 3 snapshot entries (17..19)
		app.send("agent.history.older", {
			agentId: ag.agentId,
			epoch: ag.hello.epoch,
			beforeSeq: tailD.oldestSeq,
			limit: 10,
		});
		const page1 = await app.next("agent.history.page");
		const p1 = page1.d as any;
		expect(p1.events.map((e: any) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
		expect(p1.entries.map((e: any) => e.eid)).toEqual(["e-17", "e-18", "e-19"]);
		expect(p1.hasMoreOlder).toBe(true);
		expect(p1.oldestSeq ?? null).toBeNull();
		expect(p1.oldestEntryIndex).toBe(17);

		// 4) Second older page (beforeEntryIndex=17, limit=10): gets snapshot entries 7..16
		app.send("agent.history.older", {
			agentId: ag.agentId,
			epoch: ag.hello.epoch,
			beforeEntryIndex: p1.oldestEntryIndex,
			limit: 10,
		});
		const page2 = await app.next("agent.history.page");
		const p2 = page2.d as any;
		expect(p2.events).toHaveLength(0);
		expect(p2.entries.map((e: any) => e.eid)).toEqual([
			"e-7",
			"e-8",
			"e-9",
			"e-10",
			"e-11",
			"e-12",
			"e-13",
			"e-14",
			"e-15",
			"e-16",
		]);
		expect(p2.hasMoreOlder).toBe(true);
		expect(p2.oldestEntryIndex).toBe(7);

		// 5) Final older page (beforeEntryIndex=7, limit=10): gets snapshot entries 0..6 and sets hasMoreOlder=false
		app.send("agent.history.older", {
			agentId: ag.agentId,
			epoch: ag.hello.epoch,
			beforeEntryIndex: p2.oldestEntryIndex,
			limit: 10,
		});
		const page3 = await app.next("agent.history.page");
		const p3 = page3.d as any;
		expect(p3.events).toHaveLength(0);
		expect(p3.entries.map((e: any) => e.eid)).toEqual(["e-0", "e-1", "e-2", "e-3", "e-4", "e-5", "e-6"]);
		expect(p3.hasMoreOlder).toBe(false);
		expect(p3.oldestEntryIndex).toBe(0);

		app.close();
		ag.client.close();
	});

	it("paginates snapshot-only agents (e.g., agy/rex) from the tail and enforces page byte budget", async () => {
		const m = await pairMachine(t);
		const dev = await pairDevice(t);
		const ag = await connectAgent(t, m, "snapshot-only");

		// 30 entries each ~12KB (~360KB total) to test both count limit and byte budget (<200KB)
		const bigText = "x".repeat(12_000);
		const entries = Array.from({ length: 30 }, (_, i) => makeEntry(i, `${i}:${bigText}`));
		ag.client.send("agent.snapshot", { epoch: ag.hello.epoch, seq: 0, entries, truncated: false });
		await sleep(80);

		const { client: app } = await connectApp(t, dev);
		app.send("agent.subscribe", { agentId: ag.agentId, sinceSeq: null, epoch: null, limit: 50 });
		const tail = await app.next("agent.history");
		const d = tail.d as any;

		// Should be capped well below 30 entries by the ~180KB mobile byte budget
		expect(d.entries.length).toBeGreaterThan(0);
		expect(d.entries.length).toBeLessThan(25);
		expect(d.entries[d.entries.length - 1].eid).toBe("e-29");
		expect(d.hasMoreOlder).toBe(true);
		expect(d.oldestEntryIndex).toBe(30 - d.entries.length);

		app.close();
		ag.client.close();
	});

	it("clears oldestSeq when initial subscribe exhausts events and spills into partial snapshot entries (Blocker 1 regression)", async () => {
		const m = await pairMachine(t);
		const dev = await pairDevice(t);
		const ag = await connectAgent(t, m, "spillover-initial");

		const entries = Array.from({ length: 20 }, (_, i) => makeEntry(i));
		ag.client.send("agent.snapshot", { epoch: ag.hello.epoch, seq: 0, entries, truncated: false });
		for (let s = 1; s <= 3; s++) {
			ag.event(makeMessageEvent(s));
		}
		await sleep(80);

		const { client: app } = await connectApp(t, dev);

		// limit=10 takes all 3 events + last 7 snapshot entries (13..19); oldestSeq MUST be null so next page uses beforeEntryIndex=13
		app.send("agent.subscribe", { agentId: ag.agentId, sinceSeq: null, epoch: null, limit: 10 });
		const tail = await app.next("agent.history");
		const d = tail.d as any;
		expect(d.events.map((e: any) => e.seq)).toEqual([1, 2, 3]);
		expect(d.entries.map((e: any) => e.eid)).toEqual(["e-13", "e-14", "e-15", "e-16", "e-17", "e-18", "e-19"]);
		expect(d.hasMoreOlder).toBe(true);
		expect(d.oldestSeq ?? null).toBeNull();
		expect(d.oldestEntryIndex).toBe(13);

		// Next older page fetches e-3..e-12 with zero duplicates
		app.send("agent.history.older", {
			agentId: ag.agentId,
			epoch: ag.hello.epoch,
			beforeEntryIndex: d.oldestEntryIndex,
			limit: 10,
		});
		const page = await app.next("agent.history.page");
		const p = page.d as any;
		expect(p.events).toHaveLength(0);
		expect(p.entries.map((e: any) => e.eid)).toEqual([
			"e-3",
			"e-4",
			"e-5",
			"e-6",
			"e-7",
			"e-8",
			"e-9",
			"e-10",
			"e-11",
			"e-12",
		]);
		expect(p.hasMoreOlder).toBe(true);
		expect(p.oldestEntryIndex).toBe(3);

		app.close();
		ag.client.close();
	});

	it("handles incremental resume overflow, epoch mismatch, unknown agent, and direct mode rejection", async () => {
		const m = await pairMachine(t);
		const dev = await pairDevice(t);
		const ag = await connectAgent(t, m, "edge-cases");

		for (let s = 1; s <= 15; s++) {
			ag.event(makeMessageEvent(s));
		}
		await sleep(80);

		const { client: app } = await connectApp(t, dev);

		// Incremental resume that overflows limit=4 (sinceSeq=2, latest=15 -> 13 new events > 4)
		app.send("agent.subscribe", {
			agentId: ag.agentId,
			sinceSeq: 2,
			epoch: ag.hello.epoch,
			limit: 4,
		});
		const overflow = await app.next("agent.history");
		const ov = overflow.d as any;
		expect(ov.events.map((e: any) => e.seq)).toEqual([12, 13, 14, 15]);
		expect(ov.truncated).toBe(true);
		expect(ov.hasMoreOlder).toBe(true);
		expect(ov.oldestSeq).toBe(12);

		// Mismatched epoch returns empty page with hasMoreOlder=false
		app.send("agent.history.older", {
			agentId: ag.agentId,
			epoch: "stale-epoch",
			beforeSeq: 12,
			limit: 5,
		});
		const mismatch = await app.next("agent.history.page");
		const mm = mismatch.d as any;
		expect(mm.entries).toEqual([]);
		expect(mm.events).toEqual([]);
		expect(mm.hasMoreOlder).toBe(false);

		// Unknown agent returns error not_found
		app.send("agent.history.older", {
			agentId: `${m.machineId}:does-not-exist`,
			beforeSeq: 10,
			limit: 5,
		});
		const notFound = await app.next("error");
		expect((notFound.d as any).code).toBe("not_found");

		// Direct mode socket rejects agent.history.older
		const { client: direct } = await connectApp(t, dev, "direct");
		direct.send("agent.history.older", {
			agentId: ag.agentId,
			beforeSeq: 12,
			limit: 5,
		});
		const directErr = await direct.next("error");
		expect((directErr.d as any).code).toBe("bad_request");

		direct.close();
		app.close();
		ag.client.close();
	});
});
