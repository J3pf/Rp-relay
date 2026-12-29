import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { NotifyPrefs, PushChannelReq } from "@j3pf/rp-protocol";
import { Value } from "@sinclair/typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BlobStore } from "../src/blobs/store.js";
import { openDb } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import type { CommInput, CommRow } from "../src/db/repos/comms.js";
import { Repos } from "../src/db/repos/index.js";
import { deduplicateCommRows } from "../src/domain/mesh/topology.js";
import { RelayError } from "../src/util/errors.js";
import { hasProxyHeaders } from "../src/util/loopback.js";
import {
	api,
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

const relays: TestRelay[] = [];
const tempDirs: string[] = [];
const dbs: ReturnType<typeof openDb>[] = [];

async function makeRelay(overrides?: Parameters<typeof startRelay>[0]): Promise<TestRelay> {
	const r = await startRelay(overrides);
	relays.push(r);
	return r;
}

afterEach(async () => {
	for (const r of relays.splice(0)) {
		await r.stop();
		cleanup(r);
	}
	for (const db of dbs.splice(0)) {
		db.close();
	}
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

async function openPreviewSession(t: TestRelay) {
	const dev = await pairDevice(t);
	const m = await pairMachine(t);
	const { client: app } = await connectApp(t, dev);
	const host = await Client.connect(`${t.ws}/ws/host`, m.machineToken);
	host.send("host.hello", {
		machineId: m.machineId,
		hostname: "devbox",
		roots: ["/home/u/proj"],
		backends: { herdr: "0.9.3", tmux: null, wt: false, console: false },
		defaultBackend: "herdr",
		launchers: ["pi"],
		defaultLauncher: "pi",
	});
	await app.next("hosts.update");
	const { client: agent, agentId } = await connectAgent(t, m, "hardening-preview");
	agent.send("agent.statuses", { items: { "rp:ports": "5173:vite" } });
	await app.next(
		(e) =>
			e.t === "agents.update" &&
			(e.d as { upsert?: { devPorts?: { port: number }[] }[] }).upsert?.[0]?.devPorts?.[0]?.port === 5173,
	);
	const reqId = app.send("host.preview.open", { machineId: m.machineId, agentId, port: 5173 });
	const res = await app.next((e) => e.re === reqId);
	const token = (res.d as { path: string }).path.split("/")[2]!;
	return { dev, m, app, host, agent, agentId, token };
}

describe("4R S1 hardening: preview security (C-01, W-02, W-16)", () => {
	it("rejects Service-Worker and Sec-Fetch-Dest: serviceworker with 403 on both direct and fallback preview routes", async () => {
		const t = await makeRelay();
		const { app, host, agent, token } = await openPreviewSession(t);

		const cases: { url: string; headers: Record<string, string> }[] = [
			{ url: `${t.http}/preview/${token}/sw.js`, headers: { "service-worker": "script" } },
			{ url: `${t.http}/preview/${token}/sw.js`, headers: { "sec-fetch-dest": "serviceworker" } },
			{ url: `${t.http}/sw.js`, headers: { cookie: `__rp_preview=${token}`, "service-worker": "script" } },
			{ url: `${t.http}/sw.js`, headers: { cookie: `__rp_preview=${token}`, "sec-fetch-dest": "serviceworker" } },
		];

		for (const c of cases) {
			const res = await fetch(c.url, { headers: c.headers });
			expect(res.status, `${c.url} ${JSON.stringify(c.headers)}`).toBe(403);
		}

		host.close();
		agent.close();
		app.close();
	});

	it("fails closed on mutating fallback requests without same-origin proof and validates Origin scheme + host", async () => {
		const t = await makeRelay();
		const { app, host, agent, token } = await openPreviewSession(t);
		const url = new URL(t.http);

		// Missing both Sec-Fetch-Site and Origin -> 403 fail closed
		for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
			const res = await fetch(`${t.http}/api/mutate`, {
				method,
				headers: { cookie: `__rp_preview=${token}`, "content-type": "application/json" },
				body: "{}",
			});
			expect(res.status, `missing headers ${method}`).toBe(403);
		}

		// Disallowed Sec-Fetch-Site -> 403
		for (const site of ["cross-site", "same-site"]) {
			const res = await fetch(`${t.http}/api/mutate`, {
				method: "POST",
				headers: { cookie: `__rp_preview=${token}`, "sec-fetch-site": site },
				body: "{}",
			});
			expect(res.status, `sec-fetch-site=${site}`).toBe(403);
		}

		// Scheme mismatch on Origin (https:// against http://) -> 403
		const schemeMismatch = await fetch(`${t.http}/api/mutate`, {
			method: "POST",
			headers: { cookie: `__rp_preview=${token}`, origin: `https://${url.host}` },
			body: "{}",
		});
		expect(schemeMismatch.status).toBe(403);

		// Host mismatch on Origin -> 403
		const hostMismatch = await fetch(`${t.http}/api/mutate`, {
			method: "POST",
			headers: { cookie: `__rp_preview=${token}`, origin: "http://evil.example" },
			body: "{}",
		});
		expect(hostMismatch.status).toBe(403);

		// Valid Sec-Fetch-Site: same-origin -> proxied
		const sameOriginFetch = fetch(`${t.http}/api/ok-fetch-site`, {
			method: "POST",
			headers: { cookie: `__rp_preview=${token}`, "sec-fetch-site": "same-origin" },
			body: "x=1",
		});
		const req1 = await host.next("host.tunnel.http.req");
		host.send(
			"host.tunnel.http.res",
			{ status: 200, headers: {}, bodyBase64: Buffer.from("ok1").toString("base64") },
			{ re: req1.id },
		);
		expect((await sameOriginFetch).status).toBe(200);

		// Valid exact scheme + host Origin without Sec-Fetch-Site -> proxied
		const exactOriginFetch = fetch(`${t.http}/api/ok-origin`, {
			method: "POST",
			headers: { cookie: `__rp_preview=${token}`, origin: t.http },
			body: "x=2",
		});
		const req2 = await host.next("host.tunnel.http.req");
		host.send(
			"host.tunnel.http.res",
			{ status: 200, headers: {}, bodyBase64: Buffer.from("ok2").toString("base64") },
			{ re: req2.id },
		);
		expect((await exactOriginFetch).status).toBe(200);

		host.close();
		agent.close();
		app.close();
	});

	it("strips //, /\\, and non-relative Location redirects on preview responses", async () => {
		const t = await makeRelay();
		const { app, host, agent, token } = await openPreviewSession(t);

		// Direct route strips /\ and // redirects
		for (const badLoc of ["//evil.example/p", "/\\evil.example/p"]) {
			const p = fetch(`${t.http}/preview/${token}/redir`, { redirect: "manual" });
			const req = await host.next("host.tunnel.http.req");
			host.send("host.tunnel.http.res", { status: 302, headers: { location: badLoc } }, { re: req.id });
			const res = await p;
			expect(res.status).toBe(302);
			expect(res.headers.get("location"), badLoc).toBeNull();
		}

		// Fallback route (rewriteLocations=false) strips external URLs and /\ redirects, keeps relative /path
		for (const badLoc of ["//evil.example", "/\\evil.example", "https://evil.example/phish"]) {
			const p = fetch(`${t.http}/spa-redir`, { headers: { cookie: `__rp_preview=${token}` }, redirect: "manual" });
			const req = await host.next("host.tunnel.http.req");
			host.send("host.tunnel.http.res", { status: 302, headers: { location: badLoc } }, { re: req.id });
			const res = await p;
			expect(res.status).toBe(302);
			expect(res.headers.get("location"), `fallback ${badLoc}`).toBeNull();
		}

		const relPromise = fetch(`${t.http}/spa-rel`, {
			headers: { cookie: `__rp_preview=${token}` },
			redirect: "manual",
		});
		const relReq = await host.next("host.tunnel.http.req");
		host.send("host.tunnel.http.res", { status: 302, headers: { location: "/settings" } }, { re: relReq.id });
		const relRes = await relPromise;
		expect(relRes.status).toBe(302);
		expect(relRes.headers.get("location")).toBe("/settings");

		host.close();
		agent.close();
		app.close();
	});

	it("handles client disconnects mid-request body and mid-tunnel cleanly without unhandled errors", async () => {
		const t = await makeRelay();
		const { app, host, agent, token } = await openPreviewSession(t);
		const url = new URL(t.http);

		// 1. Abort mid-tunnel while host hasn't replied yet
		const ac = new AbortController();
		const pending = fetch(`${t.http}/preview/${token}/slow`, { signal: ac.signal }).catch(() => "aborted");
		await host.next("host.tunnel.http.req");
		ac.abort();
		expect(await pending).toBe("aborted");

		// 2. Prematurely destroy raw TCP socket while streaming a fallback POST body
		await new Promise<void>((resolve) => {
			const req = httpRequest({
				hostname: url.hostname,
				port: Number(url.port),
				path: "/api/partial-upload",
				method: "POST",
				headers: {
					cookie: `__rp_preview=${token}`,
					origin: t.http,
					"content-type": "application/octet-stream",
					"content-length": "4096",
				},
			});
			req.on("error", () => resolve());
			req.write("partial-chunk");
			setTimeout(() => {
				req.destroy();
				resolve();
			}, 30);
		});

		await sleep(50);

		// Relay stays healthy and serves subsequent preview requests
		const healthRes = await fetch(`${t.http}/healthz`);
		expect(healthRes.status).toBe(200);

		host.close();
		agent.close();
		app.close();
	});
});

describe("4R S1 hardening: mesh & comms authz, collation, pagination, and MeshService bounds (C-02, W-15)", () => {
	function makeCommRow(overrides: Partial<CommRow>): CommRow {
		return {
			agent_id: "agent-a",
			comm_id: "c1",
			machine_id: "m1",
			direction: "out",
			channel: "intercom",
			action: "send",
			peer_session_id: null,
			peer_name: null,
			peer_cwd: null,
			peer_ref: null,
			peer_agent_id: "agent-b",
			message_id: null,
			reply_to: null,
			expects_reply: 0,
			text: "hi",
			truncated: 0,
			delivered: 1,
			at: 1_000,
			created_at: 1_000,
			updated_at: 1_000,
			...overrides,
		};
	}

	it("deduplicateCommRows sorts equal-at comm_ids with ASCII BINARY collation instead of localeCompare", () => {
		// In ASCII BINARY: 'a' (97) > 'b'? No: 'b' (98) > 'a' (97) > '_' (95) > 'Z' (90) > 'A' (65)
		const rows = [
			makeCommRow({ comm_id: "A", at: 5_000 }),
			makeCommRow({ comm_id: "a", at: 5_000 }),
			makeCommRow({ comm_id: "Z", at: 5_000 }),
			makeCommRow({ comm_id: "_", at: 5_000 }),
		];
		const sorted = deduplicateCommRows(rows).map((r) => r.comm_id);
		expect(sorted).toEqual(["a", "_", "Z", "A"]);
	});

	it("filters revoked-machine comms in CommsRepo and Mesh HTTP endpoints", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);
		const mA = await pairMachine(t, "active-a");
		const mB = await pairMachine(t, "revoked-b");
		const mC = await pairMachine(t, "active-c");
		const agentA = await connectAgent(t, mA, "s-a");
		const agentB = await connectAgent(t, mB, "s-b");
		const agentC = await connectAgent(t, mC, "s-c");
		const now = Date.now();

		const base = (overrides: Partial<CommInput>): CommInput => ({
			agent_id: agentA.agentId,
			comm_id: "c",
			machine_id: mA.machineId,
			direction: "out",
			channel: "intercom",
			action: "send",
			peer_session_id: null,
			peer_name: null,
			peer_cwd: null,
			peer_ref: null,
			peer_agent_id: agentB.agentId,
			message_id: null,
			reply_to: null,
			expects_reply: false,
			text: "secret",
			truncated: false,
			delivered: true,
			at: now,
			...overrides,
		});

		t.relay.ctx.repos.comms.upsert(
			base({
				comm_id: "ab-out",
				agent_id: agentA.agentId,
				machine_id: mA.machineId,
				peer_agent_id: agentB.agentId,
				message_id: "m-ab",
				at: now - 200,
			}),
		);
		t.relay.ctx.repos.comms.upsert(
			base({
				comm_id: "ab-in",
				agent_id: agentB.agentId,
				machine_id: mB.machineId,
				direction: "in",
				peer_agent_id: agentA.agentId,
				message_id: "m-ab",
				at: now - 195,
			}),
		);
		t.relay.ctx.repos.comms.upsert(
			base({
				comm_id: "ac-out",
				agent_id: agentA.agentId,
				machine_id: mA.machineId,
				peer_agent_id: agentC.agentId,
				message_id: "m-ac",
				at: now - 100,
			}),
		);

		// Revoke machine B
		t.relay.ctx.entities.revokeMachine(mB.machineId);

		// Repo queries exclude revoked-machine comms
		expect(t.relay.ctx.repos.comms.listConversation(agentA.agentId, agentB.agentId)).toEqual([]);
		expect(t.relay.ctx.repos.comms.listByAgent(agentB.agentId)).toEqual([]);
		expect(t.relay.ctx.repos.comms.listByAgent(agentA.agentId).map((r) => r.comm_id)).toEqual(["ac-out"]);

		// HTTP queries reject/empty revoked-machine references and exclude revoked peers
		const convRes = await api(
			t,
			"GET",
			`/v1/mesh/conversation?a=${encodeURIComponent(agentA.agentId)}&b=${encodeURIComponent(agentB.agentId)}`,
			dev.deviceToken,
		);
		expect(convRes.status).toBe(200);
		expect(convRes.json).toEqual({ items: [], nextBefore: null });

		const revokedAgentRes = await api(
			t,
			"GET",
			`/v1/mesh/agents/${encodeURIComponent(agentB.agentId)}/comms`,
			dev.deviceToken,
		);
		expect(revokedAgentRes.status).toBe(200);
		expect(revokedAgentRes.json).toEqual({ items: [] });

		const activeAgentRes = await api(
			t,
			"GET",
			`/v1/mesh/agents/${encodeURIComponent(agentA.agentId)}/comms`,
			dev.deviceToken,
		);
		expect(activeAgentRes.status).toBe(200);
		expect(activeAgentRes.json.items.map((i: { commKey: string }) => i.commKey)).toEqual(["ac-out"]);

		agentA.client.close();
		agentB.client.close();
		agentC.client.close();
	});

	it("paginates equal-timestamp mixed-case comm_ids and skewed paired out/in message_ids without duplicates or skips", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);
		const mA = await pairMachine(t, "page-a");
		const mB = await pairMachine(t, "page-b");
		const agentA = await connectAgent(t, mA, "page-s-a");
		const agentB = await connectAgent(t, mB, "page-s-b");
		const baseAt = Date.now() - 20_000;

		const insert = (overrides: Partial<CommInput>) =>
			t.relay.ctx.repos.comms.upsert({
				agent_id: agentA.agentId,
				comm_id: "c",
				machine_id: mA.machineId,
				direction: "out",
				channel: "intercom",
				action: "send",
				peer_session_id: null,
				peer_name: null,
				peer_cwd: null,
				peer_ref: null,
				peer_agent_id: agentB.agentId,
				message_id: null,
				reply_to: null,
				expects_reply: false,
				text: "msg",
				truncated: false,
				delivered: true,
				at: baseAt,
				...overrides,
			});

		// 1. Mixed-case comm_ids at identical timestamp (tests BINARY collation vs localeCompare)
		for (const id of ["A", "Z", "_", "a"]) {
			insert({ comm_id: id, at: baseAt + 5_000 });
		}

		// 2. Paired out/in with clock skew (out.at > in.at) and out.comm_id > in.comm_id
		insert({ comm_id: "z-out-skew", message_id: "msg-skew", direction: "out", at: baseAt + 3_005 });
		insert({
			agent_id: agentB.agentId,
			machine_id: mB.machineId,
			peer_agent_id: agentA.agentId,
			comm_id: "a-in-skew",
			message_id: "msg-skew",
			direction: "in",
			at: baseAt + 3_000,
		});

		// 3. Paired out/in with identical timestamp where in.comm_id < out.comm_id
		insert({ comm_id: "z-out-same", message_id: "msg-same", direction: "out", at: baseAt + 2_000 });
		insert({
			agent_id: agentB.agentId,
			machine_id: mB.machineId,
			peer_agent_id: agentA.agentId,
			comm_id: "a-in-same",
			message_id: "msg-same",
			direction: "in",
			at: baseAt + 2_000,
		});

		// 4. Paired out/in far apart in time straddling pagination boundaries
		insert({ comm_id: "out-wide", message_id: "msg-wide", direction: "out", at: baseAt + 1_000 });
		insert({
			agent_id: agentB.agentId,
			machine_id: mB.machineId,
			peer_agent_id: agentA.agentId,
			comm_id: "in-wide",
			message_id: "msg-wide",
			direction: "in",
			at: baseAt + 4_000,
		});

		// Paginate with limit=1 across the entire conversation
		const collected: string[] = [];
		let before: number | null = null;
		let beforeCommId: string | null = null;
		for (let guard = 0; guard < 20; guard++) {
			const qs = new URLSearchParams({ a: agentA.agentId, b: agentB.agentId, limit: "1" });
			if (before !== null) qs.set("before", String(before));
			if (beforeCommId !== null) qs.set("beforeCommId", beforeCommId);
			const res = await api(t, "GET", `/v1/mesh/conversation?${qs.toString()}`, dev.deviceToken);
			expect(res.status).toBe(200);
			for (const item of res.json.items) {
				collected.push(item.commKey);
			}
			if (res.json.nextBefore === null) break;
			before = res.json.nextBefore;
			beforeCommId = res.json.nextBeforeCommId ?? null;
		}

		// Expect all 7 logical messages in exact descending (at, BINARY comm_id) order with zero duplicates or skips
		expect(collected).toEqual(["a", "_", "Z", "A", "z-out-skew", "z-out-same", "out-wide"]);

		agentA.client.close();
		agentB.client.close();
	});

	it("caps MeshService.nodeMeta at 2,000 entries and clears seenCommIds/seenMessageIds on dispose()", async () => {
		const t = await makeRelay();
		const m = await pairMachine(t, "bulk-mesh");
		const now = Date.now();
		const insertAgent = t.relay.db.prepare(
			`INSERT INTO agents(
				id, machine_id, kind, instance, epoch, session_id, status, online, last_seq, first_seen_at, last_seen_at
			) VALUES (?, ?, 'pi', ?, 'ep', ?, 'idle', 0, 0, ?, ?)`,
		);
		const seedTx = t.relay.db.transaction(() => {
			for (let i = 0; i < 2_050; i++) {
				const id = `${m.machineId}:bulk-${i}`;
				insertAgent.run(id, m.machineId, `bulk-${i}`, `sess-${i}`, now, now);
			}
		});
		seedTx();

		t.relay.ctx.mesh.getSnapshot(null);
		const meshInternal = t.relay.ctx.mesh as unknown as {
			nodeMeta: Map<string, unknown>;
			seenCommIds: Map<string, number>;
			seenMessageIds: Map<string, number>;
		};
		expect(meshInternal.nodeMeta.size).toBe(2_000);

		meshInternal.seenCommIds.set("a\u0000c", now);
		meshInternal.seenMessageIds.set("m1", now);
		t.relay.ctx.mesh.dispose();
		expect(meshInternal.nodeMeta.size).toBe(0);
		expect(meshInternal.seenCommIds.size).toBe(0);
		expect(meshInternal.seenMessageIds.size).toBe(0);
	});
});

describe("4R S1 hardening: blob revocation, live quota tracking, and gc single-flight (W-04, W-12)", () => {
	it("denies granted host.file_export blob download after the owning machine is revoked", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);
		const machine = await pairMachine(t, "export-box");

		const fd = new FormData();
		fd.append("file", new Blob(["exported-secret"], { type: "text/plain" }), "secret.txt");
		const upRes = await fetch(`${t.http}/v1/blobs`, {
			method: "POST",
			headers: { authorization: `Bearer ${machine.machineToken}` },
			body: fd,
		});
		expect(upRes.status).toBe(201);
		const { blobId } = (await upRes.json()) as { blobId: string };

		t.relay.ctx.repos.blobs.grantDevice(blobId, dev.deviceId);
		const okDl = await fetch(`${t.http}/v1/blobs/${blobId}`, {
			headers: { authorization: `Bearer ${dev.deviceToken}` },
		});
		expect(okDl.status).toBe(200);

		// Revoke the machine -> granted download must now fail with 404
		t.relay.ctx.repos.machines.revoke(machine.machineId, Date.now());
		const deniedDl = await fetch(`${t.http}/v1/blobs/${blobId}`, {
			headers: { authorization: `Bearer ${dev.deviceToken}` },
		});
		expect(deniedDl.status).toBe(404);
	});

	it("aborts streaming upload mid-flight when a concurrent upload commits past blobTotalMaxBytes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "rp-blob-quota-"));
		tempDirs.push(dir);
		const db = openDb(":memory:");
		dbs.push(db);
		migrate(db);
		const repos = new Repos(db);
		const store = new BlobStore(dir, repos, {
			blobMaxBytes: 800,
			blobTotalMaxBytes: 1_000,
			blobTtlDays: 7,
		});

		const streamA = new PassThrough();
		const saveA = store.save(streamA, { name: "a.bin", mime: "application/octet-stream", uploadedBy: "dev-1" });
		// Start streaming 100 bytes on A (snapshots activeBytes = 0)
		streamA.write(Buffer.alloc(100, 0x41));
		await sleep(10);

		// Concurrent upload B writes 700 bytes and commits (its inFlightBytes is released back to 0)
		const streamB = new PassThrough();
		const saveB = store.save(streamB, { name: "b.bin", mime: "application/octet-stream", uploadedBy: "dev-1" });
		streamB.end(Buffer.alloc(700, 0x42));
		const rowB = await saveB;
		expect(rowB.size).toBe(700);

		// Now A sends 350 more bytes (100 + 350 + 700 = 1150 > 1000) -> must abort immediately mid-stream before end()
		streamA.write(Buffer.alloc(350, 0x41));
		await expect(saveA).rejects.toSatisfy((err: unknown) => err instanceof RelayError && err.code === "too_large");
	});

	it("coalesces concurrent BlobStore.gc() calls behind a single-flight promise", async () => {
		const dir = mkdtempSync(join(tmpdir(), "rp-blob-gc-"));
		tempDirs.push(dir);
		const db = openDb(":memory:");
		dbs.push(db);
		migrate(db);
		const repos = new Repos(db);
		const store = new BlobStore(dir, repos, {
			blobMaxBytes: 1024,
			blobTotalMaxBytes: 4096,
			blobTtlDays: 7,
		});

		const orphan = join(dir, "stale.part");
		writeFileSync(orphan, "x");
		const old = new Date(Date.now() - 2 * 3_600_000);
		utimesSync(orphan, old, old);

		let statCalls = 0;
		const slowStat = vi.fn(async () => {
			statCalls++;
			await sleep(40);
			return { mtimeMs: old.getTime() };
		});

		const p1 = store.gc(Date.now(), slowStat);
		const p2 = store.gc(Date.now(), slowStat);
		expect(p2).toBe(p1);

		const [r1, r2] = await Promise.all([p1, p2]);
		expect(r1).toBe(1);
		expect(r2).toBe(1);
		expect(statCalls).toBe(1);

		// Subsequent gc() after completion starts a fresh sweep
		const p3 = store.gc(Date.now(), slowStat);
		expect(p3).not.toBe(p1);
		expect(await p3).toBe(0);
	});
});

describe("4R S1 hardening: hasProxyHeaders helper and HTTP schema bounds (W-19, S-01)", () => {
	it("detects all standard proxy headers including empty values", () => {
		expect(hasProxyHeaders({})).toBe(false);
		expect(hasProxyHeaders({ authorization: "Bearer x", host: "127.0.0.1" })).toBe(false);
		for (const header of ["x-forwarded-for", "forwarded", "x-real-ip", "cf-connecting-ip", "true-client-ip"]) {
			expect(hasProxyHeaders({ [header]: "203.0.113.1" }), header).toBe(true);
			expect(hasProxyHeaders({ [header]: "" }), `${header} empty`).toBe(true);
		}
	});

	it("enforces maxLength/maxProperties bounds on PushChannelReq, NotifyPrefs, and POST /v1/pair/codes", async () => {
		// Schema checks
		expect(Value.Check(PushChannelReq, { direct: true, fcmToken: "a".repeat(4096) })).toBe(true);
		expect(Value.Check(PushChannelReq, { direct: true, fcmToken: "a".repeat(4097) })).toBe(false);

		const okMachines: Record<string, { mute: boolean }> = {};
		for (let i = 0; i < 256; i++) okMachines[`m-${i}`] = { mute: true };
		expect(Value.Check(NotifyPrefs, { machines: okMachines })).toBe(true);
		const tooManyMachines = { ...okMachines, "m-256": { mute: true } };
		expect(Value.Check(NotifyPrefs, { machines: tooManyMachines })).toBe(false);

		// HTTP route enforcement
		const t = await makeRelay({ limits: { pairAttemptsPerMinute: 20 } });
		const dev = await pairDevice(t);

		const badPush = await api(t, "PUT", "/v1/devices/me/push", dev.deviceToken, {
			direct: true,
			fcmToken: "x".repeat(4097),
		});
		expect(badPush.status).toBe(400);

		const okPush = await api(t, "PUT", "/v1/devices/me/push", dev.deviceToken, {
			direct: true,
			fcmToken: "x".repeat(4096),
		});
		expect(okPush.status).toBe(200);

		const badPrefs = await api(t, "PUT", "/v1/devices/me/prefs", dev.deviceToken, {
			machines: tooManyMachines,
		});
		expect(badPrefs.status).toBe(400);

		const okPrefs = await api(t, "PUT", "/v1/devices/me/prefs", dev.deviceToken, {
			machines: okMachines,
		});
		expect(okPrefs.status).toBe(200);

		const badPairName = await api(t, "POST", "/v1/pair/codes", dev.deviceToken, {
			name: "n".repeat(129),
		});
		expect(badPairName.status).toBe(400);

		const badPairCtx = await api(t, "POST", "/v1/pair/codes", dev.deviceToken, {
			context: "c".repeat(257),
		});
		expect(badPairCtx.status).toBe(400);

		const okPair = await api(t, "POST", "/v1/pair/codes", dev.deviceToken, {
			name: "n".repeat(128),
			context: "c".repeat(256),
		});
		expect(okPair.status).toBe(200);
	});
});
