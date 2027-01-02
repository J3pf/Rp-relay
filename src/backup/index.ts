import { randomBytes } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { chmod, link, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import type { DB } from "../db/index.js";
import { DAY, HOUR } from "../util/time.js";

const ORPHAN_TMP_MAX_AGE_MS = HOUR;
const ORPHAN_TMP_RE = /^rp-.*\.db\.tmp-.+$/;

const stamp = (d: Date) =>
	`${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}-${String(d.getUTCHours()).padStart(2, "0")}${String(d.getUTCMinutes()).padStart(2, "0")}${String(d.getUTCSeconds()).padStart(2, "0")}`;

const tempSuffix = () => `${process.pid}-${randomBytes(6).toString("hex")}`;

function ensureDir700Sync(dir: string): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		chmodSync(dir, 0o700);
	} catch {
		// non-POSIX or unowned directory
	}
}

async function ensureDir700Async(dir: string): Promise<void> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	try {
		await chmod(dir, 0o700);
	} catch {
		// non-POSIX or unowned directory
	}
}

function chmod600Sync(file: string): void {
	try {
		chmodSync(file, 0o600);
	} catch {
		// non-POSIX filesystems
	}
}

async function chmod600Async(file: string): Promise<void> {
	try {
		await chmod(file, 0o600);
	} catch {
		// non-POSIX filesystems
	}
}

function commitTempSync(tmp: string, dir: string, at: Date): string {
	const base = stamp(at);
	let n = 0;
	for (;;) {
		const target = join(dir, n === 0 ? `rp-${base}.db` : `rp-${base}-${n}.db`);
		n++;
		try {
			linkSync(tmp, target);
			rmSync(tmp, { force: true });
			return target;
		} catch (e) {
			const code = (e as NodeJS.ErrnoException).code;
			if (code === "EEXIST") continue;
			if (code === "EPERM" || code === "EXDEV" || code === "ENOTSUP" || code === "ENOSYS") {
				if (existsSync(target)) continue;
				renameSync(tmp, target);
				return target;
			}
			throw e;
		}
	}
}

async function commitTempAsync(tmp: string, dir: string, at: Date): Promise<string> {
	const base = stamp(at);
	let n = 0;
	for (;;) {
		const target = join(dir, n === 0 ? `rp-${base}.db` : `rp-${base}-${n}.db`);
		n++;
		try {
			await link(tmp, target);
			await rm(tmp, { force: true });
			return target;
		} catch (e) {
			const code = (e as NodeJS.ErrnoException).code;
			if (code === "EEXIST") continue;
			if (code === "EPERM" || code === "EXDEV" || code === "ENOTSUP" || code === "ENOSYS") {
				if (existsSync(target)) continue;
				await rename(tmp, target);
				return target;
			}
			throw e;
		}
	}
}

const activeBackupsByDb = new WeakMap<DB, Promise<void>>();

/** Copia consistente con `VACUUM INTO` (segura con el relay en marcha, modo WAL). */
export function backupNow(db: DB, dir: string, at = new Date()): string {
	ensureDir700Sync(dir);
	const tmp = join(dir, `rp-${stamp(at)}.db.tmp-${tempSuffix()}`);
	rmSync(tmp, { force: true });
	try {
		db.prepare("VACUUM INTO ?").run(tmp);
		chmod600Sync(tmp);
		return commitTempSync(tmp, dir, at);
	} catch (e) {
		rmSync(tmp, { force: true });
		throw e;
	}
}

/** Non-blocking hot SQLite backup using better-sqlite3's incremental async `db.backup()` API. */
export async function backupNowAsync(
	db: DB,
	dir: string,
	at = new Date(),
	opts?: { shouldAbort?: () => boolean },
): Promise<string> {
	if (opts?.shouldAbort?.()) throw new Error("backup aborted");
	const prev = activeBackupsByDb.get(db);
	const run = (prev ? prev.catch(() => {}) : Promise.resolve()).then(async () => {
		if (prev && opts?.shouldAbort?.()) throw new Error("backup aborted");
		await ensureDir700Async(dir);
		const tmp = join(dir, `rp-${stamp(at)}.db.tmp-${tempSuffix()}`);
		await rm(tmp, { force: true });
		await rm(`${tmp}-wal`, { force: true });
		await rm(`${tmp}-shm`, { force: true });
		try {
			await db.backup(tmp, {
				progress: () => {
					if (opts?.shouldAbort?.()) throw new Error("backup aborted");
					return 100;
				},
			});
			if (opts?.shouldAbort?.()) throw new Error("backup aborted");
			// Normalize copied WAL header to rollback mode so the backup is standalone (no -wal/-shm sidecars on verify/restore).
			const snapDb = new Database(tmp);
			try {
				snapDb.pragma("journal_mode = DELETE");
			} finally {
				snapDb.close();
			}
			await rm(`${tmp}-wal`, { force: true });
			await rm(`${tmp}-shm`, { force: true });
			if (opts?.shouldAbort?.()) throw new Error("backup aborted");
			await chmod600Async(tmp);
			return await commitTempAsync(tmp, dir, at);
		} catch (e) {
			await rm(tmp, { force: true }).catch(() => {});
			await rm(`${tmp}-wal`, { force: true }).catch(() => {});
			await rm(`${tmp}-shm`, { force: true }).catch(() => {});
			throw e;
		}
	});
	const tail = run.then(
		() => undefined,
		() => undefined,
	);
	activeBackupsByDb.set(db, tail);
	void tail.finally(() => {
		if (activeBackupsByDb.get(db) === tail) activeBackupsByDb.delete(db);
	});
	return run;
}

export function listBackups(dir: string): { file: string; path: string; mtimeMs: number; size: number }[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((f) => /^rp-.*\.db$/.test(f))
		.map((f) => {
			const path = join(dir, f);
			const st = statSync(path);
			return { file: f, path, mtimeMs: st.mtimeMs, size: st.size };
		})
		.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function selectBackupsToPrune(
	backups: { path: string; mtimeMs: number }[],
	keepDays: number,
	now: number,
	verifyFn: (path: string) => VerifyResult = verifyDb,
): string[] {
	if (backups.length <= 1) return [];
	let protectedPath = backups[0]!.path;
	if (backups.every((b) => now - b.mtimeMs > keepDays * DAY)) {
		const newestValid = backups.find((b) => verifyFn(b.path).ok);
		if (newestValid) protectedPath = newestValid.path;
	}
	return backups.filter((b) => b.path !== protectedPath && now - b.mtimeMs > keepDays * DAY).map((b) => b.path);
}

function pruneOrphanTmpSync(dir: string, now: number): void {
	if (!existsSync(dir)) return;
	for (const f of readdirSync(dir)) {
		if (!ORPHAN_TMP_RE.test(f)) continue;
		const path = join(dir, f);
		try {
			const st = statSync(path);
			if (now - st.mtimeMs > ORPHAN_TMP_MAX_AGE_MS) rmSync(path, { force: true });
		} catch {
			// ignore concurrent removal or unreadable entry
		}
	}
}

export function pruneBackups(dir: string, keepDays: number, now = Date.now()): number {
	pruneOrphanTmpSync(dir, now);
	const toDelete = selectBackupsToPrune(listBackups(dir), keepDays, now, verifyDb);
	for (const path of toDelete) rmSync(path, { force: true });
	return toDelete.length;
}

export async function pruneBackupsAsync(dir: string, keepDays: number, now = Date.now()): Promise<number> {
	let entries: string[];
	try {
		entries = await readdir(dir);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0;
		throw e;
	}
	const backups: { file: string; path: string; mtimeMs: number; size: number }[] = [];
	for (const f of entries) {
		const path = join(dir, f);
		if (ORPHAN_TMP_RE.test(f)) {
			try {
				const st = await stat(path);
				if (now - st.mtimeMs > ORPHAN_TMP_MAX_AGE_MS) await rm(path, { force: true });
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
					// ignore transient stat/rm errors on orphan temp files
				}
			}
			continue;
		}
		if (!/^rp-.*\.db$/.test(f)) continue;
		try {
			const st = await stat(path);
			backups.push({ file: f, path, mtimeMs: st.mtimeMs, size: st.size });
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw e;
		}
	}
	backups.sort((a, b) => b.mtimeMs - a.mtimeMs);
	const toDelete = selectBackupsToPrune(backups, keepDays, now, (path) => verifyDb(path, { quick: true }));
	for (const path of toDelete) await rm(path, { force: true });
	return toDelete.length;
}

export interface VerifyResult {
	ok: boolean;
	detail: string;
}

/** `PRAGMA integrity_check` (o `quick_check` si `opts.quick`) + presencia del esquema del relay. */
export function verifyDb(file: string, opts?: { quick?: boolean }): VerifyResult {
	let db: Database.Database | undefined;
	try {
		db = new Database(file, { readonly: true, fileMustExist: true });
		if (opts?.quick) {
			const rows = db.pragma("quick_check") as { quick_check: string }[];
			const res = rows.map((r) => r.quick_check).join("; ");
			if (res !== "ok") return { ok: false, detail: `quick_check: ${res}` };
		} else {
			const rows = db.pragma("integrity_check") as { integrity_check: string }[];
			const res = rows.map((r) => r.integrity_check).join("; ");
			if (res !== "ok") return { ok: false, detail: `integrity_check: ${res}` };
		}
		const t = db
			.prepare(
				"SELECT name FROM sqlite_master WHERE type='table' AND name IN ('devices','machines','agents','prompts')",
			)
			.all();
		if (t.length < 4) return { ok: false, detail: "no parece una base de datos de rp-relay (faltan tablas)" };
		return { ok: true, detail: "ok" };
	} catch (e) {
		return { ok: false, detail: (e as Error).message };
	} finally {
		db?.close();
	}
}

/**
 * Restaura una copia sobre `dbFile` (el relay debe estar parado). La base anterior y sus archivos
 * `-wal`/`-shm` se conservan como `<dbFile>.pre-restore-<fecha>` (+ `-wal`/`-shm`).
 */
export function restoreBackup(
	backupFile: string,
	dbFile: string,
	at = new Date(),
	opts?: { force?: boolean },
): { previous: string | null } {
	const backupWal = `${backupFile}-wal`;
	if (existsSync(backupWal) && statSync(backupWal).size > 0) {
		throw new Error(
			"la copia de seguridad tiene un archivo -wal sin checkpoint; haz checkpoint antes de restaurar o usa una copia autocontenida",
		);
	}
	const v = verifyDb(backupFile);
	if (!v.ok) throw new Error(`la copia no es válida: ${v.detail}`);

	ensureDir700Sync(dirname(dbFile));

	if (existsSync(dbFile) && !opts?.force) {
		let probe: Database.Database | undefined;
		try {
			probe = new Database(dbFile, { fileMustExist: true, timeout: 0 });
			probe.pragma("busy_timeout = 0");
			probe.pragma("locking_mode = EXCLUSIVE");
			probe.exec("BEGIN EXCLUSIVE");
			probe.exec("ROLLBACK");
		} catch (e) {
			const code = (e as { code?: string }).code;
			if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") {
				throw new Error(
					`la base de datos está en uso o bloqueada (${(e as Error).message}); detén el relay antes de restaurar o usa --force`,
				);
			}
			if (code !== "SQLITE_NOTADB" && code !== "SQLITE_CORRUPT") {
				throw e;
			}
		} finally {
			probe?.close();
		}
	}

	const tmpFile = `${dbFile}.restore-${tempSuffix()}.tmp`;
	try {
		copyFileSync(backupFile, tmpFile);
		chmod600Sync(tmpFile);
		const staged = verifyDb(tmpFile);
		if (!staged.ok) throw new Error(`la base restaurada no pasó la verificación: ${staged.detail}`);
	} catch (e) {
		rmSync(tmpFile, { force: true });
		throw e;
	}

	let previous: string | null = null;
	let movedMain = false;
	let movedWal = false;
	let movedShm = false;
	const walFile = `${dbFile}-wal`;
	const shmFile = `${dbFile}-shm`;
	try {
		if (existsSync(dbFile)) {
			let prev = `${dbFile}.pre-restore-${stamp(at)}`;
			let n = 1;
			while (existsSync(prev)) prev = `${dbFile}.pre-restore-${stamp(at)}-${n++}`;
			previous = prev;
			renameSync(dbFile, previous);
			movedMain = true;
			if (existsSync(walFile)) {
				renameSync(walFile, `${previous}-wal`);
				movedWal = true;
			}
			if (existsSync(shmFile)) {
				renameSync(shmFile, `${previous}-shm`);
				movedShm = true;
			}
		} else {
			rmSync(walFile, { force: true });
			rmSync(shmFile, { force: true });
		}
		renameSync(tmpFile, dbFile);
		chmod600Sync(dbFile);
		const after = verifyDb(dbFile);
		if (!after.ok) throw new Error(`la base restaurada no pasó la verificación: ${after.detail}`);
	} catch (e) {
		rmSync(tmpFile, { force: true });
		if (previous) {
			if (movedMain && existsSync(previous)) {
				rmSync(dbFile, { force: true });
				renameSync(previous, dbFile);
			}
			if (movedWal && existsSync(`${previous}-wal`)) {
				rmSync(walFile, { force: true });
				renameSync(`${previous}-wal`, walFile);
			}
			if (movedShm && existsSync(`${previous}-shm`)) {
				rmSync(shmFile, { force: true });
				renameSync(`${previous}-shm`, shmFile);
			}
		}
		throw e;
	}
	return { previous };
}
