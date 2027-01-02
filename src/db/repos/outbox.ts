import { HOUR } from "../../util/time.js";
import { type DB, stmt } from "../index.js";

export interface OutboxRow {
	push_id: string;
	device_id: string;
	kind: string;
	ref_id: string | null;
	body: string;
	created_at: number;
	expires_at: number;
	acked_at: number | null;
}

/** Entregas del canal directo pendientes de `push.ack`. */
export class OutboxRepo {
	private insertTx?: (r: Omit<OutboxRow, "acked_at">) => void;
	constructor(private db: DB) {}
	insert(r: Omit<OutboxRow, "acked_at">): void {
		this.insertTx ??= this.db.transaction((row: Omit<OutboxRow, "acked_at">) => {
			if (row.ref_id !== null) {
				stmt(
					this.db,
					"UPDATE push_outbox SET acked_at=? WHERE device_id=? AND kind=? AND ref_id=? AND acked_at IS NULL",
				).run(row.created_at, row.device_id, row.kind, row.ref_id);
			}
			stmt(
				this.db,
				"INSERT OR IGNORE INTO push_outbox(push_id,device_id,kind,ref_id,body,created_at,expires_at) VALUES (?,?,?,?,?,?,?)",
			).run(row.push_id, row.device_id, row.kind, row.ref_id, row.body, row.created_at, row.expires_at);
		});
		this.insertTx(r);
	}
	deleteForDevice(deviceId: string): number {
		return stmt(this.db, "DELETE FROM push_outbox WHERE device_id=?").run(deviceId).changes;
	}
	ack(pushId: string, deviceId: string, now: number): boolean {
		return (
			stmt(this.db, "UPDATE push_outbox SET acked_at=? WHERE push_id=? AND device_id=? AND acked_at IS NULL").run(
				now,
				pushId,
				deviceId,
			).changes > 0
		);
	}
	/** Cancela las entregas pendientes de un prompt (la notificación ya no hace falta) sin borrar los `cancel`. */
	dropPromptDeliveries(promptId: string, now: number): void {
		this.dropByRefAndKind(promptId, "prompt", now);
	}
	dropByRefAndKind(refId: string, kind: string, now: number): void {
		stmt(this.db, "UPDATE push_outbox SET acked_at=? WHERE ref_id=? AND kind=? AND acked_at IS NULL").run(
			now,
			refId,
			kind,
		);
	}
	pendingFor(deviceId: string, now: number): OutboxRow[] {
		return stmt(
			this.db,
			"SELECT * FROM push_outbox WHERE device_id=? AND acked_at IS NULL AND expires_at>? ORDER BY created_at",
		).all(deviceId, now) as OutboxRow[];
	}
	purge(now: number): number {
		const expired = stmt(this.db, "DELETE FROM push_outbox WHERE expires_at<?").run(now).changes;
		const acked = stmt(this.db, "DELETE FROM push_outbox WHERE acked_at IS NOT NULL AND acked_at<?").run(
			now - HOUR,
		).changes;
		return expired + acked;
	}
}
