import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	Client,
	cleanup,
	connectAgent,
	connectApp,
	pairDevice,
	pairMachine,
	startRelay,
	type TestRelay,
} from "./helpers.js";

let t: TestRelay;
beforeEach(async () => {
	t = await startRelay();
});
afterEach(async () => {
	await t.stop();
	cleanup(t);
});

async function connectHost(m: { machineId: string; machineToken: string }) {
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
	return host;
}

describe("remote localhost dev-server preview tunnel", () => {
	it("opens preview only for active agent devPorts, proxies HTTP over host WS, and enforces live security checks", async () => {
		const dev = await pairDevice(t);
		const m = await pairMachine(t);
		const { client: app } = await connectApp(t, dev);
		const host = await connectHost(m);
		await app.next("hosts.update");
		const { client: agent, agentId } = await connectAgent(t, m, "preview-s1");

		// Publish devPort 5173 via rp:ports
		agent.send("agent.statuses", { items: { "rp:ports": "5173:vite" } });
		await app.next((e) => e.t === "agents.update" && (e.d as any).upsert?.[0]?.devPorts?.[0]?.port === 5173);

		// Arbitrary non-devPort must be rejected (anti-SSRF)
		const badPortReqId = app.send("host.preview.open", { machineId: m.machineId, agentId, port: 22 });
		const badPortRes = await app.next((e) => e.re === badPortReqId);
		expect(badPortRes.t).toBe("error");
		expect((badPortRes.d as any).code).toBe("bad_request");

		// Allowed devPort 5173 succeeds and returns ephemeral preview path
		const okReqId = app.send("host.preview.open", { machineId: m.machineId, agentId, port: 5173 });
		const okRes = await app.next((e) => e.re === okReqId);
		expect(okRes.t).toBe("host.preview.opened");
		const opened = okRes.d as { url: string; path: string; port: number; expiresAt: number };
		expect(opened.port).toBe(5173);
		expect(opened.path).toMatch(/^\/preview\/[0-9a-f]{64}\/$/);
		// Default test relay uses loopback publicUrl (http://127.0.0.1), so url must be emitted relative.
		expect(opened.url).toBe(opened.path);
		const token = opened.path.split("/")[2]!;

		// Issue HTTP request through /preview/:token/api/echo?x=1 and answer from mock host
		const fetchPromise = fetch(`${t.http}/preview/${token}/api/echo?x=1`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer should-be-stripped",
				cookie: "session=should-be-stripped",
			},
			body: JSON.stringify({ hello: "world" }),
			redirect: "manual",
		});

		const hostTunnelReq = await host.next("host.tunnel.http.req");
		const reqBody = hostTunnelReq.d as {
			port: number;
			method: string;
			path: string;
			headers: Record<string, string>;
			bodyBase64?: string;
		};
		expect(reqBody.port).toBe(5173);
		expect(reqBody.method).toBe("POST");
		expect(reqBody.path).toBe("/api/echo?x=1");
		expect(reqBody.headers.authorization).toBeUndefined();
		expect(reqBody.headers.cookie).toBeUndefined();
		expect(Buffer.from(reqBody.bodyBase64!, "base64").toString("utf8")).toBe('{"hello":"world"}');

		host.send(
			"host.tunnel.http.res",
			{
				status: 302,
				headers: {
					"content-type": "text/plain",
					location: "/dashboard",
					"cache-control": "public, max-age=3600",
					"referrer-policy": "unsafe-url",
					"x-robots-tag": "index, follow",
					"set-cookie": "evil=1; Path=/",
				},
				bodyBase64: Buffer.from("redirecting").toString("base64"),
			},
			{ re: hostTunnelReq.id },
		);

		const httpRes = await fetchPromise;
		expect(httpRes.status).toBe(302);
		expect(httpRes.headers.get("location")).toBe(`/preview/${token}/dashboard`);
		expect(httpRes.headers.get("x-robots-tag")).toBe("noindex, nofollow");
		expect(httpRes.headers.get("cache-control")).toBe("no-store");
		expect(httpRes.headers.get("referrer-policy")).toBe("no-referrer");
		const setCookieHeader = httpRes.headers.get("set-cookie") ?? "";
		expect(setCookieHeader).toContain(`__rp_preview=${token}`);
		expect(setCookieHeader).not.toContain("evil");
		expect(await httpRes.text()).toBe("redirecting");

		// Closing port dynamically invalidates tunnel access
		agent.send("agent.statuses", { items: { "rp:ports": "" } });
		await app.next((e) => e.t === "agents.update" && !(e.d as any).upsert?.[0]?.devPorts?.length);
		const closedPortRes = await fetch(`${t.http}/preview/${token}/`);
		expect(closedPortRes.status).toBe(404);

		// Re-open port, then test expiry returns 404 via clock advancement
		agent.send("agent.statuses", { items: { "rp:ports": "5173:vite" } });
		await app.next((e) => e.t === "agents.update" && (e.d as any).upsert?.[0]?.devPorts?.[0]?.port === 5173);
		const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60_000);
		try {
			const expiredRes = await fetch(`${t.http}/preview/${token}/`);
			expect(expiredRes.status).toBe(404);
		} finally {
			nowSpy.mockRestore();
		}

		// Revoked device is dynamically blocked even on a fresh token
		const req2 = app.send("host.preview.open", { machineId: m.machineId, agentId, port: 5173 });
		const res2 = await app.next((e) => e.re === req2);
		const token2 = (res2.d as { path: string }).path.split("/")[2]!;
		t.relay.ctx.repos.devices.revoke(dev.deviceId, Date.now());
		const revokedRes = await fetch(`${t.http}/preview/${token2}/`);
		expect(revokedRes.status).toBe(404);

		host.close();
		agent.close();
		app.close();
	});

	it("rejects preview open on redacted agents", async () => {
		const dev = await pairDevice(t);
		const m = await pairMachine(t);
		const { client: app } = await connectApp(t, dev);
		const host = await connectHost(m);
		await app.next("hosts.update");
		const { client: agent, agentId } = await connectAgent(t, m, "redacted-s1", { redacted: true });

		agent.send("agent.statuses", { items: { "rp:ports": "3000:next" } });
		const reqId = app.send("host.preview.open", { machineId: m.machineId, agentId, port: 3000 });
		const res = await app.next((e) => e.re === reqId);
		expect(res.t).toBe("error");
		expect((res.d as any).code).toBe("bad_request");

		host.close();
		agent.close();
		app.close();
	});

	it("emits relative url for loopback publicUrl and absolute url for public relay hosts", async () => {
		for (const pubUrl of ["http://localhost:8787", "http://[::1]:8787/"]) {
			const localRelay = await startRelay({ publicUrl: pubUrl });
			try {
				const dev = await pairDevice(localRelay);
				const m = await pairMachine(localRelay);
				const { client: app } = await connectApp(localRelay, dev);
				const host = await Client.connect(`${localRelay.ws}/ws/host`, m.machineToken);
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
				const { client: agent, agentId } = await connectAgent(localRelay, m, "loopback-s1");
				agent.send("agent.statuses", { items: { "rp:ports": "5173:vite" } });
				await app.next((e) => e.t === "agents.update" && (e.d as any).upsert?.[0]?.devPorts?.[0]?.port === 5173);

				const reqId = app.send("host.preview.open", { machineId: m.machineId, agentId, port: 5173 });
				const res = await app.next((e) => e.re === reqId);
				expect(res.t).toBe("host.preview.opened");
				const opened = res.d as { url: string; path: string };
				expect(opened.url).toBe(opened.path);

				host.close();
				agent.close();
				app.close();
			} finally {
				await localRelay.stop();
				cleanup(localRelay);
			}
		}

		const publicRelay = await startRelay({ publicUrl: "https://relay.example.com/" });
		try {
			const dev = await pairDevice(publicRelay);
			const m = await pairMachine(publicRelay);
			const { client: app } = await connectApp(publicRelay, dev);
			const host = await Client.connect(`${publicRelay.ws}/ws/host`, m.machineToken);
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
			const { client: agent, agentId } = await connectAgent(publicRelay, m, "public-s1");
			agent.send("agent.statuses", { items: { "rp:ports": "5173:vite" } });
			await app.next((e) => e.t === "agents.update" && (e.d as any).upsert?.[0]?.devPorts?.[0]?.port === 5173);

			const reqId = app.send("host.preview.open", { machineId: m.machineId, agentId, port: 5173 });
			const res = await app.next((e) => e.re === reqId);
			expect(res.t).toBe("host.preview.opened");
			const opened = res.d as { url: string; path: string };
			expect(opened.url).toBe(`https://relay.example.com${opened.path}`);

			host.close();
			agent.close();
			app.close();
		} finally {
			await publicRelay.stop();
			cleanup(publicRelay);
		}
	});

	it("reassembles chunked >512 KiB responses and proxies SPA root-relative assets via HttpOnly preview cookie with CSRF guard", async () => {
		const dev = await pairDevice(t);
		const m = await pairMachine(t);
		const { client: app } = await connectApp(t, dev);
		const host = await connectHost(m);
		await app.next("hosts.update");
		const { client: agent, agentId } = await connectAgent(t, m, "spa-s1");
		agent.send("agent.statuses", { items: { "rp:ports": "5173:vite" } });
		await app.next((e) => e.t === "agents.update" && (e.d as any).upsert?.[0]?.devPorts?.[0]?.port === 5173);

		const openId = app.send("host.preview.open", { machineId: m.machineId, agentId, port: 5173 });
		const openRes = await app.next((e) => e.re === openId);
		const token = (openRes.d as { path: string }).path.split("/")[2]!;

		// 1. Initial visit to /preview/:token/ sets HttpOnly __rp_preview cookie
		const idxPromise = fetch(`${t.http}/preview/${token}/`);
		const idxReq = await host.next("host.tunnel.http.req");
		host.send(
			"host.tunnel.http.res",
			{
				status: 200,
				headers: { "content-type": "text/html" },
				bodyBase64: Buffer.from("<script src='/src/main.tsx'></script>").toString("base64"),
			},
			{ re: idxReq.id },
		);
		const idxRes = await idxPromise;
		expect(idxRes.status).toBe(200);
		const setCookie = idxRes.headers.get("set-cookie") ?? "";
		expect(setCookie).toContain(`__rp_preview=${token}`);
		expect(setCookie).toContain("HttpOnly");
		expect(setCookie).toContain("SameSite=Lax");

		// 2. SPA root-relative asset (/src/main.tsx) succeeds via __rp_preview cookie + chunked 1.2 MiB response
		const bigBody = Buffer.alloc(1200 * 1024, 0x61); // 1.2 MiB of 'a'
		const assetPromise = fetch(`${t.http}/src/main.tsx`, {
			headers: { cookie: `__rp_preview=${token}` },
		});
		const assetReq = await host.next("host.tunnel.http.req");
		expect((assetReq.d as any).path).toBe("/src/main.tsx");
		expect((assetReq.d as any).headers.cookie).toBeUndefined();
		host.send(
			"host.tunnel.http.res",
			{ status: 200, headers: { "content-type": "application/javascript" }, streamId: "st-big-1" },
			{ re: assetReq.id },
		);
		const chunkSize = 512 * 1024;
		for (let seq = 0, off = 0; off < bigBody.length; seq++, off += chunkSize) {
			const end = Math.min(off + chunkSize, bigBody.length);
			host.send("host.tunnel.http.chunk", {
				streamId: "st-big-1",
				seq,
				dataBase64: bigBody.subarray(off, end).toString("base64"),
				done: end >= bigBody.length,
			});
		}
		const assetRes = await assetPromise;
		expect(assetRes.status).toBe(200);
		expect(assetRes.headers.get("content-type")).toContain("application/javascript");
		expect((await assetRes.arrayBuffer()).byteLength).toBe(bigBody.length);

		// 3. Cross-site state-changing fallback request is blocked with 403
		const csrfRes = await fetch(`${t.http}/api/mutate`, {
			method: "POST",
			headers: { cookie: `__rp_preview=${token}`, "sec-fetch-site": "cross-site", "content-type": "application/json" },
			body: "{}",
		});
		expect(csrfRes.status).toBe(403);

		// 3b. Same-origin form-encoded POST through cookie fallback preserves body
		const formPromise = fetch(`${t.http}/api/form`, {
			method: "POST",
			headers: {
				cookie: `__rp_preview=${token}`,
				origin: t.http,
				"content-type": "application/x-www-form-urlencoded",
			},
			body: "foo=bar&baz=1",
		});
		const formReq = await host.next("host.tunnel.http.req");
		expect((formReq.d as any).path).toBe("/api/form");
		expect(Buffer.from((formReq.d as any).bodyBase64 ?? "", "base64").toString("utf8")).toBe("foo=bar&baz=1");
		host.send(
			"host.tunnel.http.res",
			{ status: 200, headers: { "content-type": "text/plain" }, bodyBase64: Buffer.from("ok").toString("base64") },
			{ re: formReq.id },
		);
		expect((await formPromise).status).toBe(200);

		// 4. Reserved relay prefixes (/v1/...) are NEVER intercepted by preview fallback
		const reservedRes = await fetch(`${t.http}/v1/does-not-exist`, {
			headers: { cookie: `__rp_preview=${token}` },
		});
		expect(reservedRes.status).toBe(404);
		expect(await reservedRes.json()).toEqual({ error: { code: "not_found", message: "ruta no encontrada" } });

		host.close();
		agent.close();
		app.close();
	});
});
