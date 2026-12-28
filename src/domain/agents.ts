import {
	type AgentEvent,
	type AgentHello,
	type AgentSnapshot,
	type AgentSubagentSummary,
	type ArchivedAgentSummary,
	CloseCode,
	CommEvent,
	envelope,
	isDroppableEvent,
	isPersistedEvent,
	MAX_PREVIEW_CHARS,
	truncatePreview,
} from "@j3pf/rp-protocol";
import { TypeCompiler } from "@sinclair/typebox/compiler";
import type { Ctx } from "../context.js";
import type { CommRow } from "../db/repos/comms.js";
import type { AgentRow, MachineRow } from "../db/repos/index.js";
import { RelayError } from "../util/errors.js";
import { DAY } from "../util/time.js";
import type { AgentConn } from "../ws/conn.js";
import { commMayMatchAgent, resolvePeerAgentId, resolvePeerAgentIdFromReply } from "./peerResolution.js";

const MAX_DEVICE_DIRECTORY_ENTRIES = 64;
const MAX_SUBAGENT_TRACKED_AGENTS = 2_000;
const MAX_SUBAGENTS_PER_AGENT = 50;
const MAX_SUBAGENT_SUMMARIES = 5;
const ACTIVE_SUBAGENT_STATUSES = new Set(["running", "waiting", "waiting_input"]);

const UNRESOLVED_COMM_LIMIT = 500;
const ACTIVITY_TOUCH_THROTTLE_MS = 15_000;
const SEQ_PERSIST_THROTTLE_MS = 1_000;
const IMMEDIATE_SEQ_EVENT_TYPES = new Set([
	"message_end",
	"agent_end",
	"agent_settled",
	"turn_end",
	"compaction_end",
	"error",
	"comm",
]);
const checkCommEvent = TypeCompiler.Compile(CommEvent);
const ACTIVITY_EVENT_TYPES = new Set([
	"message_start",
	"message_delta",
	"message_end",
	"user_message",
	"tool_execution_start",
	"tool_execution_end",
	"agent_start",
	"comm",
]);
const INTERCOM_COMM_ACTIONS = new Set(["send", "ask", "reply", "handover"]);

type EventPayload = { type: string; [k: string]: unknown };
type EventProjectionOutcome = { agentChanged: boolean; storedComm?: CommRow };

function paneBinding(row: AgentRow): string | null {
	if (!row.herdr) return null;
	try {
		const herdr = JSON.parse(row.herdr);
		return typeof herdr?.paneId === "string" && herdr.paneId.trim().length > 0 ? herdr.paneId : null;
	} catch {
		return null;
	}
}

export function previewOf(e: any): string | null {
	const m = e?.message;
	if (m?.role !== "assistant") return null;
	const c = m.content;
	const text =
		typeof c === "string"
			? c
			: Array.isArray(c)
				? c
						.filter((b: any) => b?.type === "text")
						.map((b: any) => String(b.text ?? ""))
						.join(" ")
				: "";
	const flat = text.replace(/\s+/g, " ").trim();
	if (!flat) return null;
	return truncatePreview(flat);
}

const modelOf = (m: any): string | null => {
	if (!m) return null;
	if (typeof m === "string") return m;
	if (m.provider && m.id) return `${m.provider}/${m.id}`;
	return m.id ?? null;
};

function normalizeLastError(raw: unknown): string | null {
	let text: string | null = null;
	if (typeof raw === "string") {
		text = raw;
	} else if (raw && typeof raw === "object") {
		const obj = raw as { message?: unknown; error?: unknown; detail?: unknown; text?: unknown };
		const candidate = obj.message ?? obj.error ?? obj.detail ?? obj.text;
		if (typeof candidate === "string") text = candidate;
	}
	if (!text) return null;
	const flat = text.replace(/\s+/g, " ").trim();
	if (!flat) return null;
	return truncatePreview(flat, MAX_PREVIEW_CHARS);
}

function normalizeSubagentSummary(
	raw: Record<string, unknown>,
	prev?: AgentSubagentSummary,
	redacted = false,
): AgentSubagentSummary | null {
	if (typeof raw.taskId !== "string" || raw.taskId.trim().length === 0) return null;
	if (typeof raw.agent !== "string" || raw.agent.trim().length === 0) return null;
	if (typeof raw.status !== "string" || raw.status.trim().length === 0) return null;
	const taskId = raw.taskId.trim().slice(0, 128);
	const agent = raw.agent.trim().slice(0, 200);
	const status = raw.status.trim().slice(0, 32);
	const rawLabel =
		typeof raw.label === "string" ? raw.label.trim().slice(0, 200) : raw.label === null ? null : undefined;
	const label = redacted ? undefined : rawLabel !== undefined ? rawLabel : prev?.label;
	const startedAt =
		typeof raw.startedAt === "number" && Number.isFinite(raw.startedAt)
			? raw.startedAt
			: raw.startedAt === null
				? null
				: prev?.startedAt;
	const endedAt =
		typeof raw.endedAt === "number" && Number.isFinite(raw.endedAt)
			? raw.endedAt
			: raw.endedAt === null
				? null
				: prev?.endedAt;
	return {
		taskId,
		agent,
		status,
		...(label !== undefined && label !== null && label.length > 0 ? { label } : {}),
		...(startedAt !== undefined && startedAt !== null ? { startedAt } : {}),
		...(endedAt !== undefined && endedAt !== null ? { endedAt } : {}),
	};
}

export class AgentService {
	private graceTimers = new Map<string, NodeJS.Timeout>();
	private lastSeqWriteAt = new WeakMap<AgentConn, number>();
	private subagents = new Map<string, { epoch: string; items: Map<string, AgentSubagentSummary> }>();

	constructor(private c: () => Ctx) {}

	/** Tras `agent.hello` validado: registra la conexión, responde `agent.welcome` y reconcilia prompts. */
	connect(conn: AgentConn, machine: MachineRow, h: AgentHello, reqId?: string): void {
		const { repos, hub, prompts, publisher, hosts, mesh } = this.c();
		const now = Date.now();
		this.clearGrace(h.agentId);
		const { row, epochChanged, previousSeq } = repos.agents.upsertFromHello(machine.id, h, now);
		this.resolveUnresolvedComms(row);
		conn.agentId = h.agentId;
		conn.instance = h.instance;
		conn.epoch = h.epoch;
		conn.lastSeq = epochChanged ? 0 : previousSeq;
		conn.lastTouchAt = epochChanged ? now : (row.last_seen_at ?? 0);
		conn.caps = Array.isArray(h.caps) ? [...h.caps] : undefined;
		repos.machines.touch(machine.id, now);
		const prev = hub.registerAgent(conn as AgentConn & { agentId: string });
		if (prev) this.c().messages.onAgentDisconnected(h.agentId);
		if (epochChanged) {
			mesh.clearAgent(h.agentId);
			this.subagents.delete(h.agentId);
		} else {
			mesh.clearNodeMeta(h.agentId);
		}
		if (Array.isArray(h.subagents)) {
			this.seedSubagents(h.agentId, h.epoch, h.subagents, row.redacted === 1);
		}
		mesh.invalidate();

		const openPromptIds = new Set((h.openPrompts ?? []).map((p) => p.promptId));
		const pendingAnswers = repos.prompts.pendingAnswers(h.agentId).flatMap((p) => {
			if (!openPromptIds.has(p.id)) return [];
			try {
				return [
					{
						promptId: p.id,
						answer: JSON.parse(p.answer ?? "{}"),
						deviceId: p.answered_by_device ?? undefined,
					},
				];
			} catch {
				return [];
			}
		});
		conn.send(
			envelope(
				"agent.welcome",
				{
					serverTime: now,
					lastSeq: epochChanged ? null : row.last_seq,
					pendingAnswers,
					relayId: repos.meta.relayId(),
					devices: this.activeDeviceDirectory(),
				},
				reqId ? { re: reqId } : {},
			),
		);

		this.c().log.info(
			{
				agentId: h.agentId,
				machineId: machine.id,
				transport: conn.transport,
				epochChanged,
				openPrompts: h.openPrompts?.length ?? 0,
			},
			"agente conectado",
		);
		prompts.reconcile(h.agentId, h.openPrompts ?? []);
		hosts.onAgentHello(machine.id, h);
		publisher.agent(h.agentId);
		publisher.machine(machine.id);
	}

	onSnapshot(conn: AgentConn, s: AgentSnapshot): void {
		const { repos, hub, publisher, mesh, history } = this.c();
		if (!conn.agentId || hub.agents.get(conn.agentId) !== conn) return;
		if (s.epoch !== conn.epoch) this.switchEpoch(conn, s.epoch);
		repos.events.putSnapshot(conn.agentId, s.epoch, s.seq, {
			entries: s.entries,
			truncated: s.truncated ?? false,
			...(s.historyBefore ? { historyBefore: s.historyBefore } : {}),
		});
		conn.lastSeq = Math.max(conn.lastSeq, s.seq);
		repos.agents.setSeq(conn.agentId, s.seq);
		const redacted = repos.agents.get(conn.agentId)?.redacted === 1;
		let maxAt =
			typeof s.lastActivityAt === "number" && Number.isFinite(s.lastActivityAt) ? Math.floor(s.lastActivityAt) : 0;
		let latestPreview: string | null = null;
		for (const entry of s.entries) {
			if (typeof entry.at === "number" && Number.isFinite(entry.at) && entry.at > maxAt) {
				maxAt = Math.floor(entry.at);
			}
			if (!redacted && entry.kind === "assistant" && entry.msg) {
				const pv = previewOf({ message: entry.msg });
				if (pv) latestPreview = pv;
			}
		}
		if (maxAt > 0) {
			const clampedAt = Math.min(maxAt, Date.now());
			conn.lastTouchAt = clampedAt;
			repos.agents.touch(conn.agentId, clampedAt);
		}
		if (latestPreview && !redacted) {
			repos.agents.setPreview(conn.agentId, latestPreview);
		}
		mesh.invalidate();
		const subscribers = [...hub.subscribers(conn.agentId)];
		if (subscribers.length > 0) {
			const { needsResync: _nr, ...body } = history.build(conn.agentId, null, null);
			hub.sendApps(subscribers, envelope("agent.history", body), false);
		}
		// los suscriptores que esperaban un historial sin snapshot pueden pedirlo de nuevo; avisamos con agents.update
		publisher.agent(conn.agentId);
	}

	private resolveUnresolvedComms(target?: AgentRow): void {
		const { repos } = this.c();
		const unresolved = repos.comms.listUnresolved(Date.now() - DAY, UNRESOLVED_COMM_LIMIT);
		if (unresolved.length === 0) return;
		const matching = target ? unresolved.filter((comm) => commMayMatchAgent(comm, target)) : unresolved;
		if (matching.length === 0) return;
		const allAgents = repos.agents.list();
		const agentsById = new Map(allAgents.map((agent) => [agent.id, agent]));
		const replyCache = new Map<string, CommRow | undefined>();
		const updates: { agentId: string; commId: string; peerAgentId: string; shouldRedact: boolean }[] = [];
		for (const comm of matching) {
			let peerAgentId = resolvePeerAgentId(
				comm.agent_id,
				comm.machine_id,
				{
					sessionId: comm.peer_session_id,
					name: comm.peer_name,
					ref: comm.peer_ref,
					cwd: comm.peer_cwd,
				},
				allAgents,
			);
			if (!peerAgentId && comm.reply_to) {
				if (!replyCache.has(comm.reply_to)) {
					replyCache.set(comm.reply_to, repos.comms.findByMessageId(comm.reply_to));
				}
				peerAgentId = resolvePeerAgentIdFromReply(comm.agent_id, replyCache.get(comm.reply_to), allAgents);
			}
			if (peerAgentId) {
				const shouldRedact =
					agentsById.get(peerAgentId)?.redacted === 1 || agentsById.get(comm.agent_id)?.redacted === 1;
				updates.push({ agentId: comm.agent_id, commId: comm.comm_id, peerAgentId, shouldRedact });
			}
		}
		if (updates.length > 0) {
			repos.db.transaction(() => {
				for (const u of updates) {
					repos.comms.setPeerAgentId(u.agentId, u.commId, u.peerAgentId, u.shouldRedact);
				}
			})();
		}
	}

	private switchEpoch(conn: AgentConn, epoch: string): void {
		if (!conn.agentId) return;
		const { repos, mesh } = this.c();
		repos.agents.resetEpoch(conn.agentId, epoch);
		mesh.clearAgent(conn.agentId);
		this.subagents.delete(conn.agentId);
		conn.epoch = epoch;
		conn.lastSeq = 0;
	}

	private seedSubagents(agentId: string, epoch: string, items: AgentSubagentSummary[], redacted: boolean): void {
		const map = new Map<string, AgentSubagentSummary>();
		for (const raw of items) {
			const normalized = normalizeSubagentSummary(raw, undefined, redacted);
			if (!normalized) continue;
			map.delete(normalized.taskId);
			map.set(normalized.taskId, normalized);
			if (map.size >= MAX_SUBAGENTS_PER_AGENT) break;
		}
		this.subagents.delete(agentId);
		this.subagents.set(agentId, { epoch, items: map });
		while (this.subagents.size > MAX_SUBAGENT_TRACKED_AGENTS) {
			const oldest = this.subagents.keys().next().value;
			if (oldest === undefined) break;
			this.subagents.delete(oldest);
		}
	}

	private upsertSubagent(agentId: string, epoch: string, raw: EventPayload, redacted: boolean): boolean {
		let bucket = this.subagents.get(agentId);
		if (!bucket || bucket.epoch !== epoch) {
			bucket = { epoch, items: new Map() };
		}
		const prev = typeof raw.taskId === "string" ? bucket.items.get(raw.taskId.trim()) : undefined;
		const normalized = normalizeSubagentSummary(raw, prev, redacted);
		if (!normalized) return false;
		bucket.items.delete(normalized.taskId);
		bucket.items.set(normalized.taskId, normalized);
		if (bucket.items.size > MAX_SUBAGENTS_PER_AGENT) {
			let evictKey: string | undefined;
			for (const [taskId, item] of bucket.items) {
				if (!ACTIVE_SUBAGENT_STATUSES.has(item.status)) {
					evictKey = taskId;
					break;
				}
			}
			evictKey ??= bucket.items.keys().next().value;
			if (evictKey !== undefined) bucket.items.delete(evictKey);
		}
		this.subagents.delete(agentId);
		this.subagents.set(agentId, bucket);
		while (this.subagents.size > MAX_SUBAGENT_TRACKED_AGENTS) {
			const oldest = this.subagents.keys().next().value;
			if (oldest === undefined) break;
			this.subagents.delete(oldest);
		}
		return true;
	}

	/** Returns up to 5 active/recent subagent summaries for an agent, hydrating lazily from persisted events if needed. */
	subagentSummaries(agentId: string, epoch: string, redacted: boolean): AgentSubagentSummary[] {
		let bucket = this.subagents.get(agentId);
		if (!bucket || bucket.epoch !== epoch) {
			const { repos } = this.c();
			const map = new Map<string, AgentSubagentSummary>();
			for (const ev of repos.events.listByTypes(agentId, epoch, ["subagent_update"], 200)) {
				try {
					const payload = JSON.parse(ev.payload) as EventPayload;
					if (payload.type !== "subagent_update") continue;
					const prev = typeof payload.taskId === "string" ? map.get(payload.taskId.trim()) : undefined;
					const normalized = normalizeSubagentSummary(payload, prev, false);
					if (!normalized) continue;
					map.delete(normalized.taskId);
					map.set(normalized.taskId, normalized);
				} catch {
					// ignore malformed persisted event
				}
			}
			bucket = { epoch, items: map };
			this.subagents.delete(agentId);
			this.subagents.set(agentId, bucket);
			while (this.subagents.size > MAX_SUBAGENT_TRACKED_AGENTS) {
				const oldest = this.subagents.keys().next().value;
				if (oldest === undefined) break;
				this.subagents.delete(oldest);
			}
		}
		if (bucket.items.size === 0) return [];
		const ordered = [...bucket.items.values()].reverse();
		const active: AgentSubagentSummary[] = [];
		const failed: AgentSubagentSummary[] = [];
		const rest: AgentSubagentSummary[] = [];
		for (const item of ordered) {
			if (ACTIVE_SUBAGENT_STATUSES.has(item.status)) active.push(item);
			else if (item.status === "error") failed.push(item);
			else rest.push(item);
		}
		const picked = [...active, ...failed, ...rest].slice(0, MAX_SUBAGENT_SUMMARIES);
		if (!redacted) return picked;
		return picked.map(({ label: _label, ...safe }) => safe);
	}

	private resolveCommPeer(agentId: string, machineId: string, comm: CommEvent, allAgents: AgentRow[]): string | null {
		let peerAgentId = resolvePeerAgentId(agentId, machineId, comm.peer, allAgents);
		if (!peerAgentId && comm.replyTo) {
			peerAgentId = resolvePeerAgentIdFromReply(agentId, this.c().repos.comms.findByMessageId(comm.replyTo), allAgents);
		}
		return peerAgentId;
	}

	private persistCommEvent(conn: AgentConn, agentId: string, seq: number, e: EventPayload): CommRow | undefined {
		const { repos, log } = this.c();
		if (!checkCommEvent.Check(e)) {
			log.warn({ agentId, seq }, "invalid comm event payload; skipping comm persistence");
			return undefined;
		}
		const comm = e;
		const validAction =
			comm.channel === "orchestrator" ? comm.action === "message" : INTERCOM_COMM_ACTIONS.has(comm.action);
		if (!validAction) {
			log.warn(
				{ agentId, commId: comm.commId, channel: comm.channel, action: comm.action },
				"invalid comm channel/action combination; skipping comm persistence",
			);
			return undefined;
		}
		const allAgents = repos.agents.list();
		const peerAgentId = this.resolveCommPeer(agentId, conn.machineId, comm, allAgents);
		const emitterAgent = allAgents.find((a) => a.id === agentId) ?? repos.agents.get(agentId);
		const peerAgent = peerAgentId
			? (allAgents.find((a) => a.id === peerAgentId) ?? repos.agents.get(peerAgentId))
			: undefined;
		const shouldRedact = emitterAgent?.redacted === 1 || peerAgent?.redacted === 1;
		return repos.comms.upsert({
			agent_id: agentId,
			comm_id: comm.commId,
			machine_id: conn.machineId,
			direction: comm.direction,
			channel: comm.channel,
			action: comm.action,
			peer_session_id: comm.peer.sessionId,
			peer_name: comm.peer.name,
			peer_cwd: comm.peer.cwd,
			peer_ref: comm.peer.ref,
			peer_agent_id: peerAgentId,
			message_id: comm.messageId,
			reply_to: comm.replyTo,
			expects_reply: comm.expectsReply,
			text: shouldRedact ? null : comm.text,
			truncated: comm.truncated,
			delivered: comm.delivered ?? null,
			at: comm.at,
		});
	}

	private applyEventProjection(
		conn: AgentConn,
		agentId: string,
		epoch: string,
		seq: number,
		e: EventPayload,
	): EventProjectionOutcome {
		const { repos } = this.c();
		let agentChanged = false;
		let storedComm: CommRow | undefined;
		switch (e.type) {
			case "comm":
				storedComm = this.persistCommEvent(conn, agentId, seq, e);
				break;
			case "agent_start": {
				const row = repos.agents.get(agentId);
				if (row && row.last_error !== null) {
					repos.agents.setLastError(agentId, null);
					agentChanged = true;
				}
				break;
			}
			case "agent_settled": {
				if (!e.aborted) {
					repos.agents.setLastDoneSeq(agentId, seq);
					agentChanged = true;
				}
				break;
			}
			case "error": {
				const row = repos.agents.get(agentId);
				if (row && row.redacted !== 1) {
					const errText = normalizeLastError(e.error ?? e.message ?? e.detail ?? e.text);
					if (errText && errText !== row.last_error) {
						repos.agents.setLastError(agentId, errText);
						agentChanged = true;
					}
				}
				break;
			}
			case "subagent_update": {
				const redacted = repos.agents.get(agentId)?.redacted === 1;
				if (this.upsertSubagent(agentId, epoch, e, redacted)) {
					agentChanged = true;
				}
				break;
			}
			case "message_end": {
				const pv = previewOf(e);
				if (pv && repos.agents.get(agentId)?.redacted !== 1) {
					repos.agents.setPreview(agentId, pv);
					agentChanged = true;
				}
				break;
			}
			case "session_info_changed": {
				const name = (e.name ?? e.sessionName) as string | undefined;
				if (typeof name === "string") {
					repos.agents.setSession(agentId, name);
					this.resolveUnresolvedComms(repos.agents.get(agentId));
					agentChanged = true;
				}
				break;
			}
			case "model_select": {
				const m = modelOf(e.model);
				if (m) {
					repos.agents.setModel(agentId, m);
					agentChanged = true;
				}
				break;
			}
			case "thinking_level_select": {
				const lvl = (e.level ?? e.thinking) as string | undefined;
				if (typeof lvl === "string") {
					repos.agents.setThinking(agentId, lvl);
					agentChanged = true;
				}
				break;
			}
		}
		return { agentChanged, storedComm };
	}

	private dispatchEventSideEffects(
		agentId: string,
		ev: AgentEvent,
		e: EventPayload,
		outcome: EventProjectionOutcome,
	): void {
		const { repos, hub, dispatcher, publisher, mesh } = this.c();
		if (e.type === "todo_update" || e.type === "subagent_update") {
			mesh.onEvent(agentId, ev.epoch, e);
		} else if (e.type === "session_info_changed") {
			mesh.clearNodeMeta(agentId);
		}
		if (outcome.storedComm) {
			mesh.invalidate();
			mesh.onComm(outcome.storedComm);
		} else if (outcome.agentChanged || e.type === "todo_update" || e.type === "subagent_update") {
			mesh.invalidate();
		}

		if (e.type === "agent_settled") {
			if (!e.aborted) dispatcher.settled(agentId, repos.agents.get(agentId)?.last_preview ?? null);
		} else if (e.type === "terminal_wait") {
			const redacted = repos.agents.get(agentId)?.redacted === 1;
			const title = redacted ? null : typeof e.title === "string" ? e.title : null;
			const active = e.active === true;
			hub.broadcastApps(envelope("terminal_wait", { agentId, kind: e.kind as string | undefined, title, active }), {
				mode: "foreground",
			});
			if (active) dispatcher.terminalWait(agentId, title);
			else dispatcher.terminalWaitCleared(agentId);
		}

		const out = envelope("agent.event", { agentId, epoch: ev.epoch, seq: ev.seq, e });
		hub.sendApps(hub.subscribers(agentId), out, isDroppableEvent(e.type));
		if (outcome.agentChanged) publisher.agent(agentId);
	}

	onEvent(conn: AgentConn, ev: AgentEvent): void {
		const { repos, hub } = this.c();
		const agentId = conn.agentId;
		if (!agentId || hub.agents.get(agentId) !== conn) return;
		if (ev.epoch !== conn.epoch) this.switchEpoch(conn, ev.epoch);
		if (ev.seq <= conn.lastSeq) return; // reenvío (al menos una vez): ya visto
		const e = ev.e as EventPayload;
		const now = Date.now();
		const persisted = isPersistedEvent(e.type);
		const shouldTouch = ACTIVITY_EVENT_TYPES.has(e.type) && now - (conn.lastTouchAt ?? 0) >= ACTIVITY_TOUCH_THROTTLE_MS;
		const shouldPersistSeq =
			persisted &&
			(IMMEDIATE_SEQ_EVENT_TYPES.has(e.type) || now - (this.lastSeqWriteAt.get(conn) ?? 0) >= SEQ_PERSIST_THROTTLE_MS);

		let inserted = true;
		let outcome: EventProjectionOutcome = { agentChanged: false };
		const applyDbWrites = () => {
			if (persisted) {
				inserted = repos.events.insert(agentId, ev.epoch, ev.seq, now, e.type, e);
				if (!inserted) return;
				if (shouldPersistSeq) {
					this.lastSeqWriteAt.set(conn, now);
					repos.agents.setSeq(agentId, ev.seq);
				}
			}
			outcome = this.applyEventProjection(conn, agentId, ev.epoch, ev.seq, e);
			if (shouldTouch) {
				conn.lastTouchAt = now;
				repos.agents.touch(agentId, now);
			}
		};

		if (persisted) repos.db.transaction(applyDbWrites)();
		else applyDbWrites();
		conn.lastSeq = ev.seq;
		if (!inserted) return;

		this.dispatchEventSideEffects(agentId, ev, e, outcome);
	}

	onStatus(conn: AgentConn, d: { status: string; detail?: string | null }): void {
		const { repos, hub, dispatcher, publisher, mesh } = this.c();
		if (!conn.agentId || hub.agents.get(conn.agentId) !== conn) return;
		const row = repos.agents.get(conn.agentId);
		const prev = row?.status;
		repos.agents.setStatus(conn.agentId, d.status, d.detail ?? null);
		if (d.status === "error") {
			if (row?.redacted !== 1) {
				const errText = normalizeLastError(d.detail);
				if (errText) repos.agents.setLastError(conn.agentId, errText);
			} else if (row.last_error !== null) {
				repos.agents.setLastError(conn.agentId, null);
			}
		} else if (d.status === "working") {
			if (row?.last_error !== null) repos.agents.setLastError(conn.agentId, null);
		} else if (d.status === "done") {
			const doneSeq = Math.max(row?.last_seq ?? 0, conn.lastSeq);
			repos.agents.setLastDoneSeq(conn.agentId, doneSeq);
		}
		mesh.invalidate();
		if (d.status === "error" && prev !== "error") dispatcher.agentError(conn.agentId, d.detail ?? null);
		publisher.agent(conn.agentId);
	}

	onStatuses(conn: AgentConn, items: Record<string, string | null>): void {
		const { repos, hub, publisher, mesh } = this.c();
		if (!conn.agentId || hub.agents.get(conn.agentId) !== conn) return;
		const raw = items["gentle:mode"];
		let mode: string | null = null;
		if (typeof raw === "string") {
			const m = /(AUTO|NORMAL|YOLO)/i.exec(raw);
			mode = m ? m[1]!.toLowerCase() : "unknown";
		}
		repos.agents.setStatuses(conn.agentId, items, mode);
		mesh.invalidate();
		publisher.agent(conn.agentId);
	}

	/** Cierre de la conexión del agente. */
	disconnect(conn: AgentConn): void {
		const { repos, hub, publisher, config, mesh, messages } = this.c();
		const agentId = conn.agentId;
		if (!agentId) return;
		if (!hub.unregisterAgent(conn)) return; // fue reemplazada por otra conexión: nada que hacer
		messages.onAgentDisconnected(agentId);
		if (!repos.db.open) return;
		this.c().log.info({ agentId, machineId: conn.machineId }, "agente desconectado");
		repos.agents.setSeq(agentId, conn.lastSeq);
		repos.agents.setOffline(agentId, Date.now());
		mesh.invalidate();
		publisher.agent(agentId);
		publisher.machine(conn.machineId);
		// los prompts abiertos o respondidos sin entregar se conservan una ventana de gracia por si el plugin reconecta
		if (repos.prompts.openForAgent(agentId, ["open", "answered"]).length > 0)
			this.armGrace(agentId, config.limits.promptGraceSeconds * 1000);
	}

	armGrace(agentId: string, ms: number): void {
		this.clearGrace(agentId);
		const t = setTimeout(() => {
			this.graceTimers.delete(agentId);
			const { repos, hub, prompts } = this.c();
			if (!repos.db.open || hub.agents.has(agentId)) return;
			prompts.cancelOpenOfAgent(agentId, ["open", "answered"]);
		}, ms);
		t.unref();
		this.graceTimers.set(agentId, t);
	}

	clearGrace(agentId: string): void {
		const t = this.graceTimers.get(agentId);
		if (t) clearTimeout(t);
		this.graceTimers.delete(agentId);
	}

	/** Al arrancar el relay: todos quedan offline y los prompts abiertos o respondidos arrancan su ventana de gracia. */
	boot(): void {
		const { repos, config } = this.c();
		repos.agents.setAllOffline(Date.now());
		const ids = new Set(repos.prompts.list(["open", "answered"]).map((p) => p.agent_id));
		for (const id of ids) this.armGrace(id, config.limits.promptGraceSeconds * 1000);
	}

	async close(agentId: string): Promise<void> {
		const { repos, hosts } = this.c();
		const agent = repos.agents.get(agentId);
		if (!agent || agent.archived_at !== null) throw new RelayError("not_found", "agente desconocido");
		const paneId = paneBinding(agent);
		if (!paneId) throw new RelayError("agent_close_unsupported", "el agente no corre en un panel de herdr");
		// Si el agente ya está offline y otro agente activo usa actualmente el mismo panel de Herdr,
		// archivamos esta sesión sin matar el panel vivo del otro agente.
		if (!agent.online) {
			const sharedByLiveAgent = repos.agents
				.byMachine(agent.machine_id)
				.some((other) => other.id !== agentId && other.online === 1 && paneBinding(other) === paneId);
			if (sharedByLiveAgent) {
				this.archive(agentId);
				return;
			}
		}
		const machine = repos.machines.get(agent.machine_id);
		if (!machine || machine.revoked_at) throw new RelayError("not_found", "PC desconocida");

		const result = await hosts.request(machine.id, "host.herdr_close", { machineId: machine.id, paneId });
		if (!result.ok) throw new RelayError(result.code as RelayError["code"], result.message);
		if (result.d?.paneId !== paneId) throw new RelayError("internal", "respuesta del host no coincide con el panel");
		if (result.d?.ok !== true) {
			const cause = result.d?.error ?? "error desconocido";
			// El panel ya no existe: el estado que el cierre busca ya se cumple. Tratarlo como fallo
			// deja al agente imposible de olvidar, porque el host no puede cerrar lo que ya no está.
			// Se archiva igual para que todos los clientes converjan; el historial no se destruye.
			if (cause === "pane_not_found") {
				this.archive(agentId);
				return;
			}
			throw new RelayError("conflict", `herdr no pudo cerrar el panel: ${cause}`, "herdr_close_failed");
		}
		this.archive(agentId);
	}

	onClosed(conn: AgentConn, d: { reason: string }): void {
		if (d.reason === "pane_closed" && conn.agentId) this.archive(conn.agentId);
	}

	listArchived(args: { machineId?: string | null; before?: number | null; limit?: number } = {}): {
		agents: ArchivedAgentSummary[];
		nextBefore: number | null;
	} {
		const { repos, summaries } = this.c();
		const limit = args.limit ?? 50;
		const rows = repos.agents.listArchived(limit + 1, args.before, args.machineId);
		const hasMore = rows.length > limit;
		const page = hasMore ? rows.slice(0, limit) : rows;
		return {
			agents: summaries.archived(page),
			nextBefore: hasMore ? (page[page.length - 1]?.archived_at ?? null) : null,
		};
	}

	purge(agentId: string): void {
		const { repos, hub, messages, mesh } = this.c();
		const agent = repos.agents.get(agentId);
		if (!agent) throw new RelayError("not_found", "agente desconocido");
		if (hub.agents.has(agentId)) throw new RelayError("conflict", "no se puede purgar un agente conectado");
		if (agent.archived_at === null) throw new RelayError("conflict", "solo se puede purgar un agente archivado");

		this.clearGrace(agentId);
		hub.clearAgentSubscribers(agentId);
		repos.agents.delete(agentId);
		messages.forget(agentId);
		this.subagents.delete(agentId);
		mesh.clearAgent(agentId);
		mesh.invalidate();
	}

	archive(agentId: string): boolean {
		const { repos, hub, publisher, prompts, mesh, messages } = this.c();
		const a = repos.agents.get(agentId);
		if (!a || !repos.agents.archive(agentId, Date.now())) return false;
		const live = hub.agents.get(agentId);
		if (live) {
			hub.unregisterAgent(live);
			live.close(CloseCode.Normal, "agent archived");
		}
		hub.clearAgentSubscribers(agentId);
		messages.forget(agentId);
		this.subagents.delete(agentId);
		this.clearGrace(agentId);
		prompts.cancelOpenOfAgent(agentId, ["open", "answered"]);
		mesh.clearAgent(agentId);
		mesh.invalidate();
		publisher.agentRemoved(agentId);
		publisher.machine(a.machine_id);
		return true;
	}

	forget(agentId: string): boolean {
		const { repos, hub, messages } = this.c();
		const a = repos.agents.get(agentId);
		if (!a) return false;
		if (hub.agents.has(agentId)) return false;
		if (a.archived_at !== null) {
			// Ya archivado: olvidarlo otra vez es un no-op idempotente, no un conflicto.
			messages.forget(agentId);
			return true;
		}
		return this.archive(agentId);
	}

	activeDeviceDirectory(): Array<{ deviceId: string; pubkey: string; caps: Array<"enc1"> }> {
		return this.c()
			.repos.devices.active()
			.filter((d) => Boolean(d.pubkey))
			.sort(
				(a, b) =>
					(b.last_seen_at ?? b.created_at) - (a.last_seen_at ?? a.created_at) ||
					b.created_at - a.created_at ||
					a.id.localeCompare(b.id),
			)
			.slice(0, MAX_DEVICE_DIRECTORY_ENTRIES)
			.map((d) => ({ deviceId: d.id, pubkey: d.pubkey as string, caps: ["enc1"] }));
	}

	broadcastDevicesDirectory(): void {
		const { hub } = this.c();
		if (hub.agents.size === 0) return;
		const msg = envelope("agent.devices.update", { devices: this.activeDeviceDirectory() });
		for (const conn of hub.agents.values()) {
			conn.send(msg);
		}
	}

	dispose(): void {
		for (const t of this.graceTimers.values()) clearTimeout(t);
		this.graceTimers.clear();
		this.subagents.clear();
	}
}
