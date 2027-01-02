import { type DB, stmt } from "../index.js";

export interface PairingRow {
	code_hash: Buffer;
	kind: "device" | "machine";
	expires_at: number;
	used_at: number | null;
	created_by: string | null;
	meta: string | null;
}

export const MAX_ACTIVE_PAIRING_CODES = 50;

export class PairingRepo {
	private insertTx?: (c: {
		codeHash: Buffer;
		kind: "device" | "machine";
		expiresAt: number;
		createdBy: string | null;
		meta?: unknown;
	}) => void;
	constructor(private db: DB) {}
	insert(c: {
		codeHash: Buffer;
		kind: "device" | "machine";
		expiresAt: number;
		createdBy: string | null;
		meta?: unknown;
	}): void {
		this.insertTx ??= this.db.transaction(
			(code: {
				codeHash: Buffer;
				kind: "device" | "machine";
				expiresAt: number;
				createdBy: string | null;
				meta?: unknown;
			}) => {
				stmt(this.db, "INSERT INTO pairing_codes(code_hash,kind,expires_at,created_by,meta) VALUES (?,?,?,?,?)").run(
					code.codeHash,
					code.kind,
					code.expiresAt,
					code.createdBy,
					code.meta === undefined ? null : JSON.stringify(code.meta),
				);
				stmt(
					this.db,
					`DELETE FROM pairing_codes WHERE used_at IS NULL AND kind=? AND code_hash IN (
						SELECT code_hash FROM pairing_codes WHERE used_at IS NULL AND kind=? ORDER BY expires_at DESC LIMIT -1 OFFSET ?
					)`,
				).run(code.kind, code.kind, MAX_ACTIVE_PAIRING_CODES);
			},
		);
		this.insertTx(c);
	}
	/** Consume el código de forma atómica; devuelve la fila sólo si era válido, del tipo pedido y no usado. */
	consume(codeHash: Buffer, kind: "device" | "machine", now: number): PairingRow | undefined {
		const row = stmt(
			this.db,
			"UPDATE pairing_codes SET used_at=? WHERE code_hash=? AND kind=? AND used_at IS NULL AND expires_at>? RETURNING *",
		).get(now, codeHash, kind, now) as PairingRow | undefined;
		return row;
	}
	deleteUnusedByCreator(deviceId: string): number {
		return stmt(this.db, "DELETE FROM pairing_codes WHERE created_by=? AND used_at IS NULL").run(deviceId).changes;
	}
	purge(before: number): number {
		return stmt(this.db, "DELETE FROM pairing_codes WHERE expires_at<? OR used_at<?").run(before, before).changes;
	}
}
