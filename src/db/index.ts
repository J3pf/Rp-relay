import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

export type DB = Database.Database;

function enforceDbFilePermissions(path: string): void {
	for (const file of [path, `${path}-wal`, `${path}-shm`]) {
		if (!existsSync(file)) continue;
		try {
			chmodSync(file, 0o600);
		} catch {
			// non-POSIX filesystems
		}
	}
}

export function openDb(path: string, opts: { readonly?: boolean } = {}): DB {
	if (path !== ":memory:" && !opts.readonly) {
		const dir = dirname(path);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		try {
			chmodSync(dir, 0o700);
		} catch {
			// non-POSIX or unowned parent directory
		}
	}
	const db = new Database(path, { readonly: opts.readonly ?? false, timeout: 5000 });
	db.pragma("busy_timeout = 5000");
	if (!opts.readonly) {
		db.pragma("journal_mode = WAL");
		db.pragma("journal_size_limit = 67108864");
		db.pragma("synchronous = NORMAL");
		db.pragma("temp_store = MEMORY");
		db.pragma("cache_size = -64000");
		if (path !== ":memory:") enforceDbFilePermissions(path);
	}
	db.pragma("foreign_keys = ON");
	return db;
}

const stmtCache = new WeakMap<DB, Map<string, Database.Statement>>();

/** Obtiene o compila un `PreparedStatement` cacheado por instancia de base de datos y sentencia SQL. */
export function stmt(db: DB, sql: string): Database.Statement {
	let map = stmtCache.get(db);
	if (!map) {
		map = new Map();
		stmtCache.set(db, map);
	}
	let s = map.get(sql);
	if (!s) {
		s = db.prepare(sql);
		map.set(sql, s);
	}
	return s;
}

export { Database };
