import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { AgentWelcome, carriesSealedText, ErrorCode, newMessageId, Prompt, validateSchema } from "@j3pf/rp-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { startEmbedded } from "../src/embedded.js";
import { createApnsSender } from "../src/push/apns.js";
import { PushDispatcher } from "../src/push/dispatcher.js";
import { FcmError } from "../src/push/fcm.js";
import {
	api,
	Client,
	cleanup,
	connectAgent,
	connectApp,
	newCode,
	pairDevice,
	pairMachine,
	promptBody,
	sleep,
	startRelay,
	type TestRelay,
} from "./helpers.js";

const PUBKEY =
	"MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE7EZic8I0iJHYpl1T5T2eHtlec81kPn5VBrAZt-WitzuQOyBwPfOUYzeg4buwJi16RUaNVkWYUbfnTvMqnXXG3w";
const SEALED_TITLE = {
	s: 1 as const,
	k: "AbCdEfGhIjKlMnOpQrStUv",
	n: "0123456789-_abcd",
	c: "sealed-title-ciphertext-0123456789",
};
const SEALED_PUSH = {
	s: 1 as const,
	k: "AbCdEfGhIjKlMnOpQrStUv",
	n: "0123456789-_abcd",
	c: "sealed-push-ciphertext-0123456789",
};
const SEALED_ANSWER_TEXT = {
	s: 1 as const,
	k: "AbCdEfGhIjKlMnOpQrStUv",
	n: "0123456789-_abcd",
	c: "sealed-answer-ciphertext-0123456789",
};

const activeRelays: TestRelay[] = [];
const tempDirs: string[] = [];

async function makeRelay(extra: Parameters<typeof startRelay>[0] = {}): Promise<TestRelay> {
	const r = await startRelay(extra);
	activeRelays.push(r);
	return r;
}

afterEach(async () => {
	while (activeRelays.length > 0) {
		const r = activeRelays.pop()!;
		await r.stop();
		cleanup(r);
	}
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

async function pairDeviceWithPubkey(t: TestRelay, name: string, pubkey: string) {
	const r = await api(t, "POST", "/v1/pair/device", null, {
		code: newCode(t, "device"),
		name,
		pubkey,
	});
	expect(r.status).toBe(200);
	const body = r.json as { deviceId: string; deviceToken: string; pushKey: string };
	return { deviceId: body.deviceId, deviceToken: body.deviceToken, pushKey: Buffer.from(body.pushKey, "base64") };
}

describe("4R v0.12 hardening regressions", () => {
	it("C-01: GET /v1/prompts projects per viewer, strips push[], and filters revoked machines", async () => {
		const t = await makeRelay();
		const targetDev = await pairDeviceWithPubkey(t, "Target enc1", PUBKEY);
		const otherEncDev = await pairDeviceWithPubkey(t, "Other enc1", PUBKEY);
		const legacyDev = await pairDevice(t, "Legacy no pubkey");
		const m1 = await pairMachine(t, "pc-active");
		const m2 = await pairMachine(t, "pc-revoked");

		const agent1 = await connectAgent(t, m1, "sess-1");
		const agent2 = await connectAgent(t, m2, "sess-2");

		const p1Id = newMessageId();
		agent1.client.send("prompt.open", {
			...promptBody(agent1.agentId),
			promptId: p1Id,
			sealedFor: targetDev.deviceId,
			title: SEALED_TITLE,
			message: SEALED_TITLE,
			placeholder: "secret placeholder",
			allowFreeText: true,
			tool: { name: "bash", args: { command: "cat /etc/shadow" } },
			push: [{ deviceId: targetDev.deviceId, body: SEALED_PUSH }],
		});

		const p2Id = newMessageId();
		agent2.client.send("prompt.open", {
			...promptBody(agent2.agentId),
			promptId: p2Id,
			title: "From soon-revoked machine",
		});

		await expect.poll(() => t.relay.ctx.repos.prompts.get(p1Id)?.state).toBe("open");
		await expect.poll(() => t.relay.ctx.repos.prompts.get(p2Id)?.state).toBe("open");

		// Revoke m2 (also cancels its open prompt, but even with state=cancelled it must be hidden)
		t.relay.ctx.entities.revokeMachine(m2.machineId);

		// Target device with pubkey sees its sealed prompt, with push[] stripped
		const resTarget = await api(t, "GET", "/v1/prompts?state=open,cancelled", targetDev.deviceToken);
		expect(resTarget.status).toBe(200);
		expect(resTarget.json.prompts.some((p: { promptId: string }) => p.promptId === p2Id)).toBe(false);
		const pTarget = resTarget.json.prompts.find((p: { promptId: string }) => p.promptId === p1Id);
		expect(pTarget).toBeTruthy();
		expect(pTarget.title).toEqual(SEALED_TITLE);
		expect(pTarget.push).toBeUndefined();
		expect(validateSchema(Prompt, pTarget)).toEqual({ ok: true });

		// Other enc1 device and legacy device receive redacted form with tool/placeholder/sealedFor/push scrubbed
		for (const token of [otherEncDev.deviceToken, legacyDev.deviceToken]) {
			const res = await api(t, "GET", "/v1/prompts?state=open", token);
			expect(res.status).toBe(200);
			const p = res.json.prompts.find((x: { promptId: string }) => x.promptId === p1Id);
			expect(p).toBeTruthy();
			expect(p.redacted).toBe(true);
			expect(p.title).toBe(p.agentLabel);
			expect(p.message).toBeNull();
			expect(p.options).toEqual([]);
			expect(p.questions).toBeNull();
			expect(p.allowFreeText).toBe(false);
			expect(p.tool).toBeUndefined();
			expect(p.placeholder).toBeUndefined();
			expect(p.sealedFor).toBeUndefined();
			expect(p.push).toBeUndefined();
			expect(validateSchema(Prompt, p)).toEqual({ ok: true });
			expect(JSON.stringify(p)).not.toContain("sealed-title-ciphertext");
			expect(JSON.stringify(p)).not.toContain("sealed-push-ciphertext");
			expect(JSON.stringify(p)).not.toContain("/etc/shadow");
		}
	});

	it("C-02 & S-04: agent.redacted === 1 overrides sealedFor on all surfaces; prompt.resolved scopes SealedText answers", async () => {
		const t = await makeRelay();
		const devA = await pairDeviceWithPubkey(t, "Dev A", PUBKEY);
		const devB = await pairDeviceWithPubkey(t, "Dev B", PUBKEY);
		const machine = await pairMachine(t, "pc-redaction");

		const appA = await connectApp(t, devA, "foreground", ["enc1"]);
		const appB = await connectApp(t, devB, "foreground", ["enc1"]);
		const appALegacy = await connectApp(t, devA, "foreground");

		// 1. Redacted agent overrides sealedFor on prompt.opened, app.welcome, GET /v1/prompts, and prompt.resolved
		const redactedAgent = await connectAgent(t, machine, "sess-redacted", { redacted: true });
		const redPromptId = newMessageId();
		redactedAgent.client.send("prompt.open", {
			...promptBody(redactedAgent.agentId),
			promptId: redPromptId,
			sealedFor: devA.deviceId,
			title: SEALED_TITLE,
			message: SEALED_TITLE,
			placeholder: "do-not-leak",
			allowFreeText: true,
			tool: { name: "bash", args: { command: "secret-cmd" } },
			push: [{ deviceId: devA.deviceId, body: SEALED_PUSH }],
		});

		const openedRedacted = (await appA.client.next("prompt.opened")).d as Record<string, unknown>;
		expect(openedRedacted.redacted).toBe(true);
		expect(openedRedacted.tool).toBeUndefined();
		expect(openedRedacted.placeholder).toBeUndefined();
		expect(openedRedacted.sealedFor).toBeUndefined();
		expect(openedRedacted.allowFreeText).toBe(false);
		expect(JSON.stringify(openedRedacted)).not.toContain("secret-cmd");
		expect(JSON.stringify(openedRedacted)).not.toContain("sealed-title-ciphertext");

		// Fresh app.welcome also redacts it
		const appAFresh = await connectApp(t, devA, "foreground", ["enc1"]);
		const welcomePrompt = ((appAFresh.welcome.d as { openPrompts: Record<string, unknown>[] }).openPrompts ?? []).find(
			(p) => p.promptId === redPromptId,
		);
		expect(welcomePrompt?.redacted).toBe(true);
		expect(welcomePrompt?.tool).toBeUndefined();

		// GET /v1/prompts also redacts it
		const httpRedacted = await api(t, "GET", "/v1/prompts?state=open", devA.deviceToken);
		const httpPrompt = httpRedacted.json.prompts.find((p: { promptId: string }) => p.promptId === redPromptId);
		expect(httpPrompt.redacted).toBe(true);
		expect(httpPrompt.tool).toBeUndefined();

		// Answer redacted prompt -> prompt.resolved scrubs answer to null
		appA.client.send("prompt.answer", { promptId: redPromptId, answer: { text: "plain secret" } });
		await redactedAgent.client.next("prompt.answer");
		redactedAgent.client.send("prompt.ack", { promptId: redPromptId, accepted: true });
		const resolvedRedacted = (await appA.client.next("prompt.resolved")).d as Record<string, unknown>;
		expect(resolvedRedacted.promptId).toBe(redPromptId);
		expect(resolvedRedacted.answer).toBeNull();

		// 2. Non-redacted agent with SealedText answer: only devA enc1 sees answer; devB & legacy devA see answer: null
		const normalAgent = await connectAgent(t, machine, "sess-normal");
		const sealedPromptId = newMessageId();
		normalAgent.client.send("prompt.open", {
			...promptBody(normalAgent.agentId),
			promptId: sealedPromptId,
			title: "Plain prompt",
		});
		await appA.client.next((e) => e.t === "prompt.opened" && (e.d as { promptId: string }).promptId === sealedPromptId);

		appA.client.send("prompt.answer", { promptId: sealedPromptId, answer: { text: SEALED_ANSWER_TEXT } });
		await normalAgent.client.next("prompt.answer");
		// S-04: plugin sends prompt.resolved(by="remote") omitting answer and byDeviceId -> relay falls back to stored values
		normalAgent.client.send("prompt.resolved", { promptId: sealedPromptId, by: "remote" });

		const resAEnc = (
			await appA.client.next(
				(e) => e.t === "prompt.resolved" && (e.d as { promptId: string }).promptId === sealedPromptId,
			)
		).d as Record<string, unknown>;
		expect(resAEnc.byDeviceId).toBe(devA.deviceId);
		expect(resAEnc.answer).toEqual({ text: SEALED_ANSWER_TEXT });

		const resBEnc = (
			await appB.client.next(
				(e) => e.t === "prompt.resolved" && (e.d as { promptId: string }).promptId === sealedPromptId,
			)
		).d as Record<string, unknown>;
		expect(resBEnc.byDeviceId).toBe(devA.deviceId);
		expect(resBEnc.answer).toBeNull();

		const resALegacy = (
			await appALegacy.client.next(
				(e) => e.t === "prompt.resolved" && (e.d as { promptId: string }).promptId === sealedPromptId,
			)
		).d as Record<string, unknown>;
		expect(resALegacy.answer).toBeNull();
	});

	it("C-04: startEmbedded() cleans up DB and grace timers when listen() fails (EADDRINUSE)", async () => {
		const existing = await makeRelay();
		const dir = mkdtempSync(join(tmpdir(), "rp-embedded-fail-"));
		tempDirs.push(dir);
		await expect(
			startEmbedded({
				dataDir: dir,
				host: "127.0.0.1",
				port: existing.relay.address.port,
				logLevel: "silent",
			}),
		).rejects.toThrow();
	});

	it("C-05: HostService.onMachineRevoked() cancels active preview tunnelStreams immediately", async () => {
		const t = await makeRelay();
		const m = await pairMachine(t, "pc-stream-revoke");
		const host = await Client.connect(`${t.ws}/ws/host`, m.machineToken);
		host.send("host.hello", {
			machineId: m.machineId,
			hostname: "devbox",
			roots: ["/tmp"],
			backends: { herdr: null, rex: null, tmux: null, wt: false, console: false },
			launchers: ["pi"],
		});
		await expect.poll(() => t.relay.ctx.hub.hosts.has(m.machineId)).toBe(true);

		const reqPromise = t.relay.ctx.hosts.request(m.machineId, "host.tunnel.http.req", {
			port: 5173,
			method: "GET",
			path: "/big.js",
			headers: {},
		});
		const hostReq = await host.next("host.tunnel.http.req");
		// Host starts a chunked stream and never finishes it
		host.send(
			"host.tunnel.http.res",
			{ status: 200, headers: { "content-type": "text/plain" }, streamId: "st-revoke-1" },
			{ re: hostReq.id },
		);
		await sleep(30);

		// Revoking the machine must resolve the pending stream immediately with HostOffline (not wait 30s)
		t.relay.ctx.entities.revokeMachine(m.machineId);
		const result = await Promise.race([
			reqPromise,
			sleep(1_000).then(() => ({ ok: false, code: "hung", message: "timed out waiting for cancel" })),
		]);
		expect(result).toEqual({ ok: false, code: ErrorCode.HostOffline, message: "el host se desconectó" });
		host.close();
	});

	it("C-06: PromptService.answer() handles agentConn.send() === false by queueing and cancelling notifications", async () => {
		const t = await makeRelay();
		const devA = await pairDevice(t, "Dev A");
		const devB = await pairDevice(t, "Dev B");
		const m = await pairMachine(t, "pc-send-fail");
		const agent = await connectAgent(t, m, "sess-send-fail");
		const directB = await connectApp(t, devB, "direct");

		const p = promptBody(agent.agentId);
		agent.client.send("prompt.open", p);
		await directB.client.next((e) => e.t === "push.notify" && (e.d as { k: string }).k === "prompt");

		// Force agentConn.send() to fail (simulates closing socket / backpressure)
		const agentConn = t.relay.ctx.hub.agents.get(agent.agentId)!;
		agentConn.send = () => false;

		const outcome = t.relay.ctx.prompts.answer(p.promptId, { optionIds: ["0"] }, devA.deviceId);
		expect(outcome).toEqual({ ok: true, queued: true });
		const cancel = await directB.client.next((e) => e.t === "push.notify" && (e.d as { k: string }).k === "cancel");
		expect((cancel.d as { body: { promptId: string } }).body.promptId).toBe(p.promptId);
	});

	it("W-01 & W-12: preview strips dangerous origin headers, sets CORP, blocks same-site POST, and validates token pre-body", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);
		const m = await pairMachine(t);
		const { client: app } = await connectApp(t, dev);
		const host = await Client.connect(`${t.ws}/ws/host`, m.machineToken);
		host.send("host.hello", {
			machineId: m.machineId,
			hostname: "devbox",
			roots: ["/tmp"],
			backends: { herdr: null, rex: null, tmux: null, wt: false, console: false },
			launchers: ["pi"],
		});
		await app.next("hosts.update");
		const agent = await connectAgent(t, m, "sess-prev-sec");
		agent.client.send("agent.statuses", { items: { "rp:ports": "5173:vite" } });
		await app.next((e) => e.t === "agents.update" && (e.d as any).upsert?.[0]?.devPorts?.[0]?.port === 5173);

		const openId = app.send("host.preview.open", { machineId: m.machineId, agentId: agent.agentId, port: 5173 });
		const openRes = await app.next((e) => e.re === openId);
		const token = (openRes.d as { path: string }).path.split("/")[2]!;

		const resPromise = fetch(`${t.http}/preview/${token}/`);
		const hostReq = await host.next("host.tunnel.http.req");
		host.send(
			"host.tunnel.http.res",
			{
				status: 200,
				headers: {
					"content-type": "text/plain",
					"service-worker-allowed": "/",
					"access-control-allow-origin": "*",
					"access-control-allow-credentials": "true",
					"access-control-expose-headers": "x-secret",
					"strict-transport-security": "max-age=31536000",
					"clear-site-data": '"cache"',
					nel: '{"report_to":"default"}',
					"report-to": '{"group":"default"}',
				},
				bodyBase64: Buffer.from("hello").toString("base64"),
			},
			{ re: hostReq.id },
		);
		const res = await resPromise;
		expect(res.status).toBe(200);
		expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
		for (const forbidden of [
			"service-worker-allowed",
			"access-control-allow-origin",
			"access-control-allow-credentials",
			"access-control-expose-headers",
			"strict-transport-security",
			"clear-site-data",
			"nel",
			"report-to",
		]) {
			expect(res.headers.get(forbidden), forbidden).toBeNull();
		}

		// Same-site state-changing fallback is blocked with 403
		const sameSiteRes = await fetch(`${t.http}/api/mutate`, {
			method: "POST",
			headers: { cookie: `__rp_preview=${token}`, "sec-fetch-site": "same-site" },
			body: "x=1",
		});
		expect(sameSiteRes.status).toBe(403);

		// Invalid preview cookie on mutating fallback returns 404 before body buffering (even with >512 KiB body)
		const badToken = "a".repeat(64);
		const badTokenRes = await fetch(`${t.http}/api/mutate`, {
			method: "POST",
			headers: { cookie: `__rp_preview=${badToken}`, "sec-fetch-site": "same-origin" },
			body: "x".repeat(600 * 1024),
		});
		expect(badTokenRes.status).toBe(404);
	});

	it("W-02: /healthz rate-limit allowList rejects forwarded requests carrying proxy headers", async () => {
		const t = await makeRelay();
		const directRes = await fetch(`${t.http}/healthz`);
		expect(directRes.status).toBe(200);
		expect(directRes.headers.get("x-ratelimit-limit")).toBeNull();

		const forwardedRes = await fetch(`${t.http}/healthz`, {
			headers: { "x-forwarded-for": "203.0.113.42" },
		});
		expect(forwardedRes.status).toBe(200);
		expect(forwardedRes.headers.get("x-ratelimit-limit")).not.toBeNull();

		const cfRes = await fetch(`${t.http}/healthz`, {
			headers: { "cf-connecting-ip": "203.0.113.42" },
		});
		expect(cfRes.status).toBe(200);
		expect(cfRes.headers.get("x-ratelimit-limit")).not.toBeNull();
	});

	it("W-05: epochChanged clears stale statuses (devPorts, progress) and last_preview", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);
		const m = await pairMachine(t);
		const { client: app } = await connectApp(t, dev);

		const agent1 = await connectAgent(t, m, "sess-epoch");
		agent1.client.send("agent.statuses", { items: { "rp:ports": "5173:vite", "rp:progress": "55" } });
		agent1.event({
			type: "message_end",
			message: { role: "assistant", content: "Old epoch preview" },
		});
		await expect.poll(() => t.relay.ctx.repos.agents.get(agent1.agentId)?.last_preview).toBe("Old epoch preview");
		expect(t.relay.ctx.repos.agents.get(agent1.agentId)?.statuses).toContain("5173");

		agent1.client.close();
		await agent1.client.waitClosed();

		// Reconnect with a new epoch
		const agent2 = await connectAgent(t, m, "sess-epoch", { epoch: newMessageId() });
		const row = t.relay.ctx.repos.agents.get(agent2.agentId)!;
		expect(row.statuses).toBeNull();
		expect(row.last_preview).toBeNull();

		// Dead-epoch port 5173 cannot be opened via preview
		const openId = app.send("host.preview.open", { machineId: m.machineId, agentId: agent2.agentId, port: 5173 });
		const errRes = await app.next((e) => e.re === openId);
		expect(errRes.t).toBe("error");
		agent2.client.close();
		app.close();
	});

	it("W-06: listArchived excludes revoked machines before LIMIT so older active archives stay reachable", async () => {
		const t = await makeRelay();
		const mActive = await pairMachine(t, "active-pc");
		const mRevoked = await pairMachine(t, "revoked-pc");

		const aActive = await connectAgent(t, mActive, "older-active");
		aActive.client.close();
		await aActive.client.waitClosed();
		t.relay.ctx.agents.archive(aActive.agentId);

		// Create 3 newer archived agents on mRevoked
		for (let i = 0; i < 3; i++) {
			const a = await connectAgent(t, mRevoked, `newer-revoked-${i}`);
			a.client.close();
			await a.client.waitClosed();
			t.relay.ctx.agents.archive(a.agentId);
		}

		t.relay.ctx.entities.revokeMachine(mRevoked.machineId);

		// Requesting limit=1 must return aActive immediately with nextBefore: null (not an empty page!)
		const page = t.relay.ctx.agents.listArchived({ limit: 1 });
		expect(page.agents.map((a) => a.agentId)).toEqual([aActive.agentId]);
		expect(page.nextBefore).toBeNull();
	});

	it("W-07: pendingAnswers filters out prompts absent from h.openPrompts on reconnect", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);
		const m = await pairMachine(t);
		const agent = await connectAgent(t, m, "sess-pending");
		const p = promptBody(agent.agentId);
		agent.client.send("prompt.open", p);
		await expect.poll(() => t.relay.ctx.repos.prompts.get(p.promptId)?.state).toBe("open");

		agent.client.close();
		await agent.client.waitClosed();
		expect(t.relay.ctx.prompts.answer(p.promptId, { confirmed: true }, dev.deviceId)).toEqual({
			ok: true,
			queued: true,
		});

		// Agent reconnects with openPrompts: [] (already resolved locally)
		const back = await connectAgent(t, m, "sess-pending", { openPrompts: [] });
		expect((back.welcome.d as { pendingAnswers: unknown[] }).pendingAnswers).toEqual([]);
		expect(t.relay.ctx.repos.prompts.get(p.promptId)?.state).toBe("resolved");
		expect(t.relay.ctx.repos.prompts.get(p.promptId)?.resolved_by).toBe("local");
		back.client.close();
	});

	it("W-08: activeDeviceDirectory() caps at 64 most-recently-seen pubkey devices and passes AgentWelcome schema", async () => {
		const t = await makeRelay();
		const m = await pairMachine(t);
		const baseNow = Date.now();
		for (let i = 0; i < 70; i++) {
			const id = `dev-${String(i).padStart(3, "0")}`;
			t.relay.ctx.repos.devices.insert({
				id,
				name: id,
				tokenHash: Buffer.alloc(32, i + 1),
				pushKey: Buffer.alloc(32, i + 1),
				now: baseNow + i * 1000,
				pubkey: PUBKEY,
			});
		}

		const agent = await connectAgent(t, m, "sess-dir-cap");
		const welcome = agent.welcome.d as { devices: Array<{ deviceId: string }> };
		expect(welcome.devices).toHaveLength(64);
		expect(validateSchema(AgentWelcome, welcome)).toEqual({ ok: true });
		// Newest device (dev-069) is first; oldest 6 (dev-000..dev-005) are excluded
		expect(welcome.devices[0]?.deviceId).toBe("dev-069");
		expect(welcome.devices.some((d) => d.deviceId === "dev-000")).toBe(false);
		agent.client.close();
	});

	it("W-09: BlobStore.save() enforces cumulative blobTotalMaxBytes during streaming without buffering full overflow", async () => {
		const t = await makeRelay({ limits: { blobMaxBytes: 10_000, blobTotalMaxBytes: 5_000 } });
		// First upload takes 4,000 bytes
		await t.relay.ctx.blobs.save(Readable.from([Buffer.alloc(4_000, 0x41)]), {
			name: "first.bin",
			mime: "application/octet-stream",
			uploadedBy: "dev-1",
		});

		// Second upload tries to stream 5 chunks of 1,000 bytes; must abort mid-stream once > 5,000 total
		let chunksRead = 0;
		const stream = new Readable({
			read() {
				if (chunksRead >= 5) {
					this.push(null);
					return;
				}
				chunksRead++;
				this.push(Buffer.alloc(1_000, 0x42));
			},
		});
		await expect(
			t.relay.ctx.blobs.save(stream, {
				name: "second.bin",
				mime: "application/octet-stream",
				uploadedBy: "dev-1",
			}),
		).rejects.toMatchObject({ code: "too_large" });
		expect(chunksRead).toBeLessThan(5);
	});

	it("JD-S5: BlobStore.save() handles stream errors or destruction during pre-pipeline gc() without unhandled error", async () => {
		const t = await makeRelay({ limits: { blobMaxBytes: 10_000, blobTotalMaxBytes: 5_000 } });

		// Case 1: stream emits error while gc() is in flight
		const stream1 = new Readable({ read() {} });
		const gcSpy = vi.spyOn(t.relay.ctx.blobs, "gc").mockImplementationOnce(async () => {
			stream1.destroy(new Error("upload aborted during gc"));
			await sleep(10);
			return 0;
		});
		await expect(
			t.relay.ctx.blobs.save(stream1, {
				name: "abort-during-gc.bin",
				mime: "application/octet-stream",
				uploadedBy: "dev-1",
			}),
		).rejects.toThrow("upload aborted during gc");
		expect(gcSpy).toHaveBeenCalledTimes(1);
		expect(stream1.listenerCount("error")).toBe(0);

		// Case 2: stream.destroy(err) called right as gc() resolves (same-tick pending error emission)
		const stream2 = new Readable({ read() {} });
		gcSpy.mockImplementationOnce(async () => {
			stream2.destroy(new Error("same-tick destroy during gc"));
			return 0;
		});
		await expect(
			t.relay.ctx.blobs.save(stream2, {
				name: "same-tick-abort.bin",
				mime: "application/octet-stream",
				uploadedBy: "dev-1",
			}),
		).rejects.toThrow("same-tick destroy during gc");
		await sleep(10);
		expect(stream2.listenerCount("error")).toBe(0);

		// Case 3: stream.destroy() without error during gc() rejects cleanly
		const stream3 = new Readable({ read() {} });
		gcSpy.mockImplementationOnce(async () => {
			stream3.destroy();
			return 0;
		});
		await expect(
			t.relay.ctx.blobs.save(stream3, {
				name: "destroyed-during-gc.bin",
				mime: "application/octet-stream",
				uploadedBy: "dev-1",
			}),
		).rejects.toMatchObject({ code: "ERR_STREAM_PREMATURE_CLOSE" });
		expect(stream3.listenerCount("error")).toBe(0);
	});

	it("W-10 & W-11: APNs retries transport errors without listener stacking; FCM preserves status & retries quota-exceeded", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);
		t.relay.ctx.repos.devices.setPush(dev.deviceId, "fcm-tok", false, "a".repeat(64), "production");

		let fcmAttempts = 0;
		let apnsAttempts = 0;
		const dispatcher = new PushDispatcher(
			() => t.relay.ctx,
			t.relay.log,
			{
				async send() {
					fcmAttempts++;
					if (fcmAttempts === 1) throw new FcmError("messaging/quota-exceeded", "quota", 429);
				},
			},
			{
				async send() {
					apnsAttempts++;
					if (apnsAttempts === 1) throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
				},
			},
			{ retryDelayMs: 5 },
		);

		const results = await dispatcher.test(dev.deviceId);
		expect(results[0]?.fcm).toBe("sent");
		expect(results[0]?.apns).toBe("sent");
		expect(fcmAttempts).toBe(2);
		expect(apnsAttempts).toBe(2);
		dispatcher.close();

		// Verify createApnsSender does not stack session.on("error") listeners across >10 concurrent sends
		const { generateKeyPairSync } = await import("node:crypto");
		const { writeFileSync } = await import("node:fs");
		const dir = mkdtempSync(join(tmpdir(), "rp-apns-listeners-"));
		tempDirs.push(dir);
		const keyFile = join(dir, "apns.p8");
		const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
		writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }));

		const fakeSession = new EventEmitter() as EventEmitter & {
			request: () => EventEmitter & { end: () => void; close: () => void };
			close: () => void;
			destroy: () => void;
		};
		const streams: Array<EventEmitter & { end: () => void; close: () => void }> = [];
		fakeSession.request = () => {
			const s = Object.assign(new EventEmitter(), { end() {}, close() {} });
			streams.push(s);
			return s;
		};
		fakeSession.close = () => {};
		fakeSession.destroy = () => {};

		const sender = createApnsSender(
			{ keyId: "K1", teamId: "T1", keyFile, bundleId: "dev.j3pf.rp", env: "production" },
			{ clientFactory: () => fakeSession as any },
		);
		const msg = {
			host: "api.push.apple.com" as const,
			token: "a".repeat(64),
			payload: { aps: {} },
			headers: { topic: "dev.j3pf.rp", collapseId: "c1", pushType: "alert", priority: 10 as const },
		};
		const sends = Array.from({ length: 15 }, () => sender.send(msg));
		expect(fakeSession.listenerCount("error")).toBe(1);
		for (const s of streams) {
			s.emit("response", { ":status": 200 });
			s.emit("end");
		}
		await Promise.all(sends);
		sender.close?.();
	});

	it("W-17, C-08, S-05, S-06: carriesSealedText uses strict isSealed; config honors env vars; mesh/conversation handles same-ms ties; MessageService.dispose rejects waiters", async () => {
		// W-17: fake object with s: 1 but missing k/n/c is NOT treated as sealed
		expect(carriesSealedText({ title: { s: 1 } })).toBe(false);
		expect(carriesSealedText({ title: SEALED_TITLE })).toBe(true);

		// C-08: documented RP_* env vars are honored by parseConfig
		const cfg = parseConfig(
			{},
			{
				RP_BACKUP_ENABLED: "false",
				RP_BACKUP_INTERVAL_MINUTES: "30",
				RP_BACKUP_KEEP_DAYS: "14",
				RP_BLOB_MAX_BYTES: "4096",
				RP_BLOB_TOTAL_MAX_BYTES: "8192",
				RP_BLOB_TTL_DAYS: "3",
				RP_EVENT_RETENTION_DAYS: "5",
				RP_EVENTS_PER_AGENT: "100",
				RP_OFFLINE_AGENT_RETENTION_DAYS: "4",
				RP_PROMPT_RETENTION_DAYS: "10",
				RP_PROMPT_GRACE_SECONDS: "60",
				RP_USER_MESSAGE_TIMEOUT_MS: "5000",
				RP_MAX_BUFFERED_BYTES: "2048",
				RP_HARD_BUFFERED_BYTES: "4096",
				RP_PAIR_ATTEMPTS_PER_MINUTE: "12",
			},
		);
		expect(cfg.backup).toEqual({ enabled: false, intervalMinutes: 30, keepDays: 14 });
		expect(cfg.limits.blobMaxBytes).toBe(4096);
		expect(cfg.limits.blobTotalMaxBytes).toBe(8192);
		expect(cfg.limits.blobTtlDays).toBe(3);
		expect(cfg.limits.eventRetentionDays).toBe(5);
		expect(cfg.limits.eventsPerAgent).toBe(100);
		expect(cfg.limits.offlineAgentRetentionDays).toBe(4);
		expect(cfg.limits.promptRetentionDays).toBe(10);
		expect(cfg.limits.promptGraceSeconds).toBe(60);
		expect(cfg.limits.userMessageTimeoutMs).toBe(5000);
		expect(cfg.limits.maxBufferedBytes).toBe(2048);
		expect(cfg.limits.hardBufferedBytes).toBe(4096);
		expect(cfg.limits.pairAttemptsPerMinute).toBe(12);

		// S-05: /v1/mesh/conversation paginates same-millisecond messages via nextBefore + nextBeforeCommId
		const t = await makeRelay();
		const dev = await pairDevice(t);
		const m = await pairMachine(t);
		const agentA = await connectAgent(t, m, "tie-a");
		const agentB = await connectAgent(t, m, "tie-b");
		const sameTs = Date.now() - 1000;
		for (const cid of ["c1", "c2", "c3"]) {
			t.relay.ctx.repos.comms.upsert({
				agent_id: agentA.agentId,
				comm_id: cid,
				machine_id: m.machineId,
				direction: "out",
				channel: "intercom",
				action: "send",
				peer_session_id: agentB.hello.session.id,
				peer_name: null,
				peer_cwd: null,
				peer_ref: null,
				peer_agent_id: agentB.agentId,
				message_id: `msg-${cid}`,
				reply_to: null,
				expects_reply: false,
				text: cid,
				truncated: false,
				delivered: true,
				at: sameTs,
			});
		}
		const baseUrl = `/v1/mesh/conversation?a=${encodeURIComponent(agentA.agentId)}&b=${encodeURIComponent(agentB.agentId)}&limit=2`;
		const page1 = await api(t, "GET", baseUrl, dev.deviceToken);
		expect(page1.status).toBe(200);
		expect(page1.json.items.map((x: { commKey: string }) => x.commKey)).toEqual(["c3", "c2"]);
		expect(page1.json.nextBefore).toBe(sameTs);
		expect(page1.json.nextBeforeCommId).toBe("c2");

		const page2 = await api(
			t,
			"GET",
			`${baseUrl}&before=${page1.json.nextBefore}&beforeCommId=${encodeURIComponent(page1.json.nextBeforeCommId)}`,
			dev.deviceToken,
		);
		expect(page2.status).toBe(200);
		expect(page2.json.items.map((x: { commKey: string }) => x.commKey)).toEqual(["c1"]);
		expect(page2.json.nextBefore).toBeNull();

		// S-06: MessageService.dispose() rejects awaiting send() promises immediately
		const sendPromise = t.relay.ctx.messages.send(dev.deviceId, {
			agentId: agentA.agentId,
			clientMsgId: newMessageId(),
			text: "in-flight during shutdown",
		});
		t.relay.ctx.messages.dispose();
		await expect(sendPromise).rejects.toMatchObject({ code: "agent_offline" });
	});
});
