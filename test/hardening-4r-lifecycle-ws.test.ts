import { EventEmitter } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloseCode, ErrorCode } from "@j3pf/rp-protocol";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { backupNow, backupNowAsync, pruneBackups, pruneBackupsAsync, verifyDb } from "../src/backup/index.js";
import * as doctorMod from "../src/cli/doctor.js";
import { parseConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { migrate, readMigrations } from "../src/db/migrate.js";
import { serve } from "../src/main.js";
import { Relay } from "../src/relay.js";
import { runRetention } from "../src/retention.js";
import { AcmeChallengeServer } from "../src/tls/index.js";
import { createLogger } from "../src/util/log.js";
import { DAY, HOUR } from "../src/util/time.js";
import {
	bindWsGateway,
	startHeartbeat,
	truncateUtf8Bytes,
	WS_RATE_LIMITED_CLOSE_CODE,
	WsConn,
} from "../src/ws/conn.js";
import { attachWebSockets } from "../src/ws/index.js";
import {
	api,
	Client,
	cleanup,
	connectAgent,
	connectApp,
	helloBody,
	pairDevice,
	pairMachine,
	sleep,
	startRelay,
	type TestRelay,
} from "./helpers.js";

const relays: TestRelay[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

const start = async (...args: Parameters<typeof startRelay>) => {
	const t = await startRelay(...args);
	relays.push(t);
	return t;
};

afterEach(async () => {
	for (const r of relays.splice(0)) {
		await r.stop().catch(() => {});
		cleanup(r);
	}
	for (const d of tempDirs.splice(0)) {
		rmSync(d, { recursive: true, force: true });
	}
});

function attemptWsUpgrade(
	url: string,
	headers: Record<string, string>,
): Promise<{ type: "open"; ws: WebSocket } | { type: "closed"; code: number } | { type: "http"; status: number }> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url, { headers });
		let settled = false;
		const finish = (
			res: { type: "open"; ws: WebSocket } | { type: "closed"; code: number } | { type: "http"; status: number },
		) => {
			if (settled) return;
			settled = true;
			resolve(res);
		};
		ws.once("open", () => {
			const timer = setTimeout(() => finish({ type: "open", ws }), 40);
			ws.once("close", (code) => {
				clearTimeout(timer);
				finish({ type: "closed", code });
			});
		});
		ws.once("unexpected-response", (_req, res) => {
			res.resume();
			finish({ type: "http", status: res.statusCode ?? 0 });
		});
		ws.once("close", (code) => finish({ type: "closed", code }));
		ws.once("error", (err) => {
			if (!settled) reject(err);
		});
	});
}

describe("C-09 & W-18 & W-17: config defaults, applyEnv overrides, publicUrl validation, docs", () => {
	it("sets limits.maxWsPerMachine default to 64 and wires all documented RP_* env overrides", () => {
		const defaults = parseConfig({}, {});
		expect(defaults.limits.maxWsPerMachine).toBe(64);

		const overridden = parseConfig(
			{},
			{
				RP_PROFILE: "single-host",
				RP_HOST_REQUEST_TIMEOUT_MS: "25000",
				RP_HELLO_TIMEOUT_MS: "4500",
				RP_MAX_WS_PER_DEVICE: "12",
				RP_MAX_WS_PER_MACHINE: "48",
				RP_MAX_WS_TOTAL: "256",
				RP_DIRECT_PONG_TIMEOUT_MS: "15000",
			},
		);
		expect(overridden.profile).toBe("single-host");
		expect(overridden.limits.hostRequestTimeoutMs).toBe(25_000);
		expect(overridden.limits.helloTimeoutMs).toBe(4_500);
		expect(overridden.limits.maxWsPerDevice).toBe(12);
		expect(overridden.limits.maxWsPerMachine).toBe(48);
		expect(overridden.limits.maxWsTotal).toBe(256);
		expect(overridden.limits.directPongTimeoutMs).toBe(15_000);
	});

	it("validates non-empty publicUrl as http: or https: in parseConfig()", () => {
		expect(parseConfig({ publicUrl: "http://127.0.0.1:8787" }, {}).publicUrl).toBe("http://127.0.0.1:8787");
		expect(parseConfig({ publicUrl: "https://relay.example.com" }, {}).publicUrl).toBe("https://relay.example.com");

		expect(() => parseConfig({ publicUrl: "" }, {})).toThrow(/publicUrl/);
		expect(() => parseConfig({ publicUrl: "not-a-url" }, {})).toThrow(/publicUrl/);
		expect(() => parseConfig({ publicUrl: "ftp://relay.example.com" }, {})).toThrow(/http:|https:/);
		expect(() => parseConfig({ publicUrl: "javascript:alert(1)" }, {})).toThrow(/http:|https:/);
	});

	it("docs/INSTALACION.md documents numeric default 64 for limits.maxWsPerMachine", () => {
		const doc = readFileSync(join(import.meta.dirname, "..", "docs", "INSTALACION.md"), "utf8");
		expect(doc).not.toContain("límite por máquina");
		expect(doc).toContain("`32` / `64` / `1024`");
	});
});

describe("C-09: WS per-machine cap, unauth close-wait cap, unified LongPoll+WS total cap, inbound WS rate limit", () => {
	it("enforces limits.maxWsPerMachine across /ws/agent and /ws/host with 503", async () => {
		const t = await start({ limits: { maxWsPerMachine: 2, maxWsTotal: 16 } });
		const m1 = await pairMachine(t, "PC-1");
		const m2 = await pairMachine(t, "PC-2");

		const a1 = await connectAgent(t, m1, "a1");
		const h1 = await Client.connect(`${t.ws}/ws/host`, m1.machineToken);
		h1.send("host.hello", {
			machineId: m1.machineId,
			hostname: "host1",
			roots: ["/tmp"],
			backends: {},
			launchers: ["pi"],
		});
		for (let i = 0; i < 30 && !t.relay.ctx.hub.hosts.has(m1.machineId); i++) await sleep(10);
		expect(t.relay.ctx.hub.hosts.has(m1.machineId)).toBe(true);

		// m1 now has 2 active sockets (1 agent + 1 host) == maxWsPerMachine=2 -> next agent or host is 503
		const overAgent = await attemptWsUpgrade(`${t.ws}/ws/agent`, {
			authorization: `Bearer ${m1.machineToken}`,
		});
		expect(overAgent).toEqual({ type: "http", status: 503 });

		const overHost = await attemptWsUpgrade(`${t.ws}/ws/host`, {
			authorization: `Bearer ${m1.machineToken}`,
		});
		expect(overHost).toEqual({ type: "http", status: 503 });

		// A different machine m2 still connects cleanly
		const a2 = await connectAgent(t, m2, "a2");
		expect(a2.agentId).toBeTruthy();

		// Closing one socket on m1 frees a slot
		a1.client.close();
		await a1.client.waitClosed();
		await sleep(30);

		const a1New = await connectAgent(t, m1, "a1-new");
		expect(a1New.agentId).toBeTruthy();

		h1.close();
		a2.client.close();
		a1New.client.close();
	});

	it("unifies maxWsTotal across WS and LongPoll so combined sessions cannot exceed maxWsTotal", async () => {
		const t = await start({ limits: { maxWsTotal: 2, maxWsPerMachine: 10, maxWsPerDevice: 10 } });
		const dev = await pairDevice(t, "Phone");
		const m = await pairMachine(t, "PC-LP");

		// 1 WS app connected -> 1 slot used
		const app = await connectApp(t, dev);

		// 1st LongPoll agent -> 2nd slot used (total 2 == maxWsTotal)
		const h1 = helloBody(m.machineId, "lp-1", { transport: "longpoll" });
		const r1 = await api(t, "POST", "/v1/agent/send", m.machineToken, [
			{ v: 1, t: "agent.hello", ts: Date.now(), d: h1 },
		]);
		expect(r1.json).toMatchObject({ accepted: 1, rejected: 0 });

		// 2nd LongPoll agent exceeds combined maxWsTotal -> rejected
		const h2 = helloBody(m.machineId, "lp-2", { transport: "longpoll" });
		const r2 = await api(t, "POST", "/v1/agent/send", m.machineToken, [
			{ v: 1, t: "agent.hello", ts: Date.now(), d: h2 },
		]);
		expect(r2.json).toMatchObject({ accepted: 0, rejected: 1 });

		// New WS upgrade also sees combined total (1 WS + 1 LongPoll = 2) -> 503
		const wsOver = await attemptWsUpgrade(`${t.ws}/ws/agent`, {
			authorization: `Bearer ${m.machineToken}`,
		});
		expect(wsOver).toEqual({ type: "http", status: 503 });

		// Closing the WS app frees a slot -> 2nd LongPoll agent is now accepted
		app.client.close();
		await app.client.waitClosed();
		await sleep(30);

		const r3 = await api(t, "POST", "/v1/agent/send", m.machineToken, [
			{ v: 1, t: "agent.hello", ts: Date.now(), d: h2 },
		]);
		expect(r3.json).toMatchObject({ accepted: 1, rejected: 0 });
	});

	it("destroys excess unauthorized close-wait sockets immediately when maxPendingUnauthCloses is reached", async () => {
		const t = await start();
		const server = createServer();
		const wsHandle = attachWebSockets(server, () => t.relay.ctx, { maxPendingUnauthCloses: 2 });
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as net.AddressInfo).port;

		const openHalfClosedUnauth = (ip: string): Promise<{ sock: net.Socket; got101: boolean; closedMs: number }> =>
			new Promise((resolve) => {
				const startedAt = Date.now();
				const sock = net.connect({ host: "127.0.0.1", port }, () => {
					sock.write(
						"GET /ws/app HTTP/1.1\r\n" +
							"Host: localhost\r\n" +
							"Upgrade: websocket\r\n" +
							"Connection: Upgrade\r\n" +
							`X-Forwarded-For: ${ip}\r\n` +
							"Authorization: Bearer rpd_invalid\r\n" +
							"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
							"Sec-WebSocket-Version: 13\r\n\r\n",
					);
				});
				let buf = "";
				let settled = false;
				const done = (got101: boolean) => {
					if (settled) return;
					settled = true;
					resolve({ sock, got101, closedMs: Date.now() - startedAt });
				};
				sock.on("data", (chunk) => {
					buf += chunk.toString("latin1");
					if (buf.includes("101 Switching Protocols")) done(true);
				});
				sock.on("close", () => done(buf.includes("101 Switching Protocols")));
				sock.on("error", () => done(buf.includes("101 Switching Protocols")));
			});

		try {
			// Hold 2 unauthorized sockets open without answering the WS close frame
			const s1 = await openHalfClosedUnauth("198.51.100.1");
			const s2 = await openHalfClosedUnauth("198.51.100.2");
			expect(s1.got101).toBe(true);
			expect(s2.got101).toBe(true);

			// 3rd unauthorized upgrade exceeds maxPendingUnauthCloses=2 -> destroyed immediately without 101
			const s3 = await openHalfClosedUnauth("198.51.100.3");
			expect(s3.got101).toBe(false);
			expect(s3.closedMs).toBeLessThan(500);

			s1.sock.destroy();
			s2.sock.destroy();
			s3.sock.destroy();
			await sleep(30);

			// Once prior sockets close, unauthorized upgrades complete with 4001 again
			const recovered = await attemptWsUpgrade(`ws://127.0.0.1:${port}/ws/app`, {
				authorization: "Bearer rpd_invalid",
			});
			expect(recovered).toEqual({ type: "closed", code: CloseCode.Unauthorized });
		} finally {
			wsHandle.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it("rate-limits extreme inbound WS message floods with ErrorCode.RateLimited and close 4029", async () => {
		const t = await start();
		const m = await pairMachine(t, "FloodPC");
		const agent = await connectAgent(t, m, "flood");

		// Flood > 300 messages synchronously on a single WS connection
		for (let i = 0; i < 360; i++) {
			agent.client.send("agent.status", { status: "idle" });
		}
		const err = await agent.client.next("error", 3_000);
		expect(err.d).toMatchObject({ code: ErrorCode.RateLimited });
		const closed = await agent.client.waitClosed(3_000);
		expect(closed.code).toBe(WS_RATE_LIMITED_CLOSE_CODE);
	});

	it("bindWsGateway custom token bucket refills over time without falsely tripping normal traffic", async () => {
		class FakeSocket extends EventEmitter {
			readyState: number = WebSocket.OPEN;
			bufferedAmount = 0;
			sent: string[] = [];
			closed: Array<{ code: number; reason?: string }> = [];
			send(raw: string) {
				this.sent.push(raw);
			}
			close(code: number, reason?: string) {
				this.closed.push({ code, reason });
				this.readyState = WebSocket.CLOSED;
				this.emit("close", code);
			}
			terminate() {
				this.readyState = WebSocket.CLOSED;
				this.emit("close", 1006);
			}
		}

		const sock = new FakeSocket();
		const conn = new WsConn(sock as unknown as WebSocket);
		const received: string[] = [];
		bindWsGateway({
			socket: sock as unknown as WebSocket,
			conn,
			helloTimeoutMs: 5_000,
			isReady: () => true,
			onEnvelope: (env) => received.push(env.t),
			onClose: () => {},
			onError: () => {},
			rateLimit: { capacity: 3, refillPerSec: 20 },
		});

		const frame = Buffer.from(JSON.stringify({ v: 1, t: "agent.status", d: { status: "idle" } }));
		for (let i = 0; i < 3; i++) sock.emit("message", frame, false);
		expect(received).toHaveLength(3);
		expect(sock.closed).toHaveLength(0);

		// Wait 120ms -> refills >= 2 tokens -> 2 more succeed, then burst trips 4029
		await sleep(120);
		sock.emit("message", frame, false);
		sock.emit("message", frame, false);
		expect(received).toHaveLength(5);
		expect(sock.closed).toHaveLength(0);

		// Immediate extra messages exhaust bucket -> error + 4029
		sock.emit("message", frame, false);
		sock.emit("message", frame, false);
		expect(sock.closed).toEqual([{ code: WS_RATE_LIMITED_CLOSE_CODE, reason: "rate limited" }]);
		expect(JSON.parse(sock.sent[0]!)).toMatchObject({ t: "error", d: { code: ErrorCode.RateLimited } });
	});
});

describe("W-14: startHeartbeat sync ping throw & WsConn UTF-8 close reason", () => {
	it("startHeartbeat terminates the socket and stops timers if socket.ping() throws synchronously", async () => {
		class BrokenPingSocket extends EventEmitter {
			readyState: number = WebSocket.OPEN;
			pingCalls = 0;
			terminated = false;
			ping() {
				this.pingCalls += 1;
				throw new Error("socket write failed");
			}
			terminate() {
				this.terminated = true;
				this.readyState = WebSocket.CLOSED;
				this.emit("close", 1006);
			}
		}

		const sock = new BrokenPingSocket();
		const stop = startHeartbeat(sock as unknown as WebSocket, { pingMs: 25, pongMs: 500 });
		await sleep(80);
		expect(sock.pingCalls).toBe(1);
		expect(sock.terminated).toBe(true);
		// Ensure heartbeat stopped and does not keep firing pings
		await sleep(60);
		expect(sock.pingCalls).toBe(1);
		stop();
	});

	it("WsConn.close() truncates multi-byte UTF-8 reason to <= 123 bytes without splitting code points", () => {
		// 50 emojis = 100 UTF-16 code units (< 120), but 200 UTF-8 bytes (> 123)!
		const emojiReason = "🚀".repeat(50);
		const truncated = truncateUtf8Bytes(emojiReason, 123);
		expect(Buffer.byteLength(truncated, "utf8")).toBe(120); // 30 × 4 bytes = 120 <= 123
		expect(truncated).toBe("🚀".repeat(30));

		// 3-byte CJK chars: 50 chars = 150 UTF-8 bytes -> 41 × 3 = 123 bytes exact
		const cjkReason = "漢".repeat(50);
		const cjkTrunc = truncateUtf8Bytes(cjkReason, 123);
		expect(Buffer.byteLength(cjkTrunc, "utf8")).toBe(123);
		expect(cjkTrunc).toBe("漢".repeat(41));

		// Verify WsConn passes a valid <= 123 byte reason to socket.close() instead of throwing
		class CheckingCloseSocket extends EventEmitter {
			readyState: number = WebSocket.OPEN;
			bufferedAmount = 0;
			closeReason: string | undefined;
			terminated = false;
			close(_code: number, reason?: string) {
				if (reason && Buffer.byteLength(reason, "utf8") > 123) {
					throw new RangeError("close reason exceeds 123 bytes");
				}
				this.closeReason = reason;
				this.readyState = WebSocket.CLOSED;
				this.emit("close", _code);
			}
			terminate() {
				this.terminated = true;
			}
		}

		const sock = new CheckingCloseSocket();
		const conn = new WsConn(sock as unknown as WebSocket);
		conn.close(CloseCode.Normal, emojiReason);
		expect(sock.terminated).toBe(false);
		expect(sock.closeReason).toBe("🚀".repeat(30));
		expect(Buffer.byteLength(sock.closeReason!, "utf8")).toBeLessThanOrEqual(123);
	});
});

describe("C-08, S-03 & W-15: backup abort/orphan pruning/quick_check, Relay.stop(), retention cleanup", () => {
	it("backupNowAsync respects shouldAbort and cleans up .tmp files without producing a target .db", async () => {
		const dir = makeTempDir("rp-bk-abort-");
		const db = openDb(join(dir, "relay.db"));
		migrate(db);
		const bkDir = join(dir, "backups");
		try {
			// Abort immediately before backup starts
			await expect(backupNowAsync(db, bkDir, new Date(), { shouldAbort: () => true })).rejects.toThrow(/aborted/);
			expect(existsSync(bkDir) ? readdirSync(bkDir) : []).toEqual([]);

			// Abort after db.backup() completes (2nd check) -> cleans up tmp and leaves no target
			let checks = 0;
			await expect(
				backupNowAsync(db, bkDir, new Date(), {
					shouldAbort: () => ++checks >= 2,
				}),
			).rejects.toThrow(/aborted/);
			expect(readdirSync(bkDir)).toEqual([]);
		} finally {
			db.close();
		}
	});

	it("pruneBackups and pruneBackupsAsync remove stale rp-*.db.tmp-* (>1h) while keeping fresh tmp files", async () => {
		const dir = makeTempDir("rp-bk-orphan-");
		const bkDir = join(dir, "backups");
		mkdirSync(bkDir, { recursive: true });
		const now = Date.now();
		const staleTime = new Date(now - 2 * HOUR);
		const freshTime = new Date(now - 5 * 60_000);

		const createTmp = (name: string, mtime: Date) => {
			const p = join(bkDir, name);
			writeFileSync(p, "temp");
			utimesSync(p, mtime, mtime);
			return p;
		};

		// Sync pruneBackups
		const s1 = createTmp("rp-20260101-000000.db.tmp-111", staleTime);
		const s1Wal = createTmp("rp-20260101-000000.db.tmp-111-wal", staleTime);
		const s1Shm = createTmp("rp-20260101-000000.db.tmp-111-shm", staleTime);
		const f1 = createTmp("rp-20260101-000001.db.tmp-222", freshTime);

		pruneBackups(bkDir, 7, now);
		expect(existsSync(s1)).toBe(false);
		expect(existsSync(s1Wal)).toBe(false);
		expect(existsSync(s1Shm)).toBe(false);
		expect(existsSync(f1)).toBe(true);

		// Async pruneBackupsAsync
		const s2 = createTmp("rp-20260101-000002.db.tmp-333", staleTime);
		const s2Wal = createTmp("rp-20260101-000002.db.tmp-333-wal", staleTime);
		const f2 = createTmp("rp-20260101-000003.db.tmp-444", freshTime);

		await pruneBackupsAsync(bkDir, 7, now);
		expect(existsSync(s2)).toBe(false);
		expect(existsSync(s2Wal)).toBe(false);
		expect(existsSync(f1)).toBe(true);
		expect(existsSync(f2)).toBe(true);
	});

	it("verifyDb supports quick_check and pruneBackupsAsync retains newest valid backup when all exceed keepDays", async () => {
		const dir = makeTempDir("rp-bk-quick-");
		const db = openDb(join(dir, "relay.db"));
		migrate(db);
		const bkDir = join(dir, "backups");
		try {
			const b1 = backupNow(db, bkDir, new Date("2026-01-01T00:00:00Z"));
			const b2 = backupNow(db, bkDir, new Date("2026-01-02T00:00:00Z"));
			expect(verifyDb(b2, { quick: true })).toEqual({ ok: true, detail: "ok" });

			const now = Date.now();
			const old1 = new Date(now - 20 * DAY);
			const old2 = new Date(now - 10 * DAY);
			utimesSync(b1, old1, old1);
			utimesSync(b2, old2, old2);

			const removed = await pruneBackupsAsync(bkDir, 7, now);
			expect(removed).toBe(1);
			expect(existsSync(b1)).toBe(false);
			expect(existsSync(b2)).toBe(true);
		} finally {
			db.close();
		}
	});

	it("Relay.stop() disposes prompts & preview, drains push dispatcher, and logs loudly if db.close fails", async () => {
		const t = await start();
		const promptsDispose = vi.fn();
		const previewDispose = vi.fn();
		(t.relay.ctx.prompts as unknown as { dispose: () => void }).dispose = promptsDispose;
		(t.relay.ctx.preview as unknown as { dispose: () => void }).dispose = previewDispose;
		const drainSpy = vi.spyOn(t.relay.ctx.dispatcher, "drain");
		const closeSpy = vi.spyOn(t.relay.ctx.dispatcher, "close");
		const errLogSpy = vi.spyOn(t.relay.log, "error");

		// Force db.pragma("wal_checkpoint(TRUNCATE)") to throw once to verify loud error logging
		const origPragma = t.relay.db.pragma.bind(t.relay.db);
		vi.spyOn(t.relay.db, "pragma").mockImplementation(((sql: string, opts?: unknown) => {
			if (sql.includes("wal_checkpoint")) throw new Error("SQLITE_BUSY simulated");
			return origPragma(sql, opts as never);
		}) as typeof t.relay.db.pragma);

		await t.stop();

		expect(promptsDispose).toHaveBeenCalledTimes(1);
		expect(previewDispose).toHaveBeenCalledTimes(1);
		expect(closeSpy).toHaveBeenCalledTimes(1);
		expect(drainSpy).toHaveBeenCalledWith(5_000);
		expect(errLogSpy).toHaveBeenCalledWith(
			expect.objectContaining({ err: "SQLITE_BUSY simulated" }),
			expect.stringContaining("wal_checkpoint"),
		);

		// Calling private setSecureContext after stop must be a safe no-op
		expect(() =>
			(t.relay as unknown as { setSecureContext: (o: { key: Buffer; cert: Buffer }) => void }).setSecureContext({
				key: Buffer.from("k"),
				cert: Buffer.from("c"),
			}),
		).not.toThrow();
	});

	it("runRetention clears mesh and agent in-memory state for purged offline agents", async () => {
		const t = await start();
		const m = await pairMachine(t, "RetPC");
		const agent = await connectAgent(t, m, "ret-cache");
		agent.client.close();
		await agent.client.waitClosed();

		const clearAgentSpy = vi.spyOn(t.relay.ctx.mesh, "clearAgent");
		const clearAgentStateSpy = vi.fn();
		(t.relay.ctx.agents as unknown as { clearAgentState: (id: string) => void }).clearAgentState = clearAgentStateSpy;

		const stats = await runRetention(t.relay.ctx, Date.now() + 30 * DAY);
		expect(stats.agents).toBeGreaterThanOrEqual(1);
		expect(clearAgentSpy).toHaveBeenCalledWith(agent.agentId);
		expect(clearAgentStateSpy).toHaveBeenCalledWith(agent.agentId);
	});
});

describe("W-17 & S-04: startup DB cleanup, AcmeChallengeServer invalid URL, concurrent migrations, doctor exports", () => {
	it("Relay.create() closes DB handle if post-openDb setup throws", async () => {
		const dir = makeTempDir("rp-create-fail-");
		// Place a regular file at blobs/ so BlobStore constructor throws EEXIST after openDb() + migrate()
		writeFileSync(join(dir, "blobs"), "not-a-directory");

		const closeSpy = vi.spyOn(Database.prototype, "close");
		const config = parseConfig({ dataDir: dir, listen: { host: "127.0.0.1", port: 0 } }, {});
		try {
			await expect(Relay.create({ config, log: createLogger("silent"), noTimers: true })).rejects.toThrow();
			expect(closeSpy).toHaveBeenCalledTimes(1);
		} finally {
			closeSpy.mockRestore();
		}

		// DB should be cleanly closed and reopenable without busy/lock errors
		const db = openDb(join(dir, "relay.db"));
		try {
			expect(db.pragma("quick_check")).toEqual([{ quick_check: "ok" }]);
		} finally {
			db.close();
		}
	});

	it("serve() stops relay (closing DB) when relay.start() fails", async () => {
		const dir = makeTempDir("rp-serve-fail-");
		const cfgFile = join(dir, "config.json");
		writeFileSync(
			cfgFile,
			JSON.stringify({
				dataDir: dir,
				listen: { host: "127.0.0.1", port: 0 },
				publicUrl: "https://relay.example",
				// Point TLS to nonexistent cert so Relay.create succeeds, then relay.start() throws
				tls: { cert: join(dir, "missing.crt"), key: join(dir, "missing.key") },
			}),
		);
		const prevCfg = process.env.RP_CONFIG;
		process.env.RP_CONFIG = cfgFile;
		const stopSpy = vi.spyOn(Relay.prototype, "stop");
		try {
			await expect(serve()).rejects.toThrow();
			expect(stopSpy).toHaveBeenCalled();
		} finally {
			stopSpy.mockRestore();
			if (prevCfg === undefined) delete process.env.RP_CONFIG;
			else process.env.RP_CONFIG = prevCfg;
		}
	});

	it("AcmeChallengeServer handles invalid publicUrl safely without crashing HTTP requests", async () => {
		const s = new AcmeChallengeServer("not-a-valid-url", createLogger("silent"));
		s.set("tok123", "key-auth-xyz");
		const port = await s.listen(0, "127.0.0.1");
		try {
			// Challenge path still works with 200
			const ok = await fetch(`http://127.0.0.1:${port}/.well-known/acme-challenge/tok123`);
			expect(ok.status).toBe(200);
			expect(await ok.text()).toBe("key-auth-xyz");

			// Non-challenge path returns 404 safely instead of throwing TypeError: Invalid URL
			const miss = await fetch(`http://127.0.0.1:${port}/anything`);
			expect(miss.status).toBe(404);
		} finally {
			await s.close();
		}
	});

	it("migrate() uses BEGIN IMMEDIATE and re-checks schema_migrations so concurrent migrations do not fail on ALTER TABLE", () => {
		const dir = makeTempDir("rp-mig-race-");
		const migDir = join(dir, "migrations");
		mkdirSync(migDir, { recursive: true });
		for (const m of readMigrations()) writeFileSync(join(migDir, m.name), m.sql);
		const nextVer = Math.max(...readMigrations().map((m) => m.version)) + 1;
		const nextName = `${String(nextVer).padStart(4, "0")}_non_idempotent_alter.sql`;
		// Non-idempotent ALTER TABLE would throw "duplicate column name" if executed twice
		writeFileSync(join(migDir, nextName), "ALTER TABLE devices ADD COLUMN test_race_col TEXT;");

		const dbFile = join(dir, "relay.db");
		const db1 = openDb(dbFile);
		const db2 = openDb(dbFile);
		try {
			// Apply baseline migrations first
			migrate(db1);

			// Simulate process 2 applying the new migration while process 1 is in beforeApply
			// (after process 1 computed pendingMigrations, before process 1 acquires BEGIN IMMEDIATE)
			const appliedBy1 = migrate(db1, {
				dir: migDir,
				beforeApply: () => {
					const appliedBy2 = migrate(db2, { dir: migDir });
					expect(appliedBy2).toEqual([nextVer]);
				},
			});
			expect(appliedBy1).toEqual([]);

			// Column exists cleanly and schema_migrations has nextVer
			const cols = db1.pragma("table_info(devices)") as { name: string }[];
			expect(cols.some((c) => c.name === "test_race_col")).toBe(true);
		} finally {
			db1.close();
			db2.close();
		}
	});

	it("doctor.ts does not export unused DEFAULT_CONFIG_PATH", () => {
		expect("DEFAULT_CONFIG_PATH" in doctorMod).toBe(false);
	});
});
