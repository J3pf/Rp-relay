import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type EmbeddedHandle, startEmbedded } from "../src/embedded.js";

const started: Array<{ handle: EmbeddedHandle; dir: string }> = [];

async function boot(overrides: { publicUrl?: string } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "rp-embedded-"));
	const handle = await startEmbedded({ dataDir: dir, port: 0, logLevel: "silent", ...overrides });
	started.push({ handle, dir });
	return { handle, dir };
}

afterEach(async () => {
	for (const { handle, dir } of started.splice(0)) {
		await handle.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("relay embebido (perfil single-host)", () => {
	it("arranca, responde health y expone la URL real con puerto 0", async () => {
		const { handle } = await boot();
		expect(handle.port).toBeGreaterThan(0);

		const res = await fetch(`${handle.baseUrl}/healthz`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { ok: boolean };
		expect(body.ok).toBe(true);
	});

	it("deriva publicUrl del endpoint cuando no se le pasa", async () => {
		const { handle } = await boot();
		expect(handle.publicUrl).toBe(handle.baseUrl.replace(/^http/, "http"));
		expect(handle.config.publicUrl).toBe(handle.publicUrl);
	});

	it("respeta publicUrl explícita (la URL del túnel)", async () => {
		const { handle } = await boot({ publicUrl: "https://pc-abc.tail1234.ts.net" });
		expect(handle.publicUrl).toBe("https://pc-abc.tail1234.ts.net");
	});

	it("no expone la superficie de administración", async () => {
		const { handle } = await boot();
		const res = await fetch(`${handle.baseUrl}/admin/status`);
		expect(res.status).toBe(404);
	});

	it("no deja admin.token ni backups en el directorio de datos", async () => {
		const { dir, handle } = await boot();
		expect(existsSync(join(dir, "admin.token"))).toBe(false);
		expect(existsSync(join(dir, "backups"))).toBe(false);
		// una petición normal no debe crear la superficie de admin
		await fetch(`${handle.baseUrl}/healthz`);
		expect(existsSync(join(dir, "admin.token"))).toBe(false);
	});

	it("empareja un dispositivo contra el relay embebido", async () => {
		const { handle } = await boot();
		const { code } = handle.relay.ctx.pairing.createCode("device", null);

		const res = await fetch(`${handle.baseUrl}/v1/pair/device`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code, name: "Móvil de prueba" }),
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as { deviceId: string; deviceToken: string; relayId: string };
		expect(body.deviceToken).toMatch(/^rpd_/);
		expect(body.deviceId).toBeTruthy();
		expect(body.relayId).toBeTruthy();
	});

	it("empareja una máquina y la lista por HTTP con el token de dispositivo", async () => {
		const { handle } = await boot();
		const { code: deviceCode } = handle.relay.ctx.pairing.createCode("device", null);
		const paired = (await (
			await fetch(`${handle.baseUrl}/v1/pair/device`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ code: deviceCode, name: "Móvil" }),
			})
		).json()) as { deviceToken: string };

		const { code: machineCode } = handle.relay.ctx.pairing.createCode("machine", null, {
			name: "PC",
			context: "personal",
		});
		const machineRes = await fetch(`${handle.baseUrl}/v1/pair/machine`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code: machineCode, hostname: "pc-de-prueba" }),
		});
		expect(machineRes.status).toBe(200);

		const list = await fetch(`${handle.baseUrl}/v1/machines`, {
			headers: { authorization: `Bearer ${paired.deviceToken}` },
		});
		expect(list.status).toBe(200);
	});

	it("stop() cierra el puerto y es idempotente", async () => {
		const { handle } = await boot();
		const url = `${handle.baseUrl}/healthz`;
		await handle.stop();
		await expect(fetch(url)).rejects.toThrow();
		await expect(handle.stop()).resolves.toBeUndefined();
	});
});
