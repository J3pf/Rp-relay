import { EventEmitter } from "node:events";
import { type AgentControlResult, type Envelope, envelope, WIRE_VERSION } from "@j3pf/rp-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import type { AgentRow, CommRow, MachineRow } from "../src/db/repos/index.js";
import { FRAME_BUDGET } from "../src/domain/history.js";
import { APP_HOST_RPC_TYPES } from "../src/domain/hosts.js";
import { buildMeshSnapshot } from "../src/domain/mesh/topology.js";
import { type AgentConn, type AppConn, bindWsGateway, type HostConn, WsConn } from "../src/ws/conn.js";
import {
	api,
	Client,
	cleanup,
	connectAgent,
	connectApp,
	helloBody,
	pairDevice,
	pairMachine,
	promptBody,
	sleep,
	startRelay,
	type TestRelay,
} from "./helpers.js";

const relays: TestRelay[] = [];

async function makeRelay(over: Record<string, unknown> = {}): Promise<TestRelay> {
	const t = await startRelay(over);
	relays.push(t);
	return t;
}

afterEach(async () => {
	vi.restoreAllMocks();
	while (relays.length > 0) {
		const t = relays.pop()!;
		await t.stop();
		cleanup(t);
	}
});

function makeMachineRow(id: string, over: Partial<MachineRow> = {}): MachineRow {
	const now = Date.now();
	return {
		id,
		name: id,
		context: "work",
		color: "#3b82f6",
		icon: null,
		hostname: id,
		token_hash: Buffer.from("hash"),
		pubkey: null,
		quiet_hours: null,
		host_info: null,
		quotas: null,
		created_at: now,
		last_seen_at: now,
		revoked_at: null,
		...over,
	};
}

function makeAgentRow(id: string, machineId: string, over: Partial<AgentRow> = {}): AgentRow {
	const now = Date.now();
	return {
		id,
		machine_id: machineId,
		kind: "pi",
		instance: "inst-1",
		epoch: "ep-1",
		session_id: id,
		session_name: id,
		session_file: null,
		launcher: "pi",
		herdr: null,
		gentle: null,
		gentle_mode: null,
		statuses: null,
		redacted: 0,
		spawn_id: null,
		cwd: "/repo",
		git_branch: "main",
		git_dirty: 0,
		model: "anthropic/claude",
		thinking: "medium",
		status: "idle",
		status_detail: null,
		online: 1,
		pid: null,
		pi_version: null,
		plugin_version: null,
		features: null,
		transport: "ws",
		last_seq: 0,
		last_preview: null,
		last_error: null,
		last_done_seq: null,
		first_seen_at: now,
		last_seen_at: now,
		archived_at: null,
		...over,
	};
}

function makeCommRow(fromAgentId: string, toAgentId: string, over: Partial<CommRow> = {}): CommRow {
	const now = Date.now();
	return {
		agent_id: fromAgentId,
		comm_id: `comm-${fromAgentId}-${toAgentId}-${Math.random().toString(36).slice(2, 8)}`,
		machine_id: "m1",
		direction: "out",
		channel: "intercom",
		action: "send",
		peer_session_id: toAgentId,
		peer_name: toAgentId,
		peer_cwd: null,
		peer_ref: null,
		peer_agent_id: toAgentId,
		message_id: `msg-${Math.random().toString(36).slice(2, 8)}`,
		reply_to: null,
		expects_reply: 0,
		text: "hello",
		truncated: 0,
		delivered: 1,
		at: now,
		created_at: now,
		updated_at: now,
		...over,
	};
}

describe("S10: oversized persisted event (>900 KB) history recovery", () => {
	it("emits a bounded placeholder in HistoryService.build() and preserves oldestSeq/hasMoreOlder", async () => {
		const t = await makeRelay();
		const m = await pairMachine(t);
		const agent = await connectAgent(t, m, "s10-build");
		const epoch = agent.hello.epoch;
		const now = Date.now();
		const { repos, history } = t.relay.ctx;

		repos.events.insert(agent.agentId, epoch, 1, now, "message_end", {
			type: "message_end",
			message: { role: "assistant", content: "older-ok-1" },
		});
		repos.events.insert(agent.agentId, epoch, 2, now + 1, "message_end", {
			type: "message_end",
			message: { role: "assistant", content: "X".repeat(FRAME_BUDGET + 20_000) },
		});
		repos.agents.setSeq(agent.agentId, 2);

		const res = history.build(agent.agentId, null, null, 20);
		expect(res.events).toHaveLength(1);
		expect(res.events[0]!.seq).toBe(2);
		expect(Buffer.byteLength(JSON.stringify(res.events[0]!.e), "utf8")).toBeLessThan(2_048);
		expect((res.events[0]!.e as Record<string, unknown>).type).toBe("message_end");
		expect((res.events[0]!.e as Record<string, unknown>).truncated).toBe(true);
		expect(res.truncated).toBe(true);
		expect(res.oldestSeq).toBe(2);
		expect(res.hasMoreOlder).toBe(true);

		const older = history.buildOlder(agent.agentId, { epoch, beforeSeq: res.oldestSeq, limit: 20 });
		expect(older.events).toHaveLength(1);
		expect(older.events[0]!.seq).toBe(1);
		expect((older.events[0]!.e as any).message.content).toBe("older-ok-1");

		agent.client.close();
	});

	it("paginates past an oversized (>900 KB) persisted event in HistoryService.buildOlder()", async () => {
		const t = await makeRelay();
		const m = await pairMachine(t);
		const agent = await connectAgent(t, m, "s10-older");
		const epoch = agent.hello.epoch;
		const now = Date.now();
		const { repos, history } = t.relay.ctx;

		repos.events.insert(agent.agentId, epoch, 1, now, "message_end", {
			type: "message_end",
			message: { role: "assistant", content: "seq-1-before-giant" },
		});
		repos.events.insert(agent.agentId, epoch, 2, now + 1, "tool_execution_end", {
			type: "tool_execution_end",
			output: "Y".repeat(FRAME_BUDGET + 25_000),
		});
		repos.events.insert(agent.agentId, epoch, 3, now + 2, "message_end", {
			type: "message_end",
			message: { role: "assistant", content: "seq-3-after-giant" },
		});
		repos.agents.setSeq(agent.agentId, 3);

		const first = history.build(agent.agentId, null, null, 20);
		expect(first.events.map((e) => e.seq)).toEqual([3]);
		expect(first.oldestSeq).toBe(3);
		expect(first.hasMoreOlder).toBe(true);

		const mid = history.buildOlder(agent.agentId, { epoch, beforeSeq: 3, limit: 20 });
		expect(mid.events).toHaveLength(1);
		expect(mid.events[0]!.seq).toBe(2);
		expect((mid.events[0]!.e as Record<string, unknown>).type).toBe("tool_execution_end");
		expect((mid.events[0]!.e as Record<string, unknown>).truncated).toBe(true);
		expect(Buffer.byteLength(JSON.stringify(mid.events[0]!.e), "utf8")).toBeLessThan(2_048);
		expect(mid.oldestSeq).toBe(2);
		expect(mid.hasMoreOlder).toBe(true);

		const tail = history.buildOlder(agent.agentId, { epoch, beforeSeq: 2, limit: 20 });
		expect(tail.events.map((e) => e.seq)).toEqual([1]);
		expect(tail.hasMoreOlder).toBe(false);

		agent.client.close();
	});

	it("emits bounded placeholder when oversized event is the sole persisted event and transitions to snapshot", async () => {
		const t = await makeRelay();
		const m = await pairMachine(t);
		const agent = await connectAgent(t, m, "s10-sole");
		const epoch = agent.hello.epoch;
		const now = Date.now();
		const { repos, history } = t.relay.ctx;

		repos.events.putSnapshot(agent.agentId, epoch, 0, {
			entries: [{ eid: "e1", kind: "user", at: now - 10, msg: { role: "user", content: "hello" } }],
			truncated: false,
		});
		repos.events.insert(agent.agentId, epoch, 1, now, "message_end", {
			type: "message_end",
			message: { role: "assistant", content: "Z".repeat(FRAME_BUDGET + 15_000) },
		});
		repos.agents.setSeq(agent.agentId, 1);

		const res = history.build(agent.agentId, null, null, 20);
		expect(res.events).toHaveLength(1);
		expect(res.events[0]!.seq).toBe(1);
		expect((res.events[0]!.e as Record<string, unknown>).truncated).toBe(true);
		expect(res.truncated).toBe(true);
		expect(res.entries).toHaveLength(1);
		expect(res.entries[0]!.eid).toBe("e1");
		expect(res.hasMoreOlder).toBe(false);

		agent.client.close();
	});
});

describe("S11: long-poll acceptance counting & direct-mode allowlist", () => {
	it("counts schema-invalid and dispatch-errored frames as rejected in LongPollRegistry.send()", async () => {
		const t = await makeRelay();
		const m = await pairMachine(t);
		const hello = helloBody(m.machineId, "s11-lp", { transport: "longpoll" });

		const send = (msgs: unknown[]) => api(t, "POST", "/v1/agent/send", m.machineToken, msgs);
		const poll = (timeout = 300) =>
			api(
				t,
				"GET",
				`/v1/agent/poll?agentId=${encodeURIComponent(hello.agentId)}&instance=${hello.instance}&timeout=${timeout}`,
				m.machineToken,
			);

		const hRes = await send([{ v: WIRE_VERSION, t: "agent.hello", ts: Date.now(), id: "h1", d: hello }]);
		expect(hRes.json).toEqual({ ok: true, accepted: 1, rejected: 0 });
		await poll();

		// Schema-invalid post-hello frame -> rejected++ AND error queued on poll
		const badSchema = await send([
			{ v: WIRE_VERSION, t: "agent.status", ts: Date.now(), id: "bad1", d: { status: "dormido" } },
		]);
		expect(badSchema.json).toEqual({ ok: true, accepted: 0, rejected: 1 });
		const polledErr = await poll();
		expect(polledErr.json.messages[0]).toMatchObject({ t: "error", re: "bad1", d: { code: "bad_request" } });

		// Thrown exception inside dispatch -> rejected++ AND internal error queued on poll
		vi.spyOn(t.relay.ctx.agents, "onStatus").mockImplementationOnce(() => {
			throw new Error("boom");
		});
		const errRes = await send([
			{ v: WIRE_VERSION, t: "agent.status", ts: Date.now(), id: "err1", d: { status: "working" } },
		]);
		expect(errRes.json).toEqual({ ok: true, accepted: 0, rejected: 1 });
		const polledInternal = await poll();
		expect(polledInternal.json.messages[0]).toMatchObject({ t: "error", re: "err1", d: { code: "internal" } });
	});

	it("enforces explicit mode=direct allowlist on AppSession", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);
		const m = await pairMachine(t);
		const agent = await connectAgent(t, m, "s11-direct");
		const { client: direct } = await connectApp(t, dev, "direct");

		// Allowed on direct: app.state, push.ack, prompt.answer
		direct.send("app.state", { screenOn: false });
		direct.send("app.state", { screenOn: true });
		direct.send("push.ack", { pushId: "p-1" });
		const p = promptBody(agent.agentId);
		agent.client.send("prompt.open", p);
		await sleep(50);
		const ansId = direct.send("prompt.answer", { promptId: p.promptId, answer: { optionIds: ["0"] } });
		const ansRes = await direct.next((e) => e.t === "prompt.answer.result" && e.re === ansId);
		expect(ansRes.d).toMatchObject({ ok: true });

		// Blocked mutating/subscription/control/preview messages on direct
		const blockedCases: Array<[string, Record<string, unknown>]> = [
			["agent.subscribe", { agentId: agent.agentId, sinceSeq: null, epoch: null }],
			["agent.history.older", { agentId: agent.agentId, beforeSeq: 1 }],
			["agent.unsubscribe", { agentId: agent.agentId }],
			["mesh.subscribe", { machineId: null }],
			["mesh.unsubscribe", {}],
			["agent.control", { agentId: agent.agentId, action: "get_state" }],
			["agent.abort", { agentId: agent.agentId }],
			["agent.close", { agentId: agent.agentId }],
			["agent.archived", {}],
			["agent.purge", { agentId: agent.agentId }],
			["agent.forget", { agentId: agent.agentId }],
			["user.message", { agentId: agent.agentId, clientMsgId: "c1", text: "hi" }],
			["host.preview.open", { machineId: m.machineId, agentId: agent.agentId, port: 3000 }],
		];

		// Also test all 17 APP_HOST_RPC_TYPES
		const hostRpcSamples: Record<string, Record<string, unknown>> = {
			"host.list_dirs": { machineId: m.machineId, path: "/" },
			"host.herdr_layout": { machineId: m.machineId },
			"host.spawn": { machineId: m.machineId, cwd: "/tmp" },
			"host.kill": { machineId: m.machineId, spawnId: "sp-1" },
			"host.git_diff": { machineId: m.machineId, cwd: "/tmp" },
			"host.git_discard": { machineId: m.machineId, cwd: "/tmp", path: "a.txt" },
			"host.file_export": { machineId: m.machineId, cwd: "/tmp", path: "a.txt" },
			"host.files.list": { machineId: m.machineId, cwd: "/tmp" },
			"host.file.read": { machineId: m.machineId, cwd: "/tmp", path: "a.txt" },
			"host.term.snapshot": { machineId: m.machineId, paneId: "p1" },
			"host.term.input": { machineId: m.machineId, paneId: "p1", text: "ls" },
			"host.worktree.remove": { machineId: m.machineId, path: "/tmp/wt" },
			"host.memory.query": { machineId: m.machineId },
			"host.gentle_sessions": { machineId: m.machineId, action: "list" },
			"host.gentle_bots": { machineId: m.machineId, action: "list" },
			"host.agy_catalog": { machineId: m.machineId },
			"host.agy_artifacts": { machineId: m.machineId, conversationId: "conv-1" },
		};
		expect(Object.keys(hostRpcSamples).sort()).toEqual([...APP_HOST_RPC_TYPES].sort());
		for (const [rpcType, payload] of Object.entries(hostRpcSamples)) {
			blockedCases.push([rpcType, payload]);
		}

		for (const [msgType, payload] of blockedCases) {
			const reqId = direct.send(msgType, payload);
			const err = await direct.next((e) => e.t === "error" && e.re === reqId);
			expect(err.d, `direct should reject ${msgType}`).toMatchObject({ code: "bad_request" });
		}

		direct.close();
		agent.client.close();
	});
});

describe("S12: mesh revocation isolation & Windows CWD normalization", () => {
	it("excludes agents of revoked machines from agentComms peer resolution and MeshService.onComm()", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);
		const mActive = await pairMachine(t, "active-box");
		const mRevoked = await pairMachine(t, "revoked-box");

		const activeAgent = await connectAgent(t, mActive, "active-sess", {
			session: { id: "active-sess", file: null, name: "ActiveWorker" },
		});
		const revokedAgent = await connectAgent(t, mRevoked, "revoked-sess", {
			session: { id: "revoked-sess", file: null, name: "RevokedPeer" },
		});

		// Revoke mRevoked
		const revRes = await api(t, "DELETE", `/v1/machines/${mRevoked.machineId}`, dev.deviceToken);
		expect(revRes.status).toBe(200);
		await revokedAgent.client.waitClosed();

		// 1) Active agent emits comm referencing the revoked peer -> peer_agent_id MUST remain null
		activeAgent.event({
			type: "comm",
			commId: "comm-to-revoked",
			direction: "out",
			channel: "intercom",
			action: "send",
			peer: { sessionId: "revoked-sess", name: "RevokedPeer", cwd: "/home/u/api", ref: null },
			messageId: "msg-to-revoked",
			replyTo: null,
			expectsReply: false,
			text: "ping revoked",
			truncated: false,
			delivered: true,
			at: Date.now(),
		});
		await sleep(80);
		const stored = t.relay.ctx.repos.comms.get(activeAgent.agentId, "comm-to-revoked");
		expect(stored).toBeDefined();
		expect(stored!.peer_agent_id).toBeNull();

		// 1b) resolveUnresolvedComms() also skips revoked-machine peers
		const unresolvedBefore = t.relay.ctx.repos.comms.get(activeAgent.agentId, "comm-to-revoked");
		expect(unresolvedBefore?.peer_agent_id).toBeNull();
		const { resolveUnresolvedComms } = await import("../src/domain/agentComms.js");
		resolveUnresolvedComms(t.relay.ctx);
		expect(t.relay.ctx.repos.comms.get(activeAgent.agentId, "comm-to-revoked")?.peer_agent_id).toBeNull();

		// 2) MeshService.onComm() MUST skip broadcasting comms involving a revoked sender/receiver machine
		const { client: app } = await connectApp(t, dev);
		app.send("mesh.subscribe", { machineId: null });
		await app.next("mesh.snapshot");

		const fakeComm = makeCommRow(activeAgent.agentId, revokedAgent.agentId, {
			comm_id: "comm-revoked-receiver",
			machine_id: mActive.machineId,
			peer_agent_id: revokedAgent.agentId,
		});
		t.relay.ctx.mesh.onComm(fakeComm);
		await app.never("mesh.comm", 150);

		const fakeRevokedSenderComm = makeCommRow(revokedAgent.agentId, activeAgent.agentId, {
			comm_id: "comm-revoked-sender",
			machine_id: mRevoked.machineId,
			peer_agent_id: activeAgent.agentId,
		});
		t.relay.ctx.mesh.onComm(fakeRevokedSenderComm);
		await app.never("mesh.comm", 150);

		app.close();
		activeAgent.client.close();
	});

	it("normalizes Windows backslashes in cwdDepth()/isStrictAncestor() and buckets messages per component", () => {
		const m1 = makeMachineRow("m1");
		const now = Date.now();

		// Windows CWD hierarchy on m1
		const root = makeAgentRow("m1:root", "m1", { cwd: "C:\\Users\\dev\\repo", first_seen_at: now - 300 });
		const child = makeAgentRow("m1:child", "m1", {
			cwd: "C:\\Users\\dev\\repo\\packages\\api",
			first_seen_at: now - 200,
		});
		const deep = makeAgentRow("m1:deep", "m1", {
			cwd: "c:\\Users\\dev\\repo\\packages\\api\\src",
			first_seen_at: now - 100,
		});
		const otherDrive = makeAgentRow("m1:other-drive", "m1", {
			cwd: "D:\\Users\\dev\\repo\\packages",
			first_seen_at: now - 50,
		});
		const sibling = makeAgentRow("m1:sibling", "m1", { cwd: "C:\\Users\\dev\\repo2", first_seen_at: now - 40 });

		// Two separate comms components to test single-pass message bucketing
		const c1a = makeAgentRow("m1:c1a", "m1", { cwd: "/x1", first_seen_at: now - 30 });
		const c1b = makeAgentRow("m1:c1b", "m1", { cwd: "/x2", first_seen_at: now - 20 });
		const c2a = makeAgentRow("m1:c2a", "m1", { cwd: "/y1", first_seen_at: now - 10 });
		const c2b = makeAgentRow("m1:c2b", "m1", { cwd: "/y2", first_seen_at: now - 5 });

		const snap = buildMeshSnapshot({
			agents: [root, child, deep, otherDrive, sibling, c1a, c1b, c2a, c2b],
			machines: [m1],
			comms: [
				makeCommRow(c1a.id, c1b.id, { machine_id: "m1", action: "send", at: now - 1000 }),
				makeCommRow(c2a.id, c2b.id, { machine_id: "m1", action: "ask", at: now - 500 }),
			],
			now,
		});

		const cwdGroup = snap.groups.find((g) => g.confidence === "cwd");
		expect(cwdGroup).toBeDefined();
		expect(cwdGroup!.orchestratorAgentId).toBe(root.id);
		expect(cwdGroup!.memberAgentIds).toEqual([child.id, deep.id, root.id].sort());

		const nodeById = new Map(snap.nodes.map((n) => [n.agentId, n]));
		expect(nodeById.get(root.id)?.role).toBe("orchestrator");
		expect(nodeById.get(child.id)?.parentAgentId).toBe(root.id);
		expect(nodeById.get(deep.id)?.parentAgentId).toBe(child.id);
		expect(nodeById.get(otherDrive.id)?.role).toBe("solo");
		expect(nodeById.get(sibling.id)?.role).toBe("solo");

		// Both comms components properly formed
		const commsGroups = snap.groups.filter((g) => g.confidence === "comms");
		expect(commsGroups).toHaveLength(2);
		expect(nodeById.get(c1a.id)?.role).toBe("orchestrator");
		expect(nodeById.get(c1b.id)?.parentAgentId).toBe(c1a.id);
		expect(nodeById.get(c2a.id)?.role).toBe("orchestrator");
		expect(nodeById.get(c2b.id)?.parentAgentId).toBe(c2a.id);
	});
});

describe("S13: WS & domain hardening", () => {
	it("validates ALL attachments before granting blobs in MessageService.send() and rejects revoked machines", async () => {
		const t = await makeRelay();
		const dev1 = await pairDevice(t, "Dev1");
		const dev2 = await pairDevice(t, "Dev2");
		const m = await pairMachine(t);
		const agent = await connectAgent(t, m, "s13-blobs");

		const now = Date.now();
		const { repos, messages } = t.relay.ctx;
		repos.blobs.insert({
			id: "blob-ok",
			name: "ok.txt",
			mime: "text/plain",
			size: 5,
			sha256: "a".repeat(64),
			uploaded_by: dev1.deviceId,
			created_at: now,
			expires_at: now + 60_000,
		});
		repos.blobs.insert({
			id: "blob-foreign",
			name: "bad.txt",
			mime: "text/plain",
			size: 5,
			sha256: "b".repeat(64),
			uploaded_by: dev2.deviceId,
			created_at: now,
			expires_at: now + 60_000,
		});

		await expect(
			messages.send(dev1.deviceId, {
				agentId: agent.agentId,
				clientMsgId: "m-atomic",
				text: "check",
				attachments: [
					{ blobId: "blob-ok", name: "ok.txt", mime: "text/plain", size: 5 },
					{ blobId: "blob-foreign", name: "bad.txt", mime: "text/plain", size: 5 },
				],
			}),
		).rejects.toMatchObject({ code: "unauthorized" });

		// First blob MUST NOT have been granted to the machine
		expect(repos.blobs.granted("blob-ok", m.machineId)).toBe(false);

		// Revoked machine check in MessageService.send()
		repos.machines.revoke(m.machineId, Date.now());
		await expect(
			messages.send(dev1.deviceId, {
				agentId: agent.agentId,
				clientMsgId: "m-revoked",
				text: "hi",
			}),
		).rejects.toMatchObject({ code: "not_found" });

		agent.client.close();
	});

	it("cleans up timers/waiters when conn.send() throws in send(), control(), and requestEarlierHistory()", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);
		const m = await pairMachine(t);
		const agent = await connectAgent(t, m, "s13-throw");
		const liveConn = t.relay.ctx.hub.agents.get(agent.agentId)!;
		vi.spyOn(liveConn, "send").mockImplementation(() => {
			throw new Error("socket write exploded");
		});

		const { messages } = t.relay.ctx;
		await expect(
			messages.send(dev.deviceId, { agentId: agent.agentId, clientMsgId: "c-throw", text: "hi" }),
		).rejects.toMatchObject({ code: "agent_offline" });
		await expect(messages.control(dev.deviceId, { agentId: agent.agentId, action: "get_state" })).rejects.toMatchObject(
			{ code: "agent_offline" },
		);
		const earlier = await messages.requestEarlierHistory(dev.deviceId, {
			agentId: agent.agentId,
			beforeCursor: "e1",
		});
		expect(earlier).toBeNull();

		// Ensure internal waiter maps are empty (no leaks)
		expect((messages as any).waiters.size).toBe(0);
		expect((messages as any).pending.size).toBe(0);
		expect((messages as any).controlWaiters.size).toBe(0);
		expect((messages as any).earlierHistoryWaiters.size).toBe(0);

		agent.client.close();
	});

	it("rejects revoked-machine agents in AgentService.purge(), AgentService.forget(), and WS agent.forget", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);
		const m = await pairMachine(t);
		const agent = await connectAgent(t, m, "s13-rev-ops");
		agent.client.close();
		await agent.client.waitClosed();
		t.relay.ctx.repos.agents.archive(agent.agentId, Date.now());
		t.relay.ctx.repos.machines.revoke(m.machineId, Date.now());

		expect(() => t.relay.ctx.agents.purge(agent.agentId)).toThrowError(/agente desconocido/);
		expect(t.relay.ctx.agents.forget(agent.agentId)).toBe(false);

		const { client: app } = await connectApp(t, dev);
		const id = app.send("agent.forget", { agentId: agent.agentId });
		const err = await app.next((e) => e.t === "error" && e.re === id);
		expect(err.d).toMatchObject({ code: "not_found" });
		app.close();
	});

	it("verifies result.action === requestedAction and strips content-bearing fields for redacted agents in onControlResult()", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);
		const m = await pairMachine(t);
		const redactedAg = await connectAgent(t, m, "s13-ctrl-red", { redacted: true });
		const { client: app } = await connectApp(t, dev);

		// 1) Mismatched action is rejected with internal error
		const mismatchId = app.send("agent.control", { agentId: redactedAg.agentId, action: "get_state" });
		const req1 = await redactedAg.client.next("agent.control");
		redactedAg.client.send("agent.control.result", {
			reqId: (req1.d as { reqId: string }).reqId,
			ok: true,
			action: "list_models",
		});
		const err1 = await app.next((e) => e.t === "error" && e.re === mismatchId);
		expect(err1.d).toMatchObject({ code: "internal" });

		// 2) Matching action on redacted agent strips all content-bearing fields and agy.conversationTitle
		const okId = app.send("agent.control", { agentId: redactedAg.agentId, action: "get_state" });
		const req2 = await redactedAg.client.next("agent.control");
		const fullPayload: AgentControlResult = {
			reqId: (req2.d as { reqId: string }).reqId,
			ok: true,
			action: "get_state",
			permissions: { available: true, mode: "normal" },
			profileEditor: { canEdit: true, profiles: { secret: {} } },
			profileSave: { status: "saved", profile: "secret" },
			sessions: { available: true, canSwitch: true, items: [] },
			jobOutput: { id: "j1", output: "SECRET_OUTPUT", truncated: false },
			changeDiff: { root: "r1", path: "a.ts", diff: "+SECRET_DIFF", truncated: false },
			subagentThread: { id: "t1", version: 1, items: [{ kind: "text", text: "SECRET_THREAD" }], truncated: false },
			queue: { available: true, canEdit: true, steering: ["SECRET_PROMPT"], followUp: [] },
			agy: {
				available: true,
				effort: "high",
				mode: "plan",
				conversationId: "conv-1",
				conversationTitle: "Secret Title",
			},
		};
		redactedAg.client.send("agent.control.result", fullPayload);
		const res2 = await app.next((e) => e.t === "agent.control.result" && e.re === okId);
		const body = res2.d as AgentControlResult;
		expect(body.ok).toBe(true);
		expect(body.permissions).toEqual({ available: true, mode: "normal" });
		expect(body.profileEditor).toBeUndefined();
		expect(body.profileSave).toBeUndefined();
		expect(body.sessions).toBeUndefined();
		expect(body.jobOutput).toBeUndefined();
		expect(body.changeDiff).toBeUndefined();
		expect(body.subagentThread).toBeUndefined();
		expect(body.queue).toBeUndefined();
		expect(body.agy).toMatchObject({ available: true, effort: "high", mode: "plan", conversationTitle: null });

		redactedAg.client.close();
		app.close();
	});

	it("validates required action fields for host.gentle_bots in HostService.forward()", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);
		const m = await pairMachine(t);
		const host = await Client.connect(`${t.ws}/ws/host`, m.machineToken);
		host.send("host.hello", {
			machineId: m.machineId,
			hostname: "botbox",
			roots: ["/tmp"],
			backends: {},
			launchers: ["pi"],
		});
		await sleep(40);
		const { client: app } = await connectApp(t, dev);

		const invalidBotsCases: Array<Record<string, unknown>> = [
			{ machineId: m.machineId, action: "create", cwd: "/tmp" }, // missing name
			{ machineId: m.machineId, action: "create", name: "Bot" }, // missing cwd
			{ machineId: m.machineId, action: "delete" }, // missing botId
			{ machineId: m.machineId, action: "list_assignments", botId: "   " }, // blank botId
			{ machineId: m.machineId, action: "submit_assignment", botId: "b1" }, // missing text
			{ machineId: m.machineId, action: "start_assignment", botId: "b1" }, // missing assignmentId
			{ machineId: m.machineId, action: "list_replies", botId: "b1" }, // missing assignmentId
			{ machineId: m.machineId, action: "append_reply", botId: "b1", assignmentId: "a1" }, // missing text
			{ machineId: m.machineId, action: "get_daily" }, // missing botId
			{ machineId: m.machineId, action: "set_daily", botId: "b1", enabled: true }, // missing text when enabled
		];

		for (const payload of invalidBotsCases) {
			const id = app.send("host.gentle_bots", payload);
			const err = await app.next((e) => e.t === "error" && e.re === id);
			expect(err.d, `action=${String(payload.action)}`).toMatchObject({ code: "bad_request" });
		}

		// Valid: set_daily with enabled: false does NOT require text
		const disableId = app.send("host.gentle_bots", {
			machineId: m.machineId,
			action: "set_daily",
			botId: " b1 ",
			enabled: false,
		});
		const forwarded = await host.next("host.gentle_bots");
		expect(forwarded.d).toMatchObject({ action: "set_daily", botId: "b1", enabled: false });
		host.send("host.gentle_bots.result", { available: true, ok: true, action: "set_daily" }, { re: forwarded.id });
		const okRes = await app.next((e) => e.t === "host.gentle_bots.result" && e.re === disableId);
		expect(okRes.d).toMatchObject({ ok: true, action: "set_daily" });

		host.close();
		app.close();
	});

	it("refreshes devices.last_seen_at on active app WS traffic (throttled) and rejects duplicate app.hello", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);
		const { client: app } = await connectApp(t, dev);

		// Duplicate app.hello -> bad_request
		const dupId = app.send("app.hello", {
			deviceId: dev.deviceId,
			app: { version: "0.2.0" },
			subscriptions: "all",
			caps: ["enc1"],
		});
		const dupErr = await app.next((e) => e.t === "error" && e.re === dupId);
		expect(dupErr.d).toMatchObject({ code: "bad_request" });

		// Active app WS traffic refreshes last_seen_at once throttle window elapses
		const initialSeen = t.relay.ctx.repos.devices.get(dev.deviceId)!.last_seen_at!;
		const futureNow = initialSeen + 6 * 60_000;
		const nowSpy = vi.spyOn(Date, "now").mockReturnValue(futureNow);
		app.send("app.state", { screenOn: true });
		await sleep(50);
		expect(t.relay.ctx.repos.devices.get(dev.deviceId)!.last_seen_at).toBe(futureNow);

		// Within 5 min throttle window -> does not touch again
		const withinWindow = futureNow + 60_000;
		nowSpy.mockReturnValue(withinWindow);
		app.send("app.state", { screenOn: false });
		await sleep(50);
		expect(t.relay.ctx.repos.devices.get(dev.deviceId)!.last_seen_at).toBe(futureNow);

		app.close();
	});

	it("normalizes Buffer[] and ArrayBuffer WS message data before parseFrame() in bindWsGateway()", () => {
		const fakeSocket = Object.assign(new EventEmitter(), {
			readyState: 1,
			bufferedAmount: 0,
			send: vi.fn(),
			close: vi.fn(),
			terminate: vi.fn(),
		}) as unknown as WebSocket;
		const conn = new WsConn(fakeSocket);
		const received: Array<{ env: Envelope; bytes: number }> = [];
		bindWsGateway({
			socket: fakeSocket,
			conn,
			helloTimeoutMs: 5_000,
			isReady: () => true,
			onEnvelope: (env, frameBytes) => received.push({ env, bytes: frameBytes }),
			onClose: () => {},
			onError: () => {},
		});

		const jsonStr = JSON.stringify(envelope("app.state", { screenOn: true }));
		const fullBuf = Buffer.from(jsonStr, "utf8");
		// 1) Fragmented Buffer[]
		const mid = Math.floor(fullBuf.length / 2);
		fakeSocket.emit("message", [fullBuf.subarray(0, mid), fullBuf.subarray(mid)], false);
		// 2) ArrayBuffer
		const ab = fullBuf.buffer.slice(fullBuf.byteOffset, fullBuf.byteOffset + fullBuf.byteLength);
		fakeSocket.emit("message", ab, false);

		expect(received).toHaveLength(2);
		expect(received[0]!.env.t).toBe("app.state");
		expect(received[0]!.bytes).toBe(fullBuf.length);
		expect(received[1]!.env.t).toBe("app.state");
		expect(received[1]!.bytes).toBe(fullBuf.length);
		fakeSocket.emit("close", 1000);
	});

	it("persists agents.last_seq immediately on session_compact and guards stale conn in AgentService.onClosed()", async () => {
		const t = await makeRelay();
		const m = await pairMachine(t);
		const a1 = await connectAgent(t, m, "s13-compact");

		// Trigger first persisted event (writes seq 1 and sets throttle timestamp)
		a1.event({ type: "tool_execution_start", tool: "bash" });
		await sleep(40);
		expect(t.relay.ctx.repos.agents.get(a1.agentId)!.last_seq).toBe(1);

		// Immediately emit session_compact within 1s throttle window -> MUST persist seq 2 immediately
		a1.event({ type: "session_compact", summary: "compacted" });
		await sleep(40);
		expect(t.relay.ctx.repos.agents.get(a1.agentId)!.last_seq).toBe(2);

		// Guard stale conn in onClosed(): stale AgentConn calling onClosed must NOT archive live replacement
		const staleConn: AgentConn = {
			transport: "ws",
			agentId: a1.agentId,
			machineId: m.machineId,
			instance: "old-instance",
			epoch: a1.hello.epoch,
			lastSeq: 2,
			bufferedAmount: 0,
			send: () => true,
			close: () => {},
		};
		t.relay.ctx.agents.onClosed(staleConn, { reason: "pane_closed" });
		expect(t.relay.ctx.repos.agents.get(a1.agentId)!.archived_at).toBeNull();
		expect(t.relay.ctx.hub.agents.has(a1.agentId)).toBe(true);

		a1.client.close();
	});

	it("preserves initialPrompt on pending host.spawn when app disconnects and guards stale hostConn in onHostReply()", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);
		const m = await pairMachine(t);
		const host = await Client.connect(`${t.ws}/ws/host`, m.machineToken);
		host.send("host.hello", {
			machineId: m.machineId,
			hostname: "spawnbox",
			roots: ["/tmp"],
			backends: {},
			launchers: ["pi"],
		});
		await sleep(40);
		const { client: app } = await connectApp(t, dev);

		// Send host.spawn WITH initialPrompt, then disconnect app BEFORE host replies
		app.send("host.spawn", { machineId: m.machineId, cwd: "/tmp", initialPrompt: "finish the migration" });
		const spawnReq = await host.next("host.spawn");
		app.close();
		await app.waitClosed();
		await sleep(40);

		// Stale HostConn attempting to answer with same machineId MUST be ignored
		const staleHostConn: HostConn = {
			machineId: m.machineId,
			ready: true,
			bufferedAmount: 0,
			send: () => true,
			close: () => {},
		};
		t.relay.ctx.hosts.onHostReply(
			staleHostConn,
			envelope("host.spawned", { spawnId: "hijacked-spawn", backend: "herdr" }, { re: spawnReq.id }),
		);
		expect((t.relay.ctx.hosts as any).pending.has(spawnReq.id)).toBe(true);

		// Real host replies host.spawned -> initialPrompt is held and delivered when agent connects
		host.send("host.spawned", { spawnId: "real-spawn-1", backend: "herdr" }, { re: spawnReq.id });
		await sleep(40);

		const spawnedAgent = await connectAgent(t, m, "spawned-1", { spawnId: "real-spawn-1" });
		const initialMsg = await spawnedAgent.client.next("user.message");
		expect(initialMsg.d).toMatchObject({ text: "finish the migration" });

		spawnedAgent.client.close();
		host.close();
	});

	it("bounds PromptService.answerReqs and preserves expireStaleAnswered(before) compatibility", async () => {
		const t = await makeRelay();
		const m = await pairMachine(t);
		const agent = await connectAgent(t, m, "s13-prompts");
		const { prompts } = t.relay.ctx;

		// Pre-populate answerReqs past cap via internal map + one real answer() to trigger eviction
		const map = (prompts as any).answerReqs as Map<
			string,
			{ conn: AppConn | null; reqId: string | undefined; deviceId: string; at?: number }
		>;
		const oldTs = Date.now() - 60 * 60_000;
		for (let i = 0; i < 2_050; i++) {
			map.set(`stale-${i}`, { conn: null, reqId: undefined, deviceId: "d1", at: oldTs });
		}

		const dev = await pairDevice(t);
		const p = promptBody(agent.agentId);
		agent.client.send("prompt.open", p);
		await sleep(50);

		const ans = prompts.answer(p.promptId, { optionIds: ["0"] }, dev.deviceId);
		expect(ans).toEqual({ ok: true, queued: false });
		expect(map.size).toBeLessThanOrEqual(2_000);
		expect(map.has(p.promptId)).toBe(true);

		// sweep() evicts stale answerReqs entries
		prompts.sweep(Date.now());
		expect(map.has("stale-2049")).toBe(false);
		expect(map.has(p.promptId)).toBe(true);

		// expireStaleAnswered(before: number) still works with single numeric arg
		expect(prompts.expireStaleAnswered(Date.now() + 60_000)).toBe(1);

		agent.client.close();
	});
});
