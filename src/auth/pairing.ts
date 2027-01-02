import { createPublicKey } from "node:crypto";
import { b64urlDecode } from "@j3pf/rp-protocol";
import type { Logger } from "pino";
import { ulid } from "ulid";
import type { Repos } from "../db/repos/index.js";
import { RelayError } from "../util/errors.js";
import { MINUTE } from "../util/time.js";
import { hashToken, newPairingCode, newPushKey, newToken, normalizeCode } from "./tokens.js";

export const PAIRING_TTL_MS = 10 * MINUTE;

function assertValidP256Pubkey(pubkey: string): void {
	let der: Buffer;
	try {
		der = Buffer.from(b64urlDecode(pubkey));
	} catch {
		throw new RelayError("bad_request", "clave pública inválida");
	}
	try {
		const key = createPublicKey({ key: der, format: "der", type: "spki" });
		if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
			throw new RelayError("bad_request", "clave pública inválida: se requiere EC P-256 (SPKI DER)");
		}
	} catch (err) {
		if (err instanceof RelayError) throw err;
		throw new RelayError("bad_request", "clave pública inválida: se requiere EC P-256 (SPKI DER)");
	}
}

export class PairingService {
	constructor(
		private repos: Repos,
		private relayName: string,
		private onDevicesChanged?: () => void,
		private onMachinePaired?: (machineId: string) => void,
		private log?: Logger,
	) {}

	createCode(
		kind: "device" | "machine",
		createdBy: string | null,
		meta?: { name?: string; context?: string },
		ttlMs = PAIRING_TTL_MS,
	) {
		const code = newPairingCode();
		const expiresAt = Date.now() + ttlMs;
		const normalizedMeta = meta
			? {
					...(meta.name?.trim() ? { name: meta.name.trim() } : {}),
					...(meta.context?.trim() ? { context: meta.context.trim() } : {}),
				}
			: undefined;
		const metaToStore = normalizedMeta && Object.keys(normalizedMeta).length > 0 ? normalizedMeta : undefined;
		this.repos.pairing.insert({ codeHash: hashToken(code), kind, expiresAt, createdBy, meta: metaToStore });
		this.log?.info(
			{ audit: "pair.code_created", kind, createdBy: createdBy ?? "system", expiresAt },
			"pairing code created",
		);
		return { code, expiresAt };
	}

	pairDevice(req: { code: string; name: string; fcmToken?: string | null; pubkey?: string }) {
		if (req.pubkey !== undefined) {
			try {
				assertValidP256Pubkey(req.pubkey);
			} catch (err) {
				this.log?.warn({ audit: "pair.device_failed", reason: "invalid_pubkey" }, "device pairing failed");
				throw err;
			}
		}
		const deviceId = ulid();
		const deviceToken = newToken("device");
		const pushKey = newPushKey();
		const now = Date.now();
		const paired = this.repos.db.transaction(() => {
			const row = this.repos.pairing.consume(hashToken(normalizeCode(req.code)), "device", now);
			if (!row) return false;
			this.repos.devices.insert({
				id: deviceId,
				name: req.name,
				tokenHash: hashToken(deviceToken),
				pushKey,
				fcmToken: req.fcmToken ?? null,
				pubkey: req.pubkey ?? null,
				now,
			});
			return true;
		})();
		if (!paired) {
			this.log?.warn({ audit: "pair.device_failed", reason: "invalid_code" }, "device pairing failed");
			throw new RelayError("unauthorized", "código de emparejamiento inválido, usado o caducado");
		}
		this.log?.info({ audit: "pair.device_succeeded", deviceId, hasPubkey: Boolean(req.pubkey) }, "device paired");
		if (req.pubkey) this.onDevicesChanged?.();
		return {
			deviceId,
			deviceToken,
			pushKey: pushKey.toString("base64"),
			relayName: this.relayName,
			relayId: this.repos.meta.relayId(),
		};
	}

	pairMachine(req: { code: string; hostname: string; name?: string; context?: string; pubkey?: string }) {
		if (req.pubkey !== undefined) {
			try {
				assertValidP256Pubkey(req.pubkey);
			} catch (err) {
				this.log?.warn({ audit: "pair.machine_failed", reason: "invalid_pubkey" }, "machine pairing failed");
				throw err;
			}
		}
		const machineId = ulid();
		const machineToken = newToken("machine");
		const now = Date.now();
		const paired = this.repos.db.transaction(() => {
			const row = this.repos.pairing.consume(hashToken(normalizeCode(req.code)), "machine", now);
			if (!row) return false;
			let meta: { name?: string; context?: string } = {};
			if (row.meta) {
				try {
					const parsed = JSON.parse(row.meta);
					if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
						meta = parsed as { name?: string; context?: string };
					}
				} catch {
					meta = {};
				}
			}
			const name = req.name?.trim() || meta.name?.trim() || req.hostname.trim() || req.hostname;
			const context = req.context?.trim() || meta.context?.trim() || "personal";
			this.repos.machines.insert({
				id: machineId,
				name,
				hostname: req.hostname,
				tokenHash: hashToken(machineToken),
				context,
				pubkey: req.pubkey ?? null,
				now,
			});
			return true;
		})();
		if (!paired) {
			this.log?.warn({ audit: "pair.machine_failed", reason: "invalid_code" }, "machine pairing failed");
			throw new RelayError("unauthorized", "código de emparejamiento inválido, usado o caducado");
		}
		this.log?.info({ audit: "pair.machine_succeeded", machineId, hasPubkey: Boolean(req.pubkey) }, "machine paired");
		this.onMachinePaired?.(machineId);
		return { machineId, machineToken, relayId: this.repos.meta.relayId() };
	}
}
