import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { backupNow } from "../backup/index.js";
import { adminTokenPath, backupsDir, type Config, dbPath, loadConfig } from "../config.js";
import { openDb } from "../db/index.js";
import { migrate } from "../db/migrate.js";
import { Repos } from "../db/repos/index.js";
import { isLoopbackHost } from "../util/loopback.js";

export const c = {
	green: (s: string) => (process.stdout.isTTY ? `\x1b[32m${s}\x1b[0m` : s),
	red: (s: string) => (process.stdout.isTTY ? `\x1b[31m${s}\x1b[0m` : s),
	yellow: (s: string) => (process.stdout.isTTY ? `\x1b[33m${s}\x1b[0m` : s),
	dim: (s: string) => (process.stdout.isTTY ? `\x1b[2m${s}\x1b[0m` : s),
	bold: (s: string) => (process.stdout.isTTY ? `\x1b[1m${s}\x1b[0m` : s),
};

export function open(): { config: Config; repos: Repos; close(): void } {
	const config = loadConfig();
	const db = openDb(dbPath(config));
	try {
		migrate(db, {
			beforeApply: () => {
				const hasData = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='devices'").get();
				if (hasData) backupNow(db, backupsDir(config));
			},
		});
		return { config, repos: new Repos(db), close: () => db.close() };
	} catch (err) {
		db.close();
		throw err;
	}
}

export function openReadOnly(): { config: Config; repos: Repos; close(): void } {
	const config = loadConfig();
	const db = openDb(dbPath(config), { readonly: true });
	return { config, repos: new Repos(db), close: () => db.close() };
}

export function fmtTime(ms: number | null): string {
	return ms ? new Date(ms).toISOString().replace("T", " ").slice(0, 19) : "—";
}

export function table(rows: string[][], header: string[]): string {
	const all = [header, ...rows];
	const widths = header.map((_, i) => Math.max(...all.map((r) => (r[i] ?? "").length)));
	const line = (r: string[]) => r.map((v, i) => (v ?? "").padEnd(widths[i]!)).join("  ");
	return [c.bold(line(header)), ...rows.map(line)].join("\n");
}

export function localBase(config: Config): { proto: "http" | "https"; host: string; port: number } {
	const h = config.listen.host;
	return {
		proto: config.tls ? "https" : "http",
		host: h === "0.0.0.0" || h === "::" ? "127.0.0.1" : h,
		port: config.listen.port,
	};
}

function resolveAdminTimeout(timeoutMs?: number): number {
	const envTimeout = process.env.RP_ADMIN_TIMEOUT_MS ? Number(process.env.RP_ADMIN_TIMEOUT_MS) : undefined;
	return timeoutMs ?? (Number.isFinite(envTimeout) && envTimeout! > 0 ? envTimeout! : 15_000);
}

/** Sondea `GET /healthz` en el endpoint local del relay; devuelve `null` sólo si hay `ECONNREFUSED`. */
export async function healthzProbe(config: Config, timeoutMs?: number): Promise<{ status: number } | null> {
	const { proto, host, port } = localBase(config);
	const timeout = resolveAdminTimeout(timeoutMs);

	return new Promise((resolve, reject) => {
		const req = (proto === "https" ? httpsRequest : httpRequest)(
			{
				host,
				port,
				path: "/healthz",
				method: "GET",
				timeout,
				...(proto === "https" && isLoopbackHost(host) ? { rejectUnauthorized: false } : {}),
			},
			(res) => {
				res.resume();
				res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
			},
		);
		req.on("error", (e: NodeJS.ErrnoException) => (e.code === "ECONNREFUSED" ? resolve(null) : reject(e)));
		req.on("timeout", () => {
			req.destroy(new Error("tiempo de espera agotado"));
		});
		req.end();
	});
}

/** Llama a la API de administración del relay en marcha; `null` sólo si el relay no responde (`ECONNREFUSED`). */
export async function adminCall<T = unknown>(
	config: Config,
	method: "GET" | "POST",
	path: string,
	body?: unknown,
	timeoutMs?: number,
): Promise<{ status: number; data: T } | null> {
	const tokenPath = adminTokenPath(config);
	let token: string;
	try {
		token = readFileSync(tokenPath, "utf8").trim();
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
			throw new Error(`no se pudo leer ${tokenPath}: ${(err as Error).message}`);
		}
		const live = await healthzProbe(config, timeoutMs);
		if (live === null) return null;
		throw new Error(`admin.token no encontrado en ${tokenPath}, pero el relay está en marcha`);
	}
	if (!token) {
		throw new Error(`admin.token está vacío en ${tokenPath}`);
	}
	const { proto, host, port } = localBase(config);
	const payload = body === undefined ? undefined : JSON.stringify(body);
	const timeout = resolveAdminTimeout(timeoutMs);

	return new Promise((resolve, reject) => {
		const req = (proto === "https" ? httpsRequest : httpRequest)(
			{
				host,
				port,
				path,
				method,
				timeout,
				headers: {
					authorization: `Bearer ${token}`,
					...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
				},
				// el certificado es del dominio público, no de 127.0.0.1; sólo desactivar validación en loopback
				...(proto === "https" && isLoopbackHost(host) ? { rejectUnauthorized: false } : {}),
			},
			(res) => {
				const chunks: Buffer[] = [];
				let totalBytes = 0;
				res.on("data", (d: Buffer) => {
					totalBytes += d.length;
					if (totalBytes > 1024 * 1024) {
						req.destroy(new Error("respuesta administrativa demasiado grande"));
						return;
					}
					chunks.push(d);
				});
				res.on("end", () => {
					let data: unknown = null;
					try {
						data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
					} catch {
						// respuesta no JSON
					}
					resolve({ status: res.statusCode ?? 0, data: data as T });
				});
			},
		);
		req.on("error", (e: NodeJS.ErrnoException) => (e.code === "ECONNREFUSED" ? resolve(null) : reject(e)));
		req.on("timeout", () => {
			req.destroy(new Error("tiempo de espera agotado"));
		});
		if (payload) req.write(payload);
		req.end();
	});
}
