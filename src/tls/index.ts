import { randomBytes, X509Certificate } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { createSecureContext } from "node:tls";
import type { Logger } from "pino";
import type { Config } from "../config.js";
import { DAY } from "../util/time.js";

export interface TlsMaterial {
	key: Buffer;
	cert: Buffer;
}

export const RENEW_BEFORE_DAYS = 30;

export function validateTlsPair(key: Buffer, cert: Buffer): boolean {
	try {
		createSecureContext({ key, cert });
		return true;
	} catch {
		return false;
	}
}

export function certExpiry(certPem: string | Buffer): number {
	return new X509Certificate(certPem).validToDate.getTime();
}

export function needsRenewal(certPem: string | Buffer | null, now = Date.now()): boolean {
	if (!certPem) return true;
	try {
		return certExpiry(certPem) - now < RENEW_BEFORE_DAYS * DAY;
	} catch {
		return true;
	}
}

type TlsConfig = NonNullable<Config["tls"]>;
export const isFileTls = (t: TlsConfig): t is { cert: string; key: string } => "cert" in t;

const hasControlChar = (s: string): boolean => {
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c < 0x20 || c === 0x7f) return true;
	}
	return false;
};

/** Servidor HTTP-01 de ACME en el puerto 80; el resto de peticiones se redirige a HTTPS. */
export class AcmeChallengeServer {
	private tokens = new Map<string, string>();
	private server: Server | null = null;
	private readonly baseUrl: URL | null;
	constructor(
		publicUrl: string,
		private log: Logger,
	) {
		let parsed: URL | null = null;
		try {
			const candidate = new URL(publicUrl);
			if (candidate.protocol === "http:" || candidate.protocol === "https:") {
				parsed = candidate;
			} else {
				this.log.warn({ publicUrl }, "publicUrl de ACME con esquema inválido; se desactiva la redirección HTTP");
			}
		} catch {
			this.log.warn({ publicUrl }, "publicUrl de ACME inválida; se desactiva la redirección HTTP");
		}
		this.baseUrl = parsed;
	}
	set(token: string, keyAuth: string): void {
		this.tokens.set(token, keyAuth);
	}
	remove(token: string): void {
		this.tokens.delete(token);
	}
	async listen(port: number, host = "0.0.0.0"): Promise<number> {
		this.server = createServer((req, res) => {
			const rawUrl = req.url ?? "/";
			if (rawUrl.length > 2048 || hasControlChar(rawUrl)) {
				res.writeHead(400, { "Content-Type": "text/plain" }).end("bad request");
				return;
			}
			const m = /^\/\.well-known\/acme-challenge\/([\w-]+)$/.exec(rawUrl);
			const ka = m ? this.tokens.get(m[1]!) : undefined;
			if (ka) {
				res.writeHead(200, { "Content-Type": "text/plain" }).end(ka);
				return;
			}
			if (!this.baseUrl) {
				res.writeHead(404, { "Content-Type": "text/plain" }).end("not found");
				return;
			}
			const parsed = new URL(this.baseUrl.href);
			const safePath = rawUrl.replace(/^\/+/, "/");
			const qIdx = safePath.indexOf("?");
			if (qIdx >= 0) {
				parsed.pathname = safePath.slice(0, qIdx) || "/";
				parsed.search = safePath.slice(qIdx);
			} else {
				parsed.pathname = safePath;
				parsed.search = "";
			}
			res.writeHead(301, { Location: parsed.toString() }).end();
		});
		await new Promise<void>((resolve, reject) => {
			const onStartupError = (err: Error) => reject(err);
			this.server!.once("error", onStartupError);
			this.server!.listen(port, host, () => {
				this.server!.off("error", onStartupError);
				resolve();
			});
		});
		this.server.on("error", (err) => {
			this.log.warn({ err: err.message }, "error en servidor HTTP-01 de ACME");
		});
		const addr = this.server.address();
		const p = typeof addr === "object" && addr ? addr.port : port;
		this.log.info({ port: p }, "servidor HTTP-01 de ACME escuchando");
		return p;
	}
	async close(): Promise<void> {
		const s = this.server;
		this.server = null;
		if (!s) return;
		const done = new Promise<void>((r) => s.close(() => r()));
		s.closeIdleConnections?.();
		s.closeAllConnections?.();
		await done;
	}
}

/** Obtiene (o renueva) el certificado con `acme-client` (dependencia opcional). */
export async function ensureAcmeCert(
	config: Config,
	challenge: AcmeChallengeServer,
	log: Logger,
	force = false,
): Promise<TlsMaterial> {
	const tls = config.tls;
	if (!tls || isFileTls(tls)) throw new Error("ACME no configurado");
	const dir = join(config.dataDir, "acme");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		chmodSync(dir, 0o700);
	} catch {
		// non-POSIX filesystems
	}
	const certFile = join(dir, "fullchain.pem");
	const keyFile = join(dir, "domain.key");
	if (!force && existsSync(certFile) && existsSync(keyFile)) {
		const cert = readFileSync(certFile);
		const key = readFileSync(keyFile);
		if (!needsRenewal(cert) && validateTlsPair(key, cert)) return { key, cert };
	}
	let mod: any;
	try {
		mod = await import("acme-client");
	} catch (e) {
		throw new Error(`acme-client no está instalado (${(e as Error).message})`);
	}
	const acme = mod.default ?? mod;
	const accountFile = join(dir, "account.key");
	const accountKey: Buffer = existsSync(accountFile) ? readFileSync(accountFile) : await acme.crypto.createPrivateKey();
	if (!existsSync(accountFile)) {
		writeFileSync(accountFile, accountKey, { mode: 0o600 });
		try {
			chmodSync(accountFile, 0o600);
		} catch {
			// non-POSIX filesystems
		}
	}
	const client = new acme.Client({
		directoryUrl: tls.acme.directoryUrl ?? acme.directory.letsencrypt.production,
		accountKey,
	});
	const [key, csr] = await acme.crypto.createCsr({ commonName: tls.acme.domain });
	let certBuf: Buffer;
	let keyBuf: Buffer;
	try {
		const cert: string = await client.auto({
			csr,
			email: tls.acme.email,
			termsOfServiceAgreed: true,
			challengePriority: ["http-01"],
			challengeCreateFn: async (_a: unknown, c: { token: string }, keyAuth: string) => challenge.set(c.token, keyAuth),
			challengeRemoveFn: async (_a: unknown, c: { token: string }) => challenge.remove(c.token),
		});
		certBuf = Buffer.from(cert);
		keyBuf = Buffer.from(key);
		if (!validateTlsPair(keyBuf, certBuf)) {
			throw new Error("el certificado y la clave ACME renovados no coinciden");
		}
		const suffix = `${process.pid}-${randomBytes(6).toString("hex")}`;
		const certTmp = `${certFile}.${suffix}.tmp`;
		const keyTmp = `${keyFile}.${suffix}.tmp`;
		const certBak = `${certFile}.${suffix}.bak`;
		let hadExistingCert = false;
		let certSwapped = false;
		try {
			writeFileSync(certTmp, certBuf, { mode: 0o600 });
			writeFileSync(keyTmp, keyBuf, { mode: 0o600 });
			try {
				chmodSync(certTmp, 0o600);
				chmodSync(keyTmp, 0o600);
			} catch {
				// non-POSIX filesystems
			}
			if (existsSync(certFile)) {
				copyFileSync(certFile, certBak);
				try {
					chmodSync(certBak, 0o600);
				} catch {
					// non-POSIX filesystems
				}
				hadExistingCert = true;
			}
			renameSync(certTmp, certFile);
			certSwapped = true;
			renameSync(keyTmp, keyFile);
			try {
				chmodSync(certFile, 0o600);
				chmodSync(keyFile, 0o600);
			} catch {
				// non-POSIX filesystems
			}
			if (hadExistingCert) rmSync(certBak, { force: true });
		} catch (writeErr) {
			if (certSwapped && hadExistingCert && existsSync(certBak)) {
				try {
					renameSync(certBak, certFile);
				} catch {
					// best-effort rollback
				}
			}
			rmSync(certTmp, { force: true });
			rmSync(keyTmp, { force: true });
			rmSync(certBak, { force: true });
			throw writeErr;
		}
	} catch (e) {
		if (existsSync(certFile) && existsSync(keyFile)) {
			try {
				const existingCert = readFileSync(certFile);
				const existingKey = readFileSync(keyFile);
				if (certExpiry(existingCert) > Date.now() && validateTlsPair(existingKey, existingCert)) {
					log.warn({ err: (e as Error).message }, "renovación ACME falló; utilizando certificado existente aún válido");
					return { key: existingKey, cert: existingCert };
				}
			} catch {
				// Certificado existente inválido, relanzar error original
			}
		}
		throw e;
	}
	return { key: keyBuf, cert: certBuf };
}

export function loadFileTls(t: { cert: string; key: string }): TlsMaterial {
	return { key: readFileSync(t.key), cert: readFileSync(t.cert) };
}
