import {
	type AgentEvent,
	type AgentHello,
	type AgentSnapshot,
	type ArchivedAgentSummary,
	CloseCode,
	CommEvent,
	envelope,
	isDroppableEvent,
	isPersistedEvent,
	truncatePreview,
} from "@j3pf/rp-protocol";
import { TypeCompiler } from "@sinclair/typebox/compiler";
import type { Ctx } from "../context.js";
import type { CommRow } from "../db/repos/comms.js";
import type { AgentRow, MachineRow } from "../db/repos/index.js";
import { RelayError } from "../util/errors.js";
import { DAY } from "../util/time.js";
import type { AgentConn } from "../ws/conn.js";
import { resolvePeerAgentId, resolvePeerAgentIdFromReply } from "./peerResolution.js";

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

export class AgentService {
	private graceTimers = new Map<string, NodeJS.Timeout>();
	private lastSeqWriteAt = new WeakMap<AgentConn, number>();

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
		repos.machines.touch(machine.id, now);
		const prev = hub.registerAgent(conn as AgentConn & { agentId: string });
		if (prev) this.c().messages.onAgentDisconnected(h.agentId);
		if (epochChanged) mesh.clearAgent(h.agentId);
		else mesh.clearNodeMeta(h.agentId);
		mesh.invalidate();

		const pendingAnswers = repos.prompts.pendingAnswers(h.agentId).flatMap((p) => {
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
		repos.events.putSnapshot(conn.agentId, s.epoch, s.seq, { entries: s.entries, truncated: s.truncated ?? false });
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
		let snapshotHistoryRaw: string | undefined;
		let snapshotHistoryEnv: ReturnType<typeof envelope> | undefined;
		for (const app of hub.subscribers(conn.agentId)) {
			if (!snapshotHistoryEnv) {
				const { needsResync: _nr, ...body } = history.build(conn.agentId, null, null);
				snapshotHistoryEnv = envelope("agent.history", body);
			}
			if (app.sendSerialized) {
				snapshotHistoryRaw ??= JSON.stringify(snapshotHistoryEnv);
				hub.sendAppSerialized(app, snapshotHistoryRaw, false);
			} else {
				hub.sendApp(app, snapshotHistoryEnv, false);
			}
		}
		// los suscriptores que esperaban un historial sin snapshot pueden pedirlo de nuevo; avisamos con agents.update
		publisher.agent(conn.agentId);
	}

	private resolveUnresolvedComms(target?: AgentRow): void {
		const { repos } = this.c();
		const unresolved = repos.comms.listUnresolved(Date.now() - DAY, UNRESOLVED_COMM_LIMIT);
		if (unresolved.length === 0) return;
		const matching = target
			? unresolved.filter((comm) => {
					if (comm.agent_id === target.id) return false;
					if (comm.reply_to !== null) return true;
					if (comm.peer_session_id !== null) {
						if (comm.peer_session_id === target.session_id) return true;
						if (
							comm.peer_session_id.length >= 8 &&
							(target.session_id.startsWith(comm.peer_session_id) || target.id.startsWith(comm.peer_session_id))
						) {
							return true;
						}
					}
					if (
						comm.peer_ref !== null &&
						comm.peer_ref.length >= 8 &&
						(target.session_id.startsWith(comm.peer_ref) || target.id.startsWith(comm.peer_ref))
					) {
						return true;
					}
					if (
						target.session_name !== null &&
						(comm.peer_name === target.session_name || comm.peer_ref === target.session_name)
					) {
						return true;
					}
					return false;
				})
			: unresolved;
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
		conn.epoch = epoch;
		conn.lastSeq = 0;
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

	private applyEventProjection(conn: AgentConn, agentId: string, seq: number, e: EventPayload): EventProjectionOutcome {
		const { repos } = this.c();
		let agentChanged = false;
		let storedComm: CommRow | undefined;
		switch (e.type) {
			case "comm":
				storedComm = this.persistCommEvent(conn, agentId, seq, e);
				break;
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
		const droppable = isDroppableEvent(e.type);
		let raw: string | undefined;
		for (const app of hub.subscribers(agentId)) {
			if (app.sendSerialized) {
				raw ??= JSON.stringify(out);
				hub.sendAppSerialized(app, raw, droppable);
			} else {
				hub.sendApp(app, out, droppable);
			}
		}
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
			outcome = this.applyEventProjection(conn, agentId, ev.seq, e);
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
		const prev = repos.agents.get(conn.agentId)?.status;
		repos.agents.setStatus(conn.agentId, d.status, d.detail ?? null);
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
		const rows = repos.agents.listArchived(limit, args.before, args.machineId);
		return {
			agents: summaries.archived(rows),
			nextBefore: rows.length === limit ? rows[rows.length - 1]!.archived_at : null,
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
			.filter((d) => d.pubkey)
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
	}
}
