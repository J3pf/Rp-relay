import { type Static, Type } from "@sinclair/typebox";

/**
 * Cifrado de extremo a extremo (PROTOCOLO-V2.md).
 *
 * Este módulo es el contrato ejecutable: esquemas, derivación y sellado. Relay y plugin lo usan tal cual
 * vía `@j3pf/rp-protocol`; la app replica la misma derivación en Kotlin contra los fixtures.
 *
 * Sólo se usan primitivas disponibles en WebCrypto (Node ≥ 22 y navegadores): ECDH P-256, HKDF-SHA256
 * y AES-256-GCM. Nada de `node:crypto`, para que el paquete siga siendo portable.
 */

/** Identificador de clave: 22 caracteres de base64url(SHA-256(SPKI DER)). */
export const KeyId = Type.String({ pattern: "^[A-Za-z0-9_-]{22}$" });

/** Clave pública P-256 en SPKI DER, base64url sin padding. */
export const PubKey = Type.String({ pattern: "^[A-Za-z0-9_-]{75,200}$" });

/** Valor sellado que sustituye a un texto en claro (PROTOCOLO-V2.md §3). */
export const Sealed = Type.Object({
	s: Type.Literal(1),
	k: KeyId,
	n: Type.String({ pattern: "^[A-Za-z0-9_-]{16}$" }),
	c: Type.String({ pattern: "^[A-Za-z0-9_-]{22,}$", maxLength: 1_048_576 }),
});
export type Sealed = Static<typeof Sealed>;

/** Campo que admite texto en claro (v1) o texto sellado (v2). */
export const SealedText = Type.Union([Type.String(), Sealed]);
export type SealedText = Static<typeof SealedText>;

/** Capacidades anunciadas por agentes y apps (PROTOCOLO-V2.md §6). */
export const Capability = Type.Union([Type.Literal("enc1"), Type.String({ minLength: 1, maxLength: 32 })]);
export const Caps = Type.Array(Capability, { maxItems: 16 });
export type Caps = Static<typeof Caps>;

/** Capacidad que habilita el contenido sellado. */
export const CAP_ENC = "enc1";

/** `info` fija de la derivación; cambiarla invalida todas las claves existentes. */
const HKDF_INFO = "rp-e2e-v1";

const B64URL_RE = /^[A-Za-z0-9_-]*$/;
const HAS_SEALED_MAX_DEPTH = 32;

export function isSealed(value: unknown): value is Sealed {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		(value as { s?: unknown }).s === 1 &&
		typeof (value as { k?: unknown }).k === "string" &&
		typeof (value as { n?: unknown }).n === "string" &&
		typeof (value as { c?: unknown }).c === "string"
	);
}

/** `true` si al menos un campo del cuerpo viaja como valor sellado. */
export function hasSealed(value: unknown, maxDepth = HAS_SEALED_MAX_DEPTH): boolean {
	const seen = new WeakSet<object>();
	const visit = (node: unknown, depth: number): boolean => {
		if (isSealed(node)) return true;
		if (depth >= maxDepth || typeof node !== "object" || node === null) return false;
		if (seen.has(node)) return false;
		seen.add(node);
		if (Array.isArray(node)) {
			for (const item of node) if (visit(item, depth + 1)) return true;
			return false;
		}
		for (const item of Object.values(node)) if (visit(item, depth + 1)) return true;
		return false;
	};
	return visit(value, 0);
}

// ---------------------------------------------------------------------------
// base64url sin dependencias del entorno
// ---------------------------------------------------------------------------

export function b64urlEncode(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(text: string): Uint8Array {
	if (!B64URL_RE.test(text) || text.length % 4 === 1) {
		throw new Error("base64url inválido");
	}
	const normalized = text.replace(/-/g, "+").replace(/_/g, "/");
	const padding = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
	const binary = atob(normalized + padding);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

// ---------------------------------------------------------------------------
// AAD: vincula el ciphertext a su tipo, a su id y a su emisor
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();

/**
 * AAD exacta del contrato: `keyIdEmisor || 0x00 || t || 0x00 || (id ?? "")`.
 * Impide reutilizar un ciphertext en otro mensaje, otro tipo o en sentido contrario.
 */
export function sealedAad(from: string, t: string, id?: string | null): Uint8Array {
	const head = encoder.encode(`${from}\u0000${t}\u0000`);
	const tail = encoder.encode(id ?? "");
	const out = new Uint8Array(head.length + tail.length);
	out.set(head, 0);
	out.set(tail, head.length);
	return out;
}

// ---------------------------------------------------------------------------
// Identidades y derivación de clave
// ---------------------------------------------------------------------------

export interface Identity {
	/** Clave privada P-256 no extraíble en la práctica: no se serializa aquí. */
	privateKey: CryptoKey;
	/** SPKI DER base64url. */
	pubkey: string;
	keyId: string;
}

const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;

/** WebCrypto sólo acepta vistas respaldadas por `ArrayBuffer`; TS 5.7 tipa `Uint8Array` como genérico. */
const bs = (bytes: Uint8Array | ArrayBuffer): BufferSource => bytes as unknown as BufferSource;

export async function generateIdentity(): Promise<Identity> {
	const pair = await crypto.subtle.generateKey(ECDH, true, ["deriveBits"]);
	const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
	const pubkey = b64urlEncode(spki);
	return { privateKey: pair.privateKey, pubkey, keyId: await keyIdOf(pubkey) };
}

export async function keyIdOf(pubkey: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bs(b64urlDecode(pubkey))));
	return b64urlEncode(digest).slice(0, 22);
}

/** Importa una identidad persistida (JWK de la privada, base64url). */
export async function importIdentity(secret: string): Promise<Identity> {
	const jwk = JSON.parse(new TextDecoder().decode(b64urlDecode(secret))) as JsonWebKey;
	const privateKey = await crypto.subtle.importKey("jwk", jwk, ECDH, true, ["deriveBits"]);
	const { d: _privatePart, ...publicJwk } = jwk;
	const publicKey = await crypto.subtle.importKey("jwk", publicJwk, ECDH, true, []);
	const spki = new Uint8Array(await crypto.subtle.exportKey("spki", publicKey));
	const pubkey = b64urlEncode(spki);
	return { privateKey, pubkey, keyId: await keyIdOf(pubkey) };
}

export async function exportIdentity(identity: Identity): Promise<string> {
	const jwk = await crypto.subtle.exportKey("jwk", identity.privateKey);
	return b64urlEncode(encoder.encode(JSON.stringify(jwk)));
}

/**
 * Deriva la clave de contenido de un par (dispositivo, máquina):
 * `HKDF-SHA256(ikm = ECDH, salt = SHA-256(keyIdA || keyIdB ordenados), info = "rp-e2e-v1", L = 32)`.
 */
export async function deriveContentKey(identity: Identity, peerPubkey: string): Promise<CryptoKey> {
	const peerKey = await crypto.subtle.importKey("spki", bs(b64urlDecode(peerPubkey)), ECDH, false, []);
	const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: peerKey }, identity.privateKey, 256);
	const peerKeyId = await keyIdOf(peerPubkey);
	const ordered = [identity.keyId, peerKeyId].sort().join("");
	const salt = new Uint8Array(await crypto.subtle.digest("SHA-256", bs(encoder.encode(ordered))));
	const hkdfKey = await crypto.subtle.importKey("raw", bs(shared), "HKDF", false, ["deriveBits"]);
	const bits = await crypto.subtle.deriveBits(
		{ name: "HKDF", hash: "SHA-256", salt: bs(salt), info: bs(encoder.encode(HKDF_INFO)) },
		hkdfKey,
		256,
	);
	return crypto.subtle.importKey("raw", bs(bits), { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

// ---------------------------------------------------------------------------
// Sellado
// ---------------------------------------------------------------------------

/** Sella un texto con la clave del par y devuelve el objeto `Sealed` del contrato. */
export async function sealText(key: CryptoKey, keyId: string, plain: string, aad: Uint8Array): Promise<Sealed> {
	const nonce = crypto.getRandomValues(new Uint8Array(12));
	const ciphertext = new Uint8Array(
		await crypto.subtle.encrypt(
			{ name: "AES-GCM", iv: bs(nonce), additionalData: bs(aad) },
			key,
			encoder.encode(plain),
		),
	);
	return { s: 1, k: keyId, n: b64urlEncode(nonce), c: b64urlEncode(ciphertext) };
}

/**
 * Abre un campo que puede venir en claro (v1) o sellado (v2).
 * Devuelve `null` si la autenticación falla: el llamante debe descartar el mensaje, nunca mostrar vacío.
 */
export async function openText(key: CryptoKey, value: SealedText, aad: Uint8Array): Promise<string | null> {
	if (typeof value === "string") return value;
	if (!isSealed(value)) return null;
	try {
		const iv = b64urlDecode(value.n);
		const ct = b64urlDecode(value.c);
		if (iv.byteLength !== 12 || ct.byteLength < 16) return null;
		const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bs(iv), additionalData: bs(aad) }, key, bs(ct));
		return new TextDecoder("utf-8", { fatal: true }).decode(plain);
	} catch {
		return null;
	}
}

/** Sella cualquier valor serializable (opciones, adjuntos) como un único texto cifrado. */
export async function sealJson<T>(key: CryptoKey, keyId: string, value: T, aad: Uint8Array): Promise<Sealed> {
	return sealText(key, keyId, JSON.stringify(value), aad);
}

export async function openJson<T = unknown>(key: CryptoKey, value: SealedText, aad: Uint8Array): Promise<T | null> {
	const plain = await openText(key, value, aad);
	if (plain === null) return null;
	try {
		return JSON.parse(plain) as T;
	} catch {
		return null;
	}
}

/** Checks whether a prompt payload carries any sealed field across title, message, context, options, questions, or sealedViews. */
export function carriesSealedText(payload: {
	title?: unknown;
	message?: unknown;
	context?: {
		happening?: unknown;
		done?: unknown;
		risk?: unknown;
		recommendation?: unknown;
		ifUnanswered?: unknown;
	} | null;
	options?: { label?: unknown }[] | null;
	questions?: { question?: unknown; header?: unknown; options?: { label?: unknown }[] | null }[] | null;
	sealedViews?: unknown[] | null;
}): boolean {
	if (Array.isArray(payload.sealedViews) && payload.sealedViews.length > 0) return true;
	if (isSealed(payload.title) || isSealed(payload.message)) return true;
	if (payload.context && typeof payload.context === "object") {
		const ctx = payload.context;
		if (
			isSealed(ctx.happening) ||
			isSealed(ctx.done) ||
			isSealed(ctx.risk) ||
			isSealed(ctx.recommendation) ||
			isSealed(ctx.ifUnanswered)
		) {
			return true;
		}
	}
	if (Array.isArray(payload.options) && payload.options.some((o) => isSealed(o?.label))) return true;
	return (
		Array.isArray(payload.questions) &&
		payload.questions.some(
			(q) =>
				isSealed(q?.question) ||
				isSealed(q?.header) ||
				(Array.isArray(q?.options) && q.options.some((o) => isSealed(o?.label))),
		)
	);
}
