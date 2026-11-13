import { type Attachment, envelope, type UserMessageAck } from "@j3pf/rp-protocol";
import { ulid } from "ulid";
import type { Ctx } from "../context.js";
import { RelayError } from "../util/errors.js";

import type { SealedText } from "@j3pf/rp-protocol";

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

/** Enrutamiento de mensajes de usuario con idempotencia por `clientMsgId` (RESILIENCIA §3.2). */
export class MessageService {
	private done = new Map<string, Map<string, UserMessageAck>>();
	private pending = new Map<string, Promise<UserMessageAck>>();
	private waiters = new Map<
		string,
		{ agentId: string; resolve: (a: UserMessageAck) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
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

	onAgentDisconnected(agentId: string): void {
		for (const [k, w] of this.waiters) {
			if (w.agentId !== agentId) continue;
			clearTimeout(w.timer);
			this.waiters.delete(k);
			this.pending.delete(k);
			w.reject(new RelayError("agent_offline", "el agente se desconectó"));
		}
	}

	forget(agentId: string): void {
		this.onAgentDisconnected(agentId);
		this.done.delete(agentId);
	}

	dispose(): void {
		for (const w of this.waiters.values()) clearTimeout(w.timer);
		this.waiters.clear();
		this.pending.clear();
	}
}
