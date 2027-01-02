import { generateKeyPairSync } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { decryptPush } from "../src/push/crypto.js";
import { fitBody, PushDispatcher } from "../src/push/dispatcher.js";
import { FcmError, runFcmSend } from "../src/push/fcm.js";
import {
	api,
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

class ScriptedStream extends EventEmitter implements ApnsHttp2Stream {
	closed = false;
	constructor(private behavior: (stream: ScriptedStream, body?: string) => void) {
		super();
	}
	end(body?: string): void {
		queueMicrotask(() => this.behavior(this, body));
	}
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.emit("close");
	}
}

class ScriptedSession extends EventEmitter implements ApnsHttp2Client {
	closed = false;
	destroyed = false;
	destroyCalls = 0;

	constructor(private onRequest: () => (stream: ScriptedStream, body?: string) => void) {
		super();
	}

	request(): ApnsHttp2Stream {
		return new ScriptedStream(this.onRequest());
	}

	destroy(): void {
		this.destroyCalls += 1;
		this.destroyed = true;
		this.closed = true;
	}

	close(): void {
		this.closed = true;
	}
}

const sampleApnsMsg = {
	host: "api.push.apple.com" as const,
	token: "a".repeat(64),
	payload: { aps: { alert: "hello" } },
	headers: { topic: "com.example.app", collapseId: "p1", pushType: "alert", priority: 10 as const },
};

let tmpDir: string;
let apnsKeyFile: string;
let apnsConfig: ApnsConfig;

beforeAll(() => {
	tmpDir = mkdtempSync(join(tmpdir(), "rp-4r-push-"));
	apnsKeyFile = join(tmpDir, "key.p8");
	const pair = generateKeyPairSync("ec", {
		namedCurve: "prime256v1",
		privateKeyEncoding: { type: "pkcs8", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});
	writeFileSync(apnsKeyFile, pair.privateKey, { mode: 0o600 });
	apnsConfig = {
		keyId: "KEY123",
		teamId: "TEAM123",
		keyFile: apnsKeyFile,
		bundleId: "com.example.app",
		env: "production",
	};
});

afterAll(() => {
	rmSync(tmpDir, { recursive: true, force: true });
});

const relaysToClean: TestRelay[] = [];

afterEach(async () => {
	for (const r of relaysToClean.splice(0)) {
		await r.stop().catch(() => {});
		cleanup(r);
	}
});

describe("4R Push Hardening: C-04 & W-19 (opaque sealed fallback pre-strip + single prompt parse)", () => {
	it("strips large Sealed ciphertexts BEFORE fitBody so opaque fallback keeps agentLabel, machineName, and machineContext and stays PushPromptBody-valid", async () => {
		const t = await startRelay({ apns: apnsConfig });
		relaysToClean.push(t);

		const devSealed = await pairDevice(t, "Sealed Device");
		const devOpaque = await pairDevice(t, "Opaque Device");
		await api(t, "PUT", "/v1/devices/me/push", devSealed.deviceToken, {
			fcmToken: "fcm-sealed",
			apnsToken: "1".repeat(64),
			apnsEnvironment: "sandbox",
			direct: true,
		});
		await api(t, "PUT", "/v1/devices/me/push", devOpaque.deviceToken, {
			fcmToken: "fcm-opaque",
			apnsToken: "2".repeat(64),
			apnsEnvironment: "sandbox",
			direct: true,
		});

		const machine = await pairMachine(t, "workstation", { name: "Workstation Pro", context: "work" });
		const agent = await connectAgent(t, machine, "sess-large-sealed", {
			session: { id: "sess-large-sealed", file: null, name: "Refactor Auth" },
		});
		const directOpaque = await connectApp(t, devOpaque, "direct");

		const largeSealed = (tag: string) => ({
			s: 1 as const,
			k: "AbCdEfGhIjKlMnOpQrStUv",
			n: "0123456789-_abcd",
			c: `${tag}-${"X".repeat(1600)}`,
		});
		const perDeviceSealed = {
			s: 1 as const,
			k: "AbCdEfGhIjKlMnOpQrStUv",
			n: "0123456789-_abcd",
			c: "per-device-sealed-body-0123456789",
		};

		const promptId = newMessageId();
		agent.client.send("prompt.open", {
			...promptBody(agent.agentId),
			promptId,
			title: largeSealed("title"),
			message: largeSealed("msg"),
			options: [
				{ id: "0", label: largeSealed("opt0") },
				{ id: "1", label: largeSealed("opt1") },
			],
			push: [{ deviceId: devSealed.deviceId, body: perDeviceSealed }],
		});

		const notifyOpaque = await directOpaque.client.next("push.notify");
		await sleep(150);

		const directBody = (notifyOpaque.d as { body: Record<string, unknown> }).body;
		expect(validateSchema(PushPromptBody, directBody)).toEqual({ ok: true });
		expect(directBody).toMatchObject({
			promptId,
			agentId: agent.agentId,
			agentLabel: "Refactor Auth",
			machineId: machine.machineId,
			machineName: "Workstation Pro",
			machineContext: "work",
			title: "Refactor Auth",
			message: null,
			options: [],
			allowFreeText: false,
			redacted: true,
		});
		expect(JSON.stringify(directBody)).not.toContain("XXXX");

		// Verify FCM opaque fallback preserves required metadata and schema validity
		const fcmOpaque = t.fcm.sent.find((m) => m.token === "fcm-opaque")!;
		expect(fcmOpaque).toBeDefined();
		const fcmOpaqueBody = JSON.parse(decryptPush(devOpaque.pushKey, { n: fcmOpaque.data.n!, c: fcmOpaque.data.c! }));
		expect(validateSchema(PushPromptBody, fcmOpaqueBody)).toEqual({ ok: true });
		expect(fcmOpaqueBody).toMatchObject({
			agentLabel: "Refactor Auth",
			machineName: "Workstation Pro",
			machineContext: "work",
			title: "Refactor Auth",
			redacted: true,
		});

		// Verify APNs opaque fallback preserves required metadata and schema validity
		const apnsOpaque = t.apns!.sent.find((m) => m.token === "2".repeat(64))!;
		expect(apnsOpaque).toBeDefined();
		const apnsOpaqueBody = JSON.parse(
			decryptPush(devOpaque.pushKey, {
				n: apnsOpaque.payload.n as string,
				c: apnsOpaque.payload.c as string,
			}),
		);
		expect(validateSchema(PushPromptBody, apnsOpaqueBody)).toEqual({ ok: true });
		expect(apnsOpaqueBody).toMatchObject({
			agentLabel: "Refactor Auth",
			machineName: "Workstation Pro",
			machineContext: "work",
			title: "Refactor Auth",
			redacted: true,
		});

		// Verify the sealed recipient still receives its per-device sealed push body
		const fcmSealed = t.fcm.sent.find((m) => m.token === "fcm-sealed")!;
		expect(fcmSealed).toBeDefined();
		const fcmSealedBody = JSON.parse(decryptPush(devSealed.pushKey, { n: fcmSealed.data.n!, c: fcmSealed.data.c! }));
		expect(fcmSealedBody.enc).toEqual(perDeviceSealed);

		agent.client.close();
		directOpaque.client.close();
	});

	it("reads and parses the prompt row only ONCE per fanOutInner regardless of device count (W-19)", async () => {
		const t = await startRelay({ apns: apnsConfig });
		relaysToClean.push(t);

		for (let i = 0; i < 4; i++) {
			const dev = await pairDevice(t, `Device ${i}`);
			await api(t, "PUT", "/v1/devices/me/push", dev.deviceToken, {
				fcmToken: `fcm-tok-${i}`,
				direct: false,
			});
		}
		const machine = await pairMachine(t, "pc-parse-once");
		const agent = await connectAgent(t, machine, "sess-parse-once");

		const p = promptBody(agent.agentId, { promptId: newMessageId(), danger: "low" });
		t.relay.ctx.repos.prompts.insert(agent.agentId, p, Date.now());
		const row = t.relay.ctx.repos.prompts.get(p.promptId)!;

		const getSpy = vi.spyOn(t.relay.ctx.repos.prompts, "get");
		const parseSpy = vi.spyOn(
			t.relay.ctx.dispatcher as unknown as { readPromptPushData: (id: string) => unknown },
			"readPromptPushData",
		);
		t.relay.ctx.dispatcher.promptOpened(row);
		await t.relay.ctx.dispatcher.drain(2_000);

		expect(t.fcm.sent.filter((m) => m.data.k === "prompt")).toHaveLength(4);
		// Must parse prompt payload only once during fanOutInner; each deliver() does one lightweight state re-check
		expect(parseSpy).toHaveBeenCalledTimes(1);
		expect(getSpy).toHaveBeenCalledTimes(5);
		agent.client.close();
	});
});

describe("4R Push Hardening: C-06 & S-03 (APNs/FCM shutdown safety, no zombie sessions, 8 KiB cap, drain)", () => {
	it("rejects in-flight and post-close APNs sends with non-retryable apns/closed without opening zombie sessions", async () => {
		let factoryCalls = 0;
		const sessions: ScriptedSession[] = [];
		const sender = createApnsSender(apnsConfig, {
			timeoutMs: 10_000,
			clientFactory: () => {
				factoryCalls += 1;
				const s = new ScriptedSession(() => () => {
					// Never responds — stays in flight until close()
				});
				sessions.push(s);
				return s;
			},
		});

		const inFlight = sender.send(sampleApnsMsg);
		await sleep(20);
		expect(factoryCalls).toBe(1);

		sender.close?.();
		await expect(inFlight).rejects.toMatchObject({
			name: "ApnsError",
			code: "apns/closed",
		});
		expect(sessions[0]!.destroyCalls).toBe(1);

		// Post-close send rejects immediately without calling clientFactory
		await expect(sender.send(sampleApnsMsg)).rejects.toMatchObject({
			name: "ApnsError",
			code: "apns/closed",
		});
		expect(factoryCalls).toBe(1);
	});

	it("PushDispatcher.close() stops APNs retry and aborts retry sleep immediately without opening a zombie session", async () => {
		const t = await startRelay({ apns: apnsConfig }, { apns: null, fcm: null });
		relaysToClean.push(t);
		const dev = await pairDevice(t);
		await api(t, "PUT", "/v1/devices/me/push", dev.deviceToken, {
			fcmToken: "fcm-abort-test",
			apnsToken: "a".repeat(64),
			apnsEnvironment: "production",
			direct: false,
		});

		let apnsSessionsCreated = 0;
		const apnsSender = createApnsSender(apnsConfig, {
			timeoutMs: 10_000,
			clientFactory: () => {
				apnsSessionsCreated += 1;
				return new ScriptedSession(() => () => {
					// Holds stream open until close()
				});
			},
		});

		let fcmAttempts = 0;
		const fcmSender = {
			async send() {
				fcmAttempts += 1;
				throw new FcmError("messaging/server-unavailable", "retryable failure");
			},
		};

		const dispatcher = new PushDispatcher(() => t.relay.ctx, t.relay.log, fcmSender, apnsSender, {
			retryDelayMs: 10_000,
		});

		const started = Date.now();
		const pushPromise = dispatcher.test(dev.deviceId);
		await sleep(30);
		// Close while FCM is in its 10s retry sleep and APNs has an open in-flight HTTP/2 stream
		dispatcher.close();
		const results = await pushPromise;
		await dispatcher.drain(1_000);

		expect(Date.now() - started).toBeLessThan(1_000);
		expect(fcmAttempts).toBe(1);
		expect(apnsSessionsCreated).toBe(1);
		expect(results[0]).toMatchObject({ fcm: "failed", apns: "failed" });
	});

	it("caps APNs error response buffering at 8 KiB (S-03)", async () => {
		const sender = createApnsSender(apnsConfig, {
			timeoutMs: 5_000,
			clientFactory: () =>
				new ScriptedSession(() => (stream) => {
					stream.emit("response", { ":status": 500 });
					for (let i = 0; i < 32; i++) {
						stream.emit("data", Buffer.alloc(2048, "E"));
					}
					stream.emit("end");
					stream.emit("close");
				}),
		});

		try {
			await sender.send(sampleApnsMsg);
			expect.unreachable("expected APNs 500 to reject");
		} catch (err) {
			expect(err).toBeInstanceOf(ApnsError);
			const msg = (err as ApnsError).message;
			// "APNs HTTP 500: " prefix (15 bytes) + at most 8192 bytes of body
			expect(Buffer.byteLength(msg, "utf8")).toBeLessThanOrEqual(8192 + 32);
			expect(Buffer.byteLength(msg, "utf8")).toBeGreaterThanOrEqual(8192);
		} finally {
			sender.close?.();
		}
	});

	it("PushDispatcher.drain() waits for in-flight fan-out deliveries to complete", async () => {
		const t = await startRelay({}, { fcm: null, apns: null });
		relaysToClean.push(t);
		const dev = await pairDevice(t);
		await api(t, "PUT", "/v1/devices/me/push", dev.deviceToken, { fcmToken: "fcm-drain", direct: false });
		const machine = await pairMachine(t, "pc-drain");
		const agent = await connectAgent(t, machine, "sess-drain");

		let finished = false;
		const dispatcher = new PushDispatcher(
			() => t.relay.ctx,
			t.relay.log,
			{
				async send() {
					await sleep(80);
					finished = true;
				},
			},
			null,
		);

		dispatcher.settled(agent.agentId, "done");
		expect(finished).toBe(false);
		await dispatcher.drain(2_000);
		expect(finished).toBe(true);
		dispatcher.close();
		agent.client.close();
	});
});

describe("4R Push Hardening: C-07 (bounded concurrency, parallel FCM+APNs, timeout circuit breaker, FCM timeout)", () => {
	it("bounds concurrent deliveries via semaphore and drops oldest non-prompt push on pending queue overflow", async () => {
		const t = await startRelay({}, { fcm: null, apns: null });
		relaysToClean.push(t);
		const dev = await pairDevice(t);
		await api(t, "PUT", "/v1/devices/me/push", dev.deviceToken, { fcmToken: "fcm-sem", direct: false });
		const machine = await pairMachine(t, "pc-sem");
		const agent = await connectAgent(t, machine, "sess-sem");

		let inFlight = 0;
		let peakConcurrency = 0;
		const sentKinds: string[] = [];
		const releases: Array<() => void> = [];

		const dispatcher = new PushDispatcher(
			() => t.relay.ctx,
			t.relay.log,
			{
				async send(msg) {
					inFlight += 1;
					peakConcurrency = Math.max(peakConcurrency, inFlight);
					sentKinds.push(msg.data.k ?? "");
					await new Promise<void>((resolve) => releases.push(resolve));
					inFlight -= 1;
				},
			},
			null,
			{ maxConcurrency: 1, maxPending: 2, retryDelayMs: 0 },
		);

		// 1st push occupies the single active slot
		dispatcher.settled(agent.agentId, "first-active");
		await sleep(15);
		expect(inFlight).toBe(1);

		// Next 2 fill pending queue (both non-prompt)
		dispatcher.settled(agent.agentId, "queued-1");
		dispatcher.agentError(agent.agentId, "queued-2");
		await sleep(15);

		// 4th is a prompt: must evict oldest non-prompt ("queued-1") instead of dropping the prompt
		const p = promptBody(agent.agentId, { promptId: newMessageId(), danger: "high" });
		t.relay.ctx.repos.prompts.insert(agent.agentId, p, Date.now());
		const pRow = t.relay.ctx.repos.prompts.get(p.promptId)!;
		dispatcher.promptOpened(pRow);

		// Release active sends sequentially
		for (let i = 0; i < 4; i++) {
			await sleep(15);
			const next = releases.shift();
			if (next) next();
		}
		await dispatcher.drain(2_000);

		expect(peakConcurrency).toBe(1);
		// Active settled + queued error + prompt delivered; oldest queued settled was dropped
		expect(sentKinds).toEqual(["settled", "error", "prompt"]);
		dispatcher.close();
		agent.client.close();
	});

	it("runs FCM and APNs deliveries concurrently inside deliver() so slow FCM does not block APNs", async () => {
		const t = await startRelay({ apns: apnsConfig }, { fcm: null, apns: null });
		relaysToClean.push(t);
		const dev = await pairDevice(t);
		await api(t, "PUT", "/v1/devices/me/push", dev.deviceToken, {
			fcmToken: "fcm-slow",
			apnsToken: "c".repeat(64),
			apnsEnvironment: "production",
			direct: false,
		});

		let releaseFcm!: () => void;
		let apnsCompletedWhileFcmPending = false;
		let fcmPending = false;

		const dispatcher = new PushDispatcher(
			() => t.relay.ctx,
			t.relay.log,
			{
				async send() {
					fcmPending = true;
					await new Promise<void>((resolve) => {
						releaseFcm = resolve;
					});
					fcmPending = false;
				},
			},
			{
				async send() {
					await sleep(10);
					apnsCompletedWhileFcmPending = fcmPending;
				},
			},
			{ retryDelayMs: 0 },
		);

		const done = dispatcher.test(dev.deviceId);
		await sleep(50);
		expect(apnsCompletedWhileFcmPending).toBe(true);
		releaseFcm();
		const res = await done;
		expect(res[0]).toMatchObject({ fcm: "sent", apns: "sent" });
		dispatcher.close();
	});

	it("opens per-provider timeout circuit breaker after consecutive timeouts and recovers after cooldown", async () => {
		const t = await startRelay({ apns: apnsConfig }, { fcm: null, apns: null });
		relaysToClean.push(t);
		const dev = await pairDevice(t);
		await api(t, "PUT", "/v1/devices/me/push", dev.deviceToken, {
			fcmToken: "fcm-cb",
			apnsToken: "d".repeat(64),
			apnsEnvironment: "production",
			direct: false,
		});

		let now = 1_000_000;
		let fcmCalls = 0;
		let apnsCalls = 0;
		let fcmShouldTimeout = true;

		const dispatcher = new PushDispatcher(
			() => t.relay.ctx,
			t.relay.log,
			{
				async send() {
					fcmCalls += 1;
					if (fcmShouldTimeout) throw new FcmError("messaging/timeout", "timeout");
				},
			},
			{
				async send() {
					apnsCalls += 1;
				},
			},
			{
				retryDelayMs: 0,
				circuitBreakerThreshold: 2,
				circuitBreakerCooldownMs: 10_000,
				now: () => now,
			},
		);

		// Two consecutive FCM timeouts trip the FCM breaker (2 attempts each due to 1 retry = 4 calls)
		await dispatcher.test(dev.deviceId);
		await dispatcher.test(dev.deviceId);
		const callsAfterTrip = fcmCalls;
		expect(apnsCalls).toBe(2);

		// Third send must short-circuit FCM immediately while still delivering APNs
		const resOpen = await dispatcher.test(dev.deviceId);
		expect(fcmCalls).toBe(callsAfterTrip);
		expect(apnsCalls).toBe(3);
		expect(resOpen[0]).toMatchObject({ fcm: "failed", apns: "sent" });

		// After cooldown elapses, FCM is tried again and succeeds
		now += 10_001;
		fcmShouldTimeout = false;
		const resRecovered = await dispatcher.test(dev.deviceId);
		expect(fcmCalls).toBe(callsAfterTrip + 1);
		expect(resRecovered[0]).toMatchObject({ fcm: "sent", apns: "sent" });
		dispatcher.close();
	});

	it("runFcmSend clears timeout timer on completion and prevents unhandled rejection after timeout", async () => {
		const clearSpy = vi.spyOn(globalThis, "clearTimeout");
		await runFcmSend(async () => "ok", 5_000);
		expect(clearSpy).toHaveBeenCalled();
		clearSpy.mockRestore();

		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			await expect(
				runFcmSend(
					() =>
						new Promise((_, reject) => {
							setTimeout(() => reject(new Error("late sdk boom")), 40);
						}),
					15,
				),
			).rejects.toMatchObject({ name: "FcmError", code: "messaging/timeout" });
			await sleep(60);
			expect(unhandled).toHaveLength(0);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});
});

describe("4R Push Hardening: W-06 (promptCancelled set retention & resolved-prompt retry race)", () => {
	it("promptCancelled removes only cancelled targets and deletes the map entry only when empty", async () => {
		const t = await startRelay();
		relaysToClean.push(t);
		const devA = await pairDevice(t, "Dev A");
		const devB = await pairDevice(t, "Dev B");
		await api(t, "PUT", "/v1/devices/me/push", devA.deviceToken, { fcmToken: "fcm-a", direct: false });
		await api(t, "PUT", "/v1/devices/me/push", devB.deviceToken, { fcmToken: "fcm-b", direct: false });
		const machine = await pairMachine(t, "pc-cancel");
		const agent = await connectAgent(t, machine, "sess-cancel");

		const p = promptBody(agent.agentId);
		agent.client.send("prompt.open", p);
		await sleep(150);

		const map = (t.relay.ctx.dispatcher as unknown as { deliveredPromptDevices: Map<string, Set<string>> })
			.deliveredPromptDevices;
		expect(map.get(p.promptId)?.size).toBe(2);

		// Cancel excluding devA: only devB receives cancel, devA stays tracked
		t.relay.ctx.dispatcher.promptCancelled(p.promptId, devA.deviceId);
		await t.relay.ctx.dispatcher.drain(2_000);
		expect(t.fcm.sent.filter((m) => m.data.k === "cancel").map((m) => m.token)).toEqual(["fcm-b"]);
		expect([...(map.get(p.promptId) ?? [])]).toEqual([devA.deviceId]);

		// Cancel without exclude: devA receives cancel and map key is deleted (no empty Set retained)
		t.relay.ctx.dispatcher.promptCancelled(p.promptId);
		await t.relay.ctx.dispatcher.drain(2_000);
		expect(t.fcm.sent.filter((m) => m.data.k === "cancel").map((m) => m.token)).toEqual(["fcm-b", "fcm-a"]);
		expect(map.has(p.promptId)).toBe(false);
		agent.client.close();
	});

	it("does not retry a prompt push if the prompt was resolved before the retry executes", async () => {
		const t = await startRelay({}, { fcm: null, apns: null });
		relaysToClean.push(t);
		const dev = await pairDevice(t);
		await api(t, "PUT", "/v1/devices/me/push", dev.deviceToken, { fcmToken: "fcm-race", direct: false });
		const machine = await pairMachine(t, "pc-race");
		const agent = await connectAgent(t, machine, "sess-race");

		const p = promptBody(agent.agentId, { promptId: newMessageId(), danger: "high" });
		t.relay.ctx.repos.prompts.insert(agent.agentId, p, Date.now());
		const row = t.relay.ctx.repos.prompts.get(p.promptId)!;

		let attempts = 0;
		const dispatcher = new PushDispatcher(
			() => t.relay.ctx,
			t.relay.log,
			{
				async send() {
					attempts += 1;
					// Prompt resolves right as the first attempt fails transiently
					t.relay.ctx.repos.prompts.close(p.promptId, "resolved", "local", null, Date.now());
					throw new FcmError("messaging/server-unavailable", "transient");
				},
			},
			null,
			{ retryDelayMs: 40 },
		);

		dispatcher.promptOpened(row);
		await dispatcher.drain(2_000);
		expect(attempts).toBe(1);
		dispatcher.close();
		agent.client.close();
	});
});

describe("4R Push Hardening: W-11 (flushDirect skips revoked machine outbox rows)", () => {
	it("skips and acks queued prompt and settled outbox rows belonging to a revoked machine", async () => {
		const t = await startRelay();
		relaysToClean.push(t);
		const dev = await pairDevice(t);
		const revokedMachine = await pairMachine(t, "pc-revoked");
		const activeMachine = await pairMachine(t, "pc-active");
		const revokedAgent = await connectAgent(t, revokedMachine, "sess-rev");
		const activeAgent = await connectAgent(t, activeMachine, "sess-act");

		// Queue prompt + settled while device direct channel is offline
		const revokedPrompt = promptBody(revokedAgent.agentId, { promptId: newMessageId() });
		revokedAgent.client.send("prompt.open", revokedPrompt);
		revokedAgent.event({ type: "agent_settled", aborted: false });
		const activePrompt = promptBody(activeAgent.agentId, { promptId: newMessageId() });
		activeAgent.client.send("prompt.open", activePrompt);
		await sleep(150);

		// Revoke the machine while device is still offline
		t.relay.ctx.repos.machines.revoke(revokedMachine.machineId, Date.now());

		const delivered: Array<{ k: string; body: Record<string, unknown> }> = [];
		const flushed = t.relay.ctx.dispatcher.flushDirect(dev.deviceId, (env) => {
			const d = env.d as { k: string; body: Record<string, unknown> };
			delivered.push({ k: d.k, body: d.body });
			return true;
		});

		expect(flushed).toBe(1);
		expect(delivered).toHaveLength(1);
		expect(delivered[0]).toMatchObject({ k: "prompt", body: { promptId: activePrompt.promptId } });
		// Revoked machine's queued rows were acked as stale so only the active prompt remains unacked
		expect(t.relay.ctx.repos.outbox.pendingFor(dev.deviceId, Date.now())).toHaveLength(1);

		revokedAgent.client.close();
		activeAgent.client.close();
	});
});

describe("4R Push Hardening: S-02 (applyLegacyTrim title length guard)", () => {
	it("does not append an ellipsis to titles with length <= 120 when overflowing in applyLegacyTrim", () => {
		const body = {
			promptId: "p1",
			agentId: "a1",
			pushId: "0".repeat(26),
			machineId: "m1",
			kind: "select",
			category: "permission",
			title: "Short title",
			message: "a",
		};
		// 1 byte under serialized size triggers applyLegacyTrim: message ("a" -> "…") stays over maxBytes,
		// so the old code unconditionally appended "…" to title; clipBodyStrings then clips message ("…" -> "")
		// and leaves title completely untouched.
		const maxBytes = Buffer.byteLength(JSON.stringify(body)) - 1;
		const fitted = fitBody(body, maxBytes);
		expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(maxBytes);
		expect(fitted.title).toBe("Short title");
	});

	it("still truncates titles longer than 120 characters with an ellipsis when body overflows", () => {
		const longTitle = "T".repeat(200);
		const body = {
			promptId: "p1",
			agentId: "a1",
			pushId: "0".repeat(26),
			machineId: "m1",
			kind: "select",
			category: "permission",
			title: longTitle,
		};
		const fitted = fitBody(body, 280);
		expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(280);
		expect(fitted.title).toBe(`${"T".repeat(120)}…`);
	});
});
