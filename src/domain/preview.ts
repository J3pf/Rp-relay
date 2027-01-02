import { randomBytes } from "node:crypto";
import type { HostPreviewOpen, HostPreviewOpened } from "@j3pf/rp-protocol";
import type { Ctx } from "../context.js";
import { RelayError } from "../util/errors.js";
import { isLoopbackHost } from "../util/loopback.js";
import { MINUTE } from "../util/time.js";
import { parseDevPortsSpec } from "./summaries.js";

const PREVIEW_TTL_MS = 15 * MINUTE;
const MAX_PREVIEW_SESSIONS = 64;
const TOKEN_RE = /^[0-9a-f]{64}$/;

export interface PreviewSession {
	token: string;
	deviceId: string;
	machineId: string;
	agentId: string;
	port: number;
	expiresAt: number;
}

export type PreviewValidation = { ok: true; session: PreviewSession } | { ok: false; status: number; message: string };

function isLoopbackUrl(raw: string): boolean {
	try {
		return isLoopbackHost(new URL(raw).hostname);
	} catch {
		return false;
	}
}

function agentHasActiveDevPort(statusesJson: string | null | undefined, port: number): boolean {
	if (!statusesJson) return false;
	let parsed: Record<string, string> | null = null;
	try {
		parsed = JSON.parse(statusesJson) as Record<string, string>;
	} catch {
		return false;
	}
	const devPorts = parseDevPortsSpec(parsed?.["rp:ports"]);
	return devPorts.some((p) => p.port === port);
}

/**
 * Manages short-lived, device-authenticated preview tunnel tokens bound strictly
 * to an online, unredacted agent's currently reported localhost devPorts.
 */
export class PreviewService {
	private sessions = new Map<string, PreviewSession>();

	constructor(
		private c: () => Ctx,
		private now: () => number = () => Date.now(),
	) {}

	open(deviceId: string, req: HostPreviewOpen): HostPreviewOpened {
		const { repos, hub, config, log } = this.c();
		const device = repos.devices.get(deviceId);
		if (!device || device.revoked_at) {
			throw new RelayError("unauthorized", "dispositivo no autorizado");
		}
		const machine = repos.machines.get(req.machineId);
		if (!machine || machine.revoked_at) {
			throw new RelayError("not_found", "PC desconocida");
		}
		if (!hub.hosts.has(req.machineId)) {
			throw new RelayError("host_offline", "el host de esta PC no está conectado");
		}
		const agent = repos.agents.get(req.agentId);
		if (!agent || agent.machine_id !== req.machineId) {
			throw new RelayError("not_found", "agente desconocido");
		}
		if (!hub.agents.has(agent.id)) {
			throw new RelayError("agent_offline", "el agente no está conectado");
		}
		if (agent.redacted === 1) {
			throw new RelayError("bad_request", "preview deshabilitado en agentes con redactContent");
		}
		if (!Number.isInteger(req.port) || req.port < 1 || req.port > 65535) {
			throw new RelayError("bad_request", "puerto inválido");
		}
		if (!agentHasActiveDevPort(agent.statuses, req.port)) {
			throw new RelayError("bad_request", "puerto no autorizado en los devPorts activos del agente");
		}

		this.pruneExpired();
		while (this.sessions.size >= MAX_PREVIEW_SESSIONS) {
			const oldest = this.sessions.keys().next().value;
			if (!oldest) break;
			this.sessions.delete(oldest);
		}

		const token = randomBytes(32).toString("hex");
		const expiresAt = this.now() + PREVIEW_TTL_MS;
		const session: PreviewSession = {
			token,
			deviceId,
			machineId: req.machineId,
			agentId: req.agentId,
			port: req.port,
			expiresAt,
		};
		this.sessions.set(token, session);

		const path = `/preview/${token}/`;
		const base = config.publicUrl?.trim().replace(/\/+$/, "");
		const url = base && !isLoopbackUrl(base) ? `${base}${path}` : path;
		log.info(
			{
				audit: "preview.opened",
				deviceId,
				machineId: req.machineId,
				agentId: req.agentId,
				port: req.port,
				expiresAt,
			},
			"preview session opened",
		);
		return { url, path, port: req.port, expiresAt };
	}

	revokeDevice(deviceId: string): number {
		let removed = 0;
		for (const [token, session] of this.sessions) {
			if (session.deviceId === deviceId) {
				this.sessions.delete(token);
				removed++;
			}
		}
		return removed;
	}

	revokeMachine(machineId: string): number {
		let removed = 0;
		for (const [token, session] of this.sessions) {
			if (session.machineId === machineId) {
				this.sessions.delete(token);
				removed++;
			}
		}
		return removed;
	}

	validate(token: string): PreviewValidation {
		if (!TOKEN_RE.test(token)) {
			return { ok: false, status: 404, message: "sesión de preview no encontrada" };
		}
		const session = this.sessions.get(token);
		if (!session) {
			return { ok: false, status: 404, message: "sesión de preview no encontrada" };
		}
		if (this.now() > session.expiresAt) {
			this.sessions.delete(token);
			return { ok: false, status: 404, message: "sesión de preview expirada" };
		}

		const { repos, hub } = this.c();
		const device = repos.devices.get(session.deviceId);
		if (!device || device.revoked_at) {
			this.sessions.delete(token);
			return { ok: false, status: 404, message: "sesión de preview no autorizada" };
		}
		const machine = repos.machines.get(session.machineId);
		if (!machine || machine.revoked_at) {
			this.sessions.delete(token);
			return { ok: false, status: 404, message: "sesión de preview no autorizada" };
		}
		const agent = repos.agents.get(session.agentId);
		if (!agent || agent.machine_id !== session.machineId || !hub.agents.has(agent.id) || agent.redacted === 1) {
			this.sessions.delete(token);
			return { ok: false, status: 404, message: "agente no disponible para preview" };
		}
		if (!agentHasActiveDevPort(agent.statuses, session.port)) {
			return { ok: false, status: 404, message: "el puerto ya no está activo en el agente" };
		}
		if (!hub.hosts.has(session.machineId)) {
			return { ok: false, status: 502, message: "host desconectado" };
		}
		return { ok: true, session };
	}

	private pruneExpired(): void {
		const now = this.now();
		for (const [k, s] of this.sessions) {
			if (now > s.expiresAt) this.sessions.delete(k);
		}
	}

	dispose(): void {
		this.sessions.clear();
	}
}
