import {
	b64urlDecode,
	b64urlEncode,
	deriveContentKey,
	exportIdentity,
	generateIdentity,
	hasSealed,
	importIdentity,
	isSealed,
	keyIdOf,
	openJson,
	openText,
	sealedAad,
	sealJson,
	sealText,
} from "@j3pf/rp-protocol";
import { describe, expect, it } from "vitest";

const T = "user.message";

async function pair() {
	const device = await generateIdentity();
	const machine = await generateIdentity();
	return {
		device,
		machine,
		deviceKey: await deriveContentKey(device, machine.pubkey),
		machineKey: await deriveContentKey(machine, device.pubkey),
	};
}

describe("e2e: identidades", () => {
	it("genera una clave P-256 con keyId de 22 caracteres base64url", async () => {
		const id = await generateIdentity();
		expect(id.pubkey).toMatch(/^[A-Za-z0-9_-]{75,200}$/);
		expect(id.keyId).toMatch(/^[A-Za-z0-9_-]{22}$/);
		expect(id.keyId).toBe(await keyIdOf(id.pubkey));
	});

	it("exporta e importa la misma identidad y conserva el keyId", async () => {
		const original = await generateIdentity();
		const restored = await importIdentity(await exportIdentity(original));
		expect(restored.pubkey).toBe(original.pubkey);
		expect(restored.keyId).toBe(original.keyId);
	});

	it("base64url va sin padding y es reversible", () => {
		const bytes = new Uint8Array([0, 1, 250, 251, 255]);
		const encoded = b64urlEncode(bytes);
		expect(encoded).not.toContain("=");
		expect(encoded).not.toContain("+");
		expect(encoded).not.toContain("/");
		expect([...b64urlDecode(encoded)]).toEqual([...bytes]);
	});
});

describe("e2e: derivación", () => {
	it("ambos lados derivan la misma clave de contenido", async () => {
		const { deviceKey, machineKey } = await pair();
		const aad = sealedAad("a", T, "m1");
		const sealed = await sealText(deviceKey, "A".repeat(22), "hola", aad);
		expect(await openText(machineKey, sealed, aad)).toBe("hola");
	});

	it("una clave distinta no abre el texto", async () => {
		const { deviceKey } = await pair();
		const other = await generateIdentity();
		const stranger = await deriveContentKey(other, (await generateIdentity()).pubkey);
		const aad = sealedAad("a", T, "m1");
		const sealed = await sealText(deviceKey, "A".repeat(22), "secreto", aad);
		expect(await openText(stranger, sealed, aad)).toBeNull();
	});
});

describe("e2e: sellado", () => {
	it("sella con nonce aleatorio por mensaje", async () => {
		const { deviceKey } = await pair();
		const aad = sealedAad("a", T, "m1");
		const one = await sealText(deviceKey, "A".repeat(22), "mismo texto", aad);
		const two = await sealText(deviceKey, "A".repeat(22), "mismo texto", aad);
		expect(one.n).not.toBe(two.n);
		expect(one.c).not.toBe(two.c);
	});

	it("el texto en claro v1 sigue pasando sin cambios", async () => {
		const { deviceKey } = await pair();
		expect(await openText(deviceKey, "texto v1", sealedAad("a", T))).toBe("texto v1");
	});

	it("rechaza ciphertext manipulado", async () => {
		const { deviceKey, machineKey } = await pair();
		const aad = sealedAad("a", T, "m1");
		const sealed = await sealText(deviceKey, "A".repeat(22), "integridad", aad);
		const tampered = { ...sealed, c: b64urlEncode(new Uint8Array(32).fill(7)) };
		expect(await openText(machineKey, tampered, aad)).toBeNull();
	});

	it("el AAD ata tipo, id y emisor: cambiar cualquiera de los tres falla", async () => {
		const { deviceKey, machineKey } = await pair();
		const sealed = await sealText(deviceKey, "A".repeat(22), "atado", sealedAad("a", T, "m1"));
		expect(await openText(machineKey, sealed, sealedAad("a", T, "m1"))).toBe("atado");
		expect(await openText(machineKey, sealed, sealedAad("a", T, "m2"))).toBeNull();
		expect(await openText(machineKey, sealed, sealedAad("a", "prompt.open", "m1"))).toBeNull();
		expect(await openText(machineKey, sealed, sealedAad("b", T, "m1"))).toBeNull();
		expect(await openText(machineKey, sealed, sealedAad("a", T))).toBeNull();
	});

	it("sella y abre estructuras, y detecta JSON corrupto", async () => {
		const { deviceKey, machineKey } = await pair();
		const aad = sealedAad("a", "prompt.open", "p1");
		const options = [{ id: "yes", label: "Sí" }];
		const sealed = await sealJson(deviceKey, "A".repeat(22), options, aad);
		expect(await openJson(machineKey, sealed, aad)).toEqual(options);
		expect(await openJson(machineKey, "no-json{", aad)).toBeNull();
	});
});

describe("e2e: detección de campos sellados", () => {
	it("isSealed sólo acepta la forma del contrato", () => {
		expect(isSealed({ s: 1, k: "A".repeat(22), n: "n".repeat(16), c: "ciphertext" })).toBe(true);
		expect(isSealed({ s: 2, k: "A".repeat(22), n: "n".repeat(16), c: "x" })).toBe(false);
		expect(isSealed("texto")).toBe(false);
		expect(isSealed(null)).toBe(false);
	});

	it("hasSealed recorre el cuerpo completo", () => {
		const sealed = { s: 1, k: "A".repeat(22), n: "n".repeat(16), c: "ciphertext" };
		expect(hasSealed({ text: sealed })).toBe(true);
		expect(hasSealed({ options: [{ label: sealed }] })).toBe(true);
		expect(hasSealed({ text: "claro" })).toBe(false);
	});
});
