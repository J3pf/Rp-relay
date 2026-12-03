import { newMessageId } from "@j3pf/rp-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	cleanup,
	connectAgent,
	connectApp,
	pairDevice,
	pairMachine,
	promptBody,
	startRelay,
	type TestRelay,
} from "./helpers.js";

/** Objeto sellado con la forma exacta del contrato (PROTOCOLO-V2 §3). El relay no debe interpretarlo. */
const sealed = (marker: string) => ({
	s: 1 as const,
	k: "AbCdEfGhIjKlMnOpQrStUv",
	n: "0123456789-_abcd",
	c: `ciphertext-${marker}-0123456789`,
});

let t: TestRelay;
beforeAll(async () => {
	t = await startRelay();
});
afterAll(async () => {
	await t.stop();
	cleanup(t);
});

async function setup(session: string) {
	const dev = await pairDevice(t, `Móvil ${session}`);
	const machine = await pairMachine(t, `pc-${session}`);
	const agent = await connectAgent(t, machine, session);
	// el par que recibe contenido sellado tiene que haber anunciado `enc1` (PROTOCOLO-V2 §11)
	const app = await connectApp(t, dev, "foreground", ["enc1"]);
	return { dev, machine, agent, app };
}

describe("contenido sellado: el relay transporta sin leer", () => {
	it("reenvía un prompt con título y opciones sellados, byte a byte", async () => {
		const { dev, agent, app } = await setup("sealed-prompt");
		const title = sealed("title");
		const label = sealed("label");
		const promptId = newMessageId();

		agent.client.send("prompt.open", {
			...promptBody(agent.agentId),
			promptId,
			kind: "select",
			category: "question",
			sealedFor: dev.deviceId,
			title,
			options: [
				{ id: "a", label },
				{ id: "b", label: sealed("label-b") },
			],
		});

		const got = await app.client.next("prompt.opened");
		const d = got.d as { promptId: string; title: unknown; options: Array<{ id: string; label: unknown }> };
		expect(d.promptId).toBe(promptId);
		expect(d.title).toEqual(title);
		expect(d.options[0]?.label).toEqual(label);
		agent.client.close();
		app.client.close();
	});

	it("reenvía un mensaje del móvil con texto sellado hasta el agente", async () => {
		const { dev, agent, app } = await setup("sealed-message");
		const text = sealed("mensaje");
		const clientMsgId = newMessageId();

		app.client.send("user.message", { agentId: agent.agentId, clientMsgId, text });

		const got = await agent.client.next("user.message");
		const d = got.d as { clientMsgId: string; text: unknown };
		expect(d.clientMsgId).toBe(clientMsgId);
		expect(d.text).toEqual(text);
		agent.client.close();
		app.client.close();
	});

	it("sigue transportando texto en claro v1 sin tocarlo", async () => {
		const { dev, agent, app } = await setup("plain");
		app.client.send("user.message", { agentId: agent.agentId, clientMsgId: newMessageId(), text: "hola, mundo" });
		const got = await agent.client.next("user.message");
		expect((got.d as { text: unknown }).text).toBe("hola, mundo");

		const promptId = newMessageId();
		agent.client.send("prompt.open", {
			...promptBody(agent.agentId),
			promptId,
			title: "¿Sigo?",
		});
		const p = await app.client.next("prompt.opened");
		expect((p.d as { title: unknown }).title).toBe("¿Sigo?");
		agent.client.close();
		app.client.close();
	});

	it("una respuesta con texto sellado llega al agente intacta", async () => {
		const { dev, agent, app } = await setup("sealed-answer");
		const promptId = newMessageId();
		agent.client.send("prompt.open", { ...promptBody(agent.agentId), promptId, title: "¿Nombre?" });
		await app.client.next("prompt.opened");

		const text = sealed("respuesta");
		app.client.send("prompt.answer", { promptId, answer: { text } });
		const got = await agent.client.next("prompt.answer");
		expect((got.d as { answer: { text: unknown } }).answer.text).toEqual(text);
		agent.client.close();
		app.client.close();
	});
});
