import { readFileSync } from "node:fs";
import { Type } from "@sinclair/typebox";
import type { FastifyRequest } from "fastify";
import { bearer, safeEqual } from "../../auth/tokens.js";
import { adminTokenPath } from "../../config.js";
import type { Ctx } from "../../context.js";
import { RelayError } from "../../util/errors.js";
import { hasProxyHeaders, isLoopbackAddress } from "../../util/loopback.js";
import { MINUTE } from "../../util/time.js";
import type { TypeBoxFastifyInstance } from "../server.js";

/**
 * API de administración para el CLI (`rp-relay revoke|push test|machines set` contra un relay en marcha).
 * Se autentica con `dataDir/admin.token` (0600) y se rechaza si la petición llega a través de un proxy
 * (cabecera `X-Forwarded-For`), de modo que no es alcanzable desde Internet aunque Caddy publique el resto.
 */
export function registerAdmin(app: TypeBoxFastifyInstance, c: () => Ctx): void {
	let adminToken: string | null = null;
	const load = (force = false): string | null => {
		if (adminToken && !force) return adminToken;
		try {
			adminToken = readFileSync(adminTokenPath(c().config), "utf8").trim();
		} catch {
			adminToken = null;
		}
		return adminToken;
	};
	let failedAttempts: { count: number; resetAt: number } | null = null;
	const guard = async (req: FastifyRequest) => {
		const remote = req.raw?.socket?.remoteAddress;
		if (hasProxyHeaders(req.headers)) {
			c().log.warn({ audit: "admin.auth_failed", reason: "proxy_header", url: req.url, remote }, "admin auth rejected");
			throw new RelayError("unauthorized", "no disponible a través de proxy");
		}
		if (!isLoopbackAddress(remote)) {
			c().log.warn({ audit: "admin.auth_failed", reason: "non_loopback", url: req.url, remote }, "admin auth rejected");
			throw new RelayError("unauthorized", "acceso administrativo restringido a loopback");
		}
		const now = Date.now();
		if (failedAttempts && failedAttempts.resetAt > now && failedAttempts.count >= 10) {
			c().log.warn(
				{ audit: "admin.auth_rate_limited", url: req.url, remote, attempts: failedAttempts.count },
				"admin auth rate limited",
			);
			throw new RelayError("rate_limited", "demasiados intentos fallidos de administración");
		}
		const given = bearer(req.headers.authorization);
		let tok = load();
		if (tok && given && !safeEqual(tok, given)) {
			tok = load(true);
		}
		if (!tok || !given || !safeEqual(tok, given)) {
			const count = failedAttempts && failedAttempts.resetAt > now ? failedAttempts.count + 1 : 1;
			failedAttempts = { count, resetAt: now + MINUTE };
			c().log.warn(
				{ audit: "admin.auth_failed", reason: "invalid_token", url: req.url, remote, attempts: count },
				"admin auth failed",
			);
			throw new RelayError("unauthorized", "token de administración inválido");
		}
		failedAttempts = null;
	};

	app.get("/admin/status", { preHandler: guard }, async () => {
		const { hub, repos } = c();
		return {
			agentsOnline: hub.agents.size,
			apps: hub.apps.size,
			hosts: hub.hosts.size,
			devices: repos.devices.active().length,
			machines: repos.machines.list().length,
			fcm: c().dispatcher.fcmEnabled,
			apns: c().dispatcher.apnsEnabled,
		};
	});

	app.post(
		"/admin/push-test",
		{
			schema: { body: Type.Object({ deviceId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })) }) },
			preHandler: guard,
		},
		async (req) => {
			c().log.info({ audit: "admin.push_test", deviceId: req.body.deviceId ?? null }, "admin push test");
			return { results: await c().dispatcher.test(req.body.deviceId) };
		},
	);

	app.post(
		"/admin/revoke",
		{
			schema: {
				body: Type.Object({
					kind: Type.Union([Type.Literal("device"), Type.Literal("machine")]),
					id: Type.String({ minLength: 1, maxLength: 64 }),
				}),
			},
			preHandler: guard,
		},
		async (req) => {
			const b = req.body;
			const ok =
				b.kind === "device" ? c().entities.revokeDevice(b.id, "admin") : c().entities.revokeMachine(b.id, "admin");
			if (!ok) throw new RelayError("not_found", "no encontrado o ya revocado");
			return { ok: true };
		},
	);

	app.post(
		"/admin/machines/:id",
		{
			schema: {
				params: Type.Object({ id: Type.String({ minLength: 1, maxLength: 64 }) }),
				body: Type.Object({
					name: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
					context: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
					color: Type.Optional(Type.String({ pattern: "^#[0-9A-Fa-f]{6}$" })),
				}),
			},
			preHandler: guard,
		},
		async (req) => {
			if (!c().entities.patchMachine(req.params.id, req.body)) throw new RelayError("not_found", "PC no encontrada");
			c().log.info({ audit: "admin.machine_patched", machineId: req.params.id }, "admin patched machine");
			return { ok: true };
		},
	);
}
