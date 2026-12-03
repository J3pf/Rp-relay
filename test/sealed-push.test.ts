import { newMessageId } from "@j3pf/rp-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	api,
	cleanup,
	connectAgent,
	connectApp,
	pairDevice,
	pairMachine,
	promptBody,
	startRelay,
	type TestRelay,
} from "./helpers.js";

/** Cuerpo de push que la máquina ya selló. El relay debe reenviarlo sin poder leerlo. */
const sealedBody = {
	s: 1 as const,
	k: "AbCdEfGhIjKlMnOpQrStUv",
	n: "0123456789-_abcd",
	c: "cuerpo-sellado-0123456789",
};

let t: TestRelay;
beforeAll(async () => {
	t = await startRelay();
});
afterAll(async () => {
	await t.stop();
	cleanup(t);
});

async function directDevice(name: string) {
	const dev = await pairDevice(t, name);
	const r = await api(t, "PUT", "/v1/devices/me/push", dev.deviceToken, { direct: true });
	expect(r.status).toBe(200);
	return dev;
}

describe("push sellado por dispositivo (PROTOCOLO-V2 §10)", () => {
	it("entrega el cuerpo sellado por la máquina tal cual, sin título legible", async () => {
		const dev = await directDevice("Móvil sellado");
		const machine = await pairMachine(t, "pc-push-sellado");
		const agent = await connectAgent(t, machine, "sess-push-sellado");
		const app = await connectApp(t, dev, "direct");

		const promptId = newMessageId();
		agent.client.send("prompt.open", {
			...promptBody(agent.agentId),
			promptId,
			title: "Permitir bash: rm -rf build",
			push: [{ deviceId: dev.deviceId, body: sealedBody }],
		});

		const notify = await app.client.next("push.notify");
		const body = (notify.d as { body: Record<string, unknown>; k: string }).body;
		expect(body.enc).toEqual(sealedBody);
		// nada del prompt en claro viaja en este cuerpo
		expect(body.title).toBeUndefined();
		expect(body.message).toBeUndefined();
		expect(JSON.stringify(body)).not.toContain("rm -rf build");
		agent.client.close();
		app.client.close();
	});

	it("si la máquina no sella para ese dispositivo, usa el cuerpo v1 en claro", async () => {
		const dev = await directDevice("Móvil v1");
		const machine = await pairMachine(t, "pc-push-v1");
		const agent = await connectAgent(t, machine, "sess-push-v1");
		const app = await connectApp(t, dev, "direct");

		const promptId = newMessageId();
		agent.client.send("prompt.open", {
			...promptBody(agent.agentId),
			promptId,
			title: "¿Sigo con el despliegue?",
		});

		const notify = await app.client.next("push.notify");
		const body = (notify.d as { body: Record<string, unknown> }).body;
		expect(body.title).toBe("¿Sigo con el despliegue?");
		expect(body.enc).toBeUndefined();
		agent.client.close();
		app.client.close();
	});

	it("un cuerpo sellado de un dispositivo no se filtra a otro", async () => {
		const devA = await directDevice("Móvil A");
		const devB = await directDevice("Móvil B");
		const machine = await pairMachine(t, "pc-push-dos");
		const agent = await connectAgent(t, machine, "sess-push-dos");
		const appB = await connectApp(t, devB, "direct");

		const promptId = newMessageId();
		agent.client.send("prompt.open", {
			...promptBody(agent.agentId),
			promptId,
			title: "Pregunta para A",
			push: [{ deviceId: devA.deviceId, body: sealedBody }],
		});

		const notify = await appB.client.next("push.notify");
		const body = (notify.d as { body: Record<string, unknown> }).body;
		// B no tiene cuerpo sellado: recibe el v1, y nunca el ciphertext de A
		expect(body.enc).toBeUndefined();
		expect(body.title).toBe("Pregunta para A");
		agent.client.close();
		appB.client.close();
	});
});

it("un agente redactado nunca recibe el cuerpo sellado: la redacción manda", async () => {
	const dev = await directDevice("Móvil redactado");
	const machine = await pairMachine(t, "pc-push-redactado");
	const agent = await connectAgent(t, machine, "sess-push-redactado", { redacted: true });
	const app = await connectApp(t, dev, "direct");

	const promptId = newMessageId();
	agent.client.send("prompt.open", {
		...promptBody(agent.agentId),
		promptId,
		title: "Permitir bash: rm -rf build",
		push: [{ deviceId: dev.deviceId, body: sealedBody }],
	});

	const notify = await app.client.next("push.notify");
	const body = (notify.d as { body: Record<string, unknown> }).body;
	// el cuerpo sellado completo tampoco es una vía para saltarse la redacción
	expect(body.enc).toBeUndefined();
	expect(body.redacted).toBe(true);
	expect(body.message).toBeNull();
	expect(JSON.stringify(body)).not.toContain("rm -rf build");
	expect(JSON.stringify(body)).not.toContain("cuerpo-sellado");
});

it("un prompt sellado sin cuerpo para este dispositivo no cae al cuerpo en claro", async () => {
	const dev = await directDevice("Móvil sin cuerpo");
	const machine = await pairMachine(t, "pc-push-sin-cuerpo");
	const agent = await connectAgent(t, machine, "sess-push-sin-cuerpo");
	const app = await connectApp(t, dev, "direct");

	agent.client.send("prompt.open", {
		...promptBody(agent.agentId),
		promptId: newMessageId(),
		title: sealedBody,
		message: sealedBody,
		options: [{ id: "a", label: sealedBody }],
	});

	const notify = await app.client.next("push.notify");
	const body = (notify.d as { body: Record<string, unknown> }).body;
	// ni `enc` (no hay cuerpo para este dispositivo) ni objetos sellados dentro de la forma v1
	expect(body.enc).toBeUndefined();
	expect(body.redacted).toBe(true);
	expect(body.message).toBeNull();
	expect(body.options).toEqual([]);
	// el título redactado es la etiqueta del agente, no la cadena vacía del fallback: distinguirlas es el punto
	expect(body.title).toBe(agent.hello.session.name);
	expect(body.title).not.toBe("");
	expect(JSON.stringify(body)).not.toContain("cuerpo-sellado-0123456789");
});
