import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

const Limits = Type.Object({
	blobMaxBytes: Type.Integer({ minimum: 1024, default: 26_214_400 }),
	blobTotalMaxBytes: Type.Integer({ minimum: 1024, default: 1_073_741_824 }),
	blobTtlDays: Type.Number({ minimum: 0.001, default: 7 }),
	eventRetentionDays: Type.Number({ minimum: 0.001, default: 7 }),
	eventsPerAgent: Type.Integer({ minimum: 10, default: 5000 }),
	offlineAgentRetentionDays: Type.Number({ minimum: 0.001, default: 7 }),
	promptRetentionDays: Type.Number({ minimum: 0.001, default: 30 }),
	promptGraceSeconds: Type.Number({ minimum: 0, default: 120 }),
	userMessageTimeoutMs: Type.Integer({ minimum: 100, default: 10_000 }),
	maxBufferedBytes: Type.Integer({ minimum: 1024, default: 1_048_576 }),
	hardBufferedBytes: Type.Integer({ minimum: 1024, default: 16_777_216 }),
	hostRequestTimeoutMs: Type.Integer({ minimum: 50, default: 15_000 }),
	helloTimeoutMs: Type.Integer({ minimum: 50, default: 10_000 }),
	pairAttemptsPerMinute: Type.Integer({ minimum: 1, default: 5 }),
	maxWsPerDevice: Type.Integer({ minimum: 1, default: 32 }),
	maxWsTotal: Type.Integer({ minimum: 1, default: 1024 }),
	directPingMs: Type.Integer({ minimum: 1000, default: 300_000 }),
	directPongTimeoutMs: Type.Integer({ minimum: 1000, default: 20_000 }),
});

const TrustProxySchema = Type.Union([Type.Boolean(), Type.Integer({ minimum: 0 }), Type.String({ minLength: 1 })]);

export const ConfigSchema = Type.Object({
	listen: Type.Object({
		host: Type.String({ default: "127.0.0.1" }),
		port: Type.Integer({ minimum: 0, maximum: 65535, default: 8787 }),
		httpPort: Type.Optional(Type.Integer({ minimum: 0, maximum: 65535 })),
	}),
	publicUrl: Type.String({ default: "http://127.0.0.1:8787" }),
	dataDir: Type.String({ default: "/var/lib/rp-relay" }),
	relayName: Type.String({ default: "rp-relay" }),
	logLevel: Type.String({ default: "info" }),
	profile: Type.Optional(Type.Union([Type.Literal("full"), Type.Literal("single-host")])),
	trustProxy: Type.Optional(TrustProxySchema),
	fcm: Type.Optional(Type.Object({ serviceAccountFile: Type.String() })),
	apns: Type.Optional(
		Type.Object({
			keyId: Type.String(),
			teamId: Type.String(),
			keyFile: Type.String(),
			bundleId: Type.String(),
			env: Type.Union([Type.Literal("sandbox"), Type.Literal("production")], { default: "production" }),
		}),
	),
	tls: Type.Optional(
		Type.Union([
			Type.Object({ cert: Type.String(), key: Type.String() }),
			Type.Object({
				acme: Type.Object({ domain: Type.String(), email: Type.String(), directoryUrl: Type.Optional(Type.String()) }),
			}),
		]),
	),
	backup: Type.Object({
		enabled: Type.Boolean({ default: true }),
		intervalMinutes: Type.Number({ minimum: 0.01, default: 60 }),
		keepDays: Type.Number({ minimum: 0.001, default: 7 }),
	}),
	limits: Limits,
});
export type Config = Static<typeof ConfigSchema>;

export const DEFAULT_CONFIG_PATH = "/etc/rp-relay/config.json";

export function configPath(): string {
	return process.env.RP_CONFIG ?? DEFAULT_CONFIG_PATH;
}

type Json = Record<string, any>;

function parseTrustProxy(raw: string): boolean | number | string {
	const trimmed = raw.trim();
	const lower = trimmed.toLowerCase();
	if (lower === "true") return true;
	if (lower === "false" || trimmed === "0") return false;
	if (/^[1-9]\d*$/.test(trimmed)) return Number(trimmed);
	return trimmed;
}

export function effectiveTrustProxy(config: Pick<Config, "listen" | "trustProxy">): boolean | number | string {
	if (config.trustProxy !== undefined) return config.trustProxy;
	const isLocalHost = ["127.0.0.1", "::1", "localhost"].includes(config.listen.host);
	return isLocalHost ? "127.0.0.1, ::1" : false;
}

function applyEnv(raw: Json, env: NodeJS.ProcessEnv): Json {
	const c: Json = structuredClone(raw);
	c.listen ??= {};
	if (env.RP_LISTEN_HOST) c.listen.host = env.RP_LISTEN_HOST;
	if (env.RP_LISTEN_PORT) c.listen.port = Number(env.RP_LISTEN_PORT);
	if (env.RP_HTTP_PORT) c.listen.httpPort = Number(env.RP_HTTP_PORT);
	if (env.RP_PUBLIC_URL) c.publicUrl = env.RP_PUBLIC_URL;
	if (env.RP_DATA_DIR) c.dataDir = env.RP_DATA_DIR;
	if (env.RP_RELAY_NAME) c.relayName = env.RP_RELAY_NAME;
	if (env.LOG_LEVEL) c.logLevel = env.LOG_LEVEL;
	else if (env.RP_LOG_LEVEL) c.logLevel = env.RP_LOG_LEVEL;
	if (env.RP_TRUST_PROXY?.trim()) c.trustProxy = parseTrustProxy(env.RP_TRUST_PROXY);
	if (env.RP_FCM_SERVICE_ACCOUNT_FILE) c.fcm = { serviceAccountFile: env.RP_FCM_SERVICE_ACCOUNT_FILE };
	const apns = { ...(c.apns ?? {}) };
	if (env.RP_APNS_KEY_ID) apns.keyId = env.RP_APNS_KEY_ID;
	if (env.RP_APNS_TEAM_ID) apns.teamId = env.RP_APNS_TEAM_ID;
	if (env.RP_APNS_KEY_FILE) apns.keyFile = env.RP_APNS_KEY_FILE;
	if (env.RP_APNS_BUNDLE_ID || env.RP_APNS_TOPIC) apns.bundleId = env.RP_APNS_BUNDLE_ID ?? env.RP_APNS_TOPIC!;
	if (env.RP_APNS_ENV) apns.env = env.RP_APNS_ENV;
	if (Object.keys(apns).length > 0) c.apns = apns;
	if (env.RP_TLS_CERT && env.RP_TLS_KEY) c.tls = { cert: env.RP_TLS_CERT, key: env.RP_TLS_KEY };
	if (env.RP_ACME_DOMAIN && env.RP_ACME_EMAIL)
		c.tls = { acme: { domain: env.RP_ACME_DOMAIN, email: env.RP_ACME_EMAIL } };
	c.limits ??= {};
	if (env.RP_DIRECT_PING_MS) c.limits.directPingMs = Number(env.RP_DIRECT_PING_MS);
	return c;
}

export const SINGLE_HOST_DEFAULT_DIRECT_PING_MS = 45_000;

/** Normaliza (aplica defaults) y valida un objeto de configuración. */
export function parseConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): Config {
	const merged = applyEnv((raw ?? {}) as Json, env);
	merged.listen ??= {};
	merged.backup ??= {};
	merged.limits ??= {};
	// Behind tunnels (Cloudflare quick/named tunnels close idle WebSockets around ~100s),
	// single-host defaults DirectPush keepalive to 45s unless explicitly overridden.
	if (merged.profile === "single-host" && merged.limits.directPingMs === undefined) {
		merged.limits.directPingMs = SINGLE_HOST_DEFAULT_DIRECT_PING_MS;
	}
	const withDefaults = Value.Default(ConfigSchema, merged);
	const cleaned = Value.Clean(ConfigSchema, withDefaults);
	if (!Value.Check(ConfigSchema, cleaned)) {
		const errs = [...Value.Errors(ConfigSchema, cleaned)].map((e) => `${e.path || "/"}: ${e.message}`);
		throw new Error(`configuración inválida:\n  ${errs.join("\n  ")}`);
	}
	return cleaned as Config;
}

export function loadConfig(path: string = configPath(), env: NodeJS.ProcessEnv = process.env): Config {
	let raw: unknown = {};
	if (existsSync(path)) {
		try {
			raw = JSON.parse(readFileSync(path, "utf8"));
		} catch (e) {
			throw new Error(`no se pudo leer ${path}: ${(e as Error).message}`);
		}
	}
	return parseConfig(raw, env);
}

export const dbPath = (c: Config): string => join(c.dataDir, "relay.db");
export const blobsDir = (c: Config): string => join(c.dataDir, "blobs");
export const backupsDir = (c: Config): string => join(c.dataDir, "backups");
export const adminTokenPath = (c: Config): string => join(c.dataDir, "admin.token");
