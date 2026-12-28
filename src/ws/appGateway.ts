import {
	type AgentArchived,
	type AgentClose,
	type AgentHistoryOlder,
	type AgentPurge,
	type AgentRef,
	type AgentSubscribe,
	type Answer,
	type AppAgentControl,
	type AppHello,
	type AppPromptAnswer,
	type AppState,
	type AppUserMessage,
	CloseCode,
	type Envelope,
	ErrorCode,
	envelope,
	errorEnvelope,
	type HostPreviewOpen,
	type MeshSubscribe,
	type PushAck,
} from "@j3pf/rp-protocol";
import type { Static } from "@sinclair/typebox";
import { ulid } from "ulid";
import type { WebSocket } from "ws";
import type { Ctx } from "../context.js";
import type { DeviceRow } from "../db/repos/index.js";
import { APP_HOST_RPC_TYPES } from "../domain/hosts.js";
import { toDirectAgentSummary } from "../domain/summaries.js";
import { RelayError } from "../util/errors.js";
import { MINUTE } from "../util/time.js";
import { type AppConn, bindWsGateway, startHeartbeat, validateGatewayEnvelope, WsConn } from "./conn.js";

const TOUCH_EVERY_MS = 5 * MINUTE;

class WsAppConn extends WsConn implements AppConn {
	readonly id = ulid();
	readonly subs = new Set<string>();
	ready = false;
	screenOn = true;
	enc1 = false;
	constructor(
		socket: WebSocket,
		readonly deviceId: string,
		readonly mode: "foreground" | "direct",
		hardBufferedBytes?: number,
	) {
		super(socket, hardBufferedBytes);
	}
}

export class AppSession {
	private helloDone = false;
	private lastTouch = 0;
	constructor(
		private c: () => Ctx,
		readonly conn: AppConn,
		readonly device: DeviceRow,
	) {}

	get ready(): boolean {
		return this.helloDone;
	}

	touch(): void {
		const now = Date.now();
		if (now - this.lastTouch > TOUCH_EVERY_MS) {
			this.lastTouch = now;
			this.c().repos.devices.touch(this.device.id, now);
		}
	}

	handle(env: Envelope, frameBytes?: number): void {
		const { log } = this.c();
		if (
			validateGatewayEnvelope({
				conn: this.conn,
				env,
				channel: "appUp",
				helloType: "app.hello",
				ready: this.helloDone,
				log,
				logContext: { deviceId: this.device.id },
				logMessage: "app → relay",
				frameBytes,
			}) !== "ok"
		) {
			return;
		}
		try {
			this.dispatch(env);
		} catch (e) {
			if (e instanceof RelayError) this.conn.send(errorEnvelope(e.code, e.message, env.id, e.reason));
			else {
				log.error(
					{ err: (e as Error).message, t: env.t, deviceId: this.device.id },
					"error procesando mensaje de la app",
				);
				this.conn.send(errorEnvelope(ErrorCode.Internal, "error interno", env.id));
			}
		}
	}

	private reply(env: Envelope, t: string, d?: unknown): void {
		this.conn.send(envelope(t, d, env.id ? { re: env.id } : {}));
	}

	private handleAsyncError(env: Envelope, e: unknown): void {
		if (e instanceof RelayError) {
			this.conn.send(errorEnvelope(e.code, e.message, env.id, e.reason));
		} else {
			this.c().log.warn(
				{ err: e instanceof Error ? e.message : String(e), t: env.t, deviceId: this.device.id },
				"error procesando mensaje asíncrono de la app",
			);
			this.conn.send(errorEnvelope(ErrorCode.Internal, "error interno", env.id));
		}
	}

	private dispatch(env: Envelope): void {
		const ctx = this.c();
		const { repos, hub, summaries, history, messages, prompts, dispatcher, hosts, agents, config } = ctx;
		switch (env.t) {
			case "app.hello": {
				const d = env.d as Static<typeof AppHello>;
				if (repos.devices.get(this.device.id)?.revoked_at) {
					this.conn.send(errorEnvelope(ErrorCode.Unauthorized, "dispositivo revocado", env.id));
					this.conn.close(CloseCode.Unauthorized, "device revoked");
					return;
				}
				if (d.deviceId !== this.device.id) {
					this.conn.send(errorEnvelope(ErrorCode.Unauthorized, "deviceId no coincide con el token", env.id));
					this.conn.close(CloseCode.Unauthorized, "device mismatch");
					return;
				}
				this.conn.enc1 = (d.caps ?? []).includes("enc1");
				this.helloDone = true;
				this.conn.ready = true;
				this.lastTouch = 0;
				this.touch();
				this.reply(env, "app.welcome", {
					machines: summaries.allMachines(),
					agents: summaries.allAgents(),
					openPrompts: summaries.openPrompts({ deviceId: this.device.id, enc1: this.conn.enc1 }),
					relayId: repos.meta.relayId(),
					relayName: config.relayName,
					serverTime: Date.now(),
				});
				if (this.conn.mode === "direct") {
					dispatcher.flushDirect(this.device.id, (m) => this.conn.send(m));
				} else {
					const hostUpdates = summaries.allHosts();
					if (hostUpdates.length > 0) {
						this.conn.send(envelope("hosts.update", { upsert: hostUpdates, remove: [] }));
					}
				}
				return;
			}
			case "app.state": {
				const d = env.d as Static<typeof AppState>;
				const wasOff = this.conn.screenOn === false;
				this.conn.screenOn = d.screenOn;
				if (this.conn.mode === "direct" && wasOff && d.screenOn) {
					const active = summaries
						.allAgents()
						.filter((a) => a.online || a.openPromptCount > 0)
						.map(toDirectAgentSummary);
					if (active.length > 0) {
						this.conn.send(envelope("agents.update", { upsert: active, remove: [] }));
					}
				}
				return;
			}
			case "agent.subscribe": {
				const d = env.d as Static<typeof AgentSubscribe>;
				if (this.conn.mode === "direct")
					throw new RelayError("bad_request", "el canal directo no admite suscripciones");
				const a = repos.agents.get(d.agentId);
				const m = a ? repos.machines.get(a.machine_id) : undefined;
				if (!a || !m || m.revoked_at) throw new RelayError("not_found", "agente desconocido");
				hub.subscribe(this.conn, d.agentId);
				const h = history.build(d.agentId, d.sinceSeq ?? null, d.epoch ?? null, d.limit ?? null);
				const { needsResync, ...body } = h;
				this.reply(env, "agent.history", body);
				if (needsResync) hub.agents.get(d.agentId)?.send(envelope("agent.resync", {}));
				return;
			}
			case "agent.history.older": {
				const d = env.d as Static<typeof AgentHistoryOlder>;
				if (this.conn.mode === "direct")
					throw new RelayError("bad_request", "el canal directo no admite historial paginado");
				const a = repos.agents.get(d.agentId);
				const m = a ? repos.machines.get(a.machine_id) : undefined;
				if (!a || !m || m.revoked_at) throw new RelayError("not_found", "agente desconocido");
				if (typeof d.beforeCursor === "string" && d.beforeCursor.length > 0) {
					if (d.epoch !== undefined && d.epoch !== null && d.epoch !== a.epoch) {
						this.reply(env, "agent.history.page", {
							agentId: d.agentId,
							epoch: a.epoch,
							entries: [],
							events: [],
							hasMoreOlder: false,
							oldestSeq: null,
							oldestEntryIndex: null,
							hasEarlierHistory: false,
							historyBefore: null,
						});
						return;
					}
					messages
						.requestEarlierHistory(this.device.id, {
							agentId: d.agentId,
							beforeCursor: d.beforeCursor,
							limit: d.limit ?? null,
							appConnId: this.conn.id,
						})
						.then((result) => {
							if (this.conn.closed) return;
							if (!result) {
								this.reply(env, "agent.history.page", {
									agentId: d.agentId,
									epoch: a.epoch,
									entries: [],
									events: [],
									hasMoreOlder: false,
									oldestSeq: null,
									oldestEntryIndex: 0,
									hasEarlierHistory: false,
									historyBefore: null,
								});
								return;
							}
							this.reply(env, "agent.history.page", {
								agentId: d.agentId,
								epoch: a.epoch,
								entries: result.entries,
								events: [],
								hasMoreOlder: false,
								oldestSeq: null,
								oldestEntryIndex: 0,
								hasEarlierHistory: result.hasMore,
								historyBefore: result.historyBefore ?? null,
							});
						})
						.catch((e) => this.handleAsyncError(env, e));
					return;
				}
				const page = history.buildOlder(d.agentId, {
					epoch: d.epoch ?? null,
					beforeSeq: d.beforeSeq ?? null,
					beforeEntryIndex: d.beforeEntryIndex ?? null,
					limit: d.limit ?? null,
				});
				this.reply(env, "agent.history.page", page);
				return;
			}
			case "agent.unsubscribe": {
				const d = env.d as Static<typeof AgentRef>;
				hub.unsubscribe(this.conn, d.agentId);
				if (env.id) this.reply(env, "ack");
				return;
			}
			case "mesh.subscribe": {
				const d = env.d as Static<typeof MeshSubscribe>;
				if (this.conn.mode === "direct")
					throw new RelayError("bad_request", "el canal directo no admite suscripciones");
				const snapshot = ctx.mesh.subscribe(this.conn, d.machineId ?? null);
				this.reply(env, "mesh.snapshot", snapshot);
				return;
			}
			case "mesh.unsubscribe":
				ctx.mesh.unsubscribe(this.conn);
				if (env.id) this.reply(env, "ack");
				return;
			case "user.message": {
				const d = env.d as Static<typeof AppUserMessage>;
				const { agentId, ...rest } = d;
				messages
					.send(this.device.id, { agentId, ...rest })
					.then((ack) => this.reply(env, "user.message.ack", ack))
					.catch((e) => this.handleAsyncError(env, e));
				return;
			}
			case "agent.control": {
				if (this.conn.mode === "direct")
					throw new RelayError("bad_request", "el canal directo no admite control de agente");
				const d = env.d as Static<typeof AppAgentControl>;
				messages
					.control(this.device.id, d)
					.then((res) => this.reply(env, "agent.control.result", res))
					.catch((e) => this.handleAsyncError(env, e));
				return;
			}
			case "agent.abort": {
				const d = env.d as Static<typeof AgentRef>;
				messages.abort(d.agentId);
				this.reply(env, "ack");
				return;
			}
			case "agent.close": {
				const d = env.d as Static<typeof AgentClose>;
				agents
					.close(d.agentId)
					.then(() => this.reply(env, "ack"))
					.catch((e) => this.handleAsyncError(env, e));
				return;
			}
			case "agent.archived": {
				const d = env.d as Static<typeof AgentArchived>;
				this.reply(env, "agent.archived.list", agents.listArchived(d));
				return;
			}
			case "agent.purge": {
				const d = env.d as Static<typeof AgentPurge>;
				agents.purge(d.agentId);
				this.reply(env, "ack");
				return;
			}
			case "prompt.answer": {
				const d = env.d as Static<typeof AppPromptAnswer>;
				const r = prompts.answer(d.promptId, d.answer as Answer, this.device.id, { conn: this.conn, reqId: env.id });
				if (r.ok)
					this.reply(
						env,
						"prompt.answer.result",
						r.queued ? { ok: true, reason: "agent_offline_queued" } : { ok: true },
					);
				else if (r.reason === "forbidden")
					this.conn.send(
						errorEnvelope(
							ErrorCode.Unauthorized,
							"dispositivo no autorizado para responder este prompt",
							env.id,
							"forbidden",
						),
					);
				else this.reply(env, "prompt.answer.result", { ok: false, reason: r.reason });
				return;
			}
			case "agent.forget": {
				const d = env.d as Static<typeof AgentRef>;
				const a = repos.agents.get(d.agentId);
				if (!a) throw new RelayError("not_found", "agente desconocido");
				if (!agents.forget(d.agentId)) throw new RelayError("conflict", "no se puede olvidar un agente conectado");
				this.reply(env, "ack");
				return;
			}
			case "push.ack": {
				const d = env.d as Static<typeof PushAck>;
				dispatcher.ackDirect(this.device.id, d.pushId);
				return;
			}
			case "host.preview.open": {
				const d = env.d as Static<typeof HostPreviewOpen>;
				const opened = this.c().preview.open(this.device.id, d);
				this.reply(env, "host.preview.opened", opened);
				return;
			}
			default:
				if (APP_HOST_RPC_TYPES.has(env.t)) {
					hosts.forward(this.conn, env);
				}
				return;
		}
	}

	onClose(): void {
		this.c().messages.onAppDisconnected(this.conn.id);
		this.c().prompts.removeApp(this.conn);
		this.c().hosts.removeApp(this.conn);
		this.c().hub.removeApp(this.conn);
	}
}

/** Gateway WS `/ws/app?mode=foreground|direct`. */
export function handleAppSocket(
	c: () => Ctx,
	socket: WebSocket,
	device: DeviceRow,
	mode: "foreground" | "direct",
): void {
	const conn = new WsAppConn(socket, device.id, mode, c().config.limits.hardBufferedBytes);
	const session = new AppSession(c, conn, device);
	const { hub, log, config } = c();
	hub.addApp(conn);
	log.info({ deviceId: device.id, mode, connId: conn.id }, "app conectada");
	startHeartbeat(socket, {
		...(mode === "direct"
			? {
					pingMs: config.limits.directPingMs,
					pongMs: config.limits.directPongTimeoutMs,
				}
			: {}),
		onPong: () => session.touch(),
	});
	bindWsGateway({
		socket,
		conn,
		helloTimeoutMs: config.limits.helloTimeoutMs,
		isReady: () => session.ready,
		onEnvelope: (env, frameBytes) => session.handle(env, frameBytes),
		onClose: (code) => {
			session.onClose();
			log.info({ deviceId: device.id, mode, connId: conn.id, code }, "app desconectada");
		},
		onError: (e) => log.debug({ err: e.message }, "error de socket de app"),
	});
}
