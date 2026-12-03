import { newMessageId } from "@j3pf/rp-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	api,
	cleanup,
	connectAgent,
	FakeApns,
	pairDevice,
	pairMachine,
	promptBody,
	startRelay,
	type TestRelay,
} from "./helpers.js";

/**
 * Regresión del validador (R3-002 y el bypass de opacidad en APNs): el cuerpo que viaja a APNs
 * nunca mezcla contenido del prompt con el sobre sellado, y un prompt sellado sin cuerpo para el
 * dispositivo tampoco cae al cuerpo en claro por la rama de Apple.
 */
const sealedBody = {
	s: 1 as const,
	k: "AbCdEfGhIjKlMnOpQrStUv",
	n: "0123456789-_abcd",
	c: "cuerpo-sellado-0123456789",
};

let t: TestRelay;
let apns: FakeApns;

beforeAll(async () => {
	apns = new FakeApns();
	t = await startRelay({}, { apns });
});
afterAll(async () => {
	await t.stop();
	cleanup(t);
});

async function iosDevice(name: string) {
	const dev = await pairDevice(t, name);
	const r = await api(t, "PUT", "/v1/devices/me/push", dev.deviceToken, {
		platform: "ios",
		apnsToken: "1".repeat(64),
		apnsEnvironment: "sandbox",
		direct: false,
	});
	expect(r.status).toBe(200);
	return dev;
}

function lastApnsBody(): Record<string, unknown> {
	const msg = apns.sent.at(-1);
	expect(msg).toBeDefined();
	return (msg!.payload as { body?: Record<string, unknown> }).body ?? (msg!.payload as Record<string, unknown>);
}

describe("push sellado por APNs (PROTOCOLO-V2 §10)", () => {
	it("el cuerpo sellado no arrastra contenido del prompt", async () => {
		const dev = await iosDevice("iPhone sellado");
		const machine = await pairMachine(t, "pc-apns-sellado");
		const agent = await connectAgent(t, machine, "sess-apns-sellado");

		agent.client.send("prompt.open", {
			...promptBody(agent.agentId),
			promptId: newMessageId(),
			title: "Permitir bash: rm -rf build",
			push: [{ deviceId: dev.deviceId, body: sealedBody }],
		});

		await new Promise((resolve) => setTimeout(resolve, 150));
		const payload = apns.sent.at(-1)!.payload as Record<string, unknown>;
		const body = lastApnsBody();
		// APNs necesita su `aps` para pintar y despertar
		expect(payload.aps).toBeDefined();
		expect(body.enc ?? (body as { c?: unknown }).c).toBeDefined();
		// ni título, ni mensaje, ni opciones: sólo el sobre
		for (const field of ["title", "message", "options", "allowFreeText"]) {
			expect(body[field]).toBeUndefined();
		}
		expect(JSON.stringify(body)).not.toContain("rm -rf build");
	});

	it("un prompt sellado sin cuerpo para el dispositivo llega sin contenido, no con objetos sellados", async () => {
		const dev = await iosDevice("iPhone opaco");
		const machine = await pairMachine(t, "pc-apns-opaco");
		const agent = await connectAgent(t, machine, "sess-apns-opaco");

		agent.client.send("prompt.open", {
			...promptBody(agent.agentId),
			promptId: newMessageId(),
			title: sealedBody,
			message: sealedBody,
			options: [{ id: "a", label: sealedBody }],
		});

		await new Promise((resolve) => setTimeout(resolve, 150));
		const body = lastApnsBody();
		expect(body.enc ?? (body as { c?: unknown }).c).toBeDefined();
		expect(JSON.stringify(body)).not.toContain("cuerpo-sellado-0123456789");
	});
});
