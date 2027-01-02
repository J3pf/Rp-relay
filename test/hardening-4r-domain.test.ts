import { type Entry, ErrorCode, type Sealed } from "@j3pf/rp-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { capEarlierHistoryResult, FRAME_BUDGET } from "../src/domain/history.js";
import { RelayError } from "../src/util/errors.js";
import { MINUTE } from "../src/util/time.js";
import {
	api,
	Client,
	cleanup,
	connectAgent,
	connectApp,
	pairDevice,
	pairMachine,
	promptBody,
	sleep,
	startRelay,
	type TestRelay,
} from "./helpers.js";

const relays: TestRelay[] = [];

async function makeRelay(over: Record<string, unknown> = {}): Promise<TestRelay> {
	const r = await startRelay(over);
	relays.push(r);
	return r;
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const r of relays.splice(0)) {
		await r.stop();
		cleanup(r);
	}
});

const SAMPLE_SEALED: Sealed = {
	s: 1,
	k: "ABCDEFGHIJKLMNOPQRSTUV",
	n: "0123456789abcdef",
	c: "ciphertext-payload-1234",
};

function makeEntry(eid: string, text: string): Entry {
	return {
		eid,
		kind: "assistant",
		at: 1_700_000_000_000,
		msg: { role: "assistant", content: [{ type: "text", text }] },
	};
}

describe("4R domain hardening (T4 / S4)", () => {
	it("C-03 & S-01: scrubs comm text in persisted events and live agent.event when either emitter or peer is redacted, and clears last_preview on redacted hello", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);
		const m = await pairMachine(t, "c03-box");
		const redactedPeer = await connectAgent(t, m, "c03-redacted", {
			redacted: true,
			session: { id: "c03-redacted", file: null, name: "SecretPeer" },
		});
		const publicEmitter = await connectAgent(t, m, "c03-public", {
			redacted: false,
			session: { id: "c03-public", file: null, name: "PublicEmitter" },
		});
		const { client: app } = await connectApp(t, dev);

		app.send("agent.subscribe", { agentId: publicEmitter.agentId, sinceSeq: null, epoch: null });
		await app.next("agent.history");

		// 1) Public emitter sends comm to redacted peer -> persisted events AND live agent.event must have text: null
		publicEmitter.event({
			type: "comm",
			commId: "comm-pub-to-red",
			direction: "out",
			channel: "intercom",
			action: "send",
			peer: { sessionId: "c03-redacted", name: "SecretPeer", cwd: "/home/u/api", ref: null },
			messageId: "msg-pub-to-red",
			replyTo: null,
			expectsReply: false,
			text: "TOP SECRET TEXT MUST NOT LEAK",
			truncated: false,
			delivered: true,
			at: Date.now(),
		});

		const liveEv = await app.next((e) => e.t === "agent.event" && (e.d as any).e?.type === "comm");
		expect((liveEv.d as any).e.text).toBeNull();

		const storedEvents = t.relay.ctx.repos.events.listByTypes(
			publicEmitter.agentId,
			publicEmitter.hello.epoch,
			["comm"],
			10,
		);
		expect(storedEvents).toHaveLength(1);
		expect(JSON.parse(storedEvents[0]!.payload).text).toBeNull();
		expect(t.relay.ctx.repos.comms.get(publicEmitter.agentId, "comm-pub-to-red")?.text).toBeNull();

		// 2) S-01: agent with existing last_preview reconnects with redacted=true -> last_preview is cleared to NULL
		t.relay.ctx.repos.agents.setPreview(publicEmitter.agentId, "Previously visible preview");
		expect(t.relay.ctx.repos.agents.get(publicEmitter.agentId)?.last_preview).toBe("Previously visible preview");

		publicEmitter.client.close();
		await publicEmitter.client.waitClosed();
		const reconnectedRedacted = await connectAgent(t, m, "c03-public", {
			epoch: publicEmitter.hello.epoch,
			redacted: true,
		});
		expect(t.relay.ctx.repos.agents.get(reconnectedRedacted.agentId)?.last_preview).toBeNull();

		redactedPeer.client.close();
		reconnectedRedacted.client.close();
		app.close();
	});

	it("C-03: blocks content-bearing agent.control actions and agent.history.earlier when agent.redacted === 1 while allowing non-content controls", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);
		const m = await pairMachine(t, "c03-ctrl-box");
		const redactedAg = await connectAgent(t, m, "c03-ctrl-redacted", { redacted: true });
		const { client: app } = await connectApp(t, dev);

		const blockedPayloads: Array<Record<string, unknown>> = [
			{ action: "get_change_diff", filePath: "src/index.ts" },
			{ action: "get_job_output", jobId: "job-1" },
			{ action: "get_subagent_thread", taskId: "task-1" },
			{ action: "get_queue" },
			{ action: "edit_queued", queueKind: "steer", queueIndex: 0 },
			{ action: "send_queued_now", queueKind: "followUp", queueIndex: 0 },
			{ action: "list_sessions" },
			{ action: "get_profile_editor" },
			{ action: "save_profile", profile: "dev", profileDraft: { config: {} } },
			{ action: "rename_session", name: "New Name" },
		];

		for (const payload of blockedPayloads) {
			const reqId = app.send("agent.control", { agentId: redactedAg.agentId, ...payload });
			const err = await app.next((e) => e.t === "error" && e.re === reqId);
			expect(err.d, `action=${String(payload.action)}`).toMatchObject({
				code: "unauthorized",
				reason: "forbidden",
			});
		}

		// Non-content controls remain allowed on redacted agents
		const okReqId = app.send("agent.control", {
			agentId: redactedAg.agentId,
			action: "set_effort",
			effort: "high",
		});
		const forwarded = await redactedAg.client.next("agent.control");
		expect((forwarded.d as any).action).toBe("set_effort");
		redactedAg.client.send("agent.control.result", {
			reqId: (forwarded.d as any).reqId,
			action: "set_effort",
			ok: true,
		});
		const res = await app.next((e) => e.t === "agent.control.result" && e.re === okReqId);
		expect((res.d as any).ok).toBe(true);

		// agent.history.older with beforeCursor is also rejected when redacted === 1
		const histReqId = app.send("agent.history.older", {
			agentId: redactedAg.agentId,
			epoch: redactedAg.hello.epoch,
			beforeCursor: "e-10",
		});
		const histErr = await app.next((e) => e.t === "error" && e.re === histReqId);
		expect(histErr.d).toMatchObject({ code: "unauthorized", reason: "forbidden" });

		redactedAg.client.close();
		app.close();
	});

	it("C-05: preserves throttled existing.lastSeq on same-epoch replacement and persists last_seq on status=done", async () => {
		const t = await makeRelay();
		const m = await pairMachine(t, "c05-box");
		const first = await connectAgent(t, m, "c05-sess");

		// Emit event 1 (persisted immediately because first write) and event 2 (throttled tool_execution_start within 1s)
		first.event({ type: "tool_execution_start", tool: "bash" });
		first.event({ type: "tool_execution_start", tool: "read" });
		await expect.poll(() => t.relay.ctx.hub.agents.get(first.agentId)?.lastSeq).toBe(2);
		// Verify DB is lagging behind in-memory conn.lastSeq due to 1s throttle
		expect(t.relay.ctx.repos.agents.get(first.agentId)?.last_seq).toBe(1);

		// Replace live socket with a same-epoch connection BEFORE disconnecting first
		const second = await connectAgent(t, m, "c05-sess", { epoch: first.hello.epoch });
		expect((second.welcome.d as any).lastSeq).toBe(2);
		expect(t.relay.ctx.hub.agents.get(second.agentId)?.lastSeq).toBe(2);
		expect(t.relay.ctx.repos.agents.get(second.agentId)?.last_seq).toBe(2);

		// Now advance in-memory seq via throttled events 3 and 4 (since replacement starts at seq=2) and send status=done
		second.client.send("agent.event", {
			epoch: first.hello.epoch,
			seq: 3,
			e: { type: "tool_execution_start", tool: "grep" },
		});
		second.client.send("agent.event", {
			epoch: first.hello.epoch,
			seq: 4,
			e: { type: "tool_execution_start", tool: "write" },
		});
		await expect.poll(() => t.relay.ctx.hub.agents.get(second.agentId)?.lastSeq).toBe(4);
		expect(t.relay.ctx.repos.agents.get(second.agentId)?.last_seq).toBe(3);
		second.client.send("agent.status", { status: "done" });
		await expect.poll(() => t.relay.ctx.repos.agents.get(second.agentId)?.last_done_seq).toBe(4);
		const row = t.relay.ctx.repos.agents.get(second.agentId)!;
		expect(row.last_seq).toBeGreaterThanOrEqual(row.last_done_seq!);
		expect(row.last_seq).toBe(4);

		first.client.close();
		second.client.close();
	});

	it("C-10, W-05 & S-02: bounds oversized entries with whitelisted fields, avoids broken >256-char cursors, prevents snapshot pagination stall, propagates earlier-history errors, and checks post-await epoch", async () => {
		// 1) capEarlierHistoryResult strips unbounded additionalProperties and never slices >256-char eid into a cursor
		const hugeExtra = "Z".repeat(1_100_000);
		const longEid = "e".repeat(300);
		const capped = capEarlierHistoryResult({
			reqId: "req-1",
			entries: [
				makeEntry("e-older", "small"),
				{
					eid: longEid,
					kind: "assistant",
					at: 1_700_000_001_000,
					msg: { role: "assistant", content: [{ type: "text", text: "huge" }] },
					extraBlob: hugeExtra,
				} as unknown as Entry,
			],
			historyBefore: "cursor-old",
			hasMore: true,
		});
		expect(capped.entries).toHaveLength(1);
		expect(Buffer.byteLength(JSON.stringify(capped.entries[0]), "utf8")).toBeLessThanOrEqual(FRAME_BUDGET);
		expect((capped.entries[0] as Record<string, unknown>).extraBlob).toBeUndefined();
		expect(capped.entries[0]!.eid.length).toBeLessThanOrEqual(256);
		// Original eid was >256 chars, so trimmed cursor must be null (not sliced)
		expect(capped.historyBefore).toBeNull();
		expect(capped.hasMore).toBe(false);

		// 2) HistoryService.buildOlder emits bounded placeholder for >900KB snapshot entry instead of stalling
		const t = await makeRelay();
		const dev = await pairDevice(t);
		const m = await pairMachine(t, "c10-box");
		const ag = await connectAgent(t, m, "c10-snap");
		const entries: Entry[] = [
			makeEntry("e-0", "earliest"),
			makeEntry("e-1", "X".repeat(950_000)),
			makeEntry("e-2", "latest"),
		];
		t.relay.ctx.repos.events.putSnapshot(ag.agentId, ag.hello.epoch, 0, { entries, truncated: false });

		const page1 = t.relay.ctx.history.buildOlder(ag.agentId, {
			epoch: ag.hello.epoch,
			beforeEntryIndex: 2,
			limit: 10,
		});
		expect(page1.entries).toHaveLength(1);
		expect(page1.entries[0]!.eid).toBe("e-1");
		expect((page1.entries[0]!.msg as any).truncated).toBe(true);
		expect(page1.hasMoreOlder).toBe(true);
		expect(page1.oldestEntryIndex).toBe(1);

		const page2 = t.relay.ctx.history.buildOlder(ag.agentId, {
			epoch: ag.hello.epoch,
			beforeEntryIndex: page1.oldestEntryIndex,
			limit: 10,
		});
		expect(page2.entries.map((e) => e.eid)).toEqual(["e-0"]);
		expect(page2.hasMoreOlder).toBe(false);
		expect(page2.oldestEntryIndex).toBe(0);

		// 3) S-02 / S10: HistoryService.build emits a bounded placeholder for a >FRAME_BUDGET persisted event without bricking history
		const agBigEv = await connectAgent(t, m, "s02-big-ev");
		t.relay.ctx.repos.events.insert(agBigEv.agentId, agBigEv.hello.epoch, 1, Date.now(), "message_end", {
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: "Y".repeat(950_000) }] },
		});
		const built = t.relay.ctx.history.build(agBigEv.agentId, null, null, 10);
		expect(built.events).toHaveLength(1);
		expect(built.events[0]!.seq).toBe(1);
		expect((built.events[0]!.e as any).truncated).toBe(true);
		expect(built.truncated).toBe(true);
		expect(built.hasMoreOlder).toBe(false);

		// 4) W-05: agent.history.older beforeCursor propagates result.error when entries is empty and checks epoch post-await
		const { client: app } = await connectApp(t, dev);
		const errReqId = app.send("agent.history.older", {
			agentId: ag.agentId,
			epoch: ag.hello.epoch,
			beforeCursor: "e-0",
		});
		const agentReq1 = await ag.client.next("agent.history.earlier");
		ag.client.send("agent.history.earlier.result", {
			reqId: (agentReq1.d as any).reqId,
			entries: [],
			historyBefore: null,
			hasMore: false,
			error: "session file corrupted",
		});
		const errEnv = await app.next((e) => e.t === "error" && e.re === errReqId);
		expect(errEnv.d).toMatchObject({ code: ErrorCode.Internal, message: "session file corrupted" });

		// Post-await epoch switch returns an empty page stamped with the new epoch
		const switchReqId = app.send("agent.history.older", {
			agentId: ag.agentId,
			epoch: ag.hello.epoch,
			beforeCursor: "e-0",
		});
		const agentReq2 = await ag.client.next("agent.history.earlier");
		t.relay.ctx.repos.agents.resetEpoch(ag.agentId, "epoch-newer");
		ag.client.send("agent.history.earlier.result", {
			reqId: (agentReq2.d as any).reqId,
			entries: [makeEntry("stale", "should be dropped")],
			historyBefore: "stale",
			hasMore: true,
		});
		const switchedPage = await app.next((e) => e.t === "agent.history.page" && e.re === switchReqId);
		expect(switchedPage.d).toMatchObject({
			epoch: "epoch-newer",
			entries: [],
			hasMoreOlder: false,
			hasEarlierHistory: false,
			historyBefore: null,
		});

		ag.client.close();
		agBigEv.client.close();
		app.close();
	});

	it("W-01, W-07 & W-10: parses SUPER-YOLO mode, broadcasts on onEvent epoch switch, hydrates SubagentTracker on cache miss, and clears agent state", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);
		const m = await pairMachine(t, "w01-box");
		const ag = await connectAgent(t, m, "w01-sess");
		const { client: app } = await connectApp(t, dev);

		// W-01: SUPER-YOLO must not downgrade to yolo
		ag.client.send("agent.statuses", { items: { "gentle:mode": "mode: SUPER-YOLO" } });
		await expect.poll(() => t.relay.ctx.repos.agents.get(ag.agentId)?.gentle_mode).toBe("super-yolo");

		// W-07: onEvent switching epoch must trigger publisher.agent() and mesh.invalidate()
		const invalidateSpy = vi.spyOn(t.relay.ctx.mesh, "invalidate");
		ag.client.send("agent.event", {
			epoch: "epoch-switched-2",
			seq: 1,
			e: { type: "tool_execution_start", tool: "read" },
		});
		const upd = await app.next(
			(e) =>
				e.t === "agents.update" &&
				Boolean((e.d as any).upsert?.some((a: any) => a.agentId === ag.agentId && a.lastSeq === 1)),
		);
		expect((upd.d as any).upsert.some((a: any) => a.agentId === ag.agentId)).toBe(true);
		expect(invalidateSpy).toHaveBeenCalled();

		// W-10: SubagentTracker.upsert() hydrates persisted subagents on cache miss before applying the new update
		const epoch = "epoch-switched-2";
		t.relay.ctx.repos.events.insert(ag.agentId, epoch, 2, Date.now(), "subagent_update", {
			type: "subagent_update",
			taskId: "persisted-1",
			agent: "explorer",
			label: "Initial scan",
			status: "running",
		});
		// Simulate cold cache (e.g. relay restart)
		t.relay.ctx.agents.clearAgentState(ag.agentId);
		ag.client.send("agent.event", {
			epoch,
			seq: 3,
			e: { type: "subagent_update", taskId: "live-2", agent: "coder", label: "Implement", status: "running" },
		});
		await expect
			.poll(() => t.relay.ctx.agents.subagentSummaries(ag.agentId, epoch, false).map((s) => s.taskId))
			.toEqual(["live-2", "persisted-1"]);

		// clearAgentState clears grace timer + cached subagents
		t.relay.ctx.agents.armGrace(ag.agentId, 60_000);
		t.relay.ctx.agents.clearAgentState(ag.agentId);
		expect((t.relay.ctx.agents as any).graceTimers.has(ag.agentId)).toBe(false);
		expect((t.relay.ctx.agents.subagentTracker as any).buckets.has(ag.agentId)).toBe(false);

		ag.client.close();
		app.close();
	});

	it("W-03, W-09 & W-15: hardens PromptService authz/revoked-machine/dispose, PromptsRepo reopen/close, PreviewService.dispose, and PromptState HTTP validation", async () => {
		const t = await makeRelay();
		const devA = await pairDevice(t, "DevA");
		const devB = await pairDevice(t, "DevB");
		const m = await pairMachine(t, "w03-box");
		const ag = await connectAgent(t, m, "w03-sess");

		// 1) Malformed JSON payload fails closed (forbidden)
		t.relay.ctx.repos.db
			.prepare("INSERT INTO prompts(id,agent_id,kind,category,payload,state,created_at) VALUES (?,?,?,?,?,'open',?)")
			.run("p-corrupt", ag.agentId, "confirm", "permission", "{not-json", Date.now());
		expect(t.relay.ctx.prompts.answer("p-corrupt", { confirmed: true }, devA.deviceId)).toEqual({
			ok: false,
			reason: "forbidden",
		});

		// 2) Opaque sealed prompt without sealedViews/sealedFor restricts to payload.push[] devices
		t.relay.ctx.repos.prompts.insert(
			ag.agentId,
			promptBody(ag.agentId, {
				promptId: "p-push-only",
				title: SAMPLE_SEALED,
				push: [{ deviceId: devA.deviceId, body: SAMPLE_SEALED }],
			}),
			Date.now(),
		);
		expect(t.relay.ctx.prompts.answer("p-push-only", { confirmed: true }, devB.deviceId)).toEqual({
			ok: false,
			reason: "forbidden",
		});
		expect(t.relay.ctx.prompts.answer("p-push-only", { confirmed: true }, devA.deviceId)).toMatchObject({ ok: true });

		// Opaque sealed prompt without sealedViews/sealedFor AND without push[] denies everyone
		t.relay.ctx.repos.prompts.insert(
			ag.agentId,
			promptBody(ag.agentId, { promptId: "p-opaque-no-push", title: SAMPLE_SEALED }),
			Date.now(),
		);
		expect(t.relay.ctx.prompts.answer("p-opaque-no-push", { confirmed: true }, devA.deviceId)).toEqual({
			ok: false,
			reason: "forbidden",
		});

		// 3) W-09: PromptsRepo.reopen refreshes created_at so high-danger prompts do not burst repushes
		const oldTs = Date.now() - 30 * MINUTE;
		const dangerPrompt = promptBody(ag.agentId, { promptId: "p-reopen", danger: "high" });
		t.relay.ctx.repos.prompts.insert(ag.agentId, dangerPrompt, oldTs);
		t.relay.ctx.repos.prompts.close("p-reopen", "cancelled", "relay_grace", null, oldTs + 1000);
		const reopenNow = Date.now();
		expect(t.relay.ctx.repos.prompts.reopen("p-reopen", dangerPrompt, reopenNow)).toBe(true);
		t.relay.ctx.repos.prompts.bumpPush("p-reopen");
		expect(t.relay.ctx.repos.prompts.get("p-reopen")?.created_at).toBe(reopenNow);
		expect(t.relay.ctx.repos.prompts.repushDue(reopenNow + 30_000, 5 * MINUTE, 3)).toEqual([]);

		// 4) W-09: PromptsRepo.close clears rejected remote answer when resolvedBy !== "remote", coalesces only for remote
		t.relay.ctx.repos.prompts.insert(ag.agentId, promptBody(ag.agentId, { promptId: "p-ack-reject" }), Date.now());
		t.relay.ctx.repos.prompts.answer("p-ack-reject", { confirmed: true }, devA.deviceId, Date.now());
		t.relay.ctx.prompts.onAck(ag.agentId, "p-ack-reject", false);
		expect(t.relay.ctx.repos.prompts.get("p-ack-reject")?.answer).toBeNull();

		t.relay.ctx.repos.prompts.insert(ag.agentId, promptBody(ag.agentId, { promptId: "p-remote-keep" }), Date.now());
		t.relay.ctx.repos.prompts.answer("p-remote-keep", { confirmed: true }, devA.deviceId, Date.now());
		t.relay.ctx.repos.prompts.close("p-remote-keep", "resolved", "remote", null, Date.now());
		expect(JSON.parse(t.relay.ctx.repos.prompts.get("p-remote-keep")!.answer!)).toEqual({ confirmed: true });

		// 5) W-03: revoked machine rejects answers
		const mRev = await pairMachine(t, "w03-rev");
		const agRev = await connectAgent(t, mRev, "w03-rev-sess");
		t.relay.ctx.repos.prompts.insert(agRev.agentId, promptBody(agRev.agentId, { promptId: "p-rev-mach" }), Date.now());
		t.relay.ctx.repos.machines.revoke(mRev.machineId, Date.now());
		expect(t.relay.ctx.prompts.answer("p-rev-mach", { confirmed: true }, devA.deviceId)).toEqual({
			ok: false,
			reason: "forbidden",
		});

		// 6) PromptService.dispose() and PreviewService.dispose() clear maps cleanly
		t.relay.ctx.prompts.dispose();
		expect((t.relay.ctx.prompts as any).answerReqs.size).toBe(0);
		(t.relay.ctx.preview as any).sessions.set("a".repeat(64), {
			token: "a".repeat(64),
			deviceId: devA.deviceId,
			machineId: m.machineId,
			agentId: ag.agentId,
			port: 3000,
			expiresAt: Date.now() + 60_000,
		});
		t.relay.ctx.preview.dispose();
		expect((t.relay.ctx.preview as any).sessions.size).toBe(0);

		// 7) GET /v1/prompts validates states using PromptState schema
		const badStates = await api(t, "GET", "/v1/prompts?state=bogus", devA.deviceToken);
		expect(badStates.status).toBe(400);
		const okStates = await api(t, "GET", "/v1/prompts?state=open,resolved", devA.deviceToken);
		expect(okStates.status).toBe(200);

		ag.client.close();
		agRev.client.close();
	});

	it("W-08: EventsRepo.prune deletes stale-epoch rows without flagging active snapshot and prunes active epoch strictly by seq ASC", async () => {
		const t = await makeRelay();
		const m = await pairMachine(t, "w08-box");
		const ag = await connectAgent(t, m, "w08-sess");
		const activeEpoch = ag.hello.epoch;
		const now = Date.now();

		t.relay.ctx.repos.events.putSnapshot(ag.agentId, activeEpoch, 0, { entries: [], truncated: false });
		// Insert stale-epoch events directly and active-epoch events with inverted timestamps (clock skew)
		t.relay.ctx.repos.events.insert(ag.agentId, "old-epoch", 1, now - 10_000, "message_end", { type: "message_end" });
		t.relay.ctx.repos.events.insert(ag.agentId, "old-epoch", 2, now - 9_000, "message_end", { type: "message_end" });
		t.relay.ctx.repos.events.insert(ag.agentId, activeEpoch, 1, now + 5_000, "message_end", { type: "message_end" });
		t.relay.ctx.repos.events.insert(ag.agentId, activeEpoch, 2, now - 100, "message_end", { type: "message_end" });

		// Prune with high perAgent limit -> only stale-epoch rows are removed; active snapshot MUST NOT be flagged pruned
		const prunedStale = t.relay.ctx.repos.events.prune(now - 5_000, 10);
		expect(prunedStale).toBe(2);
		expect(t.relay.ctx.repos.events.snapshotMeta(ag.agentId, activeEpoch)?.pruned).toBe(false);

		// Now prune with perAgent=1 -> must delete seq=1 (even though seq=1 had higher ts!) and keep seq=2, flagging active snapshot
		const prunedActive = t.relay.ctx.repos.events.prune(0, 1);
		expect(prunedActive).toBe(1);
		expect(t.relay.ctx.repos.events.firstSeq(ag.agentId, activeEpoch)).toBe(2);
		expect(t.relay.ctx.repos.events.snapshotMeta(ag.agentId, activeEpoch)?.pruned).toBe(true);

		ag.client.close();
	});

	it("W-11, W-13, W-15, W-16, S-01 & S-02: covers controlWaiters app-disconnect, abort send failure, compact_conversations trimming, HostService reply type check & tunnel bounds, Publisher cosmetic flush, and revokeMachine cleanup", async () => {
		const t = await makeRelay({ limits: { hostRequestTimeoutMs: 500 } });
		const dev = await pairDevice(t);
		const m = await pairMachine(t, "w13-box");
		const ag = await connectAgent(t, m, "w13-sess");
		const { client: app } = await connectApp(t, dev);

		// 1) W-13: controlWaiters cleaned up on app disconnect
		app.send("agent.control", { agentId: ag.agentId, action: "get_state" });
		await ag.client.next("agent.control");
		expect((t.relay.ctx.messages as any).controlWaiters.size).toBe(1);
		app.close();
		await app.waitClosed();
		await sleep(40);
		expect((t.relay.ctx.messages as any).controlWaiters.size).toBe(0);

		// 2) W-13: abort() throws RelayError("agent_offline") when conn.send() returns false
		const liveConn = t.relay.ctx.hub.agents.get(ag.agentId)!;
		vi.spyOn(liveConn, "send").mockReturnValueOnce(false);
		expect(() => t.relay.ctx.messages.abort(ag.agentId)).toThrowError(RelayError);
		try {
			vi.spyOn(liveConn, "send").mockReturnValueOnce(false);
			t.relay.ctx.messages.abort(ag.agentId);
		} catch (e) {
			expect((e as RelayError).code).toBe("agent_offline");
		}

		// 3) S-02: compact_conversations trims IDs and rejects whitespace-only IDs
		const { client: app2 } = await connectApp(t, dev);
		const badCmp = app2.send("agent.control", {
			agentId: ag.agentId,
			action: "compact_conversations",
			conversationIds: ["valid-id", "   "],
		});
		const badCmpErr = await app2.next((e) => e.t === "error" && e.re === badCmp);
		expect(badCmpErr.d).toMatchObject({ code: "bad_request" });

		const okCmp = app2.send("agent.control", {
			agentId: ag.agentId,
			action: "compact_conversations",
			conversationIds: ["  conv-1  ", " conv-2 "],
		});
		const forwardedCmp = await ag.client.next("agent.control");
		expect((forwardedCmp.d as any).conversationIds).toEqual(["conv-1", "conv-2"]);
		ag.client.send("agent.control.result", {
			reqId: (forwardedCmp.d as any).reqId,
			action: "compact_conversations",
			ok: true,
		});
		await app2.next((e) => e.t === "agent.control.result" && e.re === okCmp);

		// 4) S-01: HostService.onHostReply rejects mismatched reply envelope type
		const host = await Client.connect(`${t.ws}/ws/host`, m.machineToken);
		host.send("host.hello", {
			machineId: m.machineId,
			hostname: "devbox",
			roots: ["/tmp"],
			backends: { herdr: null, tmux: null },
			launchers: ["pi"],
		});
		await expect.poll(() => t.relay.ctx.hub.hosts.has(m.machineId)).toBe(true);

		const dirsReqId = app2.send("host.list_dirs", { machineId: m.machineId, path: "/tmp" });
		const hostDirsReq = await host.next("host.list_dirs");
		// Host replies with wrong type (host.spawned instead of host.dirs) -> must reject with internal error
		host.send(
			"host.spawned",
			{ spawnId: "bad", backend: "tmux", herdr: null, tmuxSession: null },
			{ re: hostDirsReq.id },
		);
		const wrongReplyErr = await app2.next((e) => e.t === "error" && e.re === dirsReqId);
		expect(wrongReplyErr.d).toMatchObject({ code: ErrorCode.Internal });

		// 5) W-16: HostService tunnel stream abort releases buffered bytes cleanly
		const ac = new AbortController();
		const tunnelPromise = t.relay.ctx.hosts.request(
			m.machineId,
			"host.tunnel.http.req",
			{ port: 3000, method: "GET", path: "/stream", headers: {} },
			{ signal: ac.signal },
		);
		const tunnelReq = await host.next("host.tunnel.http.req");
		host.send("host.tunnel.http.res", { status: 200, headers: {}, streamId: "stream-abort-1" }, { re: tunnelReq.id });
		await sleep(30);
		host.send("host.tunnel.http.chunk", {
			streamId: "stream-abort-1",
			seq: 0,
			dataBase64: Buffer.alloc(4096, 65).toString("base64"),
			done: false,
		});
		await expect.poll(() => (t.relay.ctx.hosts as any).tunnelBufferedBytes).toBe(4096);
		ac.abort();
		const abortedRes = await tunnelPromise;
		expect(abortedRes).toMatchObject({ ok: false, code: ErrorCode.Timeout });
		expect((t.relay.ctx.hosts as any).tunnelBufferedBytes).toBe(0);

		// 6) W-11 & W-15: Publisher defers lastDirectCosmeticSig update until flushDirectCosmetic broadcasts, and drops sig on screenOff
		t.relay.ctx.publisher.setDirectCosmeticMs(80);
		const { client: direct } = await connectApp(t, dev, "direct");
		// Trigger initial critical update so subsequent progress changes are cosmetic
		ag.client.send("agent.status", { status: "working", detail: "step 1" });
		await direct.next((e) => e.t === "agents.update");

		// Queue cosmetic update while screenOn=true, then turn screenOn=false BEFORE timer flushes
		ag.client.send("agent.statuses", { items: { "rp:progress": "42" } });
		await sleep(20);
		direct.send("app.state", { screenOn: false });
		await sleep(120);
		// Flush was skipped because screenOn=false; sig must NOT claim 42 was delivered
		expect((t.relay.ctx.publisher as any).lastDirectCosmeticSig.has(ag.agentId)).toBe(false);

		// Turn screenOn=true and re-emit same progress=42 -> MUST now broadcast on flush!
		direct.send("app.state", { screenOn: true });
		await direct.next((e) => e.t === "agents.update"); // screen-on refresh
		ag.client.send("agent.statuses", { items: { "rp:progress": "55" } });
		const flushed = await direct.next(
			(e) =>
				e.t === "agents.update" &&
				Boolean((e.d as any).upsert?.some((a: any) => a.agentId === ag.agentId && a.progress === 55)),
		);
		expect((flushed.d as any).upsert[0].progress).toBe(55);

		// 7) W-15 & W-04: EntityService.revokeMachine clears subagents, mesh, and blob_device_grants
		const now = Date.now();
		t.relay.ctx.repos.blobs.insert({
			id: "01JAAAAAAAAAAAAAAAAAAAAAAA",
			sha256: "a".repeat(64),
			name: "export.txt",
			mime: "text/plain",
			size: 12,
			uploaded_by: `machine:${m.machineId}`,
			created_at: now,
			expires_at: now + 60_000,
		});
		t.relay.ctx.repos.blobs.grantDevice("01JAAAAAAAAAAAAAAAAAAAAAAA", dev.deviceId);
		expect(t.relay.ctx.repos.blobs.grantedToDevice("01JAAAAAAAAAAAAAAAAAAAAAAA", dev.deviceId)).toBe(true);

		t.relay.ctx.agents.subagentTracker.upsert(
			ag.agentId,
			ag.hello.epoch,
			{ type: "subagent_update", taskId: "rev-sub-1", agent: "coder", status: "running" },
			false,
		);
		t.relay.ctx.mesh.getSnapshot(null);
		expect((t.relay.ctx.agents.subagentTracker as any).buckets.has(ag.agentId)).toBe(true);

		expect(t.relay.ctx.entities.revokeMachine(m.machineId)).toBe(true);
		expect((t.relay.ctx.agents.subagentTracker as any).buckets.has(ag.agentId)).toBe(false);
		expect((t.relay.ctx.mesh as any).nodeMeta.has(ag.agentId)).toBe(false);
		expect(t.relay.ctx.repos.blobs.grantedToDevice("01JAAAAAAAAAAAAAAAAAAAAAAA", dev.deviceId)).toBe(false);

		host.close();
		ag.client.close();
		app2.close();
		direct.close();
	});
});
