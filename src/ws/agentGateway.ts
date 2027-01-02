import {
	type AgentControlResult,
	type AgentEvent,
	type AgentHello,
	type AgentHistoryEarlierResult,
	type AgentSnapshot,
	CloseCode,
	type Envelope,
	ErrorCode,
	errorEnvelope,
	type PromptOpen,
	type PromptResolved,
	parseFrame,
	type UserMessageAck,
} from "@j3pf/rp-protocol";
import type { WebSocket } from "ws";
import type { Ctx } from "../context.js";
import type { MachineRow } from "../db/repos/index.js";
import { MINUTE } from "../util/time.js";
import { type AgentConn, bindWsGateway, startHeartbeat, validateGatewayEnvelope, WsConn } from "./conn.js";
import { LongPollConn } from "./longpoll.js";

export type AgentHandleOutcome = "accepted" | "rejected" | "closed";

/** Máquina de estados del protocolo plugin → relay; la comparten el transporte WS y el long-poll. */
export class AgentSession {
	private helloDone = false;
	constructor(
		private c: () => Ctx,
		readonly conn: AgentConn,
		readonly machine: MachineRow,
	) {}

	get ready(): boolean {
		return this.helloDone;
	}

	/** Processes a parsed envelope, distinguishing accepted frames from schema-invalid/errored or closed sessions. */
	handle(env: Envelope, frameBytes?: number): AgentHandleOutcome {
		const { log } = this.c();
		const check = validateGatewayEnvelope({
			conn: this.conn,
			env,
			channel: "up",
			helloType: "agent.hello",
			ready: this.helloDone,
			log,
			logContext: { agentId: this.conn.agentId },
			logMessage: "plugin → relay",
			frameBytes,
		});
		if (check === "closed") return "closed";
		if (check === "invalid") return "rejected";
		try {
			this.dispatch(env);
		} catch (e) {
			log.error(
				{ err: (e as Error).message, t: env.t, agentId: this.conn.agentId },
				"error procesando mensaje del agente",
			);
			this.conn.send(errorEnvelope(ErrorCode.Internal, "error interno", env.id));
			return this.conn.closed ? "closed" : "rejected";
		}
		return this.conn.closed ? "closed" : "accepted";
	}

	private dispatch(env: Envelope): void {
		const ctx = this.c();
		const { agents, prompts, messages } = ctx;
		switch (env.t) {
			case "agent.hello": {
				const h = env.d as AgentHello;
				if (ctx.repos.machines.get(this.machine.id)?.revoked_at) {
					this.conn.send(errorEnvelope(ErrorCode.Unauthorized, "PC revocada", env.id));
					this.conn.close(CloseCode.Unauthorized, "machine revoked");
					return;
				}
				if (this.helloDone && this.conn.agentId !== h.agentId) {
					this.conn.close(CloseCode.InvalidFrame, "agentId changed");
					return;
				}
				if (!h.agentId.startsWith(`${this.machine.id}:`)) {
					this.conn.send(errorEnvelope(ErrorCode.Unauthorized, "agentId no pertenece a esta PC", env.id));
					this.conn.close(CloseCode.InvalidFrame, "agentId mismatch");
					return;
				}
				agents.connect(this.conn, this.machine, h, env.id);
				this.helloDone = true;
				return;
			}
			case "agent.snapshot":
				agents.onSnapshot(this.conn, env.d as AgentSnapshot);
				return;
			case "agent.event":
				agents.onEvent(this.conn, env.d as AgentEvent);
				return;
			case "agent.status":
				agents.onStatus(this.conn, env.d as { status: string; detail?: string | null });
				return;
			case "agent.closed":
				agents.onClosed(this.conn, env.d as { reason: string });
				return;
			case "agent.statuses":
				agents.onStatuses(this.conn, (env.d as { items: Record<string, string | null> }).items);
				return;
			case "prompt.open": {
				const p = env.d as PromptOpen;
				prompts.onPluginOpen(this.conn.agentId!, { ...p, agentId: this.conn.agentId! });
				return;
			}
			case "prompt.resolved":
				prompts.onPluginResolved(this.conn.agentId!, env.d as PromptResolved);
				return;
			case "prompt.ack": {
				const a = env.d as { promptId: string; accepted: boolean };
				prompts.onAck(this.conn.agentId!, a.promptId, a.accepted);
				return;
			}
			case "user.message.ack":
				messages.onAck(this.conn.agentId!, env.d as UserMessageAck);
				return;
			case "agent.control.result":
				messages.onControlResult(this.conn.agentId!, env.d as AgentControlResult);
				return;
			case "agent.history.earlier.result":
				messages.onEarlierHistoryResult(this.conn.agentId!, env.d as AgentHistoryEarlierResult);
				return;
		}
	}

	onClose(): void {
		if (this.conn.agentId) this.c().agents.disconnect(this.conn);
	}
}

/** Gateway WS `/ws/agent`. */
export function handleAgentSocket(c: () => Ctx, socket: WebSocket, machine: MachineRow): void {
	const conn = Object.assign(new WsConn(socket, c().config.limits.hardBufferedBytes), {
		transport: "ws" as const,
		agentId: null as string | null,
		machineId: machine.id,
		instance: null as string | null,
		epoch: null as string | null,
		lastSeq: 0,
		lastTouchAt: 0,
	});
	const session = new AgentSession(c, conn, machine);
	const { log } = c();
	startHeartbeat(socket);
	bindWsGateway({
		socket,
		conn,
		helloTimeoutMs: c().config.limits.helloTimeoutMs,
		isReady: () => session.ready,
		onEnvelope: (env, frameBytes) => {
			session.handle(env, frameBytes);
		},
		onClose: () => {
			session.onClose();
		},
		onError: (e) => log.debug({ err: e.message }, "error de socket de agente"),
	});
}

/** Sesiones long-poll (transporte de respaldo): una por `agentId`, con expiración por inactividad. */
export class LongPollRegistry {
	private sessions = new Map<string, { session: AgentSession; conn: LongPollConn }>();
	private sweeper: NodeJS.Timeout;

	constructor(
		private c: () => Ctx,
		private idleMs = MINUTE,
		private getActiveWsCount?: () => number,
	) {
		this.sweeper = setInterval(() => this.sweep(), 10_000);
		this.sweeper.unref();
	}

	get size(): number {
		return this.sessions.size;
	}

	/** Un `POST /v1/agent/send`: procesa el lote; un `agent.hello` crea/reemplaza la sesión. */
	send(machine: MachineRow, messages: unknown[]): { accepted: number; rejected: number } {
		let accepted = 0;
		let rejected = 0;
		// el lote puede mezclar agentes de la PC (un plugin = un agente); se agrupa por la sesión que corresponda
		let current: { session: AgentSession; conn: LongPollConn } | undefined;
		for (const raw of messages) {
			const parsed = parseFrame(raw !== null && typeof raw === "object" ? raw : JSON.stringify(raw));
			if (!parsed.ok) {
				rejected++;
				continue;
			}
			const env = parsed.env;
			if (env.t === "agent.hello") {
				const h = env.d as { agentId?: string };
				const agentId = typeof h?.agentId === "string" ? h.agentId : null;
				if (!agentId) {
					rejected++;
					continue;
				}
				if (!this.sessions.has(agentId)) {
					const { hub, config } = this.c();
					let longPollInHub = 0;
					for (const a of hub.agents.values()) {
						if (a.transport === "longpoll") longPollInHub += 1;
					}
					const activeWs = this.getActiveWsCount?.() ?? 0;
					const totalActive = Math.max(activeWs, hub.size - longPollInHub) + this.sessions.size;
					if (totalActive >= config.limits.maxWsTotal) {
						rejected++;
						continue;
					}
					const machineTotal = hub.agentsOfMachine(machine.id).length + (hub.hosts.has(machine.id) ? 1 : 0);
					if (machineTotal >= config.limits.maxWsPerMachine) {
						rejected++;
						continue;
					}
				}
				const conn = new LongPollConn(machine.id, this.c().config.limits.hardBufferedBytes);
				const session = new AgentSession(this.c, conn, machine);
				const next = { session, conn };
				const outcome = session.handle(env);
				if (outcome === "accepted" && session.ready) {
					const prev = this.sessions.get(agentId);
					if (prev && prev !== next) prev.conn.close(CloseCode.Replaced, "replaced by newer connection");
					current = next;
					this.sessions.set(agentId, next);
					accepted++;
				} else {
					current = undefined;
					rejected++;
				}
				continue;
			}
			if (current && (current.conn.closed || this.c().hub.agents.get(current.conn.agentId ?? "") !== current.conn)) {
				current = undefined;
			}
			const target = current ?? this.byAgentHint(machine.id, env);
			if (!target) {
				rejected++;
				continue;
			}
			target.conn.touch();
			if (target.session.handle(env) === "accepted") accepted++;
			else rejected++;
		}
		return { accepted, rejected };
	}

	private byAgentHint(machineId: string, env: Envelope) {
		const raw = env as unknown as {
			agentId?: unknown;
			d?: { agentId?: unknown } | null;
			data?: { agentId?: unknown } | null;
		};
		const hint =
			typeof raw.agentId === "string"
				? raw.agentId
				: typeof raw.d?.agentId === "string"
					? raw.d.agentId
					: typeof raw.data?.agentId === "string"
						? raw.data.agentId
						: null;
		const { hub } = this.c();
		const mine = [...this.sessions.values()].filter(
			(s) =>
				!s.conn.closed &&
				s.conn.machineId === machineId &&
				s.session.ready &&
				s.conn.agentId !== null &&
				hub.agents.get(s.conn.agentId) === s.conn,
		);
		if (hint) return mine.find((s) => s.conn.agentId === hint);
		return mine.length === 1 ? mine[0] : undefined;
	}

	get(agentId: string) {
		return this.sessions.get(agentId);
	}

	/** Retira la sesión (cerrada/reemplazada/inactiva) y notifica el cierre al dominio. */
	drop(agentId: string, entry: { session: AgentSession; conn: LongPollConn }): void {
		if (this.sessions.get(agentId) === entry) this.sessions.delete(agentId);
		entry.session.onClose();
	}

	private sweep(): void {
		if (this.sessions.size === 0) return;
		const now = Date.now();
		for (const [id, e] of [...this.sessions]) {
			if (e.conn.closed || now - e.conn.lastActivity > this.idleMs || now - e.conn.lastPollAt > this.idleMs * 2) {
				try {
					e.conn.close(CloseCode.Normal, "idle");
					this.drop(id, e);
				} catch (err) {
					try {
						this.c().log.warn(
							{ err: err instanceof Error ? err.message : String(err), agentId: id },
							"error limpiando sesión long-poll inactiva",
						);
					} catch {
						// ignore logger errors during teardown
					}
				}
			}
		}
	}

	dispose(): void {
		clearInterval(this.sweeper);
		for (const [id, e] of [...this.sessions]) {
			e.conn.close(CloseCode.ServiceRestart, "shutdown");
			this.drop(id, e);
		}
	}
}
