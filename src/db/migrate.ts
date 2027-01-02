import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Database } from "better-sqlite3";

export const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations", import.meta.url));

export interface MigrationFile {
	version: number;
	name: string;
	sql: string;
}

export function readMigrations(dir = MIGRATIONS_DIR): MigrationFile[] {
	const files = readdirSync(dir)
		.filter((f) => /^\d{4}_.+\.sql$/.test(f))
		.sort()
		.map((f) => ({ version: Number(f.slice(0, 4)), name: f, sql: readFileSync(join(dir, f), "utf8") }));
	const seen = new Map<number, string>();
	for (const m of files) {
		const prev = seen.get(m.version);
		if (prev !== undefined) {
			throw new Error(`versión de migración duplicada ${m.version}: ${prev} y ${m.name}`);
		}
		seen.set(m.version, m.name);
	}
	return files;
}

function ensureMigrationsTable(db: Database): boolean {
	if (db.readonly) {
		const tbl = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
		return tbl !== undefined;
	}
	db.exec(
		"CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)",
	);
	return true;
}

export function appliedVersions(db: Database): Set<number> {
	if (!ensureMigrationsTable(db)) return new Set();
	const rows = db.prepare("SELECT version FROM schema_migrations").all() as { version: number }[];
	return new Set(rows.map((r) => r.version));
}

export function currentVersion(db: Database): number {
	if (!ensureMigrationsTable(db)) return 0;
	const row = db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number | null };
	return row.v ?? 0;
}

export function pendingMigrations(db: Database, dir = MIGRATIONS_DIR): MigrationFile[] {
	const applied = appliedVersions(db);
	return readMigrations(dir).filter((m) => !applied.has(m.version));
}

/**
 * Aplica las migraciones pendientes, cada una en su propia transacción `BEGIN IMMEDIATE`
 * re-verificando `schema_migrations` bajo bloqueo de escritura para evitar carreras al arrancar.
 * `beforeApply` permite hacer una copia de seguridad previa (reversibilidad) sólo si hay algo que aplicar.
 */
export function migrate(
	db: Database,
	opts: { dir?: string; beforeApply?: (pending: MigrationFile[]) => void } = {},
): number[] {
	const pending = pendingMigrations(db, opts.dir);
	if (pending.length === 0) return [];
	opts.beforeApply?.(pending);
	const applied: number[] = [];
	const applyOne = db.transaction((m: MigrationFile): boolean => {
		const exists = db.prepare("SELECT 1 FROM schema_migrations WHERE version = ?").get(m.version);
		if (exists) return false;
		db.exec(m.sql);
		db.prepare("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?,?,?)").run(
			m.version,
			m.name,
			Date.now(),
		);
		return true;
	});
	for (const m of pending) {
		if (applyOne.immediate(m)) applied.push(m.version);
	}
	return applied;
}
