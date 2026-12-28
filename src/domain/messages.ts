import type {
	AgentControlResult,
	AgentHistoryEarlierResult,
	AppAgentControl,
	Entry,
	SealedText,
} from "@j3pf/rp-protocol";
import { type Attachment, envelope, type UserMessageAck } from "@j3pf/rp-protocol";
import { ulid } from "ulid";
import type { Ctx } from "../context.js";
import { RelayError } from "../util/errors.js";

export interface SendUserMessage {
	agentId: string;
	clientMsgId: string;
	text: SealedText;
	attachments?: Attachment[];
	delivery?: "auto" | "steer" | "followUp";
	method?: "auto" | "api" | "interactive" | "herdr";
	asCommand?: boolean;
}

const KEEP = 100;
const MAX_DONE_AGENTS = 2_000;
const MAX_PENDING_MESSAGES = 512;
const MAX_CONTROL_WAITERS = 256;
const MAX_EARLIER_HISTORY_WAITERS = 256;
const EARLIER_HISTORY_TIMEOUT_MS = 10_000;
const MAX_EARLIER_HISTORY_ENTRIES = 200;
const EARLIER_HISTORY_BYTE_BUDGET = 180_000;
const EARLIER_HISTORY_SINGLE_ENTRY_FRAME_BUDGET = 900_000;

function capEarlierHistoryResult(result: AgentHistoryEarlierResult): AgentHistoryEarlierResult {
	const raw = Array.isArray(result.entries) ? result.entries : [];
	const cappedByCount =
		raw.length > MAX_EARLIER_HISTORY_ENTRIES ? raw.slice(raw.length - MAX_EARLIER_HISTORY_ENTRIES) : raw;
	const trimmedByCount = cappedByCount.length < raw.length;
	let trimmedByBytes = false;
	let totalBytes = 0;
	let startIdx = cappedByCount.length;
	let singleBoundedEntry: Entry | null = null;
	for (let i = cappedByCount.length - 1; i >= 0; i--) {
		const candidate = cappedByCount[i]!;
		const size = Buffer.byteLength(JSON.stringify(candidate), "utf8") + 1;
		if (totalBytes + size > EARLIER_HISTORY_BYTE_BUDGET) {
			if (startIdx === cappedByCount.length) {
				if (size <= EARLIER_HISTORY_SINGLE_ENTRY_FRAME_BUDGET) {
					totalBytes += size;
					startIdx = i;
				} else {
					const rawMsg =
						candidate.msg && typeof candidate.msg === "object" ? (candidate.msg as Record<string, unknown>) : null;
					const role = rawMsg && typeof rawMsg.role === "string" ? rawMsg.role : undefined;
					singleBoundedEntry = {
						...candidate,
						msg: {
							...(role ? { role } : {}),
							truncated: true,
							content: [{ type: "text", text: "[contenido truncado por tamaño]" }],
						},
					};
					startIdx = i;
				}
				if (i > 0) trimmedByBytes = true;
			} else {
				trimmedByBytes = true;
			}
			break;
		}
		totalBytes += size;
		startIdx = i;
	}
	const entries: Entry[] = singleBoundedEntry ? [singleBoundedEntry] : cappedByCount.slice(startIdx);
	const trimmed = trimmedByCount || trimmedByBytes;
	if (trimmed) {
		const nextCursor = entries[0]?.eid ? entries[0].eid.slice(0, 256) : null;
		return {
			...result,
			entries,
			hasMore: entries.length > 0 && nextCursor !== null,
			historyBefore: nextCursor,
		};
	}
	return {
		...result,
		entries,
		historyBefore: result.historyBefore ?? null,
	};
}

/** Enrutamiento de mensajes de usuario con idempotencia por `clientMsgId` (RESILIENCIA §3.2). */
export class MessageService {
	private done = new Map<string, Map<string, UserMessageAck>>();
	private pending = new Map<string, Promise<UserMessageAck>>();
	private waiters = new Map<
		string,
		{ agentId: string; resolve: (a: UserMessageAck) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
	>();
	private controlWaiters = new Map<
		string,
		{ agentId: string; resolve: (r: AgentControlResult) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
	>();
	private earlierHistoryWaiters = new Map<
		string,
		{
			agentId: string;
			appConnId?: string;
			resolve: (r: AgentHistoryEarlierResult | null) => void;
			reject: (e: Error) => void;
			timer: NodeJS.Timeout;
		}
	>();

	constructor(private c: () => Ctx) {}

	private key(agentId: string, clientMsgId: string) {
		return `${agentId}\u0000${clientMsgId}`;
	}

	async send(deviceId: string, m: SendUserMessage): Promise<UserMessageAck> {
		const { repos, hub, config } = this.c();
		const agent = repos.agents.get(m.agentId);
		if (!agent) throw new RelayError("not_found", "agente desconocido");
		const perAgent = this.done.get(m.agentId);
		const cached = perAgent?.get(m.clientMsgId);
		if (cached) {
			this.done.delete(m.agentId);
			this.done.set(m.agentId, perAgent!);
			return cached;
		}
		const k = this.key(m.agentId, m.clientMsgId);
		const inflight = this.pending.get(k);
		if (inflight) return inflight;

		const conn = hub.agents.get(m.agentId);
		if (!conn) throw new RelayError("agent_offline", "el agente no está conectado");
		if (this.waiters.size >= MAX_PENDING_MESSAGES) {
			throw new RelayError("conflict", "demasiados mensajes en curso");
		}

		for (const att of m.attachments ?? []) {
			const blob = repos.blobs.get(att.blobId);
			if (!blob || blob.expires_at <= Date.now())
				throw new RelayError("not_found", `adjunto ${att.blobId} no existe o caducó`);
			if (blob.uploaded_by !== deviceId)
				throw new RelayError("unauthorized", `no tienes permisos sobre el adjunto ${att.blobId}`);
			repos.blobs.grant(att.blobId, agent.machine_id);
		}

		const p = new Promise<UserMessageAck>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.waiters.delete(k);
				this.pending.delete(k);
				reject(new RelayError("agent_timeout", "el agente no confirmó el mensaje a tiempo"));
			}, config.limits.userMessageTimeoutMs);
			timer.unref();
			this.waiters.set(k, { agentId: m.agentId, resolve, reject, timer });
		});
		this.pending.set(k, p);
		const ok = conn.send(
			envelope(
				"user.message",
				{
					clientMsgId: m.clientMsgId,
					deviceId,
					text: m.text,
					attachments: m.attachments ?? [],
					delivery: m.delivery ?? "auto",
					method: m.method ?? "auto",
					asCommand: m.asCommand ?? false,
				},
				{ id: ulid() },
			),
		);
		if (!ok) {
			const w = this.waiters.get(k);
			if (w) clearTimeout(w.timer);
			this.waiters.delete(k);
			this.pending.delete(k);
			throw new RelayError("agent_offline", "no se pudo entregar al agente");
		}
		const now = Date.now();
		conn.lastTouchAt = now;
		repos.agents.touch(m.agentId, now);
		this.c().publisher.agent(m.agentId);
		return p;
	}

	/** `user.message.ack` del plugin. */
	onAck(agentId: string, ack: UserMessageAck): void {
		const k = this.key(agentId, ack.clientMsgId);
		if (ack.disposition !== "rejected" && !ack.error) {
			let per = this.done.get(agentId);
			if (per) {
				this.done.delete(agentId);
			} else {
				per = new Map();
			}
			this.done.set(agentId, per);
			while (this.done.size > MAX_DONE_AGENTS) {
				const oldest = this.done.keys().next().value;
				if (oldest === undefined) break;
				this.done.delete(oldest);
			}
			if (per.has(ack.clientMsgId)) per.delete(ack.clientMsgId);
			per.set(ack.clientMsgId, ack);
			while (per.size > KEEP) per.delete(per.keys().next().value!);
		}
		const w = this.waiters.get(k);
		this.waiters.delete(k);
		this.pending.delete(k);
		if (w) {
			clearTimeout(w.timer);
			w.resolve(ack);
		}
	}

	abort(agentId: string): void {
		const { hub } = this.c();
		const conn = hub.agents.get(agentId);
		if (!conn) throw new RelayError("agent_offline", "el agente no está conectado");
		conn.send(envelope("agent.abort", {}));
	}

	async control(deviceId: string, req: AppAgentControl): Promise<AgentControlResult> {
		const { repos, hub, config } = this.c();
		const agent = repos.agents.get(req.agentId);
		const machine = agent ? repos.machines.get(agent.machine_id) : undefined;
		if (!agent || !machine || machine.revoked_at) throw new RelayError("not_found", "agente desconocido");
		if (req.action === "set_permission_mode" && !req.mode) {
			throw new RelayError("bad_request", "mode es obligatorio para set_permission_mode");
		}
		if (req.action === "set_review_mode" && typeof req.enabled !== "boolean") {
			throw new RelayError("bad_request", "enabled es obligatorio para set_review_mode");
		}
		if (req.action === "cancel_subagent" && !req.taskId?.trim()) {
			throw new RelayError("bad_request", "taskId es obligatorio para cancel_subagent");
		}
		if (req.action === "apply_profile" && !req.profile?.trim()) {
			throw new RelayError("bad_request", "profile es obligatorio para apply_profile");
		}
		if (req.action === "save_profile") {
			if (!req.profile?.trim()) {
				throw new RelayError("bad_request", "profile es obligatorio para save_profile");
			}
			if (
				!req.profileDraft ||
				typeof req.profileDraft !== "object" ||
				!req.profileDraft.config ||
				typeof req.profileDraft.config !== "object" ||
				Array.isArray(req.profileDraft.config)
			) {
				throw new RelayError("bad_request", "profileDraft es obligatorio para save_profile");
			}
		}
		if (req.action === "switch_session" && !req.sessionId?.trim()) {
			throw new RelayError("bad_request", "sessionId es obligatorio para switch_session");
		}
		if ((req.action === "get_job_output" || req.action === "cancel_job") && !req.jobId?.trim()) {
			throw new RelayError("bad_request", `jobId es obligatorio para ${req.action}`);
		}
		if (req.action === "get_change_diff" && !req.filePath?.trim()) {
			throw new RelayError("bad_request", "filePath es obligatorio para get_change_diff");
		}
		if (req.action === "get_subagent_thread" && !req.taskId?.trim()) {
			throw new RelayError("bad_request", "taskId es obligatorio para get_subagent_thread");
		}
		if (req.action === "set_background_subagents" && !req.policy) {
			throw new RelayError("bad_request", "policy es obligatorio para set_background_subagents");
		}
		if (req.action === "set_model" && (!req.provider?.trim() || !req.modelId?.trim())) {
			throw new RelayError("bad_request", "provider y modelId son obligatorios para set_model");
		}
		if (req.action === "set_effort" && !req.effort) {
			throw new RelayError("bad_request", "effort es obligatorio para set_effort");
		}
		if (req.action === "set_thinking" && typeof req.enabled !== "boolean") {
			throw new RelayError("bad_request", "enabled es obligatorio para set_thinking");
		}
		if (req.action === "set_agy_mode" && !req.agyMode) {
			throw new RelayError("bad_request", "agyMode es obligatorio para set_agy_mode");
		}
		if (req.action === "rename_session" && !req.name?.trim()) {
			throw new RelayError("bad_request", "name es obligatorio para rename_session");
		}
		if (
			req.action === "compact_conversations" &&
			(!Array.isArray(req.conversationIds) || req.conversationIds.length === 0)
		) {
			throw new RelayError("bad_request", "conversationIds es obligatorio para compact_conversations");
		}
		const conn = hub.agents.get(req.agentId);
		if (!conn) throw new RelayError("agent_offline", "el agente no está conectado");
		if (this.controlWaiters.size >= MAX_CONTROL_WAITERS) {
			throw new RelayError("conflict", "demasiadas solicitudes de control en curso");
		}

		const reqId = ulid();
		const k = this.key(req.agentId, reqId);
		const p = new Promise<AgentControlResult>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.controlWaiters.delete(k);
				reject(new RelayError("agent_timeout", "el agente no respondió a la acción de control a tiempo"));
			}, config.limits.userMessageTimeoutMs);
			timer.unref();
			this.controlWaiters.set(k, { agentId: req.agentId, resolve, reject, timer });
		});

		const ok = conn.send(
			envelope(
				"agent.control",
				{
					reqId,
					deviceId,
					action: req.action,
					...(req.mode !== undefined ? { mode: req.mode } : {}),
					...(req.enabled !== undefined ? { enabled: req.enabled } : {}),
					...(req.scope !== undefined ? { scope: req.scope } : {}),
					...(req.taskId?.trim() ? { taskId: req.taskId.trim() } : {}),
					...(req.profile?.trim() ? { profile: req.profile.trim() } : {}),
					...(req.profileMode !== undefined ? { profileMode: req.profileMode } : {}),
					...(req.profileDraft !== undefined ? { profileDraft: req.profileDraft } : {}),
					...(req.profileBase !== undefined ? { profileBase: req.profileBase } : {}),
					...(req.action !== "save_profile" && req.confirmation?.trim()
						? { confirmation: req.confirmation.trim() }
						: {}),
					...(req.sessionScope !== undefined ? { sessionScope: req.sessionScope } : {}),
					...(req.sessionId?.trim() ? { sessionId: req.sessionId.trim() } : {}),
					...(req.jobId?.trim() ? { jobId: req.jobId.trim() } : {}),
					...(req.rootId?.trim() ? { rootId: req.rootId.trim() } : {}),
					...(req.filePath?.trim() ? { filePath: req.filePath.trim() } : {}),
					...(req.sinceVersion !== undefined ? { sinceVersion: req.sinceVersion } : {}),
					...(req.policy !== undefined ? { policy: req.policy } : {}),
					...(req.provider?.trim() ? { provider: req.provider.trim() } : {}),
					...(req.modelId?.trim() ? { modelId: req.modelId.trim() } : {}),
					...(req.queueKind !== undefined ? { queueKind: req.queueKind } : {}),
					...(req.queueIndex !== undefined ? { queueIndex: req.queueIndex } : {}),
					...(req.effort !== undefined ? { effort: req.effort } : {}),
					...(req.agyMode !== undefined ? { agyMode: req.agyMode } : {}),
					...(req.name?.trim() ? { name: req.name.trim() } : {}),
					...(Array.isArray(req.conversationIds) && req.conversationIds.length > 0
						? { conversationIds: req.conversationIds }
						: {}),
				},
				{ id: ulid() },
			),
		);
		if (!ok) {
			const w = this.controlWaiters.get(k);
			if (w) clearTimeout(w.timer);
			this.controlWaiters.delete(k);
			throw new RelayError("agent_offline", "no se pudo entregar la acción de control al agente");
		}
		const now = Date.now();
		conn.lastTouchAt = now;
		repos.agents.touch(req.agentId, now);
		return p;
	}

	onControlResult(agentId: string, result: AgentControlResult): void {
		const k = this.key(agentId, result.reqId);
		const w = this.controlWaiters.get(k);
		if (!w) return;
		this.controlWaiters.delete(k);
		clearTimeout(w.timer);
		w.resolve({ ...result, agentId });
	}

	async requestEarlierHistory(
		deviceId: string,
		opts: {
			agentId: string;
			beforeCursor: string;
			limit?: number | null;
			appConnId?: string;
			timeoutMs?: number;
		},
	): Promise<AgentHistoryEarlierResult | null> {
		const { repos, hub } = this.c();
		const agent = repos.agents.get(opts.agentId);
		const machine = agent ? repos.machines.get(agent.machine_id) : undefined;
		if (!agent || !machine || machine.revoked_at) throw new RelayError("not_found", "agente desconocido");
		const conn = hub.agents.get(opts.agentId);
		if (!conn) return null;
		if (this.earlierHistoryWaiters.size >= MAX_EARLIER_HISTORY_WAITERS) {
			throw new RelayError("conflict", "demasiadas solicitudes de historial en curso");
		}

		const reqId = ulid();
		const k = this.key(opts.agentId, reqId);
		const limit = Math.min(Math.max(1, opts.limit ?? 50), MAX_EARLIER_HISTORY_ENTRIES);
		const timeoutMs = opts.timeoutMs ?? EARLIER_HISTORY_TIMEOUT_MS;
		const p = new Promise<AgentHistoryEarlierResult | null>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.earlierHistoryWaiters.delete(k);
				reject(new RelayError("agent_timeout", "el agente no respondió a tiempo con historial anterior"));
			}, timeoutMs);
			timer.unref();
			this.earlierHistoryWaiters.set(k, {
				agentId: opts.agentId,
				...(opts.appConnId ? { appConnId: opts.appConnId } : {}),
				resolve,
				reject,
				timer,
			});
		});

		const ok = conn.send(
			envelope(
				"agent.history.earlier",
				{
					reqId,
					deviceId,
					beforeCursor: opts.beforeCursor,
					limit,
				},
				{ id: ulid() },
			),
		);
		if (!ok) {
			const w = this.earlierHistoryWaiters.get(k);
			if (w) clearTimeout(w.timer);
			this.earlierHistoryWaiters.delete(k);
			return null;
		}
		return p;
	}

	onEarlierHistoryResult(agentId: string, result: AgentHistoryEarlierResult): void {
		const k = this.key(agentId, result.reqId);
		const w = this.earlierHistoryWaiters.get(k);
		if (!w) return;
		this.earlierHistoryWaiters.delete(k);
		clearTimeout(w.timer);
		w.resolve(capEarlierHistoryResult(result));
	}

	onAppDisconnected(appConnId: string): void {
		for (const [k, w] of this.earlierHistoryWaiters) {
			if (w.appConnId !== appConnId) continue;
			clearTimeout(w.timer);
			this.earlierHistoryWaiters.delete(k);
			w.resolve(null);
		}
	}

	onAgentDisconnected(agentId: string): void {
		for (const [k, w] of this.waiters) {
			if (w.agentId !== agentId) continue;
			clearTimeout(w.timer);
			this.waiters.delete(k);
			this.pending.delete(k);
			w.reject(new RelayError("agent_offline", "el agente se desconectó"));
		}
		for (const [k, w] of this.controlWaiters) {
			if (w.agentId !== agentId) continue;
			clearTimeout(w.timer);
			this.controlWaiters.delete(k);
			w.reject(new RelayError("agent_offline", "el agente se desconectó"));
		}
		for (const [k, w] of this.earlierHistoryWaiters) {
			if (w.agentId !== agentId) continue;
			clearTimeout(w.timer);
			this.earlierHistoryWaiters.delete(k);
			w.resolve(null);
		}
	}

	forget(agentId: string): void {
		this.onAgentDisconnected(agentId);
		this.done.delete(agentId);
	}

	dispose(): void {
		const err = new RelayError("agent_offline", "el relay se está deteniendo");
		for (const w of this.waiters.values()) {
			clearTimeout(w.timer);
			w.reject(err);
		}
		for (const w of this.controlWaiters.values()) {
			clearTimeout(w.timer);
			w.reject(err);
		}
		for (const w of this.earlierHistoryWaiters.values()) {
			clearTimeout(w.timer);
			w.resolve(null);
		}
		this.waiters.clear();
		this.controlWaiters.clear();
		this.earlierHistoryWaiters.clear();
		this.pending.clear();
	}
}
