import { generateKeyPairSync } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { OutgoingHttpHeaders } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newMessageId, PushPromptBody, validateSchema } from "@j3pf/rp-protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
	type ApnsConfig,
	ApnsError,
	type ApnsHttp2Client,
	type ApnsHttp2Stream,
	createApnsSender,
} from "../src/push/apns.js";
import { decryptPush, encryptPush } from "../src/push/crypto.js";
import { PushDispatcher } from "../src/push/dispatcher.js";
import { FcmError } from "../src/push/fcm.js";
import {
	api,
	cleanup,
	connectAgent,
	connectApp,
	FakeApns,
	pairDevice,
	pairMachine,
	promptBody,
	sleep,
	startRelay,
	type TestRelay,
} from "./helpers.js";

// Minimal valid 1x1 PNG (67 bytes)
const TINY_PNG = Buffer.from(
	"89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082",
	"hex",
);

class CaptureStream extends EventEmitter implements ApnsHttp2Stream {
	end(): void {
		queueMicrotask(() => {
			this.emit("response", { ":status": 200 });
			this.emit("end");
			this.emit("close");
		});
	}
	close(): void {
		this.emit("close");
	}
}

class CaptureSession extends EventEmitter implements ApnsHttp2Client {
	headers: OutgoingHttpHeaders[] = [];
	request(headers: Record<string, string>): ApnsHttp2Stream {
		this.headers.push(headers);
		return new CaptureStream();
	}
	close(): void {}
	destroy(): void {}
}

let tmpDir: string;
let apnsConfig: ApnsConfig;

beforeAll(() => {
	tmpDir = mkdtempSync(join(tmpdir(), "rp-forja-t1-5-"));
	const keyFile = join(tmpDir, "key.p8");
	const pair = generateKeyPairSync("ec", {
		namedCurve: "prime256v1",
		privateKeyEncoding: { type: "pkcs8", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});
	writeFileSync(keyFile, pair.privateKey, { mode: 0o600 });
	apnsConfig = {
		keyId: "KEY123",
		teamId: "TEAM123",
		keyFile,
		bundleId: "com.example.rp",
		env: "production",
	};
});

afterAll(() => {
	rmSync(tmpDir, { recursive: true, force: true });
});

const relays: TestRelay[] = [];

async function makeRelay(
	overrides?: Parameters<typeof startRelay>[0],
	senders?: Parameters<typeof startRelay>[1],
): Promise<TestRelay> {
	const r = await startRelay(overrides, senders);
	relays.push(r);
	return r;
}

afterEach(async () => {
	for (const r of relays.splice(0)) {
		await r.stop().catch(() => {});
		cleanup(r);
	}
});

describe("S14: Push ghost prevention, revocation, budget, crypto & parity", () => {
	it("skips outbox, Direct WS, FCM, and APNs when prompt resolves while waiting for a delivery slot", async () => {
		const t = await makeRelay({ apns: apnsConfig }, { fcm: null, apns: null });
		const dev = await pairDevice(t);
		await api(t, "PUT", "/v1/devices/me/push", dev.deviceToken, {
			fcmToken: "fcm-ghost",
			apnsToken: "1".repeat(64),
			apnsEnvironment: "production",
			direct: true,
		});
		const machine = await pairMachine(t, "pc-ghost");
		const agent = await connectAgent(t, machine, "sess-ghost");
		const direct = await connectApp(t, dev, "direct");

		let releaseSlot!: () => void;
		const fcmSent: string[] = [];
		const apnsSent: string[] = [];

		const dispatcher = new PushDispatcher(
			() => t.relay.ctx,
			t.relay.log,
			{
				async send(msg) {
					fcmSent.push(msg.data.k ?? "");
					if (msg.data.k === "settled") {
						await new Promise<void>((resolve) => {
							releaseSlot = resolve;
						});
					}
				},
			},
			{
				async send(msg) {
					apnsSent.push(String(msg.payload.k ?? ""));
				},
			},
			{ maxConcurrency: 1, maxPending: 8, retryDelayMs: 0 },
		);

		// Occupy the single delivery slot with a settled push
		dispatcher.settled(agent.agentId, "blocking");
		await sleep(20);
		expect(fcmSent).toEqual(["settled"]);

		// Enqueue a prompt push behind the occupied slot
		const p = promptBody(agent.agentId, { promptId: newMessageId(), danger: "high" });
		t.relay.ctx.repos.prompts.insert(agent.agentId, p, Date.now());
		const row = t.relay.ctx.repos.prompts.get(p.promptId)!;
		dispatcher.promptOpened(row);
		await sleep(20);

		// Resolve the prompt BEFORE the queued delivery acquires the slot
		t.relay.ctx.repos.prompts.close(p.promptId, "resolved", "local", null, Date.now());
		releaseSlot();
		await dispatcher.drain(2_000);

		// Must not deliver ghost prompt via FCM, APNs, outbox, or Direct WS
		expect(fcmSent).toEqual(["settled"]);
		expect(apnsSent).toEqual(["settled"]);
		const promptOutbox = t.relay.ctx.repos.outbox
			.pendingFor(dev.deviceId, Date.now())
			.filter((o) => o.kind === "prompt" && o.ref_id === p.promptId);
		expect(promptOutbox).toHaveLength(0);
		expect(
			direct.client.msgs.filter(
				(m) =>
					m.t === "push.notify" && (m.d as { k?: string; body?: { promptId?: string } }).body?.promptId === p.promptId,
			),
		).toHaveLength(0);

		dispatcher.close();
		agent.client.close();
		direct.client.close();
	});

	it("skips outbox, Direct WS, FCM, and APNs when device is revoked while waiting for a delivery slot", async () => {
		const t = await makeRelay({ apns: apnsConfig }, { fcm: null, apns: null });
		const devA = await pairDevice(t, "Dev A");
		const devB = await pairDevice(t, "Dev B");
		await api(t, "PUT", "/v1/devices/me/push", devA.deviceToken, {
			fcmToken: "fcm-dev-a",
			direct: false,
		});
		await api(t, "PUT", "/v1/devices/me/push", devB.deviceToken, {
			fcmToken: "fcm-dev-b",
			apnsToken: "2".repeat(64),
			apnsEnvironment: "production",
			direct: true,
		});
		const machine = await pairMachine(t, "pc-rev-dev");
		const agent = await connectAgent(t, machine, "sess-rev-dev");
		const directB = await connectApp(t, devB, "direct");

		let releaseSlot!: () => void;
		const fcmTokens: string[] = [];
		const apnsTokens: string[] = [];

		const dispatcher = new PushDispatcher(
			() => t.relay.ctx,
			t.relay.log,
			{
				async send(msg) {
					fcmTokens.push(msg.token);
					if (msg.token === "fcm-dev-a") {
						await new Promise<void>((resolve) => {
							releaseSlot = resolve;
						});
					}
				},
			},
			{
				async send(msg) {
					apnsTokens.push(msg.token);
				},
			},
			{ maxConcurrency: 1, maxPending: 8, retryDelayMs: 0 },
		);

		const p = promptBody(agent.agentId, { promptId: newMessageId(), danger: "low" });
		t.relay.ctx.repos.prompts.insert(agent.agentId, p, Date.now());
		const row = t.relay.ctx.repos.prompts.get(p.promptId)!;
		dispatcher.promptOpened(row);
		await sleep(20);
		expect(fcmTokens).toEqual(["fcm-dev-a"]);

		// Revoke devB before it acquires the slot
		t.relay.ctx.repos.devices.revoke(devB.deviceId, Date.now());
		releaseSlot();
		await dispatcher.drain(2_000);

		expect(fcmTokens).toEqual(["fcm-dev-a"]);
		expect(apnsTokens).toEqual([]);
		expect(t.relay.ctx.repos.outbox.pendingFor(devB.deviceId, Date.now())).toHaveLength(0);
		expect(directB.client.msgs.filter((m) => m.t === "push.notify")).toHaveLength(0);

		dispatcher.close();
		agent.client.close();
		directB.client.close();
	});

	it("fanOutInner returns empty and sends nothing when target machine is revoked", async () => {
		const t = await makeRelay({ apns: apnsConfig });
		const dev = await pairDevice(t);
		await api(t, "PUT", "/v1/devices/me/push", dev.deviceToken, {
			fcmToken: "fcm-rev-m",
			apnsToken: "3".repeat(64),
			apnsEnvironment: "production",
			direct: true,
		});
		const machine = await pairMachine(t, "pc-to-revoke");
		const agent = await connectAgent(t, machine, "sess-to-revoke");
		const direct = await connectApp(t, dev, "direct");

		const p = promptBody(agent.agentId, { promptId: newMessageId() });
		t.relay.ctx.repos.prompts.insert(agent.agentId, p, Date.now());
		const pRow = t.relay.ctx.repos.prompts.get(p.promptId)!;

		// Revoke the machine directly in DB (keeping agent row present)
		t.relay.ctx.repos.machines.revoke(machine.machineId, Date.now());

		t.relay.ctx.dispatcher.promptOpened(pRow);
		t.relay.ctx.dispatcher.settled(agent.agentId, "done");
		t.relay.ctx.dispatcher.agentError(agent.agentId, "err");
		t.relay.ctx.dispatcher.terminalWait(agent.agentId, "wait");
		await t.relay.ctx.dispatcher.drain(2_000);

		expect(t.fcm.sent).toHaveLength(0);
		expect(t.apns!.sent).toHaveLength(0);
		expect(t.relay.ctx.repos.outbox.pendingFor(dev.deviceId, Date.now())).toHaveLength(0);
		expect(direct.client.msgs.filter((m) => m.t === "push.notify")).toHaveLength(0);

		agent.client.close();
		direct.client.close();
	});

	it("falls back to opaque template on FCM/APNs when pre-sealed push[] exceeds channel budget while keeping full sealed on Direct WS", async () => {
		const apns = new FakeApns();
		const t = await makeRelay({ apns: apnsConfig }, { apns });
		const dev = await pairDevice(t, "Dual E2E");
		await api(t, "PUT", "/v1/devices/me/push", dev.deviceToken, {
			fcmToken: "fcm-sealed-budget",
			apnsToken: "4".repeat(64),
			apnsEnvironment: "production",
			direct: true,
		});
		const machine = await pairMachine(t, "pc-budget", { name: "Budget Box", context: "work" });
		const agent = await connectAgent(t, machine, "sess-budget", {
			session: { id: "sess-budget", file: null, name: "Budget Agent" },
		});
		const direct = await connectApp(t, dev, "direct");

		// 1. Oversized for BOTH FCM (> 3000 B) and APNs (> 2900 B)
		const hugeSealed = {
			s: 1 as const,
			k: "AbCdEfGhIjKlMnOpQrStUv",
			n: "0123456789-_abcd",
			c: "A".repeat(3200),
		};
		const promptId1 = newMessageId();
		agent.client.send("prompt.open", {
			...promptBody(agent.agentId),
			promptId: promptId1,
			title: "Top secret command should not leak",
			message: "cat /etc/shadow",
			push: [{ deviceId: dev.deviceId, body: hugeSealed }],
		});

		const directNotify1 = await direct.client.next("push.notify");
		await sleep(150);

		// Direct WS keeps full sealed body
		const directBody1 = (directNotify1.d as { body: Record<string, unknown> }).body;
		expect(directBody1.enc).toEqual(hugeSealed);

		// FCM falls back to opaque pre-fitted template within 3000 B without plaintext leak
		const fcm1 = t.fcm.sent.at(-1)!;
		const fcmJson1 = decryptPush(dev.pushKey, { n: fcm1.data.n!, c: fcm1.data.c! });
		expect(Buffer.byteLength(fcmJson1)).toBeLessThanOrEqual(3000);
		const fcmParsed1 = JSON.parse(fcmJson1) as Record<string, unknown>;
		expect(fcmParsed1.enc).toBeUndefined();
		expect(fcmParsed1.redacted).toBe(true);
		expect(fcmParsed1.title).toBe("Budget Agent");
		expect(fcmParsed1.message).toBeNull();
		expect(fcmJson1).not.toContain("Top secret command");
		expect(validateSchema(PushPromptBody, fcmParsed1)).toEqual({ ok: true });

		// APNs falls back to opaque pre-fitted template within 2900 B without plaintext leak
		const apns1 = apns.sent.at(-1)!;
		const apnsJson1 = decryptPush(dev.pushKey, {
			n: apns1.payload.n as string,
			c: apns1.payload.c as string,
		});
		expect(Buffer.byteLength(apnsJson1)).toBeLessThanOrEqual(2900);
		const apnsParsed1 = JSON.parse(apnsJson1) as Record<string, unknown>;
		expect(apnsParsed1.enc).toBeUndefined();
		expect(apnsParsed1.redacted).toBe(true);
		expect(apnsParsed1.title).toBe("Budget Agent");
		expect(apnsJson1).not.toContain("Top secret command");
		expect(validateSchema(PushPromptBody, apnsParsed1)).toEqual({ ok: true });

		// 2. Fits FCM (<= 3000 B) but overflows APNs (> 2900 B)
		const midSealed = {
			s: 1 as const,
			k: "AbCdEfGhIjKlMnOpQrStUv",
			n: "0123456789-_abcd",
			c: "B".repeat(2860),
		};
		const promptId2 = newMessageId();
		agent.client.send("prompt.open", {
			...promptBody(agent.agentId),
			promptId: promptId2,
			title: "Another secret",
			push: [{ deviceId: dev.deviceId, body: midSealed }],
		});

		const directNotify2 = await direct.client.next("push.notify");
		await sleep(150);

		expect((directNotify2.d as { body: Record<string, unknown> }).body.enc).toEqual(midSealed);

		const fcm2 = t.fcm.sent.at(-1)!;
		const fcmParsed2 = JSON.parse(decryptPush(dev.pushKey, { n: fcm2.data.n!, c: fcm2.data.c! })) as Record<
			string,
			unknown
		>;
		expect(fcmParsed2.enc).toEqual(midSealed);

		const apns2 = apns.sent.at(-1)!;
		const apnsJson2 = decryptPush(dev.pushKey, {
			n: apns2.payload.n as string,
			c: apns2.payload.c as string,
		});
		expect(Buffer.byteLength(apnsJson2)).toBeLessThanOrEqual(2900);
		const apnsParsed2 = JSON.parse(apnsJson2) as Record<string, unknown>;
		expect(apnsParsed2.enc).toBeUndefined();
		expect(apnsParsed2.redacted).toBe(true);
		expect(apnsJson2).not.toContain("Another secret");

		agent.client.close();
		direct.client.close();
	});

	it("encryptPush rejects non-12-byte nonces", () => {
		const key = Buffer.alloc(32, 0x42);
		expect(() => encryptPush(key, { ok: true }, Buffer.alloc(0))).toThrow();
		expect(() => encryptPush(key, { ok: true }, Buffer.alloc(8))).toThrow();
		expect(() => encryptPush(key, { ok: true }, Buffer.alloc(11))).toThrow();
		expect(() => encryptPush(key, { ok: true }, Buffer.alloc(13))).toThrow();
		expect(() => encryptPush(key, { ok: true }, Buffer.alloc(16))).toThrow();

		const validNonce = Buffer.alloc(12, 0x11);
		const enc = encryptPush(key, { ok: true }, validNonce);
		expect(JSON.parse(decryptPush(key, enc))).toEqual({ ok: true });
	});

	it("ApnsSender sends apns-expiration header when provided and PushDispatcher computes it from now + ttl", async () => {
		const session = new CaptureSession();
		const sender = createApnsSender(apnsConfig, {
			clientFactory: () => session,
		});

		await sender.send({
			host: "api.push.apple.com",
			token: "5".repeat(64),
			payload: { aps: { alert: "hi" } },
			headers: {
				topic: "com.example.rp",
				collapseId: "p1",
				pushType: "alert",
				priority: 10,
				expiration: 1_800_000_000,
			},
		});
		expect(session.headers[0]?.["apns-expiration"]).toBe("1800000000");

		await sender.send({
			host: "api.push.apple.com",
			token: "5".repeat(64),
			payload: { aps: { alert: "hi" } },
			headers: {
				topic: "com.example.rp",
				collapseId: "p2",
				pushType: "alert",
				priority: 5,
			},
		});
		expect(session.headers[1]?.["apns-expiration"]).toBeUndefined();
		sender.close?.();

		// End-to-end through PushDispatcher
		const apns = new FakeApns();
		const t = await makeRelay({ apns: apnsConfig }, { apns });
		const dev = await pairDevice(t);
		await api(t, "PUT", "/v1/devices/me/push", dev.deviceToken, {
			apnsToken: "6".repeat(64),
			apnsEnvironment: "production",
			direct: false,
		});
		const machine = await pairMachine(t, "pc-apns-exp");
		const agent = await connectAgent(t, machine, "sess-apns-exp");

		const beforePromptSec = Math.floor((Date.now() + 3_600_000) / 1000);
		agent.client.send("prompt.open", promptBody(agent.agentId));
		await sleep(150);
		const afterPromptSec = Math.floor((Date.now() + 3_600_000) / 1000);
		const promptMsg = apns.sent.find((m) => m.payload.k === "prompt")!;
		expect(promptMsg.headers.expiration).toBeGreaterThanOrEqual(beforePromptSec);
		expect(promptMsg.headers.expiration).toBeLessThanOrEqual(afterPromptSec);

		const beforeTestSec = Math.floor((Date.now() + 600_000) / 1000);
		await t.relay.ctx.dispatcher.test(dev.deviceId);
		const afterTestSec = Math.floor((Date.now() + 600_000) / 1000);
		const testMsg = apns.sent.find((m) => m.payload.k === "test")!;
		expect(testMsg.headers.expiration).toBeGreaterThanOrEqual(beforeTestSec);
		expect(testMsg.headers.expiration).toBeLessThanOrEqual(afterTestSec);

		agent.client.close();
	});

	it("PushDispatcher.close() invokes FcmSender.close() and combines dual-channel push errors", async () => {
		const t = await makeRelay({ apns: apnsConfig }, { fcm: null, apns: null });
		const dev = await pairDevice(t);
		await api(t, "PUT", "/v1/devices/me/push", dev.deviceToken, {
			fcmToken: "fcm-dual-err",
			apnsToken: "7".repeat(64),
			apnsEnvironment: "production",
			direct: false,
		});

		const fcmClose = vi.fn(async () => {});
		const apnsClose = vi.fn();
		const dispatcher = new PushDispatcher(
			() => t.relay.ctx,
			t.relay.log,
			{
				async send() {
					throw new FcmError("messaging/invalid-argument", "fcm invalid payload");
				},
				close: fcmClose,
			},
			{
				async send() {
					throw new ApnsError("PayloadTooLarge", 413, "apns payload too large");
				},
				close: apnsClose,
			},
			{ retryDelayMs: 0 },
		);

		const results = await dispatcher.test(dev.deviceId);
		expect(results).toHaveLength(1);
		expect(results[0]).toMatchObject({
			deviceId: dev.deviceId,
			fcm: "failed",
			apns: "failed",
			error: "fcm invalid payload; apns payload too large",
		});

		dispatcher.close();
		expect(fcmClose).toHaveBeenCalledTimes(1);
		expect(apnsClose).toHaveBeenCalledTimes(1);
	});
});

describe("S15: HTTP prompts stmtCache guard, blobs archive/header validation, mesh before=Infinity", () => {
	it("GET /v1/prompts rejects state > 128 chars with 400 and deduplicates states before repos.prompts.list", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);

		const tooLong = await api(t, "GET", `/v1/prompts?state=${"open,".repeat(30)}open`, dev.deviceToken);
		expect(tooLong.status).toBe(400);

		const listSpy = vi.spyOn(t.relay.ctx.repos.prompts, "list");
		const dupRes = await api(t, "GET", "/v1/prompts?state=open,open,answered,open,answered", dev.deviceToken);
		expect(dupRes.status).toBe(200);
		expect(listSpy).toHaveBeenCalledWith(["open", "answered"]);
	});

	it("POST /v1/blobs rejects archived agents on agent_media uploads and validates header schema case-insensitively", async () => {
		const t = await makeRelay({ limits: { blobMaxBytes: 16 * 1024 } });
		const machine = await pairMachine(t);
		const agent = await connectAgent(t, machine, "media-archive");

		const upload = async (headers: Record<string, string>) => {
			const fd = new FormData();
			fd.append("file", new Blob([new Uint8Array(TINY_PNG)], { type: "image/png" }), "shot.png");
			const res = await fetch(`${t.http}/v1/blobs`, {
				method: "POST",
				headers: { authorization: `Bearer ${machine.machineToken}`, ...headers },
				body: fd,
			});
			return { status: res.status, json: (await res.json()) as Record<string, unknown> };
		};

		// Mixed-case headers remain accepted
		const mixedCaseOk = await upload({
			"X-Rp-Blob-Scope": "agent_media",
			"X-Rp-Agent-Id": agent.agentId,
		});
		expect(mixedCaseOk.status).toBe(201);

		// Oversized scope / agentId headers rejected by schema with 400
		const oversizedScope = await upload({
			"X-Rp-Blob-Scope": "a".repeat(65),
			"X-Rp-Agent-Id": agent.agentId,
		});
		expect(oversizedScope.status).toBe(400);

		const oversizedAgentId = await upload({
			"X-Rp-Blob-Scope": "agent_media",
			"X-Rp-Agent-Id": "a".repeat(257),
		});
		expect(oversizedAgentId.status).toBe(400);

		// Archive agent -> agent_media upload must be rejected (404) and store nothing new
		agent.client.close();
		await sleep(50);
		expect(t.relay.ctx.agents.archive(agent.agentId)).toBe(true);
		const blobsBefore = readdirSync(join(t.dir, "blobs")).length;

		const archivedUpload = await upload({
			"x-rp-blob-scope": "agent_media",
			"x-rp-agent-id": agent.agentId,
		});
		expect(archivedUpload.status).toBe(404);
		expect(readdirSync(join(t.dir, "blobs")).length).toBe(blobsBefore);
	});

	it("GET /v1/mesh/conversation rejects before=Infinity and before=-Infinity with 400", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);

		for (const badBefore of ["Infinity", "-Infinity", "NaN", "0", "-10"]) {
			const res = await api(
				t,
				"GET",
				`/v1/mesh/conversation?a=agent-a&b=agent-b&before=${encodeURIComponent(badBefore)}`,
				dev.deviceToken,
			);
			expect(res.status, `before=${badBefore}`).toBe(400);
			expect(res.json.error).toMatchObject({
				code: "bad_request",
				message: "before debe ser un timestamp numérico válido",
			});
		}
	});
});
