import { carriesSealedText, validateMessage } from "@j3pf/rp-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig, SINGLE_HOST_DEFAULT_DIRECT_PING_MS } from "../src/config.js";
import { cleanup, connectAgent, pairMachine, startRelay, type TestRelay } from "./helpers.js";

const FAKE_PUBKEY =
	"MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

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
	});
});
