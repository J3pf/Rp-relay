import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate, readMigrations } from "../src/db/migrate.js";

describe("migration 0011_agent_triage_metadata", () => {
	let dir: string;
	let db: Database.Database;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "rp-mig0011-"));
		db = new Database(join(dir, "relay.db"));
		db.pragma("journal_mode = WAL");
	});

	afterEach(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function columnsOf(table: string): { name: string; type: string; notnull: number; dflt_value: string | null }[] {
		return db.prepare(`PRAGMA table_info(${table})`).all() as {
			name: string;
			type: string;
			notnull: number;
			dflt_value: string | null;
		}[];
	}

	it("applies 0011 to a schema v10 database, preserves existing agents, and adds nullable last_error and last_done_seq", () => {
		const upTo0010 = join(dir, "migrations-v0010");
		mkdirSync(upTo0010);
		for (const migration of readMigrations(MIGRATIONS_DIR).filter((item) => item.version <= 10)) {
			writeFileSync(join(upTo0010, migration.name), migration.sql);
		}
		expect(migrate(db, { dir: upTo0010 })).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

		const now = Date.now();
		db.prepare(
			"INSERT INTO machines(id, name, token_hash, context, created_at, last_seen_at) VALUES ('m-1', 'Devbox', ?, 'work', ?, ?)",
		).run(Buffer.alloc(32), now, now);
		db.prepare(
			"INSERT INTO agents(id, machine_id, kind, instance, epoch, session_id, session_name, status, online, first_seen_at, last_seen_at) VALUES ('m-1:a-1', 'm-1', 'pi', 'inst-1', 'ep-1', 'sess-1', 'Agent 1', 'idle', 0, ?, ?)",
		).run(now, now);

		expect(columnsOf("agents").map((column) => column.name)).not.toContain("last_error");
		expect(columnsOf("agents").map((column) => column.name)).not.toContain("last_done_seq");

		expect(migrate(db, { dir: MIGRATIONS_DIR })).toEqual([11]);
		expect(migrate(db, { dir: MIGRATIONS_DIR })).toEqual([]);

		expect(columnsOf("agents")).toContainEqual(
			expect.objectContaining({ name: "last_error", type: "TEXT", notnull: 0, dflt_value: null }),
		);
		expect(columnsOf("agents")).toContainEqual(
			expect.objectContaining({ name: "last_done_seq", type: "INTEGER", notnull: 0, dflt_value: null }),
		);

		const existing = db.prepare("SELECT id, last_error, last_done_seq FROM agents WHERE id='m-1:a-1'").get();
		expect(existing).toEqual({ id: "m-1:a-1", last_error: null, last_done_seq: null });
	});

	it("migrates a fresh database from schema 0 through version 11", () => {
		const expected = readMigrations(MIGRATIONS_DIR).map((migration) => migration.version);
		expect(expected.at(-1)).toBe(11);
		expect(migrate(db, { dir: MIGRATIONS_DIR })).toEqual(expected);
		expect(migrate(db, { dir: MIGRATIONS_DIR })).toEqual([]);
	});
});
