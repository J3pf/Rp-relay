import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDb } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import {
	api,
	cleanup,
	connectAgent,
	connectApp,
	newCode,
	pairDevice,
	pairMachine,
	startRelay,
	type TestRelay,
} from "./helpers.js";

// Clave pública P-256 real (SPKI DER en base64url, del vector determinista e2e-vector.json).
const PUBKEY =
	"MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE7EZic8I0iJHYpl1T5T2eHtlec81kPn5VBrAZt-WitzuQOyBwPfOUYzeg4buwJi16RUaNVkWYUbfnTvMqnXXG3w";

let t: TestRelay;
beforeAll(async () => {
	t = await startRelay();
});
afterAll(async () => {
	await t.stop();
	cleanup(t);
});

async function machinesFor(deviceToken: string) {
	const r = await api(t, "GET", "/v1/machines", deviceToken);
	expect(r.status).toBe(200);
	return r.json.machines as Array<Record<string, unknown>>;
}

describe("migración 0006: claves públicas", () => {
	it("añade pubkey nulable a machines y devices sobre una BD existente", () => {
		const db = openDb(":memory:");
		migrate(db);
		const column = (table: string) =>
			(db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; notnull: number }>).find(
				(c) => c.name === "pubkey",
			);
		expect(column("machines")).toBeTruthy();
		expect(column("devices")).toBeTruthy();
		expect(column("machines")?.notnull).toBe(0);
		expect(column("devices")?.notnull).toBe(0);
		db.close();
	});
});

describe("emparejamiento con clave pública", () => {
	it("guarda la clave de la máquina y la anuncia con caps enc1", async () => {
		const dev = await pairDevice(t, "Móvil claves");
		const r = await api(t, "POST", "/v1/pair/machine", null, {
			code: newCode(t, "machine"),
			hostname: "pc-con-clave",
			pubkey: PUBKEY,
		});
		expect(r.status).toBe(200);

		const list = await machinesFor(dev.deviceToken);
		const machine = list.find((m) => m.machineId === r.json.machineId);
		expect(machine?.pubkey).toBe(PUBKEY);
		expect(machine?.caps).toEqual(["enc1"]);
	});

	it("una máquina sin clave no anuncia pubkey ni caps", async () => {
		const dev = await pairDevice(t, "Móvil sin claves");
		const m = await pairMachine(t, "pc-sin-clave");

		const list = await machinesFor(dev.deviceToken);
		const machine = list.find((x) => x.machineId === m.machineId);
		expect(machine).toBeTruthy();
		expect(machine?.pubkey).toBeUndefined();
		expect(machine?.caps).toBeUndefined();
	});

	it("rechaza una clave con forma inválida con 400, no con 500", async () => {
		const r = await api(t, "POST", "/v1/pair/device", null, {
			code: newCode(t, "device"),
			name: "Móvil malo",
			pubkey: "no-es-una-clave+con/caracteres",
		});
		expect(r.status).toBe(400);
	});

	it("sigue emparejando sin clave (compatibilidad v1)", async () => {
		const dev = await pairDevice(t, "Móvil v1");
		expect(dev.deviceToken).toMatch(/^rpd_/);
	});
});

describe("directorio de claves hacia la máquina", () => {
	it("agent.welcome lista sólo los dispositivos que tienen clave", async () => {
		const withKey = await api(t, "POST", "/v1/pair/device", null, {
			code: newCode(t, "device"),
			name: "Con clave",
			pubkey: PUBKEY,
		});
		expect(withKey.status).toBe(200);
		const withoutKey = await pairDevice(t, "Sin clave");

		const machine = await pairMachine(t, "pc-directorio");
		const agent = await connectAgent(t, machine, "sess-dir");
		const devices = (agent.welcome.d as { devices?: Array<{ deviceId: string; pubkey: string; caps?: string[] }> })
			.devices;
		expect(devices).toBeTruthy();
		const ids = (devices ?? []).map((d) => d.deviceId);
		expect(ids).toContain(withKey.json.deviceId);
		expect(ids).not.toContain(withoutKey.deviceId);
		const entry = (devices ?? []).find((d) => d.deviceId === withKey.json.deviceId);
		expect(entry?.pubkey).toBe(PUBKEY);
		expect(entry?.caps).toEqual(["enc1"]);
		// sólo claves públicas: ni nombres ni tokens (contrato §7)
		expect(Object.keys(entry ?? {}).sort()).toEqual(["caps", "deviceId", "pubkey"]);
		agent.client.close();
	});

	it("la app sigue recibiendo el welcome normal sin cambios", async () => {
		const dev = await pairDevice(t, "Móvil welcome");
		const app = await connectApp(t, dev);
		expect(app.welcome.t).toBe("app.welcome");
		app.client.close();
	});
});
