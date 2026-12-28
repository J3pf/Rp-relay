import { carriesSealedText, generateIdentity, newMessageId } from "@j3pf/rp-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	api,
	cleanup,
	connectAgent,
	connectApp,
	newCode,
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
		const { agent, app } = await setup("sealed-message");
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
		const { agent, app } = await setup("plain");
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
		const { agent, app } = await setup("sealed-answer");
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

	it("proyecta sealedViews por dispositivo en prompt.opened y app.welcome, redactando a terceros", async () => {
		const devA = await pairDevice(t, "Móvil A");
		const devB = await pairDevice(t, "Móvil B");
		const devC = await pairDevice(t, "Móvil C sin enc1");
		const machine = await pairMachine(t, "pc-multi");
		const agent = await connectAgent(t, machine, "multi-sess", { caps: ["enc1"] });
		const appA = await connectApp(t, devA, "foreground", ["enc1"]);
		const appB = await connectApp(t, devB, "foreground", ["enc1"]);
		const appC = await connectApp(t, devC, "foreground", []);

		const promptId = newMessageId();
		const titleA = sealed("title-a");
		const titleB = sealed("title-b");
		const optA = sealed("opt-a");
		const optB = sealed("opt-b");

		agent.client.send("prompt.open", {
			...promptBody(agent.agentId),
			promptId,
			kind: "select",
			category: "permission",
			title: "multi-sess",
			message: null,
			options: [],
			allowFreeText: false,
			sealedViews: [
				{ deviceId: devA.deviceId, title: titleA, options: [{ id: "0", label: optA }], allowFreeText: false },
				{ deviceId: devB.deviceId, title: titleB, options: [{ id: "0", label: optB }], allowFreeText: true },
			],
		});

		const gotA = (await appA.client.next("prompt.opened")).d as Record<string, unknown>;
		const gotB = (await appB.client.next("prompt.opened")).d as Record<string, unknown>;
		const gotC = (await appC.client.next("prompt.opened")).d as Record<string, unknown>;

		expect(gotA.sealedFor).toBe(devA.deviceId);
		expect(gotA.title).toEqual(titleA);
		expect(gotA.sealedViews).toBeUndefined();
		expect(gotA.push).toBeUndefined();

		expect(gotB.sealedFor).toBe(devB.deviceId);
		expect(gotB.title).toEqual(titleB);
		expect(gotB.allowFreeText).toBe(true);
		expect(gotB.sealedViews).toBeUndefined();

		expect(gotC.redacted).toBe(true);
		expect(gotC.sealedFor).toBeUndefined();
		expect(gotC.sealedViews).toBeUndefined();
		expect(gotC.options).toEqual([]);

		// Reconnecting device A gets its projected view inside app.welcome.openPrompts
		appA.client.close();
		const appA2 = await connectApp(t, devA, "foreground", ["enc1"]);
		const welcomePrompts = (
			(appA2.welcome.d as { openPrompts?: Array<Record<string, unknown>> }).openPrompts ?? []
		).filter((p) => p.promptId === promptId);
		expect(welcomePrompts).toHaveLength(1);
		expect(welcomePrompts[0]?.sealedFor).toBe(devA.deviceId);
		expect(welcomePrompts[0]?.title).toEqual(titleA);
		expect(welcomePrompts[0]?.sealedViews).toBeUndefined();

		agent.client.close();
		appA2.client.close();
		appB.client.close();
		appC.client.close();
	});

	it("expone caps vivas del agente y no anuncia enc1 en máquina si el agente conectado viene en claro", async () => {
		const id = await generateIdentity();
		const paired = await api(t, "POST", "/v1/pair/machine", null, {
			code: newCode(t, "machine"),
			hostname: "pc-clear-live",
			pubkey: id.pubkey,
		});
		expect(paired.status).toBe(200);
		const machine = { machineId: paired.json.machineId as string, machineToken: paired.json.machineToken as string };
		const dev = await pairDevice(t, "Móvil caps");

		// Agent connects without enc1 (e.g. Rp-plugin v0.9.1+ with e2e: false)
		const clearAgent = await connectAgent(t, machine, "clear-live", { caps: [] });
		const app1 = await connectApp(t, dev, "foreground", ["enc1"]);
		const w1 = app1.welcome.d as {
			machines: Array<{ machineId: string; pubkey?: string; caps?: string[] }>;
			agents: Array<{ agentId: string; caps?: string[] }>;
		};
		const m1 = w1.machines.find((m) => m.machineId === machine.machineId);
		const a1 = w1.agents.find((a) => a.agentId === clearAgent.agentId);
		expect(m1?.pubkey).toBe(id.pubkey);
		expect(m1?.caps).toBeUndefined();
		expect(a1?.caps).toEqual([]);
		app1.client.close();
		clearAgent.client.close();

		// Agent reconnects with enc1 enabled
		const encAgent = await connectAgent(t, machine, "clear-live", { caps: ["enc1"] });
		const app2 = await connectApp(t, dev, "foreground", ["enc1"]);
		const w2 = app2.welcome.d as {
			machines: Array<{ machineId: string; caps?: string[] }>;
			agents: Array<{ agentId: string; caps?: string[] }>;
		};
		const m2 = w2.machines.find((m) => m.machineId === machine.machineId);
		const a2 = w2.agents.find((a) => a.agentId === encAgent.agentId);
		expect(m2?.caps).toEqual(["enc1"]);
		expect(a2?.caps).toEqual(["enc1"]);

		encAgent.client.close();
		app2.client.close();

		// Legacy agent omitting caps on a keyed machine keeps MachineSummary.caps = ["enc1"] and omits AgentSummary.caps
		const legacyAgent = await connectAgent(t, machine, "legacy-omit");
		const app3 = await connectApp(t, dev, "foreground", ["enc1"]);
		const w3 = app3.welcome.d as {
			machines: Array<{ machineId: string; caps?: string[] }>;
			agents: Array<{ agentId: string; caps?: string[] }>;
		};
		const m3 = w3.machines.find((m) => m.machineId === machine.machineId);
		const a3 = w3.agents.find((a) => a.agentId === legacyAgent.agentId);
		expect(m3?.caps).toEqual(["enc1"]);
		expect(a3?.caps).toBeUndefined();
		legacyAgent.client.close();
		app3.client.close();
	});

	it("reenvía user.message.ack con error e2e_unseal_failed hacia la app", async () => {
		const { agent, app } = await setup("ack-unseal-err");
		const clientMsgId = newMessageId();
		app.client.send("user.message", { agentId: agent.agentId, clientMsgId, text: sealed("bad-key") });
		await agent.client.next("user.message");

		agent.client.send("user.message.ack", {
			clientMsgId,
			disposition: "rejected",
			error: "e2e_unseal_failed",
		});
		const ack = (await app.client.next("user.message.ack")).d as Record<string, unknown>;
		expect(ack).toEqual({
			clientMsgId,
			disposition: "rejected",
			error: "e2e_unseal_failed",
		});
		agent.client.close();
		app.client.close();
	});

	it("rechaza prompt.answer de dispositivo no autorizado en prompt con sealedViews sin cerrarlo ni reenviarlo", async () => {
		const devA = await pairDevice(t, "Móvil A auth");
		const devB = await pairDevice(t, "Móvil B auth");
		const devC = await pairDevice(t, "Móvil C tercero");
		const machine = await pairMachine(t, "pc-auth-views");
		const agent = await connectAgent(t, machine, "auth-views", { caps: ["enc1"] });
		const appA = await connectApp(t, devA, "foreground", ["enc1"]);
		const appB = await connectApp(t, devB, "foreground", ["enc1"]);
		const appC = await connectApp(t, devC, "foreground", ["enc1"]);

		const promptId = newMessageId();
		agent.client.send("prompt.open", {
			...promptBody(agent.agentId),
			promptId,
			kind: "select",
			category: "permission",
			title: "auth-views",
			message: null,
			options: [],
			allowFreeText: false,
			sealedViews: [
				{ deviceId: devA.deviceId, title: sealed("title-a"), options: [{ id: "0", label: sealed("opt-a") }] },
				{ deviceId: devB.deviceId, title: sealed("title-b"), options: [{ id: "0", label: sealed("opt-b") }] },
			],
		});

		await appA.client.next("prompt.opened");
		await appB.client.next("prompt.opened");
		await appC.client.next("prompt.opened");

		// Unauthorized third device attempts WS prompt.answer -> rejected with unauthorized/forbidden
		const wsReqId = appC.client.send("prompt.answer", { promptId, answer: { optionIds: ["0"] } });
		const wsErr = await appC.client.next((e) => e.t === "error" && e.re === wsReqId);
		expect(wsErr.d).toMatchObject({ code: "unauthorized", reason: "forbidden" });

		// Unauthorized third device attempts HTTP POST /v1/prompts/:id/answer -> rejected with HTTP 403
		const httpRes = await api(t, "POST", `/v1/prompts/${promptId}/answer`, devC.deviceToken, {
			answer: { optionIds: ["0"] },
		});
		expect(httpRes.status).toBe(403);
		expect(httpRes.json).toMatchObject({ ok: false, reason: "forbidden" });

		// Agent did NOT receive prompt.answer from devC, and no prompt.resolved was broadcast
		expect(agent.client.msgs.filter((m) => m.t === "prompt.answer")).toHaveLength(0);
		expect(appA.client.msgs.filter((m) => m.t === "prompt.resolved")).toHaveLength(0);
		expect(appB.client.msgs.filter((m) => m.t === "prompt.resolved")).toHaveLength(0);
		expect(t.relay.ctx.repos.prompts.get(promptId)?.state).toBe("open");

		// Authorized devA can still answer and resolve the prompt normally
		const okReqId = appA.client.send("prompt.answer", { promptId, answer: { optionIds: ["0"] } });
		const okRes = await appA.client.next((e) => e.t === "prompt.answer.result" && e.re === okReqId);
		expect(okRes.d).toMatchObject({ ok: true });

		const forwarded = await agent.client.next("prompt.answer");
		expect(forwarded.d).toMatchObject({ promptId, deviceId: devA.deviceId, answer: { optionIds: ["0"] } });

		agent.client.send("prompt.ack", { promptId, accepted: true });
		const resolvedA = await appA.client.next("prompt.resolved");
		expect(resolvedA.d).toMatchObject({ promptId, by: "remote", byDeviceId: devA.deviceId });
		expect(t.relay.ctx.repos.prompts.get(promptId)?.state).toBe("resolved");

		agent.client.close();
		appA.client.close();
		appB.client.close();
		appC.client.close();
	});

	it("rechaza prompt.answer de dispositivo no autorizado en prompt con sealedFor sin cerrarlo ni reenviarlo", async () => {
		const devA = await pairDevice(t, "Móvil A sealedFor");
		const devC = await pairDevice(t, "Móvil C sealedFor");
		const machine = await pairMachine(t, "pc-auth-for");
		const agent = await connectAgent(t, machine, "auth-for", { caps: ["enc1"] });
		const appA = await connectApp(t, devA, "foreground", ["enc1"]);
		const appC = await connectApp(t, devC, "foreground", ["enc1"]);

		const promptId = newMessageId();
		agent.client.send("prompt.open", {
			...promptBody(agent.agentId),
			promptId,
			kind: "confirm",
			category: "permission",
			sealedFor: devA.deviceId,
			title: sealed("single-title"),
		});

		await appA.client.next("prompt.opened");
		await appC.client.next("prompt.opened");

		// Unauthorized devC rejected over WS and HTTP
		const wsReqId = appC.client.send("prompt.answer", { promptId, answer: { confirmed: true } });
		const wsErr = await appC.client.next((e) => e.t === "error" && e.re === wsReqId);
		expect(wsErr.d).toMatchObject({ code: "unauthorized", reason: "forbidden" });

		const httpRes = await api(t, "POST", `/v1/prompts/${promptId}/answer`, devC.deviceToken, {
			answer: { confirmed: true },
		});
		expect(httpRes.status).toBe(403);
		expect(httpRes.json).toMatchObject({ ok: false, reason: "forbidden" });

		expect(agent.client.msgs.filter((m) => m.t === "prompt.answer")).toHaveLength(0);
		expect(appA.client.msgs.filter((m) => m.t === "prompt.resolved")).toHaveLength(0);
		expect(t.relay.ctx.repos.prompts.get(promptId)?.state).toBe("open");

		// Authorized devA resolves normally
		const okReqId = appA.client.send("prompt.answer", { promptId, answer: { confirmed: true } });
		const okRes = await appA.client.next((e) => e.t === "prompt.answer.result" && e.re === okReqId);
		expect(okRes.d).toMatchObject({ ok: true });
		const forwarded = await agent.client.next("prompt.answer");
		expect(forwarded.d).toMatchObject({ promptId, deviceId: devA.deviceId, answer: { confirmed: true } });

		agent.client.send("prompt.ack", { promptId, accepted: true });
		const resolvedA = await appA.client.next("prompt.resolved");
		expect(resolvedA.d).toMatchObject({ promptId, by: "remote", byDeviceId: devA.deviceId });

		agent.client.close();
		appA.client.close();
		appC.client.close();
	});

	it("proyecta PromptContext sellado por dispositivo en sealedViews, detecta carriesSealedText en context y lo elimina al redactar", async () => {
		const devA = await pairDevice(t, "Móvil A ctx");
		const devB = await pairDevice(t, "Móvil B ctx");
		const devC = await pairDevice(t, "Móvil C sin enc1");
		const machine = await pairMachine(t, "pc-ctx");
		const agent = await connectAgent(t, machine, "ctx-sess", { caps: ["enc1"] });
		const appA = await connectApp(t, devA, "foreground", ["enc1"]);
		const appB = await connectApp(t, devB, "foreground", ["enc1"]);
		const appC = await connectApp(t, devC, "foreground", []);

		// carriesSealedText detects sealed fields inside context even when title is plaintext
		expect(
			carriesSealedText({
				title: "plain title",
				context: { risk: sealed("risk-only") },
			}),
		).toBe(true);
		expect(
			carriesSealedText({
				title: "plain title",
				context: { risk: "plain risk" },
			}),
		).toBe(false);

		// 1) Multi-device sealedViews with per-device sealed context
		const promptId = newMessageId();
		const ctxA = {
			happening: sealed("hap-a"),
			done: sealed("done-a"),
			risk: sealed("risk-a"),
			recommendation: sealed("rec-a"),
			ifUnanswered: sealed("unans-a"),
		};
		const ctxB = {
			happening: sealed("hap-b"),
			risk: sealed("risk-b"),
		};

		agent.client.send("prompt.open", {
			...promptBody(agent.agentId),
			promptId,
			kind: "select",
			category: "question",
			title: "ctx-sess",
			message: null,
			options: [],
			allowFreeText: false,
			sealedViews: [
				{
					deviceId: devA.deviceId,
					title: sealed("title-ctx-a"),
					context: ctxA,
					options: [{ id: "0", label: sealed("opt-ctx-a") }],
				},
				{
					deviceId: devB.deviceId,
					title: sealed("title-ctx-b"),
					context: ctxB,
					options: [{ id: "0", label: sealed("opt-ctx-b") }],
				},
			],
		});

		const gotA = (await appA.client.next("prompt.opened")).d as Record<string, unknown>;
		const gotB = (await appB.client.next("prompt.opened")).d as Record<string, unknown>;
		const gotC = (await appC.client.next("prompt.opened")).d as Record<string, unknown>;

		expect(gotA.context).toEqual(ctxA);
		expect(gotB.context).toEqual(ctxB);
		expect(gotC.redacted).toBe(true);
		expect(gotC.context).toBeUndefined();

		// Reconnecting device A gets its projected context in app.welcome.openPrompts; devC gets redacted without context
		appA.client.close();
		appC.client.close();
		const appA2 = await connectApp(t, devA, "foreground", ["enc1"]);
		const appC2 = await connectApp(t, devC, "foreground", []);
		const welcomeA = ((appA2.welcome.d as { openPrompts?: Array<Record<string, unknown>> }).openPrompts ?? []).find(
			(p) => p.promptId === promptId,
		);
		const welcomeC = ((appC2.welcome.d as { openPrompts?: Array<Record<string, unknown>> }).openPrompts ?? []).find(
			(p) => p.promptId === promptId,
		);
		expect(welcomeA?.context).toEqual(ctxA);
		expect(welcomeC?.redacted).toBe(true);
		expect(welcomeC?.context).toBeUndefined();

		// 2) Single-viewer sealedFor prompt where ONLY context is sealed -> stripped for mismatched viewer
		const promptId2 = newMessageId();
		const onlyCtx = { recommendation: sealed("only-rec") };
		agent.client.send("prompt.open", {
			...promptBody(agent.agentId),
			promptId: promptId2,
			kind: "confirm",
			category: "question",
			sealedFor: devA.deviceId,
			title: "Plain title",
			context: onlyCtx,
		});
		const p2A = (await appA2.client.next((e) => e.t === "prompt.opened" && (e.d as any).promptId === promptId2))
			.d as Record<string, unknown>;
		const p2B = (await appB.client.next((e) => e.t === "prompt.opened" && (e.d as any).promptId === promptId2))
			.d as Record<string, unknown>;
		expect(p2A.context).toEqual(onlyCtx);
		expect(p2B.redacted).toBe(true);
		expect(p2B.context).toBeUndefined();

		// 3) Redacted agent strips context even for matching enc1 viewer
		const redactedAgent = await connectAgent(t, machine, "ctx-redacted", { caps: ["enc1"], redacted: true });
		const promptId3 = newMessageId();
		redactedAgent.client.send("prompt.open", {
			...promptBody(redactedAgent.agentId),
			promptId: promptId3,
			kind: "confirm",
			category: "question",
			sealedFor: devA.deviceId,
			title: sealed("redacted-title"),
			context: { happening: sealed("secret-happening") },
		});
		const p3A = (await appA2.client.next((e) => e.t === "prompt.opened" && (e.d as any).promptId === promptId3))
			.d as Record<string, unknown>;
		expect(p3A.redacted).toBe(true);
		expect(p3A.context).toBeUndefined();

		agent.client.close();
		redactedAgent.client.close();
		appA2.client.close();
		appB.client.close();
		appC2.client.close();
	});
});
