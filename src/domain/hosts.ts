import {
	type AgentHello,
	type Envelope,
	ErrorCode,
	envelope,
	errorEnvelope,
	type HostTunnelHttpChunk,
	type HostTunnelHttpRes,
	type MachineQuota,
} from "@j3pf/rp-protocol";
import { ulid } from "ulid";
import type { Ctx } from "../context.js";
import { MINUTE } from "../util/time.js";
import type { AppConn, HostConn } from "../ws/conn.js";

const INITIAL_PROMPT_TTL_MS = MINUTE;
const MAX_TUNNEL_STREAMS = 8;
const MAX_TUNNEL_STREAM_BYTES = 10 * 1024 * 1024;
const MAX_TUNNEL_TOTAL_BYTES = 32 * 1024 * 1024;
const TUNNEL_STREAM_TIMEOUT_MS = 30_000;
const MAX_PENDING_REQUESTS = 512;
const MAX_HELD_PROMPTS = 1_024;
const MAX_UNCLAIMED_SPAWNS = 1_024;

export interface HostRpcSpec {
	/** Whether authenticated mobile apps can forward this RPC directly over `/ws/app`. */
	readonly appAllowed: boolean;
	/** Timeout multiplier applied to `config.limits.hostRequestTimeoutMs`. */
	readonly timeoutMultiplier: number;
	/** Expected non-error reply envelope `t` returned by `rp-host`. */
	readonly replyType: string;
}

/** Single source of truth for host RPC routing, timeout multipliers, and expected reply types. */
export const HOST_RPC_SPECS: Readonly<Record<string, HostRpcSpec>> = {
	"host.list_dirs": { appAllowed: true, timeoutMultiplier: 1, replyType: "host.dirs" },
	"host.herdr_layout": { appAllowed: true, timeoutMultiplier: 1, replyType: "host.herdr_layout.result" },
	"host.herdr_close": { appAllowed: false, timeoutMultiplier: 1, replyType: "host.herdr_closed" },
	"host.spawn": { appAllowed: true, timeoutMultiplier: 2, replyType: "host.spawned" },
	"host.kill": { appAllowed: true, timeoutMultiplier: 1, replyType: "ack" },
	"host.git_diff": { appAllowed: true, timeoutMultiplier: 1, replyType: "host.git_diff.result" },
	"host.git_discard": { appAllowed: true, timeoutMultiplier: 1, replyType: "host.git_discard.result" },
	"host.file_export": { appAllowed: true, timeoutMultiplier: 2, replyType: "host.file_export.result" },
	"host.files.list": { appAllowed: true, timeoutMultiplier: 1, replyType: "host.files.list.result" },
	"host.file.read": { appAllowed: true, timeoutMultiplier: 1, replyType: "host.file.read.result" },
	"host.term.snapshot": { appAllowed: true, timeoutMultiplier: 1, replyType: "host.term.snapshot.result" },
	"host.term.input": { appAllowed: true, timeoutMultiplier: 1, replyType: "host.term.input.result" },
	"host.tunnel.http.req": { appAllowed: false, timeoutMultiplier: 2, replyType: "host.tunnel.http.res" },
	"host.worktree.remove": { appAllowed: true, timeoutMultiplier: 1, replyType: "host.worktree.remove.result" },
	"host.memory.query": { appAllowed: true, timeoutMultiplier: 1, replyType: "host.memory.result" },
	"host.gentle_sessions": { appAllowed: true, timeoutMultiplier: 2, replyType: "host.gentle_sessions.result" },
	"host.gentle_bots": { appAllowed: true, timeoutMultiplier: 2, replyType: "host.gentle_bots.result" },
	"host.agy_catalog": { appAllowed: true, timeoutMultiplier: 2, replyType: "host.agy_catalog.result" },
	"host.agy_artifacts": { appAllowed: true, timeoutMultiplier: 1, replyType: "host.agy_artifacts.result" },
};

export const APP_HOST_RPC_TYPES = new Set(
	Object.entries(HOST_RPC_SPECS)
		.filter(([, spec]) => spec.appAllowed)
		.map(([rpcType]) => rpcType),
);

export type HostRequestResult<T = unknown> = { ok: true; d: T } | { ok: false; code: string; message: string };

interface PendingTunnelStream {
	machineId: string;
	hostConn: HostConn;
	status: number;
	headers: Record<string, string>;
	chunks: Buffer[];
	totalBytes: number;
	expectedSeq: number;
	timer: NodeJS.Timeout;
	resolve: (result: HostRequestResult) => void;
	onCleanup?: () => void;
}

interface PendingReq {
	conn?: AppConn;
	hostConn?: HostConn;
	machineId: string;
	requestType: string;
	reqEnvId: string | undefined;
	timer: NodeJS.Timeout;
	resolve?: (result: HostRequestResult) => void;
	initialPrompt?: string;
	signal?: AbortSignal;
	onAbort?: () => void;
}

interface HeldPrompt {
	text: string;
	expires: number;
}

/** `rp-host` (PROTOCOLO §9): enrutamiento `host.*` app ⇄ host e `initialPrompt` retenido 60 s. */
export class HostService {
	private pending = new Map<string, PendingReq>();
	private tunnelStreams = new Map<string, PendingTunnelStream>();
	private tunnelBufferedBytes = 0;
	/** `machineId\0spawnId` → texto inicial a entregar al primer `agent.hello` con ese spawnId */
	private held = new Map<string, HeldPrompt>();
	/** hello de un agente con spawnId visto antes de que el host confirmara `host.spawned` */
	private unclaimed = new Map<string, { agentId: string; expires: number }>();

	constructor(private c: () => Ctx) {}

	// ---- conexión del host ----
	onHostHello(
		conn: HostConn,
		hello: { hostname: string; roots: string[]; quotas?: MachineQuota[]; [k: string]: unknown },
	): void {
		const { repos, hub, publisher } = this.c();
		this.c().log.info({ machineId: conn.machineId, hostname: hello.hostname }, "rp-host conectado");
		repos.machines.setHostInfo(conn.machineId, hello);
		repos.machines.setQuotas(conn.machineId, Array.isArray(hello.quotas) ? hello.quotas : null);
		repos.machines.touch(conn.machineId, Date.now());
		const prev = hub.registerHost(conn);
		if (prev) {
			this.cancelPending((p) => p.hostConn === prev, "el host fue reemplazado");
			this.cancelTunnelStreams((s) => s.hostConn === prev, "el host fue reemplazado");
		}
		publisher.host(conn.machineId);
		publisher.machine(conn.machineId);
	}

	onHostQuotas(conn: HostConn, body: { quotas: MachineQuota[] }): void {
		const { repos, publisher } = this.c();
		this.c().log.info({ machineId: conn.machineId, count: body.quotas?.length ?? 0 }, "rp-host actualizó cuotas");
		repos.machines.setQuotas(conn.machineId, body.quotas);
		repos.machines.touch(conn.machineId, Date.now());
		publisher.machine(conn.machineId);
	}

	onHostClose(conn: HostConn): void {
		const { hub, publisher, repos } = this.c();
		if (!hub.unregisterHost(conn)) return;
		this.cancelPending((p) => p.machineId === conn.machineId, "el host se desconectó");
		this.cancelTunnelStreams((s) => s.hostConn === conn, "el host se desconectó");
		if (!repos.db.open) return;
		publisher.host(conn.machineId);
		publisher.machine(conn.machineId);
	}

	onMachineRevoked(machineId: string): void {
		this.cancelPending((p) => p.machineId === machineId, "el host se desconectó");
		this.cancelTunnelStreams((s) => s.machineId === machineId, "el host se desconectó");
		const prefix = `${machineId}\u0000`;
		for (const k of this.held.keys()) if (k.startsWith(prefix)) this.held.delete(k);
		for (const k of this.unclaimed.keys()) if (k.startsWith(prefix)) this.unclaimed.delete(k);
	}

	removeApp(conn: AppConn): void {
		for (const [id, p] of this.pending) {
			if (p.conn !== conn) continue;
			if (p.requestType === "host.spawn" && p.initialPrompt) {
				p.conn = undefined;
				continue;
			}
			clearTimeout(p.timer);
			if (p.signal && p.onAbort) p.signal.removeEventListener("abort", p.onAbort);
			this.pending.delete(id);
		}
	}

	private releaseTunnelStream(streamKey: string, stream: PendingTunnelStream): void {
		clearTimeout(stream.timer);
		stream.onCleanup?.();
		this.tunnelStreams.delete(streamKey);
		this.tunnelBufferedBytes = Math.max(0, this.tunnelBufferedBytes - stream.totalBytes);
		stream.chunks.length = 0;
		stream.totalBytes = 0;
	}

	private cancelPending(predicate: (req: PendingReq) => boolean, message: string): void {
		for (const [id, p] of this.pending) {
			if (!predicate(p)) continue;
			clearTimeout(p.timer);
			if (p.signal && p.onAbort) p.signal.removeEventListener("abort", p.onAbort);
			this.pending.delete(id);
			if (p.resolve) p.resolve({ ok: false, code: ErrorCode.HostOffline, message });
			else p.conn?.send(errorEnvelope(ErrorCode.HostOffline, message, p.reqEnvId));
		}
	}

	private dispatchPending(opts: {
		machineId: string;
		t: string;
		body: unknown;
		conn?: AppConn;
		reqEnvId?: string;
		initialPrompt?: string;
		signal?: AbortSignal;
		resolve?: (result: HostRequestResult) => void;
		onFailure: (code: string, message: string) => void;
	}): void {
		let id: string | undefined;
		let timer: NodeJS.Timeout | undefined;
		let onAbort: (() => void) | undefined;
		try {
			if (opts.signal?.aborted) {
				opts.onFailure(ErrorCode.Timeout, "solicitud cancelada por el cliente");
				return;
			}
			const host = this.c().hub.hosts.get(opts.machineId);
			if (!host || host.closed) {
				opts.onFailure(ErrorCode.HostOffline, "rp-host no está conectado en esa PC");
				return;
			}
			if (this.pending.size >= MAX_PENDING_REQUESTS) {
				opts.onFailure(ErrorCode.RateLimited, "demasiadas solicitudes de host en curso");
				return;
			}
			const reqId = ulid();
			id = reqId;
			const multiplier = HOST_RPC_SPECS[opts.t]?.timeoutMultiplier ?? 1;
			timer = setTimeout(() => {
				const active = this.pending.get(reqId);
				if (active?.signal && active.onAbort) active.signal.removeEventListener("abort", active.onAbort);
				this.pending.delete(reqId);
				opts.onFailure(ErrorCode.Timeout, "el host no respondió a tiempo");
			}, multiplier * this.c().config.limits.hostRequestTimeoutMs);
			timer.unref();
			if (opts.signal) {
				onAbort = () => {
					const active = this.pending.get(reqId);
					if (!active) return;
					clearTimeout(active.timer);
					this.pending.delete(reqId);
					opts.onFailure(ErrorCode.Timeout, "solicitud cancelada por el cliente");
				};
				opts.signal.addEventListener("abort", onAbort, { once: true });
			}
			const req: PendingReq = {
				hostConn: host,
				machineId: opts.machineId,
				requestType: opts.t,
				reqEnvId: opts.reqEnvId,
				timer,
				...(opts.conn ? { conn: opts.conn } : {}),
				...(opts.resolve ? { resolve: opts.resolve } : {}),
				...(opts.initialPrompt ? { initialPrompt: opts.initialPrompt } : {}),
				...(opts.signal ? { signal: opts.signal, onAbort } : {}),
			};
			this.pending.set(reqId, req);
			if (!host.send(envelope(opts.t, opts.body, { id: reqId }))) {
				clearTimeout(timer);
				if (opts.signal && onAbort) opts.signal.removeEventListener("abort", onAbort);
				this.pending.delete(reqId);
				opts.onFailure(ErrorCode.HostOffline, "no se pudo enviar al host");
			}
		} catch {
			if (timer) clearTimeout(timer);
			if (opts.signal && onAbort) opts.signal.removeEventListener("abort", onAbort);
			if (id) this.pending.delete(id);
			opts.onFailure(ErrorCode.HostOffline, "no se pudo enviar al host");
		}
	}

	// ---- app → host ----
	forward(app: AppConn, env: Envelope): void {
		const { repos } = this.c();
		const d = (env.d ?? {}) as { machineId?: string; initialPrompt?: string };
		const machineId = d.machineId;
		const reply = (code: string, msg: string) => app.send(errorEnvelope(code, msg, env.id));
		if (!machineId) return void reply(ErrorCode.BadRequest, "falta machineId");
		const m = repos.machines.get(machineId);
		if (!m || m.revoked_at) return void reply(ErrorCode.NotFound, "PC desconocida");

		// el host no necesita el texto inicial: lo entrega el relay al agente
		const body = { ...(env.d as object) } as Record<string, unknown>;
		const initialPrompt =
			env.t === "host.spawn" && typeof d.initialPrompt === "string" && d.initialPrompt ? d.initialPrompt : undefined;
		if (env.t === "host.spawn") delete body.initialPrompt;

		if (env.t === "host.gentle_sessions") {
			const action = typeof body.action === "string" ? body.action : "";
			const requiresSessionId =
				action === "wake" ||
				action === "hibernate" ||
				action === "close" ||
				action === "undo" ||
				action === "details" ||
				action === "hold" ||
				action === "restart_if_idle";
			if (requiresSessionId && (typeof body.sessionId !== "string" || body.sessionId.trim().length === 0)) {
				return void reply(ErrorCode.BadRequest, `sessionId es obligatorio para ${action}`);
			}
			if (action === "set_close_asleep" && typeof body.seconds !== "number") {
				return void reply(ErrorCode.BadRequest, "seconds es obligatorio para set_close_asleep");
			}
			if (typeof body.sessionId === "string") body.sessionId = body.sessionId.trim();
			if (typeof body.subagentId === "string") body.subagentId = body.subagentId.trim();
		}

		if (env.t === "host.gentle_bots") {
			const action = typeof body.action === "string" ? body.action : "";
			const hasNonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
			if (action === "create") {
				if (!hasNonEmpty(body.name)) return void reply(ErrorCode.BadRequest, "name es obligatorio para create");
				if (!hasNonEmpty(body.cwd)) return void reply(ErrorCode.BadRequest, "cwd es obligatorio para create");
			}
			const requiresBotId =
				action === "delete" ||
				action === "list_assignments" ||
				action === "submit_assignment" ||
				action === "start_assignment" ||
				action === "list_replies" ||
				action === "append_reply" ||
				action === "get_daily" ||
				action === "set_daily";
			if (requiresBotId && !hasNonEmpty(body.botId)) {
				return void reply(ErrorCode.BadRequest, `botId es obligatorio para ${action}`);
			}
			const requiresAssignmentId =
				action === "start_assignment" || action === "list_replies" || action === "append_reply";
			if (requiresAssignmentId && !hasNonEmpty(body.assignmentId)) {
				return void reply(ErrorCode.BadRequest, `assignmentId es obligatorio para ${action}`);
			}
			const requiresText =
				action === "submit_assignment" ||
				action === "append_reply" ||
				(action === "set_daily" && body.enabled !== false);
			if (requiresText && !hasNonEmpty(body.text)) {
				return void reply(ErrorCode.BadRequest, `text es obligatorio para ${action}`);
			}
			if (typeof body.botId === "string") body.botId = body.botId.trim();
			if (typeof body.assignmentId === "string") body.assignmentId = body.assignmentId.trim();
			if (typeof body.name === "string") body.name = body.name.trim();
			if (typeof body.cwd === "string") body.cwd = body.cwd.trim();
		}

		this.dispatchPending({
			machineId,
			t: env.t,
			body,
			conn: app,
			reqEnvId: env.id,
			initialPrompt,
			onFailure: reply,
		});
	}

	/** Sends an RPC initiated by the relay and resolves every failure as a result. */
	request<T = unknown>(
		machineId: string,
		t: string,
		d: unknown,
		opts?: { signal?: AbortSignal },
	): Promise<HostRequestResult<T>> {
		return new Promise((resolve) => {
			this.dispatchPending({
				machineId,
				t,
				body: d,
				signal: opts?.signal,
				resolve: resolve as (result: HostRequestResult) => void,
				onFailure: (code, message) => resolve({ ok: false, code, message }),
			});
		});
	}

	onHostTunnelChunk(conn: HostConn, chunk: HostTunnelHttpChunk): void {
		const streamKey = `${conn.machineId}\0${chunk.streamId}`;
		const stream = this.tunnelStreams.get(streamKey);
		if (!stream || stream.hostConn !== conn) return;
		if (chunk.seq !== stream.expectedSeq) {
			this.releaseTunnelStream(streamKey, stream);
			stream.resolve({ ok: false, code: ErrorCode.Internal, message: "orden de chunks de preview inválido" });
			return;
		}
		const buf = chunk.dataBase64 ? Buffer.from(chunk.dataBase64, "base64") : Buffer.alloc(0);
		if (
			stream.totalBytes + buf.length > MAX_TUNNEL_STREAM_BYTES ||
			this.tunnelBufferedBytes + buf.length > MAX_TUNNEL_TOTAL_BYTES
		) {
			this.releaseTunnelStream(streamKey, stream);
			stream.resolve({
				ok: true,
				d: {
					status: 413,
					headers: { "content-type": "text/plain; charset=utf-8" },
					error: "Preview response exceeds tunnel buffer limit",
				},
			});
			return;
		}
		if (buf.length > 0) {
			stream.chunks.push(buf);
			stream.totalBytes += buf.length;
			this.tunnelBufferedBytes += buf.length;
		}
		stream.expectedSeq += 1;
		if (chunk.done) {
			const bodyBuffer = stream.chunks.length > 0 ? Buffer.concat(stream.chunks, stream.totalBytes) : Buffer.alloc(0);
			const status = stream.status;
			const headers = stream.headers;
			this.releaseTunnelStream(streamKey, stream);
			stream.resolve({
				ok: true,
				d: { status, headers, bodyBuffer },
			});
		}
	}

	private cancelTunnelStreams(pred: (s: PendingTunnelStream) => boolean, msg: string): void {
		for (const [k, s] of this.tunnelStreams) {
			if (!pred(s)) continue;
			this.releaseTunnelStream(k, s);
			s.resolve({ ok: false, code: ErrorCode.HostOffline, message: msg });
		}
	}

	// ---- host → app ----
	onHostReply(conn: HostConn, env: Envelope): void {
		if (!env.re) return;
		const p = this.pending.get(env.re);
		if (!p || p.machineId !== conn.machineId || p.hostConn !== conn) return;
		clearTimeout(p.timer);
		if (p.signal && p.onAbort) p.signal.removeEventListener("abort", p.onAbort);
		this.pending.delete(env.re);

		const expectedReplyType = HOST_RPC_SPECS[p.requestType]?.replyType;
		if (env.t !== "error" && (!expectedReplyType || env.t !== expectedReplyType)) {
			const errCode = env.t === "host.file_export.result" ? ErrorCode.NotFound : ErrorCode.Internal;
			this.c().log.warn(
				{ machineId: conn.machineId, requestType: p.requestType, expectedReplyType, gotType: env.t },
				"host devolvió un tipo de respuesta inesperado",
			);
			if (p.resolve) {
				p.resolve({ ok: false, code: errCode, message: "tipo de respuesta del host inesperado" });
			} else {
				p.conn?.send(errorEnvelope(errCode, "tipo de respuesta del host inesperado", p.reqEnvId ?? env.re));
			}
			return;
		}

		if (p.resolve) {
			if (env.t === "error") {
				const error = env.d as { code?: unknown; message?: unknown };
				p.resolve({
					ok: false,
					code: typeof error?.code === "string" ? error.code : ErrorCode.Internal,
					message: typeof error?.message === "string" ? error.message : "error interno",
				});
			} else if (
				env.t === "host.tunnel.http.res" &&
				typeof (env.d as HostTunnelHttpRes | undefined)?.streamId === "string"
			) {
				const payload = env.d as HostTunnelHttpRes;
				const streamKey = `${conn.machineId}\0${payload.streamId}`;
				if (p.signal?.aborted) {
					p.resolve({ ok: false, code: ErrorCode.Timeout, message: "stream cancelado por el cliente" });
					return;
				}
				if (this.tunnelStreams.size >= MAX_TUNNEL_STREAMS || this.tunnelStreams.has(streamKey)) {
					p.resolve({ ok: false, code: ErrorCode.Internal, message: "demasiados streams de preview activos" });
					return;
				}
				let onStreamAbort: (() => void) | undefined;
				const onCleanup = p.signal
					? () => {
							if (onStreamAbort) p.signal!.removeEventListener("abort", onStreamAbort);
						}
					: undefined;
				const timer = setTimeout(() => {
					const active = this.tunnelStreams.get(streamKey);
					if (!active) return;
					this.releaseTunnelStream(streamKey, active);
					active.resolve({ ok: false, code: ErrorCode.Timeout, message: "timeout recibiendo stream del host" });
				}, TUNNEL_STREAM_TIMEOUT_MS);
				timer.unref();
				if (p.signal) {
					onStreamAbort = () => {
						const active = this.tunnelStreams.get(streamKey);
						if (!active) return;
						this.releaseTunnelStream(streamKey, active);
						active.resolve({ ok: false, code: ErrorCode.Timeout, message: "stream cancelado por el cliente" });
					};
					p.signal.addEventListener("abort", onStreamAbort, { once: true });
				}
				this.tunnelStreams.set(streamKey, {
					machineId: conn.machineId,
					hostConn: conn,
					status: payload.status,
					headers: payload.headers ?? {},
					chunks: [],
					totalBytes: 0,
					expectedSeq: 0,
					timer,
					resolve: p.resolve,
					onCleanup,
				});
			} else p.resolve({ ok: true, d: env.d });
			return;
		}
		if (env.t === "host.spawned" && p.initialPrompt) {
			const spawnId = (env.d as { spawnId?: string }).spawnId;
			if (spawnId) this.holdInitialPrompt(conn.machineId, spawnId, p.initialPrompt);
		}
		if (env.t === "host.file_export.result") {
			const payload = (env.d ?? {}) as {
				blobId?: unknown;
				name?: unknown;
				mime?: unknown;
				size?: unknown;
				sha256?: unknown;
			};
			const row = typeof payload.blobId === "string" ? this.c().repos.blobs.get(payload.blobId) : undefined;
			const expectedUploader = `machine:${conn.machineId}`;
			const normalizedSha = typeof payload.sha256 === "string" ? payload.sha256.toLowerCase() : null;
			if (
				p.requestType !== "host.file_export" ||
				!p.conn?.deviceId ||
				!row ||
				row.expires_at <= Date.now() ||
				row.uploaded_by !== expectedUploader ||
				payload.size !== row.size ||
				normalizedSha !== row.sha256.toLowerCase()
			) {
				p.conn?.send(
					errorEnvelope(ErrorCode.NotFound, "archivo exportado inválido o no autorizado", p.reqEnvId ?? env.re),
				);
				return;
			}
			this.c().repos.blobs.grantDevice(row.id, p.conn.deviceId);
			p.conn.send({
				...env,
				re: p.reqEnvId ?? env.re,
				d: {
					...payload,
					blobId: row.id,
					mime: row.mime ?? "application/octet-stream",
					size: row.size,
					sha256: row.sha256,
				},
			});
			return;
		}
		p.conn?.send({ ...env, re: p.reqEnvId ?? env.re });
	}

	private holdInitialPrompt(machineId: string, spawnId: string, text: string): void {
		const k = `${machineId}\u0000${spawnId}`;
		const seen = this.unclaimed.get(k);
		if (seen && seen.expires > Date.now()) {
			this.unclaimed.delete(k);
			this.deliverInitial(seen.agentId, text);
			return;
		}
		if (this.held.size >= MAX_HELD_PROMPTS) {
			const oldest = this.held.keys().next().value;
			if (oldest !== undefined) this.held.delete(oldest);
		}
		this.held.set(k, { text, expires: Date.now() + INITIAL_PROMPT_TTL_MS });
	}

	/** `agent.hello` con `spawnId`: entrega el `initialPrompt` retenido (o recuerda el hello unos segundos). */
	onAgentHello(machineId: string, h: AgentHello): void {
		const spawnId = h.spawnId;
		if (!spawnId) return;
		const k = `${machineId}\u0000${spawnId}`;
		const held = this.held.get(k);
		if (held) {
			this.held.delete(k);
			if (held.expires > Date.now()) this.deliverInitial(h.agentId, held.text);
			return;
		}
		if (this.unclaimed.size >= MAX_UNCLAIMED_SPAWNS) {
			const oldest = this.unclaimed.keys().next().value;
			if (oldest !== undefined) this.unclaimed.delete(oldest);
		}
		this.unclaimed.set(k, { agentId: h.agentId, expires: Date.now() + INITIAL_PROMPT_TTL_MS });
	}

	private deliverInitial(agentId: string, text: string): void {
		const { messages, log } = this.c();
		messages
			.send("relay", { agentId, clientMsgId: ulid(), text, delivery: "auto", method: "auto" })
			.catch((e) => log.warn({ agentId, err: (e as Error).message }, "no se pudo entregar el initialPrompt"));
	}

	sweep(now = Date.now()): void {
		for (const [k, v] of this.held) if (v.expires <= now) this.held.delete(k);
		for (const [k, v] of this.unclaimed) if (v.expires <= now) this.unclaimed.delete(k);
	}

	dispose(): void {
		this.cancelPending(() => true, "el relay se está deteniendo");
		this.cancelTunnelStreams(() => true, "el relay se está deteniendo");
		this.held.clear();
		this.unclaimed.clear();
	}
}
