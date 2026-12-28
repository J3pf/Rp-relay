import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate, readMigrations } from "../src/db/migrate.js";

/**
 * `0010_pubkeys.sql` adds `machines.pubkey` and `devices.pubkey` (PROTOCOLO-V2 §1).
 * It must apply to a database that is already past every earlier migration, which is
 * why the file cannot reuse a prefix that an installed relay has already applied:
 * `pendingMigrations` keeps only `version > currentVersion`.
 */
describe("migration 0010_pubkeys", () => {
	let dir: string;
	let db: Database.Database;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "rp-mig0010-"));
		db = new Database(join(dir, "relay.db"));
		db.pragma("journal_mode = WAL");
	});

	afterEach(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function columnsOf(table: string): { name: string; type: string }[] {
		return db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; type: string }[];
	}

	it("applies 0010 to a database already at schema version 9 and adds both public key columns", () => {
		const upTo0009 = join(dir, "migrations-v0009");
		mkdirSync(upTo0009);
		for (const migration of readMigrations(MIGRATIONS_DIR).filter((item) => item.version <= 9)) {
			writeFileSync(join(upTo0009, migration.name), migration.sql);
		}
		expect(migrate(db, { dir: upTo0009 })).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);

		expect(columnsOf("machines").map((column) => column.name)).not.toContain("pubkey");
		expect(columnsOf("devices").map((column) => column.name)).not.toContain("pubkey");

		expect(migrate(db, { dir: MIGRATIONS_DIR })).toContain(10);

		expect(columnsOf("machines")).toContainEqual(expect.objectContaining({ name: "pubkey", type: "TEXT" }));
		expect(columnsOf("devices")).toContainEqual(expect.objectContaining({ name: "pubkey", type: "TEXT" }));
		expect(migrate(db, { dir: MIGRATIONS_DIR })).toEqual([]);
	});

	it("migrates a fresh database from schema 0 through version 10 and beyond", () => {
		const expected = readMigrations(MIGRATIONS_DIR).map((migration) => migration.version);

		expect(expected).toContain(10);
		expect(migrate(db, { dir: MIGRATIONS_DIR })).toEqual(expected);
		expect(migrate(db, { dir: MIGRATIONS_DIR })).toEqual([]);

		expect(columnsOf("machines")).toContainEqual(expect.objectContaining({ name: "pubkey", type: "TEXT" }));
		expect(columnsOf("devices")).toContainEqual(expect.objectContaining({ name: "pubkey", type: "TEXT" }));
	});
});
