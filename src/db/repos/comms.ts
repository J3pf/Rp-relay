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
			`WITH conv_raw AS (
				SELECT c.*
				FROM comms c
				JOIN machines m ON m.id = c.machine_id AND m.revoked_at IS NULL
				WHERE (
					(c.agent_id = @a AND c.peer_agent_id = @b)
					OR (c.agent_id = @b AND c.peer_agent_id = @a)
					OR (
						c.agent_id IN (@a, @b)
						AND c.peer_agent_id IS NULL
						AND c.message_id IS NOT NULL
						AND EXISTS (
							SELECT 1
							FROM comms p
							JOIN machines pm ON pm.id = p.machine_id AND pm.revoked_at IS NULL
							WHERE p.message_id = c.message_id
							  AND ((p.agent_id = @a AND p.peer_agent_id = @b) OR (p.agent_id = @b AND p.peer_agent_id = @a))
						)
					)
				)
				AND NOT EXISTS (
					SELECT 1 FROM agents ea
					JOIN machines em ON em.id = ea.machine_id
					WHERE ea.id IN (@a, @b) AND em.revoked_at IS NOT NULL
				)
				AND NOT EXISTS (
					SELECT 1 FROM agents ag
					JOIN machines am ON am.id = ag.machine_id
					WHERE ag.id = c.agent_id AND am.revoked_at IS NOT NULL
				)
				AND (
					c.peer_agent_id IS NULL
					OR NOT EXISTS (
						SELECT 1 FROM agents pag
						JOIN machines pam ON pam.id = pag.machine_id
						WHERE pag.id = c.peer_agent_id AND pam.revoked_at IS NOT NULL
					)
				)
			),
			ranked AS (
				SELECT
					r.*,
					ROW_NUMBER() OVER (
						PARTITION BY CASE WHEN r.message_id IS NOT NULL THEN 'm:' || r.message_id ELSE 'r:' || r.agent_id || char(0) || r.comm_id END
						ORDER BY CASE WHEN r.direction = 'out' THEN 0 ELSE 1 END ASC, r.at ASC, r.comm_id ASC, r.agent_id ASC
					) AS rn,
					MIN(r.at) OVER (
						PARTITION BY CASE WHEN r.message_id IS NOT NULL THEN 'm:' || r.message_id ELSE 'r:' || r.agent_id || char(0) || r.comm_id END
					) AS min_at
				FROM conv_raw r
			),
			deduped AS (
				SELECT
					r.agent_id,
					r.comm_id,
					r.machine_id,
					r.direction,
					r.channel,
					r.action,
					r.peer_session_id,
					r.peer_name,
					r.peer_cwd,
					r.peer_ref,
					COALESCE(
						r.peer_agent_id,
						CASE WHEN r.message_id IS NOT NULL THEN (
							SELECT other.agent_id
							FROM conv_raw other
							WHERE other.message_id = r.message_id
							  AND other.direction != r.direction
							  AND other.agent_id != r.agent_id
							ORDER BY other.at ASC, other.comm_id ASC
							LIMIT 1
						) END
					) AS peer_agent_id,
					r.message_id,
					COALESCE(
						r.reply_to,
						CASE WHEN r.message_id IS NOT NULL THEN (
							SELECT other.reply_to
							FROM conv_raw other
							WHERE other.message_id = r.message_id
							  AND other.reply_to IS NOT NULL
							ORDER BY CASE WHEN other.direction = 'out' THEN 0 ELSE 1 END ASC, other.at ASC, other.comm_id ASC
							LIMIT 1
						) END
					) AS reply_to,
					r.expects_reply,
					COALESCE(
						r.text,
						CASE WHEN r.message_id IS NOT NULL THEN (
							SELECT other.text
							FROM conv_raw other
							WHERE other.message_id = r.message_id
							  AND other.text IS NOT NULL
							ORDER BY CASE WHEN other.direction = r.direction THEN 0 ELSE 1 END ASC,
							         CASE WHEN other.direction = 'out' THEN 0 ELSE 1 END ASC,
							         other.at ASC, other.comm_id ASC
							LIMIT 1
						) END
					) AS text,
					r.truncated,
					r.delivered,
					r.min_at AS at,
					r.created_at,
					r.updated_at
				FROM ranked r
				WHERE r.rn = 1
			)
			SELECT * FROM deduped
			WHERE 1=1${beforeClause}
			ORDER BY at DESC, comm_id DESC, agent_id ASC
			LIMIT @limit`,
		).all({ a, b, before, beforeCommId, limit }) as CommRow[];
	}

	listByAgent(agentId: string, limit = 50): CommRow[] {
		return stmt(
			this.db,
			`WITH agent_raw AS (
				SELECT c.*
				FROM comms c
				JOIN machines m ON m.id = c.machine_id AND m.revoked_at IS NULL
				WHERE (c.agent_id = @agentId OR c.peer_agent_id = @agentId)
				  AND NOT EXISTS (
					SELECT 1 FROM agents ta
					JOIN machines tm ON tm.id = ta.machine_id
					WHERE ta.id = @agentId AND tm.revoked_at IS NOT NULL
				  )
				  AND NOT EXISTS (
					SELECT 1 FROM agents ag
					JOIN machines am ON am.id = ag.machine_id
					WHERE ag.id = c.agent_id AND am.revoked_at IS NOT NULL
				  )
				  AND (
					c.peer_agent_id IS NULL
					OR NOT EXISTS (
						SELECT 1 FROM agents pag
						JOIN machines pam ON pam.id = pag.machine_id
						WHERE pag.id = c.peer_agent_id AND pam.revoked_at IS NOT NULL
					)
				  )
				  AND (
					c.peer_agent_id IS NOT NULL
					OR c.message_id IS NULL
					OR NOT EXISTS (
						SELECT 1 FROM comms p
						JOIN machines pm ON pm.id = p.machine_id
						WHERE p.message_id = c.message_id AND pm.revoked_at IS NOT NULL
					)
				  )
			),
			ranked AS (
				SELECT
					r.*,
					ROW_NUMBER() OVER (
						PARTITION BY CASE WHEN r.message_id IS NOT NULL THEN 'm:' || r.message_id ELSE 'r:' || r.agent_id || char(0) || r.comm_id END
						ORDER BY CASE WHEN r.direction = 'out' THEN 0 ELSE 1 END ASC, r.at ASC, r.comm_id ASC, r.agent_id ASC
					) AS rn,
					MIN(r.at) OVER (
						PARTITION BY CASE WHEN r.message_id IS NOT NULL THEN 'm:' || r.message_id ELSE 'r:' || r.agent_id || char(0) || r.comm_id END
					) AS min_at
				FROM agent_raw r
			)
			SELECT
				r.agent_id,
				r.comm_id,
				r.machine_id,
				r.direction,
				r.channel,
				r.action,
				r.peer_session_id,
				r.peer_name,
				r.peer_cwd,
				r.peer_ref,
				COALESCE(
					r.peer_agent_id,
					CASE WHEN r.message_id IS NOT NULL THEN (
						SELECT other.agent_id
						FROM agent_raw other
						WHERE other.message_id = r.message_id
						  AND other.direction != r.direction
						  AND other.agent_id != r.agent_id
						ORDER BY other.at ASC, other.comm_id ASC
						LIMIT 1
					) END
				) AS peer_agent_id,
				r.message_id,
				COALESCE(
					r.reply_to,
					CASE WHEN r.message_id IS NOT NULL THEN (
						SELECT other.reply_to
						FROM agent_raw other
						WHERE other.message_id = r.message_id
						  AND other.reply_to IS NOT NULL
						ORDER BY CASE WHEN other.direction = 'out' THEN 0 ELSE 1 END ASC, other.at ASC, other.comm_id ASC
						LIMIT 1
					) END
				) AS reply_to,
				r.expects_reply,
				COALESCE(
					r.text,
					CASE WHEN r.message_id IS NOT NULL THEN (
						SELECT other.text
						FROM agent_raw other
						WHERE other.message_id = r.message_id
						  AND other.text IS NOT NULL
						ORDER BY CASE WHEN other.direction = r.direction THEN 0 ELSE 1 END ASC,
						         CASE WHEN other.direction = 'out' THEN 0 ELSE 1 END ASC,
						         other.at ASC, other.comm_id ASC
						LIMIT 1
					) END
				) AS text,
				r.truncated,
				r.delivered,
				r.min_at AS at,
				r.created_at,
				r.updated_at
			FROM ranked r
			WHERE r.rn = 1
			ORDER BY r.min_at DESC, r.comm_id DESC, r.agent_id ASC
			LIMIT @limit`,
		).all({ agentId, limit }) as CommRow[];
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
