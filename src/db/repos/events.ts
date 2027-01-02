import { type DB, stmt } from "../index.js";

export interface EventRow {
	agent_id: string;
	epoch: string;
	seq: number;
	ts: number;
	type: string;
	payload: string;
}

export class EventsRepo {
	private putSnapshotTx?: (agentId: string, epoch: string, seq: number, payload: string) => void;
	private pruneTx?: (olderThan: number, perAgent: number) => number;
	constructor(private db: DB) {}
	/** Devuelve true si se insertó (false = duplicado por reenvío). */
	insert(agentId: string, epoch: string, seq: number, ts: number, type: string, payload: unknown): boolean {
		return (
			stmt(this.db, "INSERT OR IGNORE INTO events(agent_id,epoch,seq,ts,type,payload) VALUES (?,?,?,?,?,?)").run(
				agentId,
				epoch,
				seq,
				ts,
				type,
				JSON.stringify(payload),
			).changes > 0
		);
	}
	iterateLatest(agentId: string, epoch: string, afterSeq: number, limit = 5000): IterableIterator<EventRow> {
		return stmt(
			this.db,
			"SELECT * FROM events WHERE agent_id=? AND epoch=? AND seq>? ORDER BY seq DESC LIMIT ?",
		).iterate(agentId, epoch, afterSeq, limit) as IterableIterator<EventRow>;
	}
	iterateBefore(
		agentId: string,
		epoch: string,
		afterSeq: number,
		beforeSeq: number,
		limit = 200,
	): IterableIterator<EventRow> {
		return stmt(
			this.db,
			"SELECT * FROM events WHERE agent_id=? AND epoch=? AND seq>? AND seq<? ORDER BY seq DESC LIMIT ?",
		).iterate(agentId, epoch, afterSeq, beforeSeq, limit) as IterableIterator<EventRow>;
	}
	latestByType(agentId: string, epoch: string, type: string): EventRow | undefined {
		return stmt(this.db, "SELECT * FROM events WHERE agent_id=? AND epoch=? AND type=? ORDER BY seq DESC LIMIT 1").get(
			agentId,
			epoch,
			type,
		) as EventRow | undefined;
	}
	listByTypes(agentId: string, epoch: string, types: readonly string[], limit = 1000): EventRow[] {
		if (types.length === 0) return [];
		if (
			types.length === 2 &&
			((types[0] === "todo_update" && types[1] === "subagent_update") ||
				(types[0] === "subagent_update" && types[1] === "todo_update"))
		) {
			return (
				stmt(
					this.db,
					"SELECT * FROM events WHERE agent_id=? AND epoch=? AND type IN ('todo_update', 'subagent_update') ORDER BY seq DESC LIMIT ?",
				).all(agentId, epoch, limit) as EventRow[]
			).reverse();
		}
		const placeholders = types.map(() => "?").join(",");
		return (
			stmt(
				this.db,
				`SELECT * FROM events WHERE agent_id=? AND epoch=? AND type IN (${placeholders}) ORDER BY seq DESC LIMIT ?`,
			).all(agentId, epoch, ...types, limit) as EventRow[]
		).reverse();
	}
	firstSeq(agentId: string, epoch: string): number | null {
		const r = stmt(this.db, "SELECT MIN(seq) AS s FROM events WHERE agent_id=? AND epoch=?").get(agentId, epoch) as {
			s: number | null;
		};
		return r.s;
	}
	count(agentId: string): number {
		return (stmt(this.db, "SELECT COUNT(*) AS n FROM events WHERE agent_id=?").get(agentId) as { n: number }).n;
	}
	countsByAgent(agentIds: readonly string[]): Map<string, number> {
		const counts = new Map<string, number>();
		if (agentIds.length === 0) return counts;
		const chunkSize = 500;
		for (let i = 0; i < agentIds.length; i += chunkSize) {
			const chunk = agentIds.slice(i, i + chunkSize);
			const placeholders = chunk.map(() => "?").join(",");
			const rows = this.db
				.prepare(`SELECT agent_id, COUNT(*) AS n FROM events WHERE agent_id IN (${placeholders}) GROUP BY agent_id`)
				.all(...chunk) as { agent_id: string; n: number }[];
			for (const row of rows) counts.set(row.agent_id, row.n);
		}
		return counts;
	}
	putSnapshot(agentId: string, epoch: string, seq: number, payload: unknown): void {
		this.putSnapshotTx ??= this.db.transaction((aid: string, ep: string, s: number, p: string) => {
			stmt(this.db, "DELETE FROM snapshots WHERE agent_id=? AND epoch<>?").run(aid, ep);
			stmt(this.db, "DELETE FROM events WHERE agent_id=? AND epoch<>?").run(aid, ep);
			stmt(
				this.db,
				"INSERT INTO snapshots(agent_id,epoch,seq,payload) VALUES (?,?,?,?) ON CONFLICT(agent_id,epoch) DO UPDATE SET seq=excluded.seq,payload=excluded.payload",
			).run(aid, ep, s, p);
		});
		this.putSnapshotTx(agentId, epoch, seq, JSON.stringify(payload));
	}
	snapshotMeta(agentId: string, epoch: string): { seq: number; pruned: boolean; truncated: boolean } | null {
		const r = stmt(
			this.db,
			"SELECT seq, json_extract(payload, '$.pruned') AS pruned, json_extract(payload, '$.truncated') AS truncated FROM snapshots WHERE agent_id=? AND epoch=?",
		).get(agentId, epoch) as { seq: number; pruned: unknown; truncated: unknown } | undefined;
		if (!r) return null;
		return { seq: r.seq, pruned: Boolean(r.pruned), truncated: Boolean(r.truncated) };
	}
	snapshot(
		agentId: string,
		epoch: string,
	):
		| {
				seq: number;
				payload: { entries: unknown[]; truncated?: boolean; pruned?: boolean; historyBefore?: string | null };
		  }
		| undefined {
		const r = stmt(this.db, "SELECT seq,payload FROM snapshots WHERE agent_id=? AND epoch=?").get(agentId, epoch) as
			| { seq: number; payload: string }
			| undefined;
		return r ? { seq: r.seq, payload: JSON.parse(r.payload) } : undefined;
	}
	/** Retención: por antigüedad y por cantidad por agente. Los agentes archivados se conservan hasta un purge explícito. */
	prune(olderThan: number, perAgent: number): number {
		this.pruneTx ??= this.db.transaction((olderThanTs: number, limitPerAgent: number) => {
			let n = 0;
			const affected = new Map<string, string>();
			const activeAgents = stmt(this.db, "SELECT id, epoch FROM agents WHERE archived_at IS NULL").all() as {
				id: string;
				epoch: string;
			}[];

			// 1. Drive stale-epoch, age, and per-agent count pruning per active agent via PK/index prefix seeks (no full-table scan).
			for (const { id, epoch } of activeAgents) {
				n += stmt(this.db, "DELETE FROM events WHERE agent_id=? AND epoch<>?").run(id, epoch).changes;
				stmt(this.db, "DELETE FROM snapshots WHERE agent_id=? AND epoch<>?").run(id, epoch);

				const ageDeleted = stmt(this.db, "DELETE FROM events WHERE agent_id=? AND epoch=? AND ts<?").run(
					id,
					epoch,
					olderThanTs,
				).changes;
				if (ageDeleted > 0) {
					n += ageDeleted;
					affected.set(id, epoch);
				}

				const { c } = stmt(this.db, "SELECT COUNT(*) AS c FROM events WHERE agent_id=? AND epoch=?").get(id, epoch) as {
					c: number;
				};
				if (c > limitPerAgent) {
					affected.set(id, epoch);
					n += stmt(
						this.db,
						`DELETE FROM events
						 WHERE agent_id=? AND epoch=? AND seq IN (
						   SELECT seq FROM events WHERE agent_id=? AND epoch=? ORDER BY seq ASC LIMIT ?
						 )`,
					).run(id, epoch, id, epoch, c - limitPerAgent).changes;
				}
			}

			// 2. Clean orphaned event rows (agents missing from agents table) via loose index skip-scan over distinct agent_id.
			const knownAgents = new Set((stmt(this.db, "SELECT id FROM agents").all() as { id: string }[]).map((r) => r.id));
			const distinctEventAgents = stmt(
				this.db,
				`WITH RECURSIVE distinct_agents(agent_id) AS (
					SELECT MIN(agent_id) FROM events
					UNION ALL
					SELECT (SELECT MIN(agent_id) FROM events WHERE agent_id > d.agent_id)
					FROM distinct_agents d
					WHERE d.agent_id IS NOT NULL
				)
				SELECT agent_id FROM distinct_agents WHERE agent_id IS NOT NULL`,
			).all() as { agent_id: string }[];
			for (const { agent_id } of distinctEventAgents) {
				if (!knownAgents.has(agent_id)) {
					n += stmt(this.db, "DELETE FROM events WHERE agent_id=?").run(agent_id).changes;
				}
			}

			// 3. Clean orphaned snapshots whose agent no longer exists.
			stmt(
				this.db,
				"DELETE FROM snapshots WHERE NOT EXISTS (SELECT 1 FROM agents a WHERE a.id = snapshots.agent_id)",
			).run();

			for (const [agentId, epoch] of affected) {
				stmt(
					this.db,
					"UPDATE snapshots SET payload=json_set(payload, '$.truncated', json('true'), '$.pruned', json('true')) WHERE agent_id=? AND epoch=?",
				).run(agentId, epoch);
			}
			return n;
		});
		return this.pruneTx(olderThan, perAgent);
	}
}
