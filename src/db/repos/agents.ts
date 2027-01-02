import { type AgentHello, truncatePreview } from "@j3pf/rp-protocol";
import { type DB, stmt } from "../index.js";

export interface AgentRow {
	id: string;
	machine_id: string;
	kind: string;
	instance: string;
	epoch: string;
	session_id: string;
	session_name: string | null;
	session_file: string | null;
	launcher: string | null;
	herdr: string | null;
	gentle: string | null;
	gentle_mode: string | null;
	statuses: string | null;
	redacted: number;
	spawn_id: string | null;
	cwd: string | null;
	git_branch: string | null;
	git_dirty: number | null;
	model: string | null;
	thinking: string | null;
	status: string;
	status_detail: string | null;
	online: number;
	pid: number | null;
	pi_version: string | null;
	plugin_version: string | null;
	features: string | null;
	transport: string | null;
	last_seq: number;
	last_preview: string | null;
	last_error: string | null;
	last_done_seq: number | null;
	first_seen_at: number;
	last_seen_at: number;
	archived_at: number | null;
}

const j = (v: unknown): string | null => (v === undefined || v === null ? null : JSON.stringify(v));

export class AgentsRepo {
	private archiveTx?: (id: string, now: number) => boolean;
	private deleteTx?: (id: string) => void;
	constructor(private db: DB) {}
	get(id: string): AgentRow | undefined {
		return stmt(this.db, "SELECT * FROM agents WHERE id=?").get(id) as AgentRow | undefined;
	}
	list(): AgentRow[] {
		return stmt(
			this.db,
			"SELECT * FROM agents WHERE archived_at IS NULL ORDER BY last_seen_at DESC",
		).all() as AgentRow[];
	}
	listAll(): AgentRow[] {
		return stmt(this.db, "SELECT * FROM agents ORDER BY last_seen_at DESC").all() as AgentRow[];
	}
	listArchived(limit: number, beforeArchivedAt?: number | null, machineId?: string | null): AgentRow[] {
		const machine = machineId == null ? "" : " AND a.machine_id=?";
		const args: unknown[] = [];
		if (machineId != null) args.push(machineId);
		if (beforeArchivedAt == null) {
			args.push(limit);
			return stmt(
				this.db,
				`SELECT a.* FROM agents a
				 INNER JOIN machines m ON m.id = a.machine_id
				 WHERE a.archived_at IS NOT NULL AND m.revoked_at IS NULL${machine}
				 ORDER BY a.archived_at DESC LIMIT ?`,
			).all(...args) as AgentRow[];
		}
		args.push(beforeArchivedAt, limit);
		return stmt(
			this.db,
			`SELECT a.* FROM agents a
			 INNER JOIN machines m ON m.id = a.machine_id
			 WHERE a.archived_at IS NOT NULL AND m.revoked_at IS NULL${machine} AND a.archived_at<?
			 ORDER BY a.archived_at DESC LIMIT ?`,
		).all(...args) as AgentRow[];
	}
	byMachine(machineId: string): AgentRow[] {
		return stmt(this.db, "SELECT * FROM agents WHERE machine_id=? AND archived_at IS NULL").all(
			machineId,
		) as AgentRow[];
	}
	/** Inserta o actualiza el agente a partir de `agent.hello`; reinicia `last_seq` si cambia el epoch. */
	upsertFromHello(
		machineId: string,
		h: AgentHello,
		now: number,
	): { row: AgentRow; epochChanged: boolean; previousSeq: number } {
		const prev = this.get(h.agentId);
		const epochChanged = !prev || prev.epoch !== h.epoch;
		const helloLastError =
			!h.redacted && h.status === "error" && typeof h.lastError === "string" && h.lastError.trim().length > 0
				? truncatePreview(h.lastError.replace(/\s+/g, " ").trim())
				: null;
		const params = {
			id: h.agentId,
			machine_id: machineId,
			kind: h.kind ?? "pi",
			instance: h.instance,
			epoch: h.epoch,
			session_id: h.session.id,
			session_name: h.session.name ?? null,
			session_file: h.session.file ?? null,
			launcher: h.launcher ?? null,
			herdr: j(h.herdr),
			gentle: j(h.gentle),
			gentle_mode: h.gentle?.mode ?? null,
			redacted: h.redacted ? 1 : 0,
			spawn_id: h.spawnId ?? null,
			cwd: h.cwd ?? null,
			git_branch: h.git?.branch ?? null,
			git_dirty: h.git?.dirty === undefined ? null : h.git.dirty ? 1 : 0,
			model: h.model ? `${h.model.provider}/${h.model.id}` : null,
			thinking: h.thinking ?? null,
			status: h.status,
			hello_last_error: helloLastError,
			pid: h.host.pid ?? null,
			pi_version: h.pi.version,
			plugin_version: h.plugin.version,
			features: JSON.stringify(h.plugin.features),
			transport: h.transport ?? "ws",
			now,
			epoch_changed: epochChanged ? 1 : 0,
		};
		if (!prev) {
			stmt(
				this.db,
				`INSERT INTO agents(
					id, machine_id, kind, instance, epoch, session_id, session_name, session_file,
					launcher, herdr, gentle, gentle_mode, redacted, spawn_id, cwd, git_branch,
					git_dirty, model, thinking, status, last_error, pid, pi_version, plugin_version, features,
					transport, online, last_seq, first_seen_at, last_seen_at
				) VALUES (
					@id, @machine_id, @kind, @instance, @epoch, @session_id, @session_name, @session_file,
					@launcher, @herdr, @gentle, @gentle_mode, @redacted, @spawn_id, @cwd, @git_branch,
					@git_dirty, @model, @thinking, @status, @hello_last_error, @pid, @pi_version, @plugin_version, @features,
					@transport, 1, 0, @now, @now
				)`,
			).run(params);
		} else {
			// A live hello always makes the agent visible again.
			stmt(
				this.db,
				`UPDATE agents SET
					kind=@kind, instance=@instance, epoch=@epoch, session_id=@session_id,
					session_name=@session_name, session_file=@session_file, launcher=@launcher,
					herdr=@herdr, gentle=@gentle, gentle_mode=@gentle_mode, redacted=@redacted,
					spawn_id=@spawn_id, cwd=@cwd, git_branch=@git_branch, git_dirty=@git_dirty,
					model=@model, thinking=@thinking, status=@status, status_detail=NULL,
					pid=@pid, pi_version=@pi_version, plugin_version=@plugin_version,
					features=@features, transport=@transport, online=1, archived_at=NULL,
					statuses=CASE WHEN @epoch_changed THEN NULL ELSE statuses END,
					last_preview=CASE WHEN @redacted = 1 OR @epoch_changed THEN NULL ELSE last_preview END,
					last_error=CASE
						WHEN @redacted = 1 THEN NULL
						WHEN @hello_last_error IS NOT NULL THEN @hello_last_error
						WHEN @epoch_changed THEN NULL
						WHEN @status = 'working' THEN NULL
						ELSE last_error
					END,
					last_done_seq=CASE WHEN @epoch_changed THEN NULL ELSE last_done_seq END,
					last_seq=CASE WHEN @epoch_changed THEN 0 ELSE last_seq END,
					last_seen_at=CASE WHEN @epoch_changed THEN @now ELSE last_seen_at END
				WHERE id=@id`,
			).run(params);
		}
		return { row: this.get(h.agentId)!, epochChanged, previousSeq: prev && !epochChanged ? prev.last_seq : 0 };
	}
	setOffline(id: string, now: number): void {
		stmt(this.db, "UPDATE agents SET online=0, last_seen_at=COALESCE(last_seen_at, ?) WHERE id=?").run(now, id);
	}
	setAllOffline(now: number): number {
		return stmt(this.db, "UPDATE agents SET online=0, last_seen_at=COALESCE(last_seen_at, ?) WHERE online=1").run(now)
			.changes;
	}
	touch(id: string, now: number): void {
		stmt(this.db, "UPDATE agents SET last_seen_at=? WHERE id=?").run(now, id);
	}
	setSeq(id: string, seq: number): void {
		stmt(this.db, "UPDATE agents SET last_seq=MAX(last_seq, ?) WHERE id=?").run(seq, id);
	}
	setPreview(id: string, preview: string): void {
		stmt(this.db, "UPDATE agents SET last_preview=? WHERE id=?").run(preview, id);
	}
	setLastError(id: string, lastError: string | null): void {
		stmt(this.db, "UPDATE agents SET last_error=? WHERE id=?").run(lastError, id);
	}
	setLastDoneSeq(id: string, seq: number | null): void {
		if (seq === null) {
			stmt(this.db, "UPDATE agents SET last_done_seq=NULL WHERE id=?").run(id);
			return;
		}
		stmt(this.db, "UPDATE agents SET last_done_seq=MAX(COALESCE(last_done_seq, 0), ?) WHERE id=?").run(seq, id);
	}
	setStatus(id: string, status: string, detail: string | null): void {
		stmt(this.db, "UPDATE agents SET status=?, status_detail=? WHERE id=?").run(status, detail, id);
	}
	setStatuses(id: string, items: Record<string, string | null>, gentleMode: string | null): void {
		stmt(this.db, "UPDATE agents SET statuses=?, gentle_mode=COALESCE(?, gentle_mode) WHERE id=?").run(
			JSON.stringify(items),
			gentleMode,
			id,
		);
	}
	setSession(id: string, name: string | null): void {
		stmt(this.db, "UPDATE agents SET session_name=? WHERE id=?").run(name, id);
	}
	setModel(id: string, model: string | null): void {
		stmt(this.db, "UPDATE agents SET model=? WHERE id=?").run(model, id);
	}
	setThinking(id: string, thinking: string | null): void {
		stmt(this.db, "UPDATE agents SET thinking=? WHERE id=?").run(thinking, id);
	}
	archive(id: string, now: number): boolean {
		this.archiveTx ??= this.db.transaction((agentId: string, ts: number) => {
			const row = stmt(
				this.db,
				"SELECT MAX(archived_at) AS max_at FROM agents WHERE archived_at IS NOT NULL",
			).get() as { max_at: number | null };
			const archivedAt = row.max_at !== null && row.max_at >= ts ? row.max_at + 1 : ts;
			return (
				stmt(this.db, "UPDATE agents SET archived_at=?, online=0 WHERE id=? AND archived_at IS NULL").run(
					archivedAt,
					agentId,
				).changes > 0
			);
		});
		return this.archiveTx(id, now);
	}
	resetEpoch(id: string, epoch: string): void {
		stmt(
			this.db,
			"UPDATE agents SET epoch=?, last_seq=0, statuses=NULL, last_preview=NULL, last_error=NULL, last_done_seq=NULL WHERE id=?",
		).run(epoch, id);
	}
	delete(id: string): void {
		this.deleteTx ??= this.db.transaction((agentId: string) => {
			const agent = stmt(this.db, "SELECT redacted FROM agents WHERE id=?").get(agentId) as
				| { redacted: number }
				| undefined;
			if (agent?.redacted === 1) {
				stmt(this.db, "UPDATE comms SET text=NULL WHERE peer_agent_id=?").run(agentId);
			}
			stmt(this.db, "DELETE FROM events WHERE agent_id=?").run(agentId);
			stmt(this.db, "DELETE FROM snapshots WHERE agent_id=?").run(agentId);
			stmt(
				this.db,
				"DELETE FROM push_outbox WHERE acked_at IS NULL AND ref_id IN (SELECT id FROM prompts WHERE agent_id=?)",
			).run(agentId);
			stmt(this.db, "DELETE FROM prompts WHERE agent_id=?").run(agentId);
			stmt(this.db, "DELETE FROM comms WHERE agent_id=?").run(agentId);
			stmt(this.db, "DELETE FROM agents WHERE id=?").run(agentId);
		});
		this.deleteTx(id);
	}
	/** Agentes offline desde antes de `before` (con sus eventos). */
	purgeOffline(before: number): string[] {
		const ids = (
			stmt(
				this.db,
				"SELECT id FROM agents WHERE online=0 AND archived_at IS NULL AND last_seen_at<? AND id NOT IN (SELECT agent_id FROM prompts WHERE state IN ('open','answered'))",
			).all(before) as { id: string }[]
		).map((r) => r.id);
		for (const id of ids) this.delete(id);
		return ids;
	}
	/** Agentes archivados pertenecientes a máquinas revocadas. */
	purgeArchivedOfRevokedMachines(): string[] {
		const ids = (
			stmt(
				this.db,
				`SELECT a.id FROM agents a
				 INNER JOIN machines m ON m.id = a.machine_id
				 WHERE a.archived_at IS NOT NULL AND m.revoked_at IS NOT NULL`,
			).all() as { id: string }[]
		).map((r) => r.id);
		for (const id of ids) this.delete(id);
		return ids;
	}
	deleteByMachine(machineId: string): void {
		const ids = stmt(this.db, "SELECT id FROM agents WHERE machine_id=?").all(machineId) as { id: string }[];
		for (const { id } of ids) this.delete(id);
	}
	counts(): Map<string, { total: number; online: number }> {
		const out = new Map<string, { total: number; online: number }>();
		for (const r of stmt(
			this.db,
			"SELECT machine_id, COUNT(*) AS total, SUM(online) AS online FROM agents WHERE archived_at IS NULL GROUP BY machine_id",
		).all() as {
			machine_id: string;
			total: number;
			online: number;
		}[])
			out.set(r.machine_id, { total: r.total, online: r.online ?? 0 });
		return out;
	}
}
