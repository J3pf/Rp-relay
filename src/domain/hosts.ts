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
const MAX_TUNNEL_STREAMS = 16;
const MAX_TUNNEL_STREAM_BYTES = 10 * 1024 * 1024;
const TUNNEL_STREAM_TIMEOUT_MS = 30_000;
const MAX_PENDING_REQUESTS = 512;
const MAX_HELD_PROMPTS = 1_024;
const MAX_UNCLAIMED_SPAWNS = 1_024;

export const APP_HOST_RPC_TYPES = new Set([
	"host.list_dirs",
	"host.herdr_layout",
	"host.spawn",
	"host.kill",
	"host.git_diff",
	"host.git_discard",
	"host.file_export",
	"host.files.list",
	"host.file.read",
	"host.term.snapshot",
	"host.term.input",
	"host.worktree.remove",
	"host.memory.query",
	"host.gentle_sessions",
	"host.gentle_bots",
	"host.agy_catalog",
	"host.agy_artifacts",
]);

type HostRequestResult = { ok: true; d: any } | { ok: false; code: string; message: string };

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

/** Multiplicador del tiempo de espera por tipo (crear un agente tarda más que listar carpetas). */
const HOST_FORWARD: Record<string, number> = {
	"host.list_dirs": 1,
	"host.herdr_layout": 1,
	"host.herdr_close": 1,
	"host.spawn": 2,
	"host.kill": 1,
	"host.git_diff": 1,
	"host.git_discard": 1,
	"host.file_export": 2,
	"host.files.list": 1,
	"host.file.read": 1,
	"host.term.snapshot": 1,
	"host.term.input": 1,
	"host.tunnel.http.req": 2,
	"host.worktree.remove": 1,
	"host.memory.query": 1,
	"host.gentle_sessions": 2,
	"host.gentle_bots": 2,
	"host.agy_catalog": 2,
	"host.agy_artifacts": 1,
};

/** `rp-host` (PROTOCOLO §9): enrutamiento `host.*` app ⇄ host e `initialPrompt` retenido 60 s. */
export class HostService {
	private pending = new Map<string, PendingReq>();
	private tunnelStreams = new Map<string, PendingTunnelStream>();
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
			clearTimeout(p.timer);
			if (p.signal && p.onAbort) p.signal.removeEventListener("abort", p.onAbort);
			this.pending.delete(id);
		}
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
			timer = setTimeout(
				() => {
					const active = this.pending.get(reqId);
					if (active?.signal && active.onAbort) active.signal.removeEventListener("abort", active.onAbort);
					this.pending.delete(reqId);
					opts.onFailure(ErrorCode.Timeout, "el host no respondió a tiempo");
				},
				(HOST_FORWARD[opts.t] ?? 1) * this.c().config.limits.hostRequestTimeoutMs,
			);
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
	request(machineId: string, t: string, d: any, opts?: { signal?: AbortSignal }): Promise<HostRequestResult> {
		return new Promise((resolve) => {
			this.dispatchPending({
				machineId,
				t,
				body: d,
				signal: opts?.signal,
				resolve,
				onFailure: (code, message) => resolve({ ok: false, code, message }),
			});
		});
	}

	onHostTunnelChunk(conn: HostConn, chunk: HostTunnelHttpChunk): void {
		const streamKey = `${conn.machineId}\0${chunk.streamId}`;
		const stream = this.tunnelStreams.get(streamKey);
		if (!stream || stream.hostConn !== conn) return;
		if (chunk.seq !== stream.expectedSeq) {
			clearTimeout(stream.timer);
			stream.onCleanup?.();
			this.tunnelStreams.delete(streamKey);
			stream.resolve({ ok: false, code: ErrorCode.Internal, message: "orden de chunks de preview inválido" });
			return;
		}
		const buf = chunk.dataBase64 ? Buffer.from(chunk.dataBase64, "base64") : Buffer.alloc(0);
		if (stream.totalBytes + buf.length > MAX_TUNNEL_STREAM_BYTES) {
			clearTimeout(stream.timer);
			stream.onCleanup?.();
			this.tunnelStreams.delete(streamKey);
			stream.resolve({
				ok: true,
				d: {
					status: 413,
					headers: { "content-type": "text/plain; charset=utf-8" },
					error: "Preview response exceeds 10 MiB tunnel limit",
				},
			});
			return;
		}
		if (buf.length > 0) {
			stream.chunks.push(buf);
			stream.totalBytes += buf.length;
		}
		stream.expectedSeq += 1;
		if (chunk.done) {
			clearTimeout(stream.timer);
			stream.onCleanup?.();
			this.tunnelStreams.delete(streamKey);
			stream.resolve({
				ok: true,
				d: {
					status: stream.status,
					headers: stream.headers,
					bodyBuffer: stream.chunks.length > 0 ? Buffer.concat(stream.chunks, stream.totalBytes) : Buffer.alloc(0),
				},
			});
		}
	}

	private cancelTunnelStreams(pred: (s: PendingTunnelStream) => boolean, msg: string): void {
		for (const [k, s] of this.tunnelStreams) {
			if (!pred(s)) continue;
			clearTimeout(s.timer);
			s.onCleanup?.();
			this.tunnelStreams.delete(k);
			s.resolve({ ok: false, code: ErrorCode.HostOffline, message: msg });
		}
	}

	// ---- host → app ----
	onHostReply(conn: HostConn, env: Envelope): void {
		if (!env.re) return;
		const p = this.pending.get(env.re);
		if (!p || p.machineId !== conn.machineId) return;
		clearTimeout(p.timer);
		if (p.signal && p.onAbort) p.signal.removeEventListener("abort", p.onAbort);
		this.pending.delete(env.re);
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
					active.onCleanup?.();
					this.tunnelStreams.delete(streamKey);
					active.resolve({ ok: false, code: ErrorCode.Timeout, message: "timeout recibiendo stream del host" });
				}, TUNNEL_STREAM_TIMEOUT_MS);
				timer.unref();
				if (p.signal) {
					onStreamAbort = () => {
						const active = this.tunnelStreams.get(streamKey);
						if (!active) return;
						clearTimeout(active.timer);
						this.tunnelStreams.delete(streamKey);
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
