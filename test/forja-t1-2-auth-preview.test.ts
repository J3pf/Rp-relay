import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { b64urlEncode, generateIdentity } from "@j3pf/rp-protocol";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hashToken } from "../src/auth/tokens.js";
import { parseConfig } from "../src/config.js";
import { buildHttp } from "../src/http/server.js";
import { Relay } from "../src/relay.js";
import { createLogger } from "../src/util/log.js";
import { hasProxyHeaders } from "../src/util/loopback.js";
import { LongPollRegistry } from "../src/ws/agentGateway.js";
import {
	api,
	Client,
	cleanup,
	connectAgent,
	connectApp,
	FakeApns,
	FakeFcm,
	newCode,
	pairDevice,
	pairMachine,
	startRelay,
	type TestRelay,
} from "./helpers.js";

const FAKE_SYNTHETIC_PUBKEY = `MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE${"A1b2C3d4E5f6G7h8I9j0".repeat(5)}`;

const activeRelays: TestRelay[] = [];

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
		backends: { herdr: "0.9.3", tmux: "3.4", wt: false, console: false },
		defaultBackend: "herdr",
		launchers: ["gentle-shell", "pi"],
		defaultLauncher: "gentle-shell",
	});
	await app.next("hosts.update");
	const { client: agent, agentId } = await connectAgent(t, m, "preview-t1-2");
	agent.send("agent.statuses", { items: { "rp:ports": "5173:vite" } });
	await app.next((e) => e.t === "agents.update" && (e.d as any).upsert?.[0]?.devPorts?.[0]?.port === 5173);

	const openId = app.send("host.preview.open", { machineId: m.machineId, agentId, port: 5173 });
	const openRes = await app.next((e) => e.re === openId);
	expect(openRes.t).toBe("host.preview.opened");
	const opened = openRes.d as { path: string; expiresAt: number };
	const token = opened.path.split("/")[2]!;
	return { dev, m, app, host, agent, agentId, token, expiresAt: opened.expiresAt };
}

describe("S5: Preview rate limit, open redirect, cookie/header hardening & params validation", () => {
	it("rate-limits notFoundHandler preview fallback requests", async () => {
		const t = await makeRelay();
		const longPoll = new LongPollRegistry(() => t.relay.ctx);
		const app = await buildHttp({
			config: t.config,
			log: createLogger("silent"),
			c: () => t.relay.ctx,
			longPoll,
		});
		try {
			const r1 = await app.inject({
				method: "GET",
				url: "/spa-fallback-probe",
				remoteAddress: "198.51.100.55",
			});
			expect(r1.statusCode).toBe(404);
			expect(r1.headers["x-ratelimit-limit"]).toBeDefined();
			expect(Number(r1.headers["x-ratelimit-remaining"])).toBe(599);

			// Exhaust the 600 req/min budget on notFoundHandler
			let lastStatus = r1.statusCode;
			for (let i = 0; i < 600; i++) {
				const res = await app.inject({
					method: "GET",
					url: "/spa-fallback-probe",
					remoteAddress: "198.51.100.55",
				});
				lastStatus = res.statusCode;
			}
			expect(lastStatus).toBe(429);
		} finally {
			longPoll.dispose();
			await app.close();
		}
	});

	it("drops all non-root-relative Location redirects in BOTH direct (/preview/:token/*) and fallback routes", async () => {
		const t = await makeRelay();
		const { app, host, agent, token } = await openPreviewSession(t);

		const maliciousLocations = [
			"https://evil.example/phish",
			"http://evil.example/phish",
			"javascript:alert(1)",
			"//evil.example/p",
			"/\\evil.example/p",
			"\\evil.example/p",
			"relative/no-leading-slash",
		];

		for (const loc of maliciousLocations) {
			const p = fetch(`${t.http}/preview/${token}/redir`, { redirect: "manual" });
			const req = await host.next("host.tunnel.http.req");
			host.send("host.tunnel.http.res", { status: 302, headers: { location: loc } }, { re: req.id });
			const res = await p;
			expect(res.status).toBe(302);
			expect(res.headers.get("location"), `direct ${loc}`).toBeNull();
		}

		for (const loc of maliciousLocations) {
			const p = fetch(`${t.http}/spa-redir`, {
				headers: { cookie: `__rp_preview=${token}` },
				redirect: "manual",
			});
			const req = await host.next("host.tunnel.http.req");
			host.send("host.tunnel.http.res", { status: 302, headers: { location: loc } }, { re: req.id });
			const res = await p;
			expect(res.status).toBe(302);
			expect(res.headers.get("location"), `fallback ${loc}`).toBeNull();
		}

		// Legitimate root-relative redirect still rewrites on direct and preserves on fallback
		const okDirect = fetch(`${t.http}/preview/${token}/redir`, { redirect: "manual" });
		const okDirectReq = await host.next("host.tunnel.http.req");
		host.send("host.tunnel.http.res", { status: 302, headers: { location: "/ok?x=1" } }, { re: okDirectReq.id });
		expect((await okDirect).headers.get("location")).toBe(`/preview/${token}/ok?x=1`);

		host.close();
		agent.close();
		app.close();
	});

	it("clamps preview cookie Max-Age to remaining session TTL and clears cookie on 404 fallback", async () => {
		const t = await makeRelay();
		const { app, host, agent, token, expiresAt } = await openPreviewSession(t);

		// Advance clock so only ~300 seconds remain on the 15-minute session
		const tenMinLater = expiresAt - 300_000;
		const nowSpy = vi.spyOn(Date, "now").mockReturnValue(tenMinLater);
		try {
			const p = fetch(`${t.http}/preview/${token}/`);
			const req = await host.next("host.tunnel.http.req");
			host.send(
				"host.tunnel.http.res",
				{ status: 200, headers: { "content-type": "text/plain" }, bodyBase64: Buffer.from("ok").toString("base64") },
				{ re: req.id },
			);
			const res = await p;
			expect(res.status).toBe(200);
			const setCookie = res.headers.get("set-cookie") ?? "";
			const maxAgeMatch = /Max-Age=(\d+)/.exec(setCookie);
			expect(maxAgeMatch).toBeTruthy();
			const maxAge = Number(maxAgeMatch![1]);
			expect(maxAge).toBeLessThanOrEqual(300);
			expect(maxAge).toBeGreaterThanOrEqual(295);
		} finally {
			nowSpy.mockRestore();
		}

		// Unknown / expired token on GET fallback returns 404 and clears __rp_preview cookie
		const unknownToken = "f".repeat(64);
		const expiredGet = await fetch(`${t.http}/assets/app.js`, {
			headers: { cookie: `__rp_preview=${unknownToken}` },
		});
		expect(expiredGet.status).toBe(404);
		const clearCookieGet = expiredGet.headers.get("set-cookie") ?? "";
		expect(clearCookieGet).toContain("__rp_preview=;");
		expect(clearCookieGet).toContain("Max-Age=0");
		expect(clearCookieGet).toContain("HttpOnly");
		expect(clearCookieGet).toContain("SameSite=Lax");

		// Mutating POST fallback with invalid token also returns 404 and clears cookie
		const expiredPost = await fetch(`${t.http}/api/submit`, {
			method: "POST",
			headers: { cookie: `__rp_preview=${unknownToken}`, origin: t.http },
			body: "x=1",
		});
		expect(expiredPost.status).toBe(404);
		const clearCookiePost = expiredPost.headers.get("set-cookie") ?? "";
		expect(clearCookiePost).toContain("__rp_preview=;");
		expect(clearCookiePost).toContain("Max-Age=0");

		host.close();
		agent.close();
		app.close();
	});

	it("guards invalid upstream headers and maps 1xx upstream status codes to 502", async () => {
		const t = await makeRelay();
		const { app, host, agent, token } = await openPreviewSession(t);

		// Invalid upstream header names/values must not crash with 500
		const hdrPromise = fetch(`${t.http}/preview/${token}/headers`);
		const hdrReq = await host.next("host.tunnel.http.req");
		host.send(
			"host.tunnel.http.res",
			{
				status: 200,
				headers: {
					"x-bad\r\nname": "val",
					"x-bad-val": "line1\r\nInjected: yes",
					"x-valid": "hello",
				},
				bodyBase64: Buffer.from("safe").toString("base64"),
			},
			{ re: hdrReq.id },
		);
		const hdrRes = await hdrPromise;
		expect(hdrRes.status).toBe(200);
		expect(hdrRes.headers.get("x-valid")).toBe("hello");
		expect(hdrRes.headers.get("injected")).toBeNull();
		expect(await hdrRes.text()).toBe("safe");

		// Upstream 1xx status maps to 502
		for (const status of [100, 101, 103]) {
			const p = fetch(`${t.http}/preview/${token}/informational`);
			const req = await host.next("host.tunnel.http.req");
			host.send("host.tunnel.http.res", { status, headers: {} }, { re: req.id });
			const res = await p;
			expect(res.status, `status ${status}`).toBe(502);
		}

		host.close();
		agent.close();
		app.close();
	});

	it("enforces TypeBox params validation on /preview/:token* and tightened IdParams", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);

		expect((await fetch(`${t.http}/preview/not-hex-token`)).status).toBe(400);
		expect((await fetch(`${t.http}/preview/not-hex-token/foo`)).status).toBe(400);

		const overlongId = "a".repeat(65);
		expect((await api(t, "DELETE", `/v1/devices/${overlongId}`, dev.deviceToken)).status).toBe(400);
		expect((await api(t, "DELETE", `/v1/machines/${overlongId}`, dev.deviceToken)).status).toBe(400);
		expect((await api(t, "PATCH", `/v1/machines/${overlongId}`, dev.deviceToken, { name: "x" })).status).toBe(400);
	});
});

describe("S6: Revocation cleanup, admin limiter, P-256 SPKI validation, pairing & audit logs", () => {
	it("revokeDevice cleans unused pairing codes, blob device grants, push outbox, and preview sessions", async () => {
		const t = await makeRelay();
		const { dev, m, app, host, agent, token } = await openPreviewSession(t);
		const otherDev = await pairDevice(t, "Other");

		// Unused pairing code created by dev + another created by otherDev
		const devCode = t.relay.ctx.pairing.createCode("machine", dev.deviceId);
		const otherCode = t.relay.ctx.pairing.createCode("machine", otherDev.deviceId);

		// Blob device grants for dev and otherDev
		const now = Date.now();
		t.relay.ctx.repos.blobs.insert({
			id: "blob-t1-2",
			sha256: "a".repeat(64),
			name: "file.txt",
			mime: "text/plain",
			size: 10,
			uploaded_by: `machine:${m.machineId}`,
			created_at: now,
			expires_at: now + 60_000,
		});
		t.relay.ctx.repos.blobs.grantDevice("blob-t1-2", dev.deviceId);
		t.relay.ctx.repos.blobs.grantDevice("blob-t1-2", otherDev.deviceId);

		// Push outbox entries for dev and otherDev
		t.relay.ctx.repos.outbox.insert({
			push_id: "push-dev-1",
			device_id: dev.deviceId,
			kind: "prompt",
			ref_id: "p-1",
			body: "{}",
			created_at: now,
			expires_at: now + 60_000,
		});
		t.relay.ctx.repos.outbox.insert({
			push_id: "push-other-1",
			device_id: otherDev.deviceId,
			kind: "prompt",
			ref_id: "p-1",
			body: "{}",
			created_at: now,
			expires_at: now + 60_000,
		});

		expect(t.relay.ctx.entities.revokeDevice(dev.deviceId, `device:${otherDev.deviceId}`)).toBe(true);

		// Unused pairing code by revoked device is deleted; other device's code remains usable
		expect(t.relay.ctx.repos.pairing.consume(hashToken(devCode.code), "machine", Date.now())).toBeUndefined();
		expect(t.relay.ctx.repos.pairing.consume(hashToken(otherCode.code), "machine", Date.now())).toBeDefined();

		// Blob device grants & outbox purged for revoked device only
		expect(t.relay.ctx.repos.blobs.grantedToDevice("blob-t1-2", dev.deviceId)).toBe(false);
		expect(t.relay.ctx.repos.blobs.grantedToDevice("blob-t1-2", otherDev.deviceId)).toBe(true);
		expect(t.relay.ctx.repos.outbox.pendingFor(dev.deviceId, now)).toHaveLength(0);
		expect(t.relay.ctx.repos.outbox.pendingFor(otherDev.deviceId, now)).toHaveLength(1);

		// Preview session was eagerly evicted from PreviewService memory
		expect((t.relay.ctx.preview as unknown as { sessions: Map<string, unknown> }).sessions.has(token)).toBe(false);

		host.close();
		agent.close();
		app.close();
	});

	it("revokeMachine revokes machine & device blob grants and eagerly evicts preview sessions", async () => {
		const t = await makeRelay();
		const { dev, m, app, host, agent, token } = await openPreviewSession(t);
		const now = Date.now();

		// Blob uploaded by device and granted to machine
		t.relay.ctx.repos.blobs.insert({
			id: "blob-to-machine",
			sha256: "b".repeat(64),
			name: "in.txt",
			mime: "text/plain",
			size: 5,
			uploaded_by: `device:${dev.deviceId}`,
			created_at: now,
			expires_at: now + 60_000,
		});
		t.relay.ctx.repos.blobs.grant("blob-to-machine", m.machineId);

		// Blob uploaded by machine and granted to device
		t.relay.ctx.repos.blobs.insert({
			id: "blob-from-machine",
			sha256: "c".repeat(64),
			name: "out.txt",
			mime: "text/plain",
			size: 5,
			uploaded_by: `machine:${m.machineId}`,
			created_at: now,
			expires_at: now + 60_000,
		});
		t.relay.ctx.repos.blobs.grantDevice("blob-from-machine", dev.deviceId);

		expect(t.relay.ctx.entities.revokeMachine(m.machineId, "admin")).toBe(true);
		expect(t.relay.ctx.repos.blobs.granted("blob-to-machine", m.machineId)).toBe(false);
		expect(t.relay.ctx.repos.blobs.grantedToDevice("blob-from-machine", dev.deviceId)).toBe(false);
		expect((t.relay.ctx.preview as unknown as { sessions: Map<string, unknown> }).sessions.has(token)).toBe(false);

		host.close();
		agent.close();
		app.close();
	});

	it("uses a single loopback-wide admin failed-attempt counter and blocks extended proxy headers", async () => {
		for (const header of ["x-forwarded-host", "x-forwarded-proto", "via", "cf-ray"]) {
			expect(hasProxyHeaders({ [header]: "val" }), header).toBe(true);
		}

		const t = await makeRelay();
		const token = readFileSync(`${t.dir}/admin.token`, "utf8").trim();
		const longPoll = new LongPollRegistry(() => t.relay.ctx);
		const app = await buildHttp({
			config: t.config,
			log: createLogger("silent"),
			c: () => t.relay.ctx,
			longPoll,
		});
		try {
			// Extended proxy headers are rejected on /admin/status
			for (const header of ["x-forwarded-host", "x-forwarded-proto", "via", "cf-ray"]) {
				const res = await app.inject({
					method: "GET",
					url: "/admin/status",
					remoteAddress: "127.0.0.1",
					headers: { authorization: `Bearer ${token}`, [header]: "proxy.example" },
				});
				expect(res.statusCode, header).toBe(401);
			}

			// Cycling distinct loopback IPs shares a single loopback-wide counter (no bypass / no .clear())
			for (let i = 1; i <= 10; i++) {
				const bad = await app.inject({
					method: "GET",
					url: "/admin/status",
					remoteAddress: `127.0.0.${i}`,
					headers: { authorization: "Bearer wrong-token" },
				});
				expect(bad.statusCode).toBe(401);
			}
			const locked = await app.inject({
				method: "GET",
				url: "/admin/status",
				remoteAddress: "127.0.1.99",
				headers: { authorization: `Bearer ${token}` },
			});
			expect(locked.statusCode).toBe(429);
			expect(locked.json()).toMatchObject({ error: { code: "rate_limited" } });
		} finally {
			longPoll.dispose();
			await app.close();
		}
	});

	it("validates P-256 SPKI DER pubkeys in PairingService and rejects synthetic/non-P-256 keys without consuming codes", async () => {
		const t = await makeRelay();
		const validId = await generateIdentity();

		// P-384 SPKI DER (wrong curve)
		const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
		const p384Pub = b64urlEncode(new Uint8Array(p384.publicKey.export({ format: "der", type: "spki" }) as Buffer));

		// Synthetic base64url string matching PubKey regex length
		const devCode = newCode(t, "device");
		const badDevSynthetic = await api(t, "POST", "/v1/pair/device", null, {
			code: devCode,
			name: "Bad Synthetic",
			pubkey: FAKE_SYNTHETIC_PUBKEY,
		});
		expect(badDevSynthetic.status).toBe(400);

		const badDevCurve = await api(t, "POST", "/v1/pair/device", null, {
			code: devCode,
			name: "Bad P384",
			pubkey: p384Pub,
		});
		expect(badDevCurve.status).toBe(400);

		// Code was NOT consumed by invalid pubkey rejections; valid P-256 pubkey succeeds
		const okDev = await api(t, "POST", "/v1/pair/device", null, {
			code: devCode,
			name: "Good P256",
			pubkey: validId.pubkey,
		});
		expect(okDev.status).toBe(200);

		// Same checks for pairMachine
		const machCode = newCode(t, "machine");
		const badMachSynthetic = await api(t, "POST", "/v1/pair/machine", null, {
			code: machCode,
			hostname: "box",
			pubkey: FAKE_SYNTHETIC_PUBKEY,
		});
		expect(badMachSynthetic.status).toBe(400);

		const badMachCurve = await api(t, "POST", "/v1/pair/machine", null, {
			code: machCode,
			hostname: "box",
			pubkey: p384Pub,
		});
		expect(badMachCurve.status).toBe(400);

		const okMach = await api(t, "POST", "/v1/pair/machine", null, {
			code: machCode,
			hostname: "box",
			pubkey: validId.pubkey,
		});
		expect(okMach.status).toBe(200);
	});

	it("aligns pair/codes and admin/machines schemas, ignores blank metadata, rolls back tx on insert failure, and broadcasts machines.update on pairMachine", async () => {
		const t = await makeRelay({ limits: { pairAttemptsPerMinute: 30 } });
		const dev = await pairDevice(t);
		const { client: app } = await connectApp(t, dev);

		// POST /v1/pair/codes schema bounds: name 1..80, context 1..40
		expect((await api(t, "POST", "/v1/pair/codes", dev.deviceToken, { name: "" })).status).toBe(400);
		expect((await api(t, "POST", "/v1/pair/codes", dev.deviceToken, { name: "a".repeat(81) })).status).toBe(400);
		expect((await api(t, "POST", "/v1/pair/codes", dev.deviceToken, { context: "" })).status).toBe(400);
		expect((await api(t, "POST", "/v1/pair/codes", dev.deviceToken, { context: "c".repeat(41) })).status).toBe(400);
		const okCodeRes = await api(t, "POST", "/v1/pair/codes", dev.deviceToken, {
			name: "  Meta Name  ",
			context: "  work  ",
		});
		expect(okCodeRes.status).toBe(200);

		// Blank whitespace req.name / req.context falls back to trimmed meta
		const pairRes = await api(t, "POST", "/v1/pair/machine", null, {
			code: okCodeRes.json.code,
			hostname: "fallback-host",
			name: "   ",
			context: "   ",
		});
		expect(pairRes.status).toBe(200);
		const row = t.relay.ctx.repos.machines.get(pairRes.json.machineId)!;
		expect(row.name).toBe("Meta Name");
		expect(row.context).toBe("work");

		// Connected foreground app received machines.update broadcast on pairMachine
		const update = await app.next(
			(e) => e.t === "machines.update" && (e.d as any).upsert?.some((m: any) => m.machineId === pairRes.json.machineId),
		);
		expect((update.d as any).upsert[0]).toMatchObject({
			machineId: pairRes.json.machineId,
			name: "Meta Name",
			context: "work",
		});

		// Blank meta + blank req falls back to hostname and "personal"
		const blankMetaCode = newCode(t, "machine", { name: "   ", context: "   " });
		const pairBlank = await api(t, "POST", "/v1/pair/machine", null, {
			code: blankMetaCode,
			hostname: "host-default",
			name: "  ",
			context: "  ",
		});
		expect(pairBlank.status).toBe(200);
		const blankRow = t.relay.ctx.repos.machines.get(pairBlank.json.machineId)!;
		expect(blankRow.name).toBe("host-default");
		expect(blankRow.context).toBe("personal");

		// Admin machine patch enforces aligned bounds (name 1..80, context 1..40, id 1..64)
		const adminToken = readFileSync(`${t.dir}/admin.token`, "utf8").trim();
		expect((await api(t, "POST", `/admin/machines/${row.id}`, adminToken, { name: "" })).status).toBe(400);
		expect((await api(t, "POST", `/admin/machines/${row.id}`, adminToken, { name: "n".repeat(81) })).status).toBe(400);
		expect((await api(t, "POST", `/admin/machines/${row.id}`, adminToken, { context: "c".repeat(41) })).status).toBe(
			400,
		);
		expect((await api(t, "POST", `/admin/machines/${"x".repeat(65)}`, adminToken, { name: "ok" })).status).toBe(400);

		// Transactional rollback on insert failure preserves pairing code
		const txDevCode = newCode(t, "device");
		const devInsertSpy = vi.spyOn(t.relay.ctx.repos.devices, "insert").mockImplementationOnce(() => {
			throw new Error("simulated insert error");
		});
		expect(() => t.relay.ctx.pairing.pairDevice({ code: txDevCode, name: "Rollback Dev" })).toThrow(
			"simulated insert error",
		);
		devInsertSpy.mockRestore();
		// Code must still be unused and work now
		expect(t.relay.ctx.pairing.pairDevice({ code: txDevCode, name: "Recovered Dev" }).deviceId).toBeTruthy();

		const txMachCode = newCode(t, "machine");
		const machInsertSpy = vi.spyOn(t.relay.ctx.repos.machines, "insert").mockImplementationOnce(() => {
			throw new Error("simulated machine insert error");
		});
		expect(() => t.relay.ctx.pairing.pairMachine({ code: txMachCode, hostname: "rollback-box" })).toThrow(
			"simulated machine insert error",
		);
		machInsertSpy.mockRestore();
		expect(t.relay.ctx.pairing.pairMachine({ code: txMachCode, hostname: "recovered-box" }).machineId).toBeTruthy();

		app.close();
	});

	it("normalizes fcmToken='' to null, preserves APNs contract, and rate-limits POST /v1/devices/me/push-test", async () => {
		const t = await makeRelay();
		const dev = await pairDevice(t);

		// Set FCM + APNs sandbox
		expect(
			(
				await api(t, "PUT", "/v1/devices/me/push", dev.deviceToken, {
					fcmToken: "fcm-tok-1",
					apnsToken: "a".repeat(64),
					apnsEnvironment: "sandbox",
					direct: true,
				})
			).status,
		).toBe(200);

		// fcmToken: "" clears fcm_token while preserving apnsToken & apnsEnvironment
		expect(
			(
				await api(t, "PUT", "/v1/devices/me/push", dev.deviceToken, {
					fcmToken: "",
					direct: true,
				})
			).status,
		).toBe(200);
		const listed = await api(t, "GET", "/v1/devices", dev.deviceToken);
		expect(listed.json.devices[0]).toMatchObject({ fcm: false, apns: true, apnsEnvironment: "sandbox" });

		// POST /v1/devices/me/push-test is rate-limited at 10 req/min
		for (let i = 0; i < 10; i++) {
			const res = await api(t, "POST", "/v1/devices/me/push-test", dev.deviceToken);
			expect(res.status, `push-test #${i + 1}`).toBe(200);
		}
		const limited = await api(t, "POST", "/v1/devices/me/push-test", dev.deviceToken);
		expect(limited.status).toBe(429);
		expect(limited.json).toMatchObject({ error: { code: "rate_limited" } });
	});

	it("batches EntityService.patchMachine() into a single agents.update frame and reports connected devices via Set", async () => {
		const t = await makeRelay();
		const dev1 = await pairDevice(t, "Phone 1");
		const dev2 = await pairDevice(t, "Phone 2");
		const m = await pairMachine(t, "batch-box");
		const { client: app } = await connectApp(t, dev1);

		// Connect 4 agents on the same machine
		const agents = [];
		for (let i = 0; i < 4; i++) {
			agents.push(await connectAgent(t, m, `batch-s-${i}`));
		}
		// Drain initial connect frames
		await new Promise((r) => setTimeout(r, 80));
		const startIdx = app.msgs.length;

		// Patch machine name -> expect ONE machines.update and ONE batched agents.update with all 4 agents
		const patchRes = await api(t, "PATCH", `/v1/machines/${m.machineId}`, dev1.deviceToken, {
			name: "Renamed Batch Box",
		});
		expect(patchRes.status).toBe(200);

		const mUpd = await app.next(
			(e) => e.t === "machines.update" && (e.d as any).upsert?.[0]?.name === "Renamed Batch Box",
		);
		expect((mUpd.d as any).upsert[0]?.name).toBe("Renamed Batch Box");

		const aUpd = await app.next(
			(e) =>
				e.t === "agents.update" &&
				((e.d as any).upsert as Array<{ machineName: string }>)?.some((a) => a.machineName === "Renamed Batch Box"),
		);
		const upserted = (aUpd.d as any).upsert as Array<{ agentId: string; machineName: string }>;
		expect(upserted).toHaveLength(4);
		expect(upserted.every((a) => a.machineName === "Renamed Batch Box")).toBe(true);

		// No extra agents.update frames should arrive
		await new Promise((r) => setTimeout(r, 50));
		const afterPatchAgentUpdates = app.msgs.slice(startIdx).filter((e) => e.t === "agents.update");
		expect(afterPatchAgentUpdates).toHaveLength(1);

		// GET /v1/devices accurately reports connected status
		const devsRes = await api(t, "GET", "/v1/devices", dev1.deviceToken);
		expect(devsRes.status).toBe(200);
		const d1 = devsRes.json.devices.find((d: any) => d.deviceId === dev1.deviceId);
		const d2 = devsRes.json.devices.find((d: any) => d.deviceId === dev2.deviceId);
		expect(d1?.connected).toBe(true);
		expect(d2?.connected).toBe(false);

		for (const a of agents) a.client.close();
		app.close();
	});

	it("emits structured audit logs for pairing, code creation, revocation, admin actions/failures, and preview open", async () => {
		const records: Array<Record<string, unknown>> = [];
		const stream = new Writable({
			write(chunk, _enc, cb) {
				for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
					try {
						records.push(JSON.parse(line) as Record<string, unknown>);
					} catch {
						// ignore non-json
					}
				}
				cb();
			},
		});
		const log = pino({ level: "info" }, stream);
		const dir = mkdtempSync(join(tmpdir(), "rp-relay-audit-"));
		const fcm = new FakeFcm();
		const apns = new FakeApns();
		const config = parseConfig(
			{
				dataDir: dir,
				listen: { host: "127.0.0.1", port: 0 },
				publicUrl: "http://127.0.0.1",
				relayName: "Test",
				logLevel: "info",
				backup: { enabled: false },
				limits: { pairAttemptsPerMinute: 1000 },
			},
			{},
		);
		const relay = await Relay.create({ config, log, fcmSender: fcm, apnsSender: apns, noTimers: true });
		await relay.start();
		const t: TestRelay = {
			relay,
			dir,
			config,
			fcm,
			apns,
			http: relay.baseUrl,
			ws: relay.wsUrl,
			async stop() {
				await relay.stop();
			},
			async restart() {
				throw new Error("not used");
			},
		};
		activeRelays.push(t);
		const dev = await pairDevice(t, "Audit Phone");
		// Failed device pair
		await api(t, "POST", "/v1/pair/device", null, { code: "ZZZZZZZZ", name: "Bad" });
		// Code creation
		const codeRes = await api(t, "POST", "/v1/pair/codes", dev.deviceToken, { name: "Audit PC" });
		expect(codeRes.status).toBe(200);
		// Machine pair
		const machRes = await api(t, "POST", "/v1/pair/machine", null, {
			code: codeRes.json.code,
			hostname: "audit-host",
		});
		expect(machRes.status).toBe(200);
		const m = { machineId: machRes.json.machineId as string, machineToken: machRes.json.machineToken as string };

		// Open preview
		const { client: app } = await connectApp(t, dev);
		const host = await Client.connect(`${t.ws}/ws/host`, m.machineToken);
		host.send("host.hello", {
			machineId: m.machineId,
			hostname: "audit-host",
			roots: ["/tmp"],
			backends: { herdr: "0.9.3", tmux: "3.4", wt: false, console: false },
			defaultBackend: "herdr",
			launchers: ["gentle-shell", "pi"],
			defaultLauncher: "gentle-shell",
		});
		await app.next("hosts.update");
		const { client: agent, agentId } = await connectAgent(t, m, "audit-sess");
		agent.send("agent.statuses", { items: { "rp:ports": "5173:vite" } });
		await app.next((e) => e.t === "agents.update" && (e.d as any).upsert?.[0]?.devPorts?.[0]?.port === 5173);
		const openReq = app.send("host.preview.open", { machineId: m.machineId, agentId, port: 5173 });
		const openRes = await app.next((e) => e.re === openReq);
		const previewToken = (openRes.d as { path: string }).path.split("/")[2]!;

		// Admin auth failure + admin machine patch + revocations
		const adminToken = readFileSync(`${t.dir}/admin.token`, "utf8").trim();
		await api(t, "GET", "/admin/status", "wrong-token");
		await api(t, "POST", `/admin/machines/${m.machineId}`, adminToken, { name: "Audited PC" });
		await api(t, "POST", "/admin/revoke", adminToken, { kind: "machine", id: m.machineId });
		await api(t, "DELETE", `/v1/devices/${dev.deviceId}`, dev.deviceToken);

		const audits = records.map((r) => r.audit).filter((a): a is string => typeof a === "string");
		expect(audits).toContain("pair.code_created");
		expect(audits).toContain("pair.device_succeeded");
		expect(audits).toContain("pair.device_failed");
		expect(audits).toContain("pair.machine_succeeded");
		expect(audits).toContain("preview.opened");
		expect(audits).toContain("admin.auth_failed");
		expect(audits).toContain("admin.machine_patched");
		expect(audits).toContain("machine.revoked");
		expect(audits).toContain("device.revoked");

		// Revocation logs include actor & targetId
		const machineRevLog = records.find((r) => r.audit === "machine.revoked");
		expect(machineRevLog).toMatchObject({ actor: "admin", targetId: m.machineId });
		const devRevLog = records.find((r) => r.audit === "device.revoked");
		expect(devRevLog).toMatchObject({ actor: `device:${dev.deviceId}`, targetId: dev.deviceId });

		// Preview audit log must NOT leak the secret preview token
		expect(JSON.stringify(records)).not.toContain(previewToken);

		host.close();
		agent.close();
		app.close();
	});
});
