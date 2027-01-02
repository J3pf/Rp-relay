import { createPrivateKey, X509Certificate } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, statfsSync, statSync } from "node:fs";
import { join } from "node:path";
import { listBackups } from "../backup/index.js";
import { adminTokenPath, backupsDir, blobsDir, configPath, dbPath, loadConfig } from "../config.js";
import { type DB, openDb } from "../db/index.js";
import { currentVersion, pendingMigrations, readMigrations } from "../db/migrate.js";
import { isFileTls, validateTlsPair } from "../tls/index.js";
import { isLoopbackHost } from "../util/loopback.js";
import { DAY, HOUR } from "../util/time.js";
import { c } from "./util.js";

type Level = "ok" | "warn" | "fail";
export interface Check {
	name: string;
	level: Level;
	detail: string;
}

function checkFileMode(filePath: string): { mode: number; lax: boolean } | null {
	if (!existsSync(filePath)) return null;
	const mode = statSync(filePath).mode & 0o777;
	return { mode, lax: (mode & 0o077) !== 0 };
}

/** `rp-relay doctor`: configuración, DB, permisos, FCM, publicUrl alcanzable, reloj, disco, TLS y copias. */
export async function runDoctor(opts: { fetchImpl?: typeof fetch } = {}): Promise<Check[]> {
	const out: Check[] = [];
	const add = (name: string, level: Level, detail: string) => out.push({ name, level, detail });
	const fetchFn = opts.fetchImpl ?? fetch;

	add(
		"Node.js",
		Number(process.versions.node.split(".")[0]) >= 22 ? "ok" : "fail",
		`v${process.versions.node} (se requiere ≥ 22)`,
	);

	let config: ReturnType<typeof loadConfig>;
	try {
		config = loadConfig();
		add(
			"Configuración",
			"ok",
			existsSync(configPath()) ? configPath() : `sin ${configPath()}: valores por defecto/RP_*`,
		);
	} catch (e) {
		add("Configuración", "fail", (e as Error).message);
		return out;
	}

	// directorio de datos y permisos
	try {
		accessSync(config.dataDir, constants.R_OK | constants.W_OK);
		const dirMode = checkFileMode(config.dataDir);
		add(
			"Directorio de datos",
			dirMode?.lax ? "warn" : "ok",
			dirMode?.lax ? `${config.dataDir} — permisos ${dirMode.mode.toString(8)}: debería ser 700` : config.dataDir,
		);
	} catch {
		add("Directorio de datos", "fail", `${config.dataDir} no existe o no es escribible por este usuario`);
	}
	const tokenMode = checkFileMode(adminTokenPath(config));
	if (tokenMode) {
		add(
			"admin.token",
			tokenMode.lax ? "warn" : "ok",
			tokenMode.lax ? `permisos ${tokenMode.mode.toString(8)}: debería ser 600` : "permisos 600",
		);
	}

	// base de datos
	const dbFile = dbPath(config);
	if (!existsSync(dbFile)) add("Base de datos", "fail", `${dbFile} no existe (ejecuta rp-relay init)`);
	else {
		const dbFiles = [
			{ label: "relay.db", path: dbFile },
			{ label: "relay.db-wal", path: `${dbFile}-wal` },
			{ label: "relay.db-shm", path: `${dbFile}-shm` },
		];
		const laxDb: { label: string; mode: number }[] = [];
		for (const f of dbFiles) {
			const m = checkFileMode(f.path);
			if (m?.lax) laxDb.push({ label: f.label, mode: m.mode });
		}
		let db: DB | undefined;
		try {
			db = openDb(dbFile, { readonly: true });
			const q = db.pragma("quick_check") as { quick_check: string }[];
			const res = q.map((r) => r.quick_check).join("; ");
			const cur = currentVersion(db);
			const pending = pendingMigrations(db);
			const latest = Math.max(...readMigrations().map((m) => m.version));
			if (res !== "ok") add("Base de datos", "fail", `quick_check: ${res}`);
			else if (pending.length > 0)
				add(
					"Base de datos",
					"warn",
					`esquema v${cur}, hay ${pending.length} migración(es) pendiente(s) hasta v${latest} (se aplican al arrancar)`,
				);
			else add("Base de datos", "ok", `quick_check ok, esquema v${cur}`);
		} catch (e) {
			add("Base de datos", "fail", (e as Error).message);
		} finally {
			db?.close();
		}
		add(
			"Permisos de BD",
			laxDb.length > 0 ? "warn" : "ok",
			laxDb.length > 0
				? `${laxDb.map((f) => `${f.label} (${f.mode.toString(8)})`).join(", ")}: debería ser 600`
				: "permisos 600",
		);
	}

	// disco libre
	try {
		const s = statfsSync(config.dataDir);
		const freeMb = Math.round((s.bavail * s.bsize) / 1048576);
		add("Espacio en disco", freeMb < 200 ? "fail" : freeMb < 1024 ? "warn" : "ok", `${freeMb} MiB libres`);
	} catch {
		add("Espacio en disco", "warn", "no se pudo comprobar");
	}

	// copias
	const backups = listBackups(backupsDir(config));
	if (!config.backup.enabled) add("Copias de seguridad", "warn", "desactivadas en la configuración");
	else if (backups.length === 0)
		add("Copias de seguridad", "warn", "todavía no hay copias (se crean cada hora con el relay en marcha)");
	else {
		const age = (Date.now() - backups[0]!.mtimeMs) / HOUR;
		add(
			"Copias de seguridad",
			age > (config.backup.intervalMinutes / 60) * 3 + 1 ? "warn" : "ok",
			`${backups.length} copias, la última hace ${age.toFixed(1)} h`,
		);
	}
	add("Directorio de adjuntos", existsSync(blobsDir(config)) ? "ok" : "warn", blobsDir(config));

	// FCM
	if (!config.fcm) add("FCM", "ok", "no configurado (opcional): sólo canal de push directo");
	else {
		try {
			const sa = JSON.parse(readFileSync(config.fcm.serviceAccountFile, "utf8"));
			if (!sa.private_key || !sa.client_email || !sa.project_id)
				throw new Error("la cuenta de servicio no tiene private_key/client_email/project_id");
			try {
				await import("firebase-admin");
				const fcmMode = checkFileMode(config.fcm.serviceAccountFile);
				add(
					"FCM",
					fcmMode?.lax ? "warn" : "ok",
					`proyecto ${sa.project_id}${fcmMode?.lax ? ` — permisos ${fcmMode.mode.toString(8)}: usa chmod 600` : ""}`,
				);
			} catch {
				add("FCM", "fail", "firebase-admin no está instalado");
			}
		} catch (e) {
			add("FCM", "fail", (e as Error).message);
		}
	}

	// APNs
	if (!config.apns) add("APNs", "ok", "no configurado (opcional): sólo FCM / canal directo");
	else {
		try {
			const pem = readFileSync(config.apns.keyFile, "utf8");
			const keyObj = createPrivateKey(pem);
			if (keyObj.asymmetricKeyType !== "ec" || keyObj.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
				throw new Error("la clave APNs .p8 debe ser EC P-256 (ES256)");
			}
			const apnsMode = checkFileMode(config.apns.keyFile);
			add(
				"APNs",
				apnsMode?.lax ? "warn" : "ok",
				`${config.apns.bundleId} (${config.apns.env})${apnsMode?.lax ? ` — permisos ${apnsMode.mode.toString(8)}: usa chmod 600` : ""}`,
			);
		} catch (e) {
			add("APNs", "fail", (e as Error).message);
		}
	}

	// TLS
	if (config.tls) {
		if (isFileTls(config.tls)) {
			let certBuf: Buffer | null = null;
			try {
				certBuf = readFileSync(config.tls.cert);
				const exp = new X509Certificate(certBuf).validToDate;
				const days = Math.round((exp.getTime() - Date.now()) / DAY);
				add("TLS (certificado)", days < 0 ? "fail" : days < 14 ? "warn" : "ok", `caduca en ${days} días`);
			} catch (e) {
				add("TLS (certificado)", "fail", (e as Error).message);
			}
			if (!existsSync(config.tls.key)) {
				add("TLS (clave)", "fail", `${config.tls.key} no existe`);
			} else {
				try {
					const keyBuf = readFileSync(config.tls.key);
					if (certBuf && !validateTlsPair(keyBuf, certBuf)) {
						add("TLS (clave)", "fail", "la clave privada no coincide con el certificado o es inválida");
					} else {
						const tlsKeyMode = checkFileMode(config.tls.key)!;
						add(
							"TLS (clave)",
							tlsKeyMode.lax ? "warn" : "ok",
							tlsKeyMode.lax ? `permisos ${tlsKeyMode.mode.toString(8)}: debería ser 600` : "permisos 600",
						);
					}
				} catch (e) {
					add("TLS (clave)", "fail", (e as Error).message);
				}
			}
		} else {
			const acmeDir = join(config.dataDir, "acme");
			const certFile = join(acmeDir, "fullchain.pem");
			const keyFile = join(acmeDir, "domain.key");
			const accountFile = join(acmeDir, "account.key");
			if (!existsSync(certFile)) {
				add("TLS (ACME)", "ok", `dominio ${config.tls.acme.domain} (sin certificado emitido todavía)`);
			} else {
				try {
					const certBuf = readFileSync(certFile);
					const exp = new X509Certificate(certBuf).validToDate;
					const days = Math.round((exp.getTime() - Date.now()) / DAY);
					if (existsSync(keyFile) && !validateTlsPair(readFileSync(keyFile), certBuf)) {
						add("TLS (ACME)", "fail", `dominio ${config.tls.acme.domain} — domain.key no coincide con fullchain.pem`);
					} else {
						add(
							"TLS (ACME)",
							days < 0 ? "fail" : days < 14 ? "warn" : "ok",
							`dominio ${config.tls.acme.domain} — caduca en ${days} días`,
						);
					}
				} catch (e) {
					add("TLS (ACME)", "fail", `dominio ${config.tls.acme.domain}: ${(e as Error).message}`);
				}
			}
			if (existsSync(certFile) && !existsSync(keyFile)) {
				add("TLS (ACME claves)", "fail", `${keyFile} no existe`);
			} else {
				const acmeKeyFiles = [
					{ label: "domain.key", path: keyFile },
					{ label: "account.key", path: accountFile },
				];
				const existingKeys = acmeKeyFiles
					.map((f) => ({ ...f, mode: checkFileMode(f.path) }))
					.filter((f): f is { label: string; path: string; mode: { mode: number; lax: boolean } } => f.mode !== null);
				if (existingKeys.length > 0) {
					const laxKeys = existingKeys.filter((f) => f.mode.lax);
					add(
						"TLS (ACME claves)",
						laxKeys.length > 0 ? "warn" : "ok",
						laxKeys.length > 0
							? `${laxKeys.map((f) => `${f.label} (${f.mode.mode.toString(8)})`).join(", ")}: debería ser 600`
							: "permisos 600",
					);
				}
			}
		}
	} else if (config.publicUrl.startsWith("https://") && !isLoopbackHost(config.listen.host)) {
		add("TLS", "warn", "publicUrl es https pero el relay escucha sin TLS fuera de loopback");
	}

	// publicUrl alcanzable + reloj
	if (!/^https?:\/\//.test(config.publicUrl)) add("publicUrl", "fail", `${config.publicUrl} no es una URL http(s)`);
	else {
		let publicHost: string | null = null;
		try {
			publicHost = new URL(config.publicUrl).hostname;
		} catch {
			publicHost = null;
		}
		if (config.publicUrl.startsWith("http://") && !isLoopbackHost(publicHost))
			add("publicUrl", "warn", "usa http:// fuera de loopback: la app Android exige TLS");
		try {
			const t0 = Date.now();
			const res = await fetchFn(`${config.publicUrl.replace(/\/$/, "")}/healthz`, {
				signal: AbortSignal.timeout(8000),
			});
			const body = (await res.json().catch(() => null)) as { ok?: boolean; version?: string } | null;
			if (res.ok && body?.ok) {
				add("publicUrl alcanzable", "ok", `${config.publicUrl} → relay ${body.version} (${Date.now() - t0} ms)`);
				const date = res.headers.get("date");
				if (date) {
					const serverMs = Date.parse(date);
					if (!Number.isFinite(serverMs)) {
						add("Reloj", "warn", `cabecera HTTP Date inválida (${date})`);
					} else {
						const skew = Math.abs(Date.now() - serverMs) / 1000;
						add("Reloj", skew > 60 ? "warn" : "ok", `desfase ≈ ${skew.toFixed(0)} s respecto al servidor HTTP`);
					}
				}
			} else add("publicUrl alcanzable", "fail", `${config.publicUrl}/healthz respondió HTTP ${res.status}`);
		} catch (e) {
			add(
				"publicUrl alcanzable",
				"fail",
				`${config.publicUrl}: ${(e as Error).message} (¿relay parado, DNS o proxy sin configurar?)`,
			);
		}
	}
	return out;
}

export async function doctor(_argv: string[]): Promise<void> {
	const checks = await runDoctor();
	for (const k of checks) {
		const mark = k.level === "ok" ? c.green("✓") : k.level === "warn" ? c.yellow("!") : c.red("✗");
		console.log(`${mark} ${k.name.padEnd(24)} ${k.detail}`);
	}
	const fails = checks.filter((k) => k.level === "fail").length;
	const warns = checks.filter((k) => k.level === "warn").length;
	console.log(
		fails
			? c.red(`\n${fails} problema(s) y ${warns} aviso(s)`)
			: warns
				? c.yellow(`\n0 problemas, ${warns} aviso(s)`)
				: c.green("\nTodo en orden"),
	);
	if (fails) process.exitCode = 1;
}
