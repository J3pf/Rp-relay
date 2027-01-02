import type {
	AgentControlAction,
	AgentControlResult,
	AgentHistoryEarlierResult,
	AppAgentControl,
	SealedText,
} from "@j3pf/rp-protocol";
import { type Attachment, envelope, type UserMessageAck } from "@j3pf/rp-protocol";
import { ulid } from "ulid";
import type { Ctx } from "../context.js";
import { RelayError } from "../util/errors.js";
import { capEarlierHistoryResult, DEFAULT_OLDER_LIMIT, MAX_OLDER_LIMIT } from "./history.js";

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

interface ControlActionSpec {
	/** When true, action is rejected if `agent.redacted === 1` because it exposes or mutates sensitive content. */
	redactedBlocked?: boolean;
	/** Validates and returns the normalized fields to forward to the live agent. */
	normalize: (req: AppAgentControl) => Record<string, unknown>;
}

function requireTrimmed(value: string | undefined, field: string, action: AgentControlAction): string {
	const trimmed = value?.trim();
	if (!trimmed) throw new RelayError("bad_request", `${field} es obligatorio para ${action}`);
	return trimmed;
}

function optTrimmed(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

const noExtraFields = (): Record<string, unknown> => ({});

const CONTROL_ACTION_SPECS: Record<AgentControlAction, ControlActionSpec> = {
	get_state: { normalize: noExtraFields },
	set_permission_mode: {
		normalize: (req) => {
			if (!req.mode) throw new RelayError("bad_request", "mode es obligatorio para set_permission_mode");
			return { mode: req.mode };
		},
	},
	set_review_mode: {
		normalize: (req) => {
			if (typeof req.enabled !== "boolean") {
				throw new RelayError("bad_request", "enabled es obligatorio para set_review_mode");
			}
			return {
				enabled: req.enabled,
				...(req.scope !== undefined ? { scope: req.scope } : {}),
			};
		},
	},
	cancel_subagent: {
		normalize: (req) => ({ taskId: requireTrimmed(req.taskId, "taskId", "cancel_subagent") }),
	},
	apply_profile: {
		normalize: (req) => {
			const profile = requireTrimmed(req.profile, "profile", "apply_profile");
			const confirmation = optTrimmed(req.confirmation);
			return {
				profile,
				...(req.profileMode !== undefined ? { profileMode: req.profileMode } : {}),
				...(confirmation ? { confirmation } : {}),
			};
		},
	},
	clear_profile: {
		normalize: (req) => {
			const confirmation = optTrimmed(req.confirmation);
			return {
				...(req.profileMode !== undefined ? { profileMode: req.profileMode } : {}),
				...(confirmation ? { confirmation } : {}),
			};
		},
	},
	get_profile_editor: {
		redactedBlocked: true,
		normalize: noExtraFields,
	},
	save_profile: {
		redactedBlocked: true,
		normalize: (req) => {
			const profile = requireTrimmed(req.profile, "profile", "save_profile");
			if (
				!req.profileDraft ||
				typeof req.profileDraft !== "object" ||
				!req.profileDraft.config ||
				typeof req.profileDraft.config !== "object" ||
				Array.isArray(req.profileDraft.config)
			) {
				throw new RelayError("bad_request", "profileDraft es obligatorio para save_profile");
			}
			// Never forward `confirmation` from mobile on save_profile.
			return {
				profile,
				profileDraft: req.profileDraft,
				...(req.profileBase !== undefined ? { profileBase: req.profileBase } : {}),
			};
		},
	},
	list_sessions: {
		redactedBlocked: true,
		normalize: (req) => ({
			...(req.sessionScope !== undefined ? { sessionScope: req.sessionScope } : {}),
		}),
	},
	switch_session: {
		normalize: (req) => ({ sessionId: requireTrimmed(req.sessionId, "sessionId", "switch_session") }),
	},
	list_jobs: { normalize: noExtraFields },
	get_job_output: {
		redactedBlocked: true,
		normalize: (req) => ({ jobId: requireTrimmed(req.jobId, "jobId", "get_job_output") }),
	},
	cancel_job: {
		normalize: (req) => ({ jobId: requireTrimmed(req.jobId, "jobId", "cancel_job") }),
	},
	get_changes: { normalize: noExtraFields },
	get_change_diff: {
		redactedBlocked: true,
		normalize: (req) => {
			const filePath = requireTrimmed(req.filePath, "filePath", "get_change_diff");
			const rootId = optTrimmed(req.rootId);
			return {
				filePath,
				...(rootId ? { rootId } : {}),
			};
		},
	},
	get_subagent_thread: {
		redactedBlocked: true,
		normalize: (req) => ({
			taskId: requireTrimmed(req.taskId, "taskId", "get_subagent_thread"),
			...(req.sinceVersion !== undefined ? { sinceVersion: req.sinceVersion } : {}),
		}),
	},
	get_background_subagents: { normalize: noExtraFields },
	set_background_subagents: {
		normalize: (req) => {
			if (!req.policy) throw new RelayError("bad_request", "policy es obligatorio para set_background_subagents");
			const confirmation = optTrimmed(req.confirmation);
			return {
				policy: req.policy,
				...(confirmation ? { confirmation } : {}),
			};
		},
	},
	get_update_status: { normalize: noExtraFields },
	list_models: { normalize: noExtraFields },
	set_model: {
		normalize: (req) => {
			const provider = req.provider?.trim();
			const modelId = req.modelId?.trim();
			if (!provider || !modelId) {
				throw new RelayError("bad_request", "provider y modelId son obligatorios para set_model");
			}
			return { provider, modelId };
		},
	},
	get_queue: {
		redactedBlocked: true,
		normalize: noExtraFields,
	},
	edit_queued: {
		redactedBlocked: true,
		normalize: (req) => ({
			...(req.queueKind !== undefined ? { queueKind: req.queueKind } : {}),
			...(req.queueIndex !== undefined ? { queueIndex: req.queueIndex } : {}),
		}),
	},
	send_queued_now: {
		redactedBlocked: true,
		normalize: (req) => ({
			...(req.queueKind !== undefined ? { queueKind: req.queueKind } : {}),
			...(req.queueIndex !== undefined ? { queueIndex: req.queueIndex } : {}),
		}),
	},
	set_effort: {
		normalize: (req) => {
			if (!req.effort) throw new RelayError("bad_request", "effort es obligatorio para set_effort");
			return { effort: req.effort };
		},
	},
	set_thinking: {
		normalize: (req) => {
			if (typeof req.enabled !== "boolean") {
				throw new RelayError("bad_request", "enabled es obligatorio para set_thinking");
			}
			return { enabled: req.enabled };
		},
	},
	set_agy_mode: {
		normalize: (req) => {
			if (!req.agyMode) throw new RelayError("bad_request", "agyMode es obligatorio para set_agy_mode");
			return { agyMode: req.agyMode };
		},
	},
	rename_session: {
		redactedBlocked: true,
		normalize: (req) => ({ name: requireTrimmed(req.name, "name", "rename_session") }),
	},
	compact_conversations: {
		normalize: (req) => {
			if (!Array.isArray(req.conversationIds) || req.conversationIds.length === 0) {
				throw new RelayError("bad_request", "conversationIds es obligatorio para compact_conversations");
			}
			const trimmedIds: string[] = [];
			for (const rawId of req.conversationIds) {
				const trimmed = typeof rawId === "string" ? rawId.trim() : "";
				if (!trimmed) {
					throw new RelayError("bad_request", "conversationIds no puede contener identificadores vacíos");
				}
				trimmedIds.push(trimmed);
			}
			return { conversationIds: trimmedIds };
		},
	},
};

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
		{
			agentId: string;
			action: AgentControlAction;
			redacted: boolean;
			appConnId?: string;
			resolve: (r: AgentControlResult) => void;
			reject: (e: Error) => void;
			timer: NodeJS.Timeout;
		}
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
		const machine = agent ? repos.machines.get(agent.machine_id) : undefined;
		if (!agent || !machine || machine.revoked_at) throw new RelayError("not_found", "agente desconocido");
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

		const attachments = m.attachments ?? [];
		if (attachments.length > 0) {
			const now = Date.now();
			repos.db.transaction(() => {
				for (const att of attachments) {
					const blob = repos.blobs.get(att.blobId);
					if (!blob || blob.expires_at <= now)
						throw new RelayError("not_found", `adjunto ${att.blobId} no existe o caducó`);
					if (blob.uploaded_by !== deviceId)
						throw new RelayError("unauthorized", `no tienes permisos sobre el adjunto ${att.blobId}`);
				}
				for (const att of attachments) {
					repos.blobs.grant(att.blobId, agent.machine_id);
				}
			})();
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
		let ok = false;
		try {
			ok = conn.send(
				envelope(
					"user.message",
					{
						clientMsgId: m.clientMsgId,
						deviceId,
						text: m.text,
						attachments,
						delivery: m.delivery ?? "auto",
						method: m.method ?? "auto",
						asCommand: m.asCommand ?? false,
					},
					{ id: ulid() },
				),
			);
		} catch {
			ok = false;
		}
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
		let ok = false;
		try {
			ok = conn.send(envelope("agent.abort", {}));
		} catch {
			ok = false;
		}
		if (!ok) {
			throw new RelayError("agent_offline", "no se pudo enviar la señal de abortar al agente");
		}
	}

	async control(
		deviceId: string,
		req: AppAgentControl,
		opts: { appConnId?: string } = {},
	): Promise<AgentControlResult> {
		const { repos, hub, config } = this.c();
		const agent = repos.agents.get(req.agentId);
		const machine = agent ? repos.machines.get(agent.machine_id) : undefined;
		if (!agent || !machine || machine.revoked_at) throw new RelayError("not_found", "agente desconocido");

		const spec = CONTROL_ACTION_SPECS[req.action];
		if (agent.redacted === 1 && spec.redactedBlocked) {
			throw new RelayError(
				"unauthorized",
				`la acción ${req.action} no está permitida en agentes redactados`,
				"forbidden",
			);
		}
		const normalizedFields = spec.normalize(req);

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
			this.controlWaiters.set(k, {
				agentId: req.agentId,
				action: req.action,
				redacted: agent.redacted === 1,
				...(opts.appConnId ? { appConnId: opts.appConnId } : {}),
				resolve,
				reject,
				timer,
			});
		});

		let ok = false;
		try {
			ok = conn.send(
				envelope(
					"agent.control",
					{
						reqId,
						deviceId,
						action: req.action,
						...normalizedFields,
					},
					{ id: ulid() },
				),
			);
		} catch {
			ok = false;
		}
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
		if (result.action !== w.action) {
			this.c().log.warn(
				{ agentId, reqId: result.reqId, expectedAction: w.action, gotAction: result.action },
				"respuesta de control del agente con acción inesperada",
			);
			w.reject(new RelayError("internal", "respuesta de control del agente no coincide con la acción solicitada"));
			return;
		}
		const isRedacted = w.redacted || this.c().repos.agents.get(agentId)?.redacted === 1;
		if (isRedacted) {
			const {
				profileEditor: _profileEditor,
				profileSave: _profileSave,
				sessions: _sessions,
				jobOutput: _jobOutput,
				changeDiff: _changeDiff,
				subagentThread: _subagentThread,
				queue: _queue,
				agy,
				...rest
			} = result;
			const sanitized: AgentControlResult = {
				...rest,
				...(agy !== undefined ? { agy: { ...agy, conversationTitle: null } } : {}),
				agentId,
			};
			w.resolve(sanitized);
			return;
		}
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
		if (agent.redacted === 1) {
			throw new RelayError("unauthorized", "historial anterior no permitido en agentes redactados", "forbidden");
		}
		const conn = hub.agents.get(opts.agentId);
		if (!conn) return null;
		if (this.earlierHistoryWaiters.size >= MAX_EARLIER_HISTORY_WAITERS) {
			throw new RelayError("conflict", "demasiadas solicitudes de historial en curso");
		}

		const reqId = ulid();
		const k = this.key(opts.agentId, reqId);
		const limit = Math.min(Math.max(1, opts.limit ?? DEFAULT_OLDER_LIMIT), MAX_OLDER_LIMIT);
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

		let ok = false;
		try {
			ok = conn.send(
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
		} catch {
			ok = false;
		}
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
		const err = new RelayError("agent_offline", "la app se desconectó");
		for (const [k, w] of this.controlWaiters) {
			if (w.appConnId !== appConnId) continue;
			clearTimeout(w.timer);
			this.controlWaiters.delete(k);
			w.reject(err);
		}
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
