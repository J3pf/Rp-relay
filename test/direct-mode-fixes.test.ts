import { carriesSealedText, validateMessage } from "@j3pf/rp-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig, SINGLE_HOST_DEFAULT_DIRECT_PING_MS } from "../src/config.js";
import { cleanup, connectAgent, connectApp, pairDevice, pairMachine, startRelay, type TestRelay } from "./helpers.js";

const FAKE_PUBKEY =
	"MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE7EZic8I0iJHYpl1T5T2eHtlec81kPn5VBrAZt-WitzuQOyBwPfOUYzeg4buwJi16RUaNVkWYUbfnTvMqnXXG3w";

describe("Direct Mode P0 fixes (Rp-relay)", () => {
	describe("single-host directPingMs default", () => {
		it("defaults directPingMs to 45s in single-host profile to survive tunnel idle timeouts", () => {
			const cfg = parseConfig({ profile: "single-host" }, {});
			expect(cfg.limits.directPingMs).toBe(SINGLE_HOST_DEFAULT_DIRECT_PING_MS);
			expect(cfg.limits.directPingMs).toBe(45_000);
		});

		it("preserves explicit limits.directPingMs and RP_DIRECT_PING_MS in single-host profile", () => {
			const explicit = parseConfig({ profile: "single-host", limits: { directPingMs: 25_000 } }, {});
			expect(explicit.limits.directPingMs).toBe(25_000);

			const viaEnv = parseConfig({ profile: "single-host" }, { RP_DIRECT_PING_MS: "60000" });
			expect(viaEnv.limits.directPingMs).toBe(60_000);
		});

		it("keeps 300s default in full/VPS profile", () => {
			const cfg = parseConfig({}, {});
			expect(cfg.limits.directPingMs).toBe(300_000);
		});
	});

	describe("Question SealedText schema compatibility", () => {
		it("accepts sealed boxes on questions[].question, questions[].header, and questions[].options[].label", () => {
			const box = {
				s: 1 as const,
				k: "0123456789abcdef012345",
				n: "AAAAAAAAAAAAAAAA",
				c: "BBBBBBBBBBBBBBBBBBBBBB",
			};
			const res = validateMessage("up", {
				v: 1,
				t: "prompt.open",
				d: {
					promptId: "01JA0000000000000000000P01",
					kind: "questionnaire",
					category: "question",
					title: box,
					questions: [
						{
							question: box,
							header: box,
							options: [{ id: "0", label: box }],
						},
					],
					sealedFor: "01JA0000000000000000000D01",
				},
			});
			expect(res.ok).toBe(true);
		});

		it("detects sealed boxes in questions[].question and questions[].header via carriesSealedText", () => {
			const box = {
				s: 1 as const,
				k: "0123456789abcdef012345",
				n: "AAAAAAAAAAAAAAAA",
				c: "BBBBBBBBBBBBBBBBBBBBBB",
			};
			expect(carriesSealedText({ title: "Clear", questions: [{ question: box, options: [{ label: "Yes" }] }] })).toBe(
				true,
			);
			expect(
				carriesSealedText({
					title: "Clear",
					questions: [{ question: "Clear?", header: box, options: [{ label: "Yes" }] }],
				}),
			).toBe(true);
			expect(
				carriesSealedText({
					title: "Clear",
					questions: [{ question: "Clear?", header: "Clear", options: [{ label: "Yes" }] }],
				}),
			).toBe(false);
		});
	});

	describe("agent.devices.update live broadcast on device pair & revoke", () => {
		let t: TestRelay;
		beforeEach(async () => {
			t = await startRelay();
		});
		afterEach(async () => {
			await t.stop();
			cleanup(t);
		});

		it("broadcasts agent.devices.update to connected agents when a pubkey device pairs and when it is revoked", async () => {
			const machine = await pairMachine(t);
			const agent = await connectAgent(t, machine);

			// Initially zero devices with pubkey were paired before agent connected.
			const { code } = t.relay.ctx.pairing.createCode("device", null);
			const pairRes = await fetch(`${t.relay.baseUrl}/v1/pair/device`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ code, name: "Pixel 9", pubkey: FAKE_PUBKEY }),
			});
			expect(pairRes.status).toBe(200);
			const paired = (await pairRes.json()) as { deviceId: string };

			const pairedUpdate = await agent.client.next((env) => env.t === "agent.devices.update");
			expect(pairedUpdate.d).toEqual({
				devices: [{ deviceId: paired.deviceId, pubkey: FAKE_PUBKEY, caps: ["enc1"] }],
			});

			// Revoking the device immediately broadcasts an empty directory to connected agents.
			expect(t.relay.ctx.entities.revokeDevice(paired.deviceId)).toBe(true);
			const revokedUpdate = await agent.client.next((env) => env.t === "agent.devices.update");
			expect(revokedUpdate.d).toEqual({ devices: [] });
		});

		it("projects sealed openPrompts per viewer in app.welcome, stripping push[] and redacting for non-recipients", async () => {
			const machine = await pairMachine(t);
			const deviceA = await pairDevice(t, "Phone A");
			const deviceB = await pairDevice(t, "Phone B");
			const agent = await connectAgent(t, machine);

			const box = {
				s: 1 as const,
				k: "0123456789abcdef012345",
				n: "AAAAAAAAAAAAAAAA",
				c: "BBBBBBBBBBBBBBBBBBBBBB",
			};
			agent.client.send("prompt.open", {
				promptId: "01JA0000000000000000000P99",
				kind: "confirm",
				category: "permission",
				title: box,
				message: box,
				options: [{ id: "yes", label: box }],
				sealedFor: deviceA.deviceId,
				push: [{ deviceId: deviceA.deviceId, body: box }],
			});
			// Wait deterministically until the relay has persisted the prompt.
			for (let i = 0; i < 50 && !t.relay.ctx.repos.prompts.get("01JA0000000000000000000P99"); i++) {
				await new Promise((r) => setTimeout(r, 10));
			}
			expect(t.relay.ctx.repos.prompts.get("01JA0000000000000000000P99")).toBeTruthy();

			// Recipient device with enc1 receives sealed content (and push[] stripped).
			const appA = await connectApp(t, deviceA, "foreground", ["enc1"]);
			const openA = (appA.welcome.d as { openPrompts: Record<string, unknown>[] }).openPrompts;
			expect(openA).toHaveLength(1);
			expect(openA[0]?.title).toEqual(box);
			expect(openA[0]?.push).toBeUndefined();

			// Another enc1 device must receive redacted content-free prompt (no unopenable ciphertext).
			const appB = await connectApp(t, deviceB, "foreground", ["enc1"]);
			const openB = (appB.welcome.d as { openPrompts: Record<string, unknown>[] }).openPrompts;
			expect(openB).toHaveLength(1);
			expect(openB[0]?.redacted).toBe(true);
			expect(typeof openB[0]?.title).toBe("string");
			expect(openB[0]?.options).toEqual([]);
			expect(openB[0]?.push).toBeUndefined();

			// Same recipient device without enc1 cap must also receive redacted prompt.
			const appAPlain = await connectApp(t, deviceA);
			const openAPlain = (appAPlain.welcome.d as { openPrompts: Record<string, unknown>[] }).openPrompts;
			expect(openAPlain).toHaveLength(1);
			expect(openAPlain[0]?.redacted).toBe(true);
			expect(typeof openAPlain[0]?.title).toBe("string");
		});
	});
});
