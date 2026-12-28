import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanup, connectAgent, connectApp, pairDevice, pairMachine, startRelay, type TestRelay } from "./helpers.js";

let t: TestRelay;
beforeAll(async () => {
	t = await startRelay();
});
afterAll(async () => {
	await t.stop();
	cleanup(t);
});

describe("agent.control RPC routing", () => {
	it("routes get_state and set_permission_mode end-to-end and attaches agentId", async () => {
		const m = await pairMachine(t);
		const d = await pairDevice(t);
		const { client: agent, agentId } = await connectAgent(t, m);
		const { client: app } = await connectApp(t, d);

		const id1 = app.send("agent.control", { agentId, action: "get_state" });
		const req1 = await agent.next("agent.control");
		expect(req1.d).toMatchObject({
			deviceId: d.deviceId,
			action: "get_state",
		});
		const reqId1 = (req1.d as { reqId: string }).reqId;

		agent.send("agent.control.result", {
			reqId: reqId1,
			ok: true,
			action: "get_state",
			permissions: { available: true, mode: "normal", defaultMode: "normal", yolo: false },
			review: {
				available: true,
				effective: "enabled",
				source: "default",
				scopes: { global: "unset", clone: "unset" },
			},
			subagents: { available: true, items: [] },
		});

		const res1 = await app.next("agent.control.result");
		expect(res1.re).toBe(id1);
		expect(res1.d).toMatchObject({
			reqId: reqId1,
			agentId,
			ok: true,
			action: "get_state",
			permissions: { available: true, mode: "normal" },
		});

		const id2 = app.send("agent.control", {
			agentId,
			action: "set_permission_mode",
			mode: "auto",
		});
		const req2 = await agent.next("agent.control");
		expect(req2.d).toMatchObject({ action: "set_permission_mode", mode: "auto" });
		const reqId2 = (req2.d as { reqId: string }).reqId;

		agent.send("agent.control.result", {
			reqId: reqId2,
			ok: true,
			action: "set_permission_mode",
			permissions: { available: true, mode: "auto", defaultMode: "normal", yolo: false },
		});

		const res2 = await app.next("agent.control.result");
		expect(res2.re).toBe(id2);
		expect(res2.d).toMatchObject({
			agentId,
			ok: true,
			permissions: { mode: "auto" },
		});

		agent.close();
		app.close();
	});

	it("validates required action parameters and blocks direct mode", async () => {
		const m = await pairMachine(t);
		const d = await pairDevice(t);
		const { client: agent, agentId } = await connectAgent(t, m);
		const { client: app } = await connectApp(t, d);

		const id1 = app.send("agent.control", { agentId, action: "set_permission_mode" });
		const err1 = await app.next("error");
		expect(err1.re).toBe(id1);
		expect(err1.d).toMatchObject({ code: "bad_request" });

		const id2 = app.send("agent.control", { agentId, action: "set_review_mode" });
		const err2 = await app.next("error");
		expect(err2.re).toBe(id2);
		expect(err2.d).toMatchObject({ code: "bad_request" });

		const id3 = app.send("agent.control", { agentId, action: "cancel_subagent", taskId: "   " });
		const err3 = await app.next("error");
		expect(err3.re).toBe(id3);
		expect(err3.d).toMatchObject({ code: "bad_request" });

		const { client: direct } = await connectApp(t, d, "direct");
		const id4 = direct.send("agent.control", { agentId, action: "get_state" });
		const err4 = await direct.next("error");
		expect(err4.re).toBe(id4);
		expect(err4.d).toMatchObject({ code: "bad_request" });

		direct.close();
		agent.close();
		app.close();
	});

	it("prevents cross-agent reqId spoofing and rejects pending waiters on disconnect", async () => {
		const m = await pairMachine(t);
		const d = await pairDevice(t);
		const { client: agentA, agentId: agentAId } = await connectAgent(t, m, "sess-a");
		const { client: agentB } = await connectAgent(t, m, "sess-b");
		const { client: app } = await connectApp(t, d);

		const id = app.send("agent.control", { agentId: agentAId, action: "get_state" });
		const req = await agentA.next("agent.control");
		const reqId = (req.d as { reqId: string }).reqId;

		// Agent B attempts to spoof Agent A's control result with the same reqId
		agentB.send("agent.control.result", {
			reqId,
			ok: true,
			action: "get_state",
		});

		// Disconnecting Agent A must reject the pending waiter (proving B did not resolve it)
		agentA.close();
		const err = await app.next("error");
		expect(err.re).toBe(id);
		expect(err.d).toMatchObject({ code: "agent_offline" });

		agentB.close();
		app.close();
	});

	it("forwards AGY control fields (effort, agyMode, name, conversationIds) and validates required params", async () => {
		const m = await pairMachine(t);
		const d = await pairDevice(t);
		const { client: agent, agentId } = await connectAgent(t, m);
		const { client: app } = await connectApp(t, d);

		const idEff = app.send("agent.control", { agentId, action: "set_effort", effort: "high" });
		const reqEff = await agent.next("agent.control");
		expect(reqEff.d).toMatchObject({ action: "set_effort", effort: "high" });
		agent.send("agent.control.result", { reqId: (reqEff.d as any).reqId, action: "set_effort", ok: true });
		const resEff = await app.next("agent.control.result");
		expect(resEff.re).toBe(idEff);

		const idMode = app.send("agent.control", { agentId, action: "set_agy_mode", agyMode: "plan" });
		const reqMode = await agent.next("agent.control");
		expect(reqMode.d).toMatchObject({ action: "set_agy_mode", agyMode: "plan" });
		agent.send("agent.control.result", { reqId: (reqMode.d as any).reqId, action: "set_agy_mode", ok: true });
		const resMode = await app.next("agent.control.result");
		expect(resMode.re).toBe(idMode);

		const idRen = app.send("agent.control", { agentId, action: "rename_session", name: "  Refactor Auth  " });
		const reqRen = await agent.next("agent.control");
		expect(reqRen.d).toMatchObject({ action: "rename_session", name: "Refactor Auth" });
		agent.send("agent.control.result", { reqId: (reqRen.d as any).reqId, action: "rename_session", ok: true });
		const resRen = await app.next("agent.control.result");
		expect(resRen.re).toBe(idRen);

		const idCmp = app.send("agent.control", {
			agentId,
			action: "compact_conversations",
			conversationIds: ["11111111-1111-1111-1111-111111111111"],
		});
		const reqCmp = await agent.next("agent.control");
		expect(reqCmp.d).toMatchObject({
			action: "compact_conversations",
			conversationIds: ["11111111-1111-1111-1111-111111111111"],
		});
		agent.send("agent.control.result", { reqId: (reqCmp.d as any).reqId, action: "compact_conversations", ok: true });
		const resCmp = await app.next("agent.control.result");
		expect(resCmp.re).toBe(idCmp);

		const idBad = app.send("agent.control", { agentId, action: "set_effort" });
		const errBad = await app.next("error");
		expect(errBad.re).toBe(idBad);
		expect(errBad.d).toMatchObject({ code: "bad_request" });

		agent.close();
		app.close();
	});

	it("routes get_profile_editor and save_profile, validates required params, and strips confirmation bypass on save_profile", async () => {
		const m = await pairMachine(t);
		const d = await pairDevice(t);
		const { client: agent, agentId } = await connectAgent(t, m);
		const { client: app } = await connectApp(t, d);

		// 1) get_profile_editor round-trip including reasoning & thinkingLevelMap
		const idEd = app.send("agent.control", { agentId, action: "get_profile_editor" });
		const reqEd = await agent.next("agent.control");
		expect(reqEd.d).toMatchObject({ deviceId: d.deviceId, action: "get_profile_editor" });
		agent.send("agent.control.result", {
			reqId: (reqEd.d as any).reqId,
			ok: true,
			action: "get_profile_editor",
			profileEditor: {
				canEdit: true,
				profiles: { default: { default: { model: "anthropic/claude-sonnet-4-5" } } },
				active: "default",
				binding: { session: "default", default: "default", repo: null },
				agentDefinitions: [{ name: "explorer", job: "Explore" }],
				models: [
					{
						provider: "anthropic",
						id: "claude-sonnet-4-5",
						name: "Claude Sonnet 4.5",
						reasoning: true,
						thinkingLevelMap: { low: "low", high: "high" },
					},
				],
				revision: "rev-1",
			},
		});
		const resEd = await app.next((e) => e.t === "agent.control.result" && e.re === idEd);
		expect((resEd.d as any).profileEditor.models[0].thinkingLevelMap).toEqual({ low: "low", high: "high" });
		expect((resEd.d as any).profileEditor.canEdit).toBe(true);

		// 2) save_profile forwards profile, profileDraft, profileBase and NEVER forwards confirmation bypass
		const draft = {
			config: { default: { model: "anthropic/claude-sonnet-4-5", thinking: "medium" } },
			orchestratorMode: "guided",
			controlledEngineering: true,
		};
		const base = { revision: "rev-1" };
		const idSave = app.send("agent.control", {
			agentId,
			action: "save_profile",
			profile: "  fast-local  ",
			profileDraft: draft,
			profileBase: base,
			confirmation: "bypass-attempt",
		});
		const reqSave = await agent.next("agent.control");
		expect(reqSave.d).toMatchObject({
			deviceId: d.deviceId,
			action: "save_profile",
			profile: "fast-local",
			profileDraft: draft,
			profileBase: base,
		});
		expect((reqSave.d as any).confirmation).toBeUndefined();

		agent.send("agent.control.result", {
			reqId: (reqSave.d as any).reqId,
			ok: true,
			action: "save_profile",
			profileSave: {
				profile: "fast-local",
				status: "stale",
				notes: [{ level: "warning", text: "Profile changed on desktop" }],
			},
		});
		const resSave = await app.next((e) => e.t === "agent.control.result" && e.re === idSave);
		expect((resSave.d as any).profileSave).toEqual({
			profile: "fast-local",
			status: "stale",
			notes: [{ level: "warning", text: "Profile changed on desktop" }],
		});

		// 3) Validation rejects save_profile missing profile or profileDraft
		const idMissingProfile = app.send("agent.control", {
			agentId,
			action: "save_profile",
			profileDraft: draft,
		});
		expect((await app.next((e) => e.re === idMissingProfile)).d).toMatchObject({ code: "bad_request" });

		const idMissingDraft = app.send("agent.control", {
			agentId,
			action: "save_profile",
			profile: "fast-local",
		});
		expect((await app.next((e) => e.re === idMissingDraft)).d).toMatchObject({ code: "bad_request" });

		agent.close();
		app.close();
	});
});
