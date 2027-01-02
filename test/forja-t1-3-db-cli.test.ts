import { execFile, execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { backupNow, backupNowAsync, restoreBackup, verifyDb } from "../src/backup/index.js";
import { runDoctor } from "../src/cli/doctor.js";
import { adminCall } from "../src/cli/util.js";
import { parseConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { migrate, pendingMigrations, readMigrations } from "../src/db/migrate.js";
import { Repos } from "../src/db/repos/index.js";
import { startEmbedded } from "../src/embedded.js";
import { runRetention } from "../src/retention.js";
import * as tlsMod from "../src/tls/index.js";
import { createLogger } from "../src/util/log.js";
import { DAY } from "../src/util/time.js";
import { cleanup, connectAgent, pairMachine, promptBody, startRelay, type TestRelay } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
const TSX = join(ROOT, "node_modules", ".bin", "tsx");

function runCli(
	args: string[],
	env: Record<string, string> = {},
): Promise<{ code: number | null; out: string; err: string }> {
	return new Promise((resolve) => {
		execFile(
			TSX,
			[join(ROOT, "src/cli/index.ts"), ...args],
			{ encoding: "utf8", env: { ...process.env, NO_COLOR: "1", ...env }, timeout: 60_000 },
			(error, stdout, stderr) => {
				resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, out: stdout, err: stderr });
			},
		);
	});
}

const acmeMock = {
	csrKey: Buffer.from(""),
	autoHandler: async (): Promise<string> => {
		throw new Error("acme not configured");
	},
};

vi.mock("acme-client", () => ({
	default: {
		directory: { letsencrypt: { production: "https://acme.test/directory" } },
		crypto: {
			createPrivateKey: async () => Buffer.from("mock-account-key"),
			createCsr: async () => [acmeMock.csrKey, Buffer.from("mock-csr")],
		},
		Client: class {
			async auto() {
				return acmeMock.autoHandler();
			}
		},
	},
}));

const tempDirs: string[] = [];
const relays: TestRelay[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function generateCert(dir: string, name: string, days = 90): { certPath: string; keyPath: string } | null {
	const keyPath = join(dir, `${name}.key`);
	const certPath = join(dir, `${name}.crt`);
	try {
		execFileSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-nodes",
				"-keyout",
				keyPath,
				"-out",
				certPath,
				"-days",
				String(days),
				"-subj",
				"/CN=localhost",
			],
			{ stdio: "ignore" },
		);
		return { certPath, keyPath };
	} catch {
		return null;
	}
}

afterEach(async () => {
	for (const r of relays.splice(0)) {
		await r.stop().catch(() => {});
		cleanup(r);
	}
	for (const d of tempDirs.splice(0)) {
		rmSync(d, { recursive: true, force: true });
	}
});

describe("S7: Backup concurrency, UTC stamps, abort, stopPromise & restore fencing", () => {
	it("backupNow and backupNowAsync use UTC timestamps and unique targets under concurrent calls", async () => {
		const dir = makeTempDir("rp-s7-utc-");
		const db = openDb(join(dir, "relay.db"));
		migrate(db);
		const bkDir = join(dir, "backups");
		try {
			const at = new Date("2026-06-15T03:04:05Z");
			const syncOut = backupNow(db, bkDir, at);
			expect(syncOut).toMatch(/rp-20260615-030405\.db$/);

			// Two concurrent async backups with identical timestamp must not overwrite or collide
			const [a1, a2] = await Promise.all([backupNowAsync(db, bkDir, at), backupNowAsync(db, bkDir, at)]);
			expect(a1).not.toBe(a2);
			expect(a1).not.toBe(syncOut);
			expect(a2).not.toBe(syncOut);
			expect(verifyDb(a1)).toEqual({ ok: true, detail: "ok" });
			expect(verifyDb(a2)).toEqual({ ok: true, detail: "ok" });
			expect(readdirSync(bkDir).filter((f) => f.includes(".tmp"))).toEqual([]);
		} finally {
			db.close();
		}
	});

	it("backupNowAsync aborts mid-transfer via db.backup progress callback and cleans up temp files", async () => {
		const dir = makeTempDir("rp-s7-abort-");
		const db = openDb(join(dir, "relay.db"));
		migrate(db);
		const bkDir = join(dir, "backups");
		try {
			// Insert enough data to span > 200 SQLite pages so progress callback fires multiple times
			const insert = db.prepare("INSERT INTO relay_meta(key, value) VALUES (?, ?)");
			const payload = "x".repeat(4000);
			db.transaction(() => {
				for (let i = 0; i < 300; i++) insert.run(`k-${i}`, payload);
			})();

			const backupSpy = vi.spyOn(db, "backup");
			let calls = 0;
			await expect(
				backupNowAsync(db, bkDir, new Date(), {
					shouldAbort: () => ++calls >= 2,
				}),
			).rejects.toThrow(/aborted/);
			expect(backupSpy).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({ progress: expect.any(Function) }),
			);
			expect(calls).toBeGreaterThanOrEqual(2);
			expect(readdirSync(bkDir)).toEqual([]);
		} finally {
			db.close();
		}
	});

	it("Relay.stop() memoizes stopPromise so concurrent callers wait until shutdown completes", async () => {
		const t = await startRelay();
		relays.push(t);
		const [r1, r2] = await Promise.all([
			t.relay.stop().then(() => t.relay.db.open),
			t.relay.stop().then(() => t.relay.db.open),
		]);
		expect(r1).toBe(false);
		expect(r2).toBe(false);
	});

	it("adminCall() throws on non-ENOENT admin.token errors and detects live server when admin.token is missing", async () => {
		const dir = makeTempDir("rp-s7-admincall-");
		// Create admin.token as a directory to trigger EISDIR (non-ENOENT)
		mkdirSync(join(dir, "admin.token"));
		const cfgDirToken = parseConfig({ dataDir: dir, listen: { host: "127.0.0.1", port: 19999 } }, {});
		await expect(adminCall(cfgDirToken, "GET", "/admin/status")).rejects.toThrow(/admin\.token|EISDIR/i);

		// Missing admin.token (ENOENT) while a server IS listening -> must throw instead of returning null
		const dir2 = makeTempDir("rp-s7-admincall-live-");
		const srv = createServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true }));
		});
		await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
		const port = (srv.address() as { port: number }).port;
		try {
			const cfgLive = parseConfig({ dataDir: dir2, listen: { host: "127.0.0.1", port } }, {});
			await expect(adminCall(cfgLive, "GET", "/admin/status")).rejects.toThrow(/admin\.token/i);
		} finally {
			srv.close();
		}
	});

	it("restoreBackup() rejects WAL-sidecar backup inputs, fences live DBs unless forced, and ensures dirname(dbFile) 0o700", () => {
		const dir = makeTempDir("rp-s7-restore-");
		const srcFile = join(dir, "src.db");
		const srcDb = openDb(srcFile);
		migrate(srcDb);
		const validBackup = backupNow(srcDb, join(dir, "bkp"));

		// Create an uncheckpointed WAL copy as backup input
		srcDb.pragma("wal_autocheckpoint = 0");
		srcDb.prepare("INSERT OR REPLACE INTO relay_meta(key, value) VALUES ('wal_only', 'yes')").run();
		const walBackup = join(dir, "wal-input.db");
		copyFileSync(srcFile, walBackup);
		copyFileSync(`${srcFile}-wal`, `${walBackup}-wal`);
		srcDb.close();

		const targetNested = join(dir, "nested", "sub", "relay.db");
		expect(() => restoreBackup(walBackup, targetNested)).toThrow(/-wal|WAL/i);

		// Restoring valid backup into non-existent nested dir creates parent dir with 0o700 and dbFile with 0o600
		restoreBackup(validBackup, targetNested);
		expect(statSync(join(dir, "nested", "sub")).mode & 0o777).toBe(0o700);
		expect(statSync(targetNested).mode & 0o777).toBe(0o600);

		// Live-DB fencing: active WAL connection holding target DB -> restoreBackup without force must fail; force: true succeeds
		const liveConn = openDb(targetNested);
		liveConn.prepare("SELECT 1 FROM relay_meta").all();
		try {
			expect(() => restoreBackup(validBackup, targetNested)).toThrow(/en uso|bloqueada|abierta|locked/i);
			expect(() => restoreBackup(validBackup, targetNested, new Date(), { force: true })).not.toThrow();
		} finally {
			liveConn.close();
		}
	});

	it("CLI restore probes /healthz and refuses restore against a live single-host relay (no admin.token) unless --force", async () => {
		const dir = makeTempDir("rp-s7-cli-healthz-");
		const cfgFile = join(dir, "config.json");
		const dataDir = join(dir, "data");
		const handle = await startEmbedded({ dataDir, port: 0, logLevel: "silent" });
		try {
			const bkp = backupNow(handle.relay.db, join(dir, "backups"));
			writeFileSync(
				cfgFile,
				JSON.stringify({
					profile: "single-host",
					dataDir,
					listen: { host: "127.0.0.1", port: handle.port },
					publicUrl: handle.baseUrl,
				}),
			);
			expect(existsSync(join(dataDir, "admin.token"))).toBe(false);

			const blocked = await runCli(["restore", bkp], { RP_CONFIG: cfgFile });
			expect(blocked.code).toBe(1);
			expect(blocked.err).toMatch(/en marcha/i);
		} finally {
			await handle.stop();
		}
	});
});

describe("S8: Permissions, pruning, retention, transactions, required helpers & config", () => {
	it("openDb() enforces 0o700 on parent dir and 0o600 on dbFile/-wal/-shm", () => {
		const dir = makeTempDir("rp-s8-perms-");
		const dataDir = join(dir, "data");
		mkdirSync(dataDir, { mode: 0o755 });
		chmodSync(dataDir, 0o755);
		const dbFile = join(dataDir, "relay.db");
		const db = openDb(dbFile);
		try {
			migrate(db);
			expect(statSync(dataDir).mode & 0o777).toBe(0o700);
			expect(statSync(dbFile).mode & 0o777).toBe(0o600);
			if (existsSync(`${dbFile}-wal`)) expect(statSync(`${dbFile}-wal`).mode & 0o777).toBe(0o600);
			if (existsSync(`${dbFile}-shm`)) expect(statSync(`${dbFile}-shm`).mode & 0o777).toBe(0o600);
		} finally {
			db.close();
		}
	});

	it("ensureAcmeCert() enforces 0o700 on acme dir and 0o600 on account.key, fullchain.pem & domain.key", async () => {
		const dir = makeTempDir("rp-s8-acme-perms-");
		const pair = generateCert(dir, "acme");
		if (!pair) return;
		const acmeDir = join(dir, "acme");
		mkdirSync(acmeDir, { mode: 0o755 });
		chmodSync(acmeDir, 0o755);

		const cfg = parseConfig(
			{
				dataDir: dir,
				publicUrl: "https://relay.example",
				tls: { acme: { domain: "relay.example", email: "ops@relay.example" } },
			},
			{},
		);
		const challenge = new tlsMod.AcmeChallengeServer(cfg.publicUrl, createLogger("silent"));
		acmeMock.csrKey = readFileSync(pair.keyPath);
		acmeMock.autoHandler = async () => readFileSync(pair.certPath, "utf8");

		await tlsMod.ensureAcmeCert(cfg, challenge, createLogger("silent"));
		expect(statSync(acmeDir).mode & 0o777).toBe(0o700);
		expect(statSync(join(acmeDir, "account.key")).mode & 0o777).toBe(0o600);
		expect(statSync(join(acmeDir, "fullchain.pem")).mode & 0o777).toBe(0o600);
		expect(statSync(join(acmeDir, "domain.key")).mode & 0o777).toBe(0o600);
	});

	it("EventsRepo.prune() removes stale-epoch & orphaned events/snapshots while preserving archived agents", () => {
		const db = openDb(":memory:");
		migrate(db);
		const repos = new Repos(db);
		try {
			const now = Date.now();
			repos.machines.insert({
				id: "m1",
				name: "M1",
				hostname: "m1",
				tokenHash: Buffer.from("m1-hash"),
				context: "personal",
				now,
			});
			const mkAgent = (agentId: string, epoch: string) =>
				repos.agents.upsertFromHello(
					"m1",
					{
						agentId,
						instance: "i1",
						epoch,
						session: { id: `s-${agentId}` },
						status: "idle",
						host: { hostname: "m1", pid: 1 },
						pi: { version: "1.0.0", mode: "interactive" },
						plugin: { version: "1.0.0", features: [] },
					},
					now,
				);
			mkAgent("a-active", "ep-new");
			mkAgent("a-archived", "ep-arch");
			repos.agents.archive("a-archived", now);

			// Stale-epoch event + snapshot for active agent
			repos.events.insert("a-active", "ep-old", 1, now, "message_end", {});
			db.prepare("INSERT INTO snapshots(agent_id, epoch, seq, payload) VALUES (?,?,?,?)").run(
				"a-active",
				"ep-old",
				1,
				JSON.stringify({ entries: [] }),
			);
			// Current-epoch event + snapshot for active agent
			repos.events.insert("a-active", "ep-new", 1, now, "message_end", {});
			repos.events.putSnapshot("a-active", "ep-new", 1, { entries: [] });
			// Re-insert stale snapshot manually after putSnapshot to test prune()
			db.prepare("INSERT INTO snapshots(agent_id, epoch, seq, payload) VALUES (?,?,?,?)").run(
				"a-active",
				"ep-old",
				1,
				JSON.stringify({ entries: [] }),
			);
			repos.events.insert("a-active", "ep-old", 2, now, "message_end", {});

			// Orphaned event + snapshot (no row in agents)
			repos.events.insert("a-orphan", "ep-x", 1, now, "message_end", {});
			db.prepare("INSERT INTO snapshots(agent_id, epoch, seq, payload) VALUES (?,?,?,?)").run(
				"a-orphan",
				"ep-x",
				1,
				JSON.stringify({ entries: [] }),
			);

			// Archived agent old event + snapshot must survive
			repos.events.insert("a-archived", "ep-arch", 1, now - 30 * DAY, "message_end", {});
			repos.events.putSnapshot("a-archived", "ep-arch", 1, { entries: [] });

			const pruned = repos.events.prune(now - 7 * DAY, 100);
			expect(pruned).toBe(2); // stale ep-old seq 2 + a-orphan seq 1
			expect(repos.events.count("a-active")).toBe(1);
			expect(repos.events.count("a-orphan")).toBe(0);
			expect(repos.events.count("a-archived")).toBe(1);
			expect(repos.events.snapshot("a-active", "ep-old")).toBeUndefined();
			expect(repos.events.snapshot("a-active", "ep-new")?.payload.pruned).toBeFalsy();
			expect(repos.events.snapshot("a-orphan", "ep-x")).toBeUndefined();
			expect(repos.events.snapshot("a-archived", "ep-arch")).toBeDefined();
		} finally {
			db.close();
		}
	});

	it("runRetention() purges archived agents belonging to revoked machines", async () => {
		const t = await startRelay();
		relays.push(t);
		const mActive = await pairMachine(t, "active-m");
		const mRevoked = await pairMachine(t, "revoked-m");
		const aKeep = await connectAgent(t, mActive, "keep");
		const aDrop = await connectAgent(t, mRevoked, "drop");

		aKeep.client.close();
		await aKeep.client.waitClosed();
		aDrop.client.close();
		await aDrop.client.waitClosed();

		expect(t.relay.ctx.agents.archive(aKeep.agentId)).toBe(true);
		expect(t.relay.ctx.agents.archive(aDrop.agentId)).toBe(true);

		expect(t.relay.ctx.repos.machines.revoke(mRevoked.machineId, Date.now())).toBe(true);
		const stats = await runRetention(t.relay.ctx, Date.now());
		expect(stats.agents).toBe(1);
		expect(t.relay.ctx.repos.agents.get(aDrop.agentId)).toBeUndefined();
		expect(t.relay.ctx.repos.agents.get(aKeep.agentId)).toBeDefined();
	});

	it("AgentsRepo.delete() cleans pending push_outbox for deleted prompts and CommsRepo.upsert() never un-redacts NULL text", () => {
		const db = openDb(":memory:");
		migrate(db);
		const repos = new Repos(db);
		try {
			const now = Date.now();
			repos.machines.insert({
				id: "m1",
				name: "M1",
				hostname: "m1",
				tokenHash: Buffer.from("mh1"),
				context: "personal",
				now,
			});
			repos.devices.insert({
				id: "d1",
				name: "D1",
				tokenHash: Buffer.from("dh1"),
				pushKey: Buffer.alloc(32),
				now,
			});
			repos.agents.upsertFromHello(
				"m1",
				{
					agentId: "a1",
					instance: "i1",
					epoch: "e1",
					session: { id: "s1" },
					status: "idle",
					host: { hostname: "m1", pid: 1 },
					pi: { version: "1.0.0", mode: "interactive" },
					plugin: { version: "1.0.0", features: [] },
				},
				now,
			);
			repos.prompts.insert("a1", promptBody("a1", { promptId: "p-del" }) as never, now);
			repos.outbox.insert({
				push_id: "push-del",
				device_id: "d1",
				kind: "prompt",
				ref_id: "p-del",
				body: "{}",
				created_at: now,
				expires_at: now + DAY,
			});
			repos.outbox.insert({
				push_id: "push-keep",
				device_id: "d1",
				kind: "prompt",
				ref_id: "p-other",
				body: "{}",
				created_at: now,
				expires_at: now + DAY,
			});

			repos.agents.delete("a1");
			expect(repos.outbox.pendingFor("d1", now).map((r) => r.push_id)).toEqual(["push-keep"]);

			// CommsRepo.upsert() never un-redacts NULL text
			const baseComm = {
				agent_id: "a2",
				comm_id: "c1",
				machine_id: "m1",
				direction: "out" as const,
				channel: "intercom" as const,
				action: "send" as const,
				peer_session_id: null,
				peer_name: null,
				peer_cwd: null,
				peer_ref: null,
				peer_agent_id: null,
				message_id: null,
				reply_to: null,
				expects_reply: false,
				text: null,
				truncated: false,
				delivered: null,
				at: now,
			};
			repos.comms.upsert(baseComm);
			const afterRetry = repos.comms.upsert({ ...baseComm, text: "leaked secret", delivered: true });
			expect(afterRetry.text).toBeNull();
			expect(afterRetry.delivered).toBe(1);

			// Also after explicit redaction via setPeerAgentId(..., true)
			repos.comms.upsert({ ...baseComm, comm_id: "c2", text: "initially visible" });
			repos.comms.setPeerAgentId("a2", "c2", "a3", true);
			expect(repos.comms.get("a2", "c2")?.text).toBeNull();
			const afterRedactedRetry = repos.comms.upsert({ ...baseComm, comm_id: "c2", text: "should stay null" });
			expect(afterRedactedRetry.text).toBeNull();
		} finally {
			db.close();
		}
	});

	it("required repo helpers: PairingRepo, BlobsRepo, OutboxRepo, DevicesRepo.setPush, PromptsRepo.expireStaleAnswered", () => {
		const db = openDb(":memory:");
		migrate(db);
		const repos = new Repos(db);
		try {
			const now = 1_700_000_000_000;
			repos.devices.insert({
				id: "dev-1",
				name: "Dev 1",
				tokenHash: Buffer.from("t1"),
				pushKey: Buffer.alloc(32),
				now,
			});
			repos.devices.insert({
				id: "dev-2",
				name: "Dev 2",
				tokenHash: Buffer.from("t2"),
				pushKey: Buffer.alloc(32),
				now,
			});
			repos.machines.insert({
				id: "mach-1",
				name: "Mach 1",
				hostname: "m1",
				tokenHash: Buffer.from("mt1"),
				context: "personal",
				now,
			});

			// 1. PairingRepo.deleteUnusedByCreator
			repos.pairing.insert({ codeHash: Buffer.from("c1"), kind: "machine", expiresAt: now + DAY, createdBy: "dev-1" });
			repos.pairing.insert({ codeHash: Buffer.from("c2"), kind: "machine", expiresAt: now + DAY, createdBy: "dev-1" });
			repos.pairing.consume(Buffer.from("c2"), "machine", now);
			repos.pairing.insert({ codeHash: Buffer.from("c3"), kind: "machine", expiresAt: now + DAY, createdBy: "dev-2" });
			expect(repos.pairing.deleteUnusedByCreator("dev-1")).toBe(1);
			expect(db.prepare("SELECT COUNT(*) AS n FROM pairing_codes").get()).toEqual({ n: 2 });

			// 2 & 3. BlobsRepo.revokeDeviceGrants & revokeMachineGrants
			repos.blobs.insert({
				id: "b-mach",
				sha256: "abc",
				name: "f.txt",
				mime: "text/plain",
				size: 10,
				uploaded_by: "machine:mach-1",
				created_at: now,
				expires_at: now + DAY,
			});
			repos.blobs.insert({
				id: "b-dev",
				sha256: "def",
				name: "g.txt",
				mime: "text/plain",
				size: 10,
				uploaded_by: "device:dev-1",
				created_at: now,
				expires_at: now + DAY,
			});
			repos.blobs.grant("b-dev", "mach-1");
			repos.blobs.grantDevice("b-mach", "dev-1");
			repos.blobs.grantDevice("b-mach", "dev-2");
			repos.blobs.grantDevice("b-dev", "dev-1");

			expect(repos.blobs.revokeDeviceGrants("dev-1")).toBe(2);
			expect(repos.blobs.grantedToDevice("b-mach", "dev-1")).toBe(false);
			expect(repos.blobs.grantedToDevice("b-mach", "dev-2")).toBe(true);

			expect(repos.blobs.revokeMachineGrants("mach-1")).toBe(2); // 1 blob_grants + 1 blob_device_grants (dev-2 on b-mach)
			expect(repos.blobs.granted("b-dev", "mach-1")).toBe(false);
			expect(repos.blobs.grantedToDevice("b-mach", "dev-2")).toBe(false);

			// 4. OutboxRepo.deleteForDevice
			repos.outbox.insert({
				push_id: "o1",
				device_id: "dev-1",
				kind: "prompt",
				ref_id: "r1",
				body: "{}",
				created_at: now,
				expires_at: now + DAY,
			});
			repos.outbox.insert({
				push_id: "o2",
				device_id: "dev-2",
				kind: "prompt",
				ref_id: "r1",
				body: "{}",
				created_at: now,
				expires_at: now + DAY,
			});
			expect(repos.outbox.deleteForDevice("dev-1")).toBe(1);
			expect(repos.outbox.pendingFor("dev-1", now)).toHaveLength(0);
			expect(repos.outbox.pendingFor("dev-2", now)).toHaveLength(1);

			// 5. DevicesRepo.setPush (APNs contract, atomic null clear, fcmToken "" -> null)
			repos.devices.setPush("dev-1", "fcm-1", true, "a".repeat(64), "sandbox");
			expect(repos.devices.get("dev-1")).toMatchObject({
				fcm_token: "fcm-1",
				apns_token: "a".repeat(64),
				apns_env: "sandbox",
			});
			// New APNs token without env clears previous env (contract test parity)
			repos.devices.setPush("dev-1", "", false, "b".repeat(64));
			expect(repos.devices.get("dev-1")).toMatchObject({
				fcm_token: null,
				direct_enabled: 0,
				apns_token: "b".repeat(64),
				apns_env: null,
			});
			// apnsToken: null clears both atomically
			repos.devices.setPush("dev-1", undefined, true, null);
			expect(repos.devices.get("dev-1")).toMatchObject({
				direct_enabled: 1,
				apns_token: null,
				apns_env: null,
			});

			// 6. PromptsRepo.expireStaleAnswered(before, now) uses caller `now`
			repos.agents.upsertFromHello(
				"mach-1",
				{
					agentId: "a-exp",
					instance: "i1",
					epoch: "e1",
					session: { id: "s1" },
					status: "idle",
					host: { hostname: "m1", pid: 1 },
					pi: { version: "1.0.0", mode: "interactive" },
					plugin: { version: "1.0.0", features: [] },
				},
				now,
			);
			repos.prompts.insert("a-exp", promptBody("a-exp", { promptId: "p-ans" }) as never, now);
			repos.prompts.answer("p-ans", { choice: "yes" }, "dev-1", now);
			const callerNow = now + 2 * DAY;
			const expired = repos.prompts.expireStaleAnswered(now + DAY, callerNow);
			expect(expired).toHaveLength(1);
			expect(repos.prompts.get("p-ans")?.resolved_at).toBe(callerNow);
		} finally {
			db.close();
		}
	});

	it("readMigrations() rejects duplicate versions and pendingMigrations() checks applied set", () => {
		const dir = makeTempDir("rp-s8-mig-");
		writeFileSync(join(dir, "0001_a.sql"), "CREATE TABLE t1 (id INT);");
		writeFileSync(join(dir, "0001_b.sql"), "CREATE TABLE t2 (id INT);");
		expect(() => readMigrations(dir)).toThrow(/duplicad/i);

		const gapDir = makeTempDir("rp-s8-mig-gap-");
		writeFileSync(join(gapDir, "0001_a.sql"), "CREATE TABLE t1 (id INT);");
		writeFileSync(join(gapDir, "0002_b.sql"), "CREATE TABLE t2 (id INT);");
		writeFileSync(join(gapDir, "0003_c.sql"), "CREATE TABLE t3 (id INT);");
		const db = openDb(":memory:");
		try {
			db.exec(
				"CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)",
			);
			db.prepare("INSERT INTO schema_migrations VALUES (1, '0001_a.sql', 1), (3, '0003_c.sql', 1)").run();
			const pending = pendingMigrations(db, gapDir);
			expect(pending.map((m) => m.version)).toEqual([2]);
		} finally {
			db.close();
		}
	});

	it("parseConfig/applyEnv validates plain objects, non-empty http(s) publicUrl, Pino logLevel, RP_LOG_LEVEL priority & cross-field limits", () => {
		// Non-plain root or nested sections
		expect(() => parseConfig([] as unknown, {})).toThrow(/objeto/i);
		expect(() => parseConfig("bad" as unknown, {})).toThrow(/objeto/i);
		expect(() => parseConfig({ listen: "bad" }, { RP_LISTEN_HOST: "127.0.0.1" })).toThrow(/listen|objeto/i);
		expect(() => parseConfig({ limits: [] }, {})).toThrow(/limits|objeto/i);

		// Empty / whitespace publicUrl rejected
		expect(() => parseConfig({ publicUrl: "" }, {})).toThrow(/publicUrl/i);
		expect(() => parseConfig({ publicUrl: "   " }, {})).toThrow(/publicUrl/i);

		// Valid Pino logLevel enforced
		expect(parseConfig({ logLevel: "debug" }, {}).logLevel).toBe("debug");
		expect(() => parseConfig({ logLevel: "verbose" }, {})).toThrow(/logLevel/i);

		// RP_LOG_LEVEL takes priority over LOG_LEVEL
		expect(parseConfig({}, { LOG_LEVEL: "warn", RP_LOG_LEVEL: "debug" }).logLevel).toBe("debug");
		expect(parseConfig({}, { LOG_LEVEL: "warn" }).logLevel).toBe("warn");

		// Cross-field limit invariants
		expect(() => parseConfig({ limits: { maxBufferedBytes: 8192, hardBufferedBytes: 4096 } }, {})).toThrow(
			/maxBufferedBytes|hardBufferedBytes/i,
		);
		expect(() => parseConfig({ limits: { directPingMs: 10_000, directPongTimeoutMs: 10_000 } }, {})).toThrow(
			/directPongTimeoutMs|directPingMs/i,
		);
		expect(() => parseConfig({ listen: { host: "127.0.0.1", port: 8787, httpPort: 8787 } }, {})).toThrow(/httpPort/i);
	});
});

describe("S9: CLI init reload, offline revoke parity, read-only/push-test lifecycle, doctor & dangling --config", () => {
	it("rp-relay init reloads existing configFile when preserving it (without --force)", async () => {
		const dir = makeTempDir("rp-s9-init-");
		const cfgFile = join(dir, "config.json");
		const existingDataDir = join(dir, "real-data");
		const wrongDataDir = join(dir, "wrong-data");
		writeFileSync(
			cfgFile,
			JSON.stringify({
				listen: { host: "127.0.0.1", port: 18991 },
				publicUrl: "http://127.0.0.1:18991",
				dataDir: existingDataDir,
				relayName: "Preserved",
			}),
		);

		const r = await runCli(["init", "--yes", "--config", cfgFile, "--data-dir", wrongDataDir]);
		expect(r.code).toBe(0);
		expect(r.out).toContain("ya existe");
		expect(existsSync(join(existingDataDir, "relay.db"))).toBe(true);
		expect(existsSync(join(existingDataDir, "admin.token"))).toBe(true);
		expect(existsSync(wrongDataDir)).toBe(false);
	});

	it("offline rp-relay machines revoke mirrors EntityService.revokeMachine DB cleanup atomically", async () => {
		const dir = makeTempDir("rp-s9-revoke-");
		const cfgFile = join(dir, "config.json");
		const dataDir = join(dir, "data");
		// Closed port so adminCall gets ECONNREFUSED
		const s = createServer();
		const closedPort = await new Promise<number>((resolve) => {
			s.listen(0, "127.0.0.1", () => {
				const p = (s.address() as { port: number }).port;
				s.close(() => resolve(p));
			});
		});

		await runCli([
			"init",
			"--yes",
			"--config",
			cfgFile,
			"--data-dir",
			dataDir,
			"--port",
			String(closedPort),
			"--public-url",
			`http://127.0.0.1:${closedPort}`,
		]);

		const dbFile = join(dataDir, "relay.db");
		const db = openDb(dbFile);
		const repos = new Repos(db);
		const now = Date.now();
		repos.devices.insert({ id: "d1", name: "D1", tokenHash: Buffer.from("d1h"), pushKey: Buffer.alloc(32), now });
		repos.machines.insert({
			id: "m1",
			name: "M1",
			hostname: "m1",
			tokenHash: Buffer.from("m1h"),
			context: "personal",
			now,
		});
		repos.agents.upsertFromHello(
			"m1",
			{
				agentId: "a1",
				instance: "i1",
				epoch: "e1",
				session: { id: "s1" },
				status: "working",
				host: { hostname: "m1", pid: 1 },
				pi: { version: "1.0.0", mode: "interactive" },
				plugin: { version: "1.0.0", features: [] },
			},
			now,
		);
		repos.prompts.insert("a1", promptBody("a1", { promptId: "p-open" }) as never, now);
		repos.outbox.insert({
			push_id: "push-1",
			device_id: "d1",
			kind: "prompt",
			ref_id: "p-open",
			body: "{}",
			created_at: now,
			expires_at: now + DAY,
		});
		repos.blobs.insert({
			id: "b-m1",
			sha256: "abc",
			name: "x.png",
			mime: "image/png",
			size: 10,
			uploaded_by: "machine:m1",
			created_at: now,
			expires_at: now + DAY,
		});
		repos.blobs.grant("b-m1", "m1");
		repos.blobs.grantDevice("b-m1", "d1");
		db.close();

		const res = await runCli(["machines", "revoke", "m1"], { RP_CONFIG: cfgFile });
		expect(res.code).toBe(0);

		const check = openDb(dbFile, { readonly: true });
		try {
			const r = new Repos(check);
			expect(r.machines.get("m1")?.revoked_at).toBeTypeOf("number");
			expect(r.agents.get("a1")?.online).toBe(0);
			expect(r.prompts.get("p-open")?.state).toBe("cancelled");
			expect(r.outbox.pendingFor("d1", now)).toHaveLength(0);
			expect(r.blobs.granted("b-m1", "m1")).toBe(false);
			expect(r.blobs.grantedToDevice("b-m1", "d1")).toBe(false);
		} finally {
			check.close();
		}
	});

	it("read-only CLI commands do not auto-migrate and push test does not open SQLite", async () => {
		const dir = makeTempDir("rp-s9-ro-");
		const cfgFile = join(dir, "config.json");
		const dataDir = join(dir, "data");
		mkdirSync(dataDir, { recursive: true, mode: 0o700 });
		const s = createServer();
		const closedPort = await new Promise<number>((resolve) => {
			s.listen(0, "127.0.0.1", () => {
				const p = (s.address() as { port: number }).port;
				s.close(() => resolve(p));
			});
		});
		writeFileSync(
			cfgFile,
			JSON.stringify({
				dataDir,
				listen: { host: "127.0.0.1", port: closedPort },
				publicUrl: `http://127.0.0.1:${closedPort}`,
			}),
		);

		// push test must NOT create relay.db
		const pt = await runCli(["push", "test"], { RP_CONFIG: cfgFile });
		expect(pt.code).toBe(1);
		expect(existsSync(join(dataDir, "relay.db"))).toBe(false);

		// backup list must NOT create relay.db
		const bl = await runCli(["backup", "list"], { RP_CONFIG: cfgFile });
		expect(bl.code).toBe(0);
		expect(existsSync(join(dataDir, "relay.db"))).toBe(false);

		// Create DB at migration v1 only (with migrations 2..11 pending); devices list must NOT auto-migrate it!
		const dbFile = join(dataDir, "relay.db");
		const db = openDb(dbFile);
		const mig1 = readMigrations().find((m) => m.version === 1)!;
		db.exec(
			"CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)",
		);
		db.exec(mig1.sql);
		db.prepare("INSERT INTO schema_migrations VALUES (1, ?, ?)").run(mig1.name, Date.now());
		db.close();

		const dl = await runCli(["devices", "list"], { RP_CONFIG: cfgFile });
		expect(dl.code).toBe(0);
		const check = openDb(dbFile, { readonly: true });
		try {
			expect(pendingMigrations(check).length).toBeGreaterThan(0);
		} finally {
			check.close();
		}
	});

	it("doctor checks missing/mismatched tls.key, ACME cert expiry & key perms, APNs ES256 key, and finite HTTP Date skew", async () => {
		const dir = makeTempDir("rp-s9-doctor-");
		const pairA = generateCert(dir, "a", 90);
		const pairB = generateCert(dir, "b", 90);
		if (!pairA || !pairB) return;

		const dataDir = join(dir, "data");
		const db = openDb(join(dataDir, "relay.db"));
		migrate(db);
		db.close();

		const runWith = async (cfgObj: Record<string, unknown>, dateHeader = new Date().toUTCString()) => {
			const cfgFile = join(dir, `cfg-${Math.random().toString(36).slice(2)}.json`);
			writeFileSync(cfgFile, JSON.stringify({ dataDir, publicUrl: "https://relay.example", ...cfgObj }));
			const prev = process.env.RP_CONFIG;
			process.env.RP_CONFIG = cfgFile;
			try {
				return await runDoctor({
					fetchImpl: (async () =>
						new Response(JSON.stringify({ ok: true, version: "0.15.0" }), {
							status: 200,
							headers: { "content-type": "application/json", date: dateHeader },
						})) as typeof fetch,
				});
			} finally {
				if (prev === undefined) delete process.env.RP_CONFIG;
				else process.env.RP_CONFIG = prev;
			}
		};

		// 1. Missing tls.key -> fail
		const missingKey = await runWith({ tls: { cert: pairA.certPath, key: join(dir, "nope.key") } });
		expect(missingKey.find((c) => c.name === "TLS (clave)")?.level).toBe("fail");

		// 2. Mismatched tls.key -> fail
		chmodSync(pairB.keyPath, 0o600);
		const mismatchKey = await runWith({ tls: { cert: pairA.certPath, key: pairB.keyPath } });
		expect(mismatchKey.find((c) => c.name === "TLS (clave)")?.level).toBe("fail");

		// 3. ACME cert expiry (< 14d warn) & lax key perms (warn)
		const shortCert = generateCert(dir, "short", 5)!;
		const acmeDir = join(dataDir, "acme");
		mkdirSync(acmeDir, { recursive: true, mode: 0o700 });
		copyFileSync(shortCert.certPath, join(acmeDir, "fullchain.pem"));
		copyFileSync(shortCert.keyPath, join(acmeDir, "domain.key"));
		chmodSync(join(acmeDir, "domain.key"), 0o644);
		const acmeChecks = await runWith({ tls: { acme: { domain: "relay.example", email: "ops@relay.example" } } });
		expect(acmeChecks.find((c) => c.name === "TLS (ACME)")?.level).toBe("warn");
		expect(acmeChecks.find((c) => c.name === "TLS (ACME claves)")?.level).toBe("warn");

		// 4. APNs ES256 validation: fake text & RSA key fail, real EC P-256 succeeds
		const fakeP8 = join(dir, "fake.p8");
		writeFileSync(fakeP8, "-----BEGIN PRIVATE KEY-----\nnot-valid\n-----END PRIVATE KEY-----\n", { mode: 0o600 });
		const fakeApns = await runWith({
			apns: { keyId: "K1", teamId: "T1", keyFile: fakeP8, bundleId: "com.example.app", env: "production" },
		});
		expect(fakeApns.find((c) => c.name === "APNs")?.level).toBe("fail");

		const { privateKey: rsaKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const rsaP8 = join(dir, "rsa.p8");
		writeFileSync(rsaP8, rsaKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
		const rsaApns = await runWith({
			apns: { keyId: "K1", teamId: "T1", keyFile: rsaP8, bundleId: "com.example.app", env: "production" },
		});
		expect(rsaApns.find((c) => c.name === "APNs")?.level).toBe("fail");

		const { privateKey: ecKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
		const ecP8 = join(dir, "ec.p8");
		writeFileSync(ecP8, ecKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
		const ecApns = await runWith({
			apns: { keyId: "K1", teamId: "T1", keyFile: ecP8, bundleId: "com.example.app", env: "production" },
		});
		expect(ecApns.find((c) => c.name === "APNs")?.level).toBe("ok");

		// 5. Invalid HTTP Date header -> warn (never ok with NaN)
		const badDate = await runWith({}, "not-a-valid-http-date");
		const clock = badDate.find((c) => c.name === "Reloj");
		expect(clock?.level).toBe("warn");
		expect(clock?.detail).not.toContain("NaN");
	});

	it("CLI rejects dangling --config with exit code 2", async () => {
		const r1 = await runCli(["--config"]);
		expect(r1.code).toBe(2);
		const r2 = await runCli(["doctor", "--config"]);
		expect(r2.code).toBe(2);
		const r3 = await runCli(["--config="]);
		expect(r3.code).toBe(2);
		const r4 = await runCli(["--config", "--help"]);
		expect(r4.code).toBe(2);
	});
});
