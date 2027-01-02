import { MachinePatch, NotifyPrefs, PushChannelReq } from "@j3pf/rp-protocol";
import { Type } from "@sinclair/typebox";
import type { Ctx } from "../../context.js";
import type { DeviceRow } from "../../db/repos/index.js";
import { parsePrefs } from "../../push/prefs.js";
import { RelayError } from "../../util/errors.js";
import type { HttpAuth } from "../auth.js";
import type { TypeBoxFastifyInstance } from "../server.js";

const IdParams = Type.Object({ id: Type.String({ minLength: 1, maxLength: 64 }) });

const present = (d: DeviceRow, me: string, live: boolean) => ({
	deviceId: d.id,
	name: d.name,
	createdAt: d.created_at,
	lastSeenAt: d.last_seen_at,
	revoked: d.revoked_at !== null,
	current: d.id === me,
	direct: d.direct_enabled === 1,
	fcm: d.fcm_token !== null,
	apns: d.apns_token !== null,
	...(d.apns_env !== null ? { apnsEnvironment: d.apns_env } : {}),
	connected: live,
});

export function registerDevices(app: TypeBoxFastifyInstance, c: () => Ctx, auth: HttpAuth): void {
	const pushTestLimit = {
		rateLimit: {
			max: 10,
			timeWindow: "1 minute",
		},
	};

	app.put("/v1/devices/me/push", { schema: { body: PushChannelReq }, preHandler: auth.device }, async (req) => {
		const b = req.body;
		const fcmToken = b.fcmToken === "" ? null : b.fcmToken;
		const apnsToken = b.apnsToken === "" ? null : b.apnsToken;
		const apnsEnvironment: "sandbox" | "production" | null | undefined = apnsToken === null ? null : b.apnsEnvironment;
		c().repos.devices.setPush(req.device!.id, fcmToken, b.direct, apnsToken, apnsEnvironment);
		return { ok: true };
	});

	app.post("/v1/devices/me/push-test", { config: pushTestLimit, preHandler: auth.device }, async (req) => {
		const results = await c().dispatcher.test(req.device!.id);
		return { ok: results.some((r) => r.direct !== "off" || r.fcm === "sent" || r.apns === "sent"), results };
	});

	app.put("/v1/devices/me/prefs", { schema: { body: NotifyPrefs }, preHandler: auth.device }, async (req) => {
		c().repos.devices.setPrefs(req.device!.id, req.body);
		return { ok: true };
	});
	app.get("/v1/devices/me/prefs", { preHandler: auth.device }, async (req) => parsePrefs(req.device!.notify_prefs));

	app.get("/v1/devices", { preHandler: auth.device }, async (req) => {
		const { repos, hub } = c();
		const connectedDevices = new Set<string>();
		for (const conn of hub.apps) connectedDevices.add(conn.deviceId);
		return { devices: repos.devices.list().map((d) => present(d, req.device!.id, connectedDevices.has(d.id))) };
	});

	app.delete("/v1/devices/:id", { schema: { params: IdParams }, preHandler: auth.device }, async (req) => {
		if (!c().entities.revokeDevice(req.params.id, `device:${req.device!.id}`)) {
			throw new RelayError("not_found", "dispositivo no encontrado");
		}
		return { ok: true };
	});
}

export function registerMachines(app: TypeBoxFastifyInstance, c: () => Ctx, auth: HttpAuth): void {
	app.get("/v1/machines", { preHandler: auth.device }, async () => ({ machines: c().summaries.allMachines() }));

	app.delete("/v1/machines/:id", { schema: { params: IdParams }, preHandler: auth.device }, async (req) => {
		if (!c().entities.revokeMachine(req.params.id, `device:${req.device!.id}`)) {
			throw new RelayError("not_found", "PC no encontrada");
		}
		return { ok: true };
	});

	app.patch(
		"/v1/machines/:id",
		{ schema: { params: IdParams, body: MachinePatch }, preHandler: auth.device },
		async (req) => {
			if (!c().entities.patchMachine(req.params.id, req.body)) {
				throw new RelayError("not_found", "PC no encontrada");
			}
			const m = c().repos.machines.get(req.params.id)!;
			return c().summaries.machine(m);
		},
	);
}
