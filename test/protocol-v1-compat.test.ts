import { MIN_PROTOCOL_VERSION, PROTOCOL_VERSION } from "@j3pf/rp-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, cleanup, helloBody, pairDevice, pairMachine, startRelay, type TestRelay } from "./helpers.js";

/**
 * Compatibilidad v1 (PROTOCOLO-V2 §11, PROTOCOLO §3.3): el relay habla la versión actual (v2) y sigue
 * aceptando la anterior (v1). Un móvil ya emparejado con la app v1 no puede romperse al actualizar el relay.
 */
describe("compatibilidad de protocolo", () => {
	let t: TestRelay;
	beforeAll(async () => {
		t = await startRelay();
	});
	afterAll(async () => {
		await t.stop();
		cleanup(t);
	});

	it("habla v2 y sigue aceptando v1", () => {
		expect(PROTOCOL_VERSION).toBe(2);
		expect(MIN_PROTOCOL_VERSION).toBe(1);
	});

	it("acepta un agent.hello con v:1 y lo deja trabajar", async () => {
		const m = await pairMachine(t);
		const hello = helloBody(m.machineId);
		const c = await Client.connect(`${t.ws}/ws/agent`, m.machineToken);
		c.raw(JSON.stringify({ v: 1, t: "agent.hello", ts: Date.now(), d: hello }));
		const witness = await c.next("agent.welcome");
		expect(witness.t).toBe("agent.welcome");
		// El sobre en el cable se queda en v1: v2 es una capacidad negociada, no un número en cada frame.
		expect(witness.v).toBe(1);

		c.send("agent.snapshot", { epoch: hello.epoch, seq: 0, entries: [], truncated: false });
		await c.never("error");
		expect(c.closed).toBeNull();
		c.close();
	});

	it("acepta un app.hello con v:1 y le entrega el saludo", async () => {
		const d = await pairDevice(t);
		const a = await Client.connect(`${t.ws}/ws/app`, d.deviceToken);
		a.raw(
			JSON.stringify({
				v: 1,
				t: "app.hello",
				ts: Date.now(),
				d: { deviceId: d.deviceId, app: { version: "0.1.0" }, subscriptions: "all" },
			}),
		);
		const welcome = await a.next("app.welcome");
		expect(welcome.t).toBe("app.welcome");
		expect(welcome.v).toBe(1);
		a.close();
	});
});
