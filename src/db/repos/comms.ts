import { DAY } from "../../util/time.js";
import { type DB, stmt } from "../index.js";

export interface CommRow {
	agent_id: string;
	comm_id: string;
	machine_id: string;
	direction: "out" | "in";
	channel: "intercom" | "orchestrator";
	action: "send" | "ask" | "reply" | "handover" | "message";
	peer_session_id: string | null;
	peer_name: string | null;
	peer_cwd: string | null;
	peer_ref: string | null;
	peer_agent_id: string | null;
	message_id: string | null;
	reply_to: string | null;
	expects_reply: number;
	text: string | null;
	truncated: number;
	delivered: number | null;
	at: number;
	created_at: number;
	updated_at: number;
}

export interface CommInput {
	agent_id: string;
	comm_id: string;
	machine_id: string;
	direction: CommRow["direction"];
	channel: CommRow["channel"];
	action: CommRow["action"];
	peer_session_id: string | null;
	peer_name: string | null;
	peer_cwd: string | null;
	peer_ref: string | null;
	peer_agent_id?: string | null;
	message_id: string | null;
	reply_to: string | null;
	expects_reply: boolean;
	text: string | null;
	truncated: boolean;
	delivered: boolean | 0 | 1 | null;
	at: number;
}

export class CommsRepo {
	private pruneTx?: (retentionDays: number, maxRows: number, now: number) => number;
	constructor(private db: DB) {}

	upsert(comm: CommInput): CommRow {
		const now = Date.now();
		return stmt(
			this.db,
			`INSERT INTO comms(
				agent_id, comm_id, machine_id, direction, channel, action,
				peer_session_id, peer_name, peer_cwd, peer_ref, peer_agent_id,
				message_id, reply_to, expects_reply, text, truncated, delivered,
				at, created_at, updated_at
			) VALUES (
				@agent_id, @comm_id, @machine_id, @direction, @channel, @action,
				@peer_session_id, @peer_name, @peer_cwd, @peer_ref, @peer_agent_id,
				@message_id, @reply_to, @expects_reply, @text, @truncated, @delivered,
				@at, @now, @now
			)
			ON CONFLICT(agent_id, comm_id) DO UPDATE SET
				delivered=COALESCE(excluded.delivered, comms.delivered),
				message_id=COALESCE(excluded.message_id, comms.message_id),
				peer_session_id=COALESCE(comms.peer_session_id, excluded.peer_session_id),
				peer_name=COALESCE(comms.peer_name, excluded.peer_name),
				peer_cwd=COALESCE(comms.peer_cwd, excluded.peer_cwd),
				peer_ref=COALESCE(comms.peer_ref, excluded.peer_ref),
				peer_agent_id=COALESCE(comms.peer_agent_id, excluded.peer_agent_id),
				reply_to=COALESCE(comms.reply_to, excluded.reply_to),
				text=COALESCE(comms.text, excluded.text),
				updated_at=excluded.updated_at
			RETURNING *`,
		).get({
			agent_id: comm.agent_id,
			comm_id: comm.comm_id,
			machine_id: comm.machine_id,
			direction: comm.direction,
			channel: comm.channel,
			action: comm.action,
			peer_session_id: comm.peer_session_id,
			peer_name: comm.peer_name,
			peer_cwd: comm.peer_cwd,
			peer_ref: comm.peer_ref,
			peer_agent_id: comm.peer_agent_id ?? null,
			message_id: comm.message_id,
			reply_to: comm.reply_to,
			expects_reply: comm.expects_reply ? 1 : 0,
			text: comm.text,
			truncated: comm.truncated ? 1 : 0,
			delivered: typeof comm.delivered === "boolean" ? Number(comm.delivered) : comm.delivered,
			at: comm.at,
			now,
		}) as CommRow;
	}

	get(agentId: string, commId: string): CommRow | undefined {
		return stmt(this.db, "SELECT * FROM comms WHERE agent_id=? AND comm_id=?").get(agentId, commId) as
			| CommRow
			| undefined;
	}

	findByMessageId(messageId: string): CommRow | undefined {
		return stmt(
			this.db,
			"SELECT * FROM comms WHERE message_id=? ORDER BY at DESC, agent_id ASC, comm_id ASC LIMIT 1",
		).get(messageId) as CommRow | undefined;
	}

	listSince(sinceAt: number, machineId?: string | null, limit = 5_000): CommRow[] {
		if (machineId != null) {
			return stmt(
				this.db,
				"SELECT * FROM comms WHERE at>=? AND machine_id=? ORDER BY at DESC, comm_id DESC LIMIT ?",
			).all(sinceAt, machineId, limit) as CommRow[];
		}
		return stmt(this.db, "SELECT * FROM comms WHERE at>=? ORDER BY at DESC, comm_id DESC LIMIT ?").all(
			sinceAt,
			limit,
		) as CommRow[];
	}

	listConversation(a: string, b: string, before?: number, limit = 50, beforeCommId?: string): CommRow[] {
		const beforeClause =
			before === undefined
				? ""
				: beforeCommId
					? " AND (at < @before OR (at = @before AND comm_id < @beforeCommId))"
					: " AND at < @before";
		return stmt(
			this.db,
			`SELECT * FROM comms
			 WHERE (
				(agent_id = @a AND peer_agent_id = @b)
				OR (agent_id = @b AND peer_agent_id = @a)
				OR (
					agent_id IN (@a, @b)
					AND peer_agent_id IS NULL
					AND message_id IS NOT NULL
					AND EXISTS (
						SELECT 1 FROM comms p
						WHERE p.message_id = comms.message_id
						  AND ((p.agent_id = @a AND p.peer_agent_id = @b) OR (p.agent_id = @b AND p.peer_agent_id = @a))
					)
				)
			 )${beforeClause}
			 ORDER BY at DESC, comm_id DESC LIMIT @limit`,
		).all({ a, b, before, beforeCommId, limit }) as CommRow[];
	}

	listByAgent(agentId: string, limit = 50): CommRow[] {
		return stmt(
			this.db,
			"SELECT * FROM comms WHERE agent_id=? OR peer_agent_id=? ORDER BY at DESC, comm_id DESC LIMIT ?",
		).all(agentId, agentId, limit) as CommRow[];
	}

	listUnresolved(sinceMs = 0, limit = 500): CommRow[] {
		return stmt(
			this.db,
			`SELECT * FROM comms
			 WHERE peer_agent_id IS NULL
			   AND at >= ?
			   AND agent_id NOT IN (SELECT id FROM agents WHERE archived_at IS NOT NULL)
			 ORDER BY at DESC, comm_id DESC
			 LIMIT ?`,
		).all(sinceMs, limit) as CommRow[];
	}

	setPeerAgentId(agentId: string, commId: string, peerAgentId: string, redactText = false): void {
		if (redactText) {
			stmt(this.db, "UPDATE comms SET peer_agent_id=?, text=NULL, updated_at=? WHERE agent_id=? AND comm_id=?").run(
				peerAgentId,
				Date.now(),
				agentId,
				commId,
			);
			return;
		}
		stmt(this.db, "UPDATE comms SET peer_agent_id=?, updated_at=? WHERE agent_id=? AND comm_id=?").run(
			peerAgentId,
			Date.now(),
			agentId,
			commId,
		);
	}

	prune(retentionDays = 7, maxRows = 20_000, now = Date.now()): number {
		this.pruneTx ??= this.db.transaction((days: number, max: number, currentTime: number) => {
			const notArchived = "agent_id NOT IN (SELECT id FROM agents WHERE archived_at IS NOT NULL)";
			let deleted = stmt(this.db, `DELETE FROM comms WHERE at<? AND ${notArchived}`).run(
				currentTime - days * DAY,
			).changes;
			const remaining = (stmt(this.db, `SELECT COUNT(*) AS n FROM comms WHERE ${notArchived}`).get() as { n: number })
				.n;
			if (remaining > max) {
				deleted += stmt(
					this.db,
					`DELETE FROM comms WHERE ${notArchived} AND rowid IN (
						SELECT rowid FROM comms WHERE ${notArchived} ORDER BY at ASC, agent_id ASC, comm_id ASC LIMIT ?
					)`,
				).run(remaining - max).changes;
			}
			return deleted;
		});
		return this.pruneTx(retentionDays, maxRows, now);
	}
}
