import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	b64urlDecode,
	b64urlEncode,
	carriesSealedText,
	deriveContentKey,
	exportIdentity,
	generateIdentity,
	hasSealed,
	importIdentity,
	isSealed,
	keyIdOf,
	newMessageId,
	openJson,
	openText,
	Sealed,
	sealedAad,
	sealJson,
	sealText,
	validateSchema,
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

	it("rechaza IVs != 12 B, UTF-8 inválido, base64url malformado y Sealed.c inválido (S3)", async () => {
		const { deviceKey, machineKey } = await pair();
		const aad = sealedAad("a", T, "m1");

		// Sealed.c schema rejects non-base64url and <22 chars
		expect(validateSchema(Sealed, { s: 1, k: "A".repeat(22), n: "A".repeat(16), c: "!!!! not b64 !!!!" }).ok).toBe(
			false,
		);
		expect(validateSchema(Sealed, { s: 1, k: "A".repeat(22), n: "A".repeat(16), c: "shortciphertext" }).ok).toBe(false);

		// Strict b64urlDecode rejects standard base64 chars and whitespace
		expect(() => b64urlDecode("abc+def=")).toThrow();
		expect(() => b64urlDecode("abc/def")).toThrow();
		expect(() => b64urlDecode("abcd efgh")).toThrow();

		// Non-12-byte IV must be rejected even if WebCrypto AES-GCM accepts it
		const non12Iv = new Uint8Array(16).fill(1);
		const rawCt = new Uint8Array(
			await crypto.subtle.encrypt(
				{ name: "AES-GCM", iv: non12Iv, additionalData: aad as BufferSource },
				deviceKey,
				new TextEncoder().encode("secret"),
			),
		);
		expect(
			await openText(machineKey, { s: 1, k: "A".repeat(22), n: b64urlEncode(non12Iv), c: b64urlEncode(rawCt) }, aad),
		).toBeNull();

		// Invalid UTF-8 plaintext must be rejected (fatal: true)
		const goodIv = crypto.getRandomValues(new Uint8Array(12));
		const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0xfd]);
		const badUtf8Ct = new Uint8Array(
			await crypto.subtle.encrypt(
				{ name: "AES-GCM", iv: goodIv, additionalData: aad as BufferSource },
				deviceKey,
				invalidUtf8,
			),
		);
		expect(
			await openText(machineKey, { s: 1, k: "A".repeat(22), n: b64urlEncode(goodIv), c: b64urlEncode(badUtf8Ct) }, aad),
		).toBeNull();

		// Short ciphertext (<16 bytes, i.e., shorter than GCM tag) must be rejected
		const shortCt = b64urlEncode(new Uint8Array(12).fill(5));
		expect(
			await openText(machineKey, { s: 1, k: "A".repeat(22), n: b64urlEncode(goodIv), c: shortCt }, aad),
		).toBeNull();
	});

	it("protege isSealed, hasSealed contra ciclos/profundidad, carriesSealedText con null y newMessageId (S3)", () => {
		const arrWithProps = Object.assign([], { s: 1, k: "A".repeat(22), n: "n".repeat(16), c: "x".repeat(24) });
		expect(isSealed(arrWithProps)).toBe(false);

		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		expect(() => hasSealed(cyclic)).not.toThrow();
		expect(hasSealed(cyclic)).toBe(false);

		let deep: Record<string, unknown> = {
			leaf: { s: 1, k: "A".repeat(22), n: "n".repeat(16), c: "x".repeat(24) },
		};
		for (let i = 0; i < 40; i++) deep = { nested: deep };
		expect(() => hasSealed(deep)).not.toThrow();
		expect(hasSealed(deep)).toBe(false);

		expect(
			carriesSealedText({
				title: "plain",
				options: null,
				questions: [{ question: "q", options: null as unknown as { label?: unknown }[] }],
				sealedViews: null,
			}),
		).toBe(false);

		const negId = newMessageId(-500);
		expect(negId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
		const floatId = newMessageId(1700000000000.75);
		expect(floatId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
	});

	it("verifica el vector determinista cross-repo e2e-vector.json (S4)", async () => {
		const vectorPath = join(
			dirname(fileURLToPath(import.meta.url)),
			"..",
			"packages",
			"protocol",
			"fixtures",
			"e2e-vector.json",
		);
		const vec = JSON.parse(readFileSync(vectorPath, "utf8")) as {
			device: { secretJwkB64Url: string; pubkey: string; keyId: string };
			machine: { secretJwkB64Url: string; pubkey: string; keyId: string };
			t: string;
			id: string;
			aadB64Url: string;
			plaintext: string;
			sealed: { s: 1; k: string; n: string; c: string };
		};
		const device = await importIdentity(vec.device.secretJwkB64Url);
		const machine = await importIdentity(vec.machine.secretJwkB64Url);
		expect(device.pubkey).toBe(vec.device.pubkey);
		expect(device.keyId).toBe(vec.device.keyId);
		expect(await keyIdOf(vec.device.pubkey)).toBe(vec.device.keyId);
		expect(machine.pubkey).toBe(vec.machine.pubkey);
		expect(machine.keyId).toBe(vec.machine.keyId);
		const aad = sealedAad(vec.device.keyId, vec.t, vec.id);
		expect(b64urlEncode(aad)).toBe(vec.aadB64Url);
		const machineKey = await deriveContentKey(machine, vec.device.pubkey);
		const deviceKey = await deriveContentKey(device, vec.machine.pubkey);
		expect(await openText(machineKey, vec.sealed, aad)).toBe(vec.plaintext);
		expect(await openText(deviceKey, vec.sealed, aad)).toBe(vec.plaintext);
	});
});
