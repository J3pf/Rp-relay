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
	maxWsPerMachine: Type.Integer({ minimum: 1, default: 64 }),
	maxWsTotal: Type.Integer({ minimum: 1, default: 1024 }),
	directPingMs: Type.Integer({ minimum: 1000, default: 300_000 }),
	directPongTimeoutMs: Type.Integer({ minimum: 1000, default: 20_000 }),
});

const TrustProxySchema = Type.Union([Type.Boolean(), Type.Integer({ minimum: 0 }), Type.String({ minLength: 1 })]);

const LogLevelSchema = Type.Union(
	[
		Type.Literal("fatal"),
		Type.Literal("error"),
		Type.Literal("warn"),
		Type.Literal("info"),
		Type.Literal("debug"),
		Type.Literal("trace"),
		Type.Literal("silent"),
	],
	{ default: "info" },
);

export const ConfigSchema = Type.Object({
	listen: Type.Object({
		host: Type.String({ default: "127.0.0.1" }),
		port: Type.Integer({ minimum: 0, maximum: 65535, default: 8787 }),
		httpPort: Type.Optional(Type.Integer({ minimum: 0, maximum: 65535 })),
	}),
	publicUrl: Type.String({ minLength: 1, default: "http://127.0.0.1:8787" }),
	dataDir: Type.String({ default: "/var/lib/rp-relay" }),
	relayName: Type.String({ default: "rp-relay" }),
	logLevel: LogLevelSchema,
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

function parseBool(raw: string): boolean | undefined {
	const lower = raw.trim().toLowerCase();
	if (lower === "true" || lower === "1") return true;
	if (lower === "false" || lower === "0") return false;
	return undefined;
}

function isPlainObject(v: unknown): v is Json {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function assertOptionalPlainObject(obj: Json, key: string): void {
	if (obj[key] !== undefined && !isPlainObject(obj[key])) {
		throw new Error(`configuración inválida:\n  /${key}: debe ser un objeto`);
	}
}

function applyEnv(raw: Json, env: NodeJS.ProcessEnv): Json {
	const c: Json = structuredClone(raw);
	for (const section of ["listen", "backup", "limits", "fcm", "apns", "tls"]) {
		assertOptionalPlainObject(c, section);
	}
	c.listen ??= {};
	if (env.RP_LISTEN_HOST) c.listen.host = env.RP_LISTEN_HOST;
	if (env.RP_LISTEN_PORT) c.listen.port = Number(env.RP_LISTEN_PORT);
	if (env.RP_HTTP_PORT) c.listen.httpPort = Number(env.RP_HTTP_PORT);
	if (env.RP_PUBLIC_URL) c.publicUrl = env.RP_PUBLIC_URL;
	if (env.RP_DATA_DIR) c.dataDir = env.RP_DATA_DIR;
	if (env.RP_RELAY_NAME) c.relayName = env.RP_RELAY_NAME;
	if (env.RP_LOG_LEVEL) c.logLevel = env.RP_LOG_LEVEL;
	else if (env.LOG_LEVEL) c.logLevel = env.LOG_LEVEL;
	if (env.RP_PROFILE) c.profile = env.RP_PROFILE;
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
	c.backup ??= {};
	if (env.RP_BACKUP_ENABLED !== undefined) {
		const parsed = parseBool(env.RP_BACKUP_ENABLED);
		if (parsed !== undefined) c.backup.enabled = parsed;
	}
	if (env.RP_BACKUP_INTERVAL_MINUTES) c.backup.intervalMinutes = Number(env.RP_BACKUP_INTERVAL_MINUTES);
	if (env.RP_BACKUP_KEEP_DAYS) c.backup.keepDays = Number(env.RP_BACKUP_KEEP_DAYS);
	c.limits ??= {};
	if (env.RP_BLOB_MAX_BYTES) c.limits.blobMaxBytes = Number(env.RP_BLOB_MAX_BYTES);
	if (env.RP_BLOB_TOTAL_MAX_BYTES) c.limits.blobTotalMaxBytes = Number(env.RP_BLOB_TOTAL_MAX_BYTES);
	if (env.RP_BLOB_TTL_DAYS) c.limits.blobTtlDays = Number(env.RP_BLOB_TTL_DAYS);
	if (env.RP_EVENT_RETENTION_DAYS) c.limits.eventRetentionDays = Number(env.RP_EVENT_RETENTION_DAYS);
	if (env.RP_EVENTS_PER_AGENT) c.limits.eventsPerAgent = Number(env.RP_EVENTS_PER_AGENT);
	if (env.RP_OFFLINE_AGENT_RETENTION_DAYS)
		c.limits.offlineAgentRetentionDays = Number(env.RP_OFFLINE_AGENT_RETENTION_DAYS);
	if (env.RP_PROMPT_RETENTION_DAYS) c.limits.promptRetentionDays = Number(env.RP_PROMPT_RETENTION_DAYS);
	if (env.RP_PROMPT_GRACE_SECONDS) c.limits.promptGraceSeconds = Number(env.RP_PROMPT_GRACE_SECONDS);
	if (env.RP_USER_MESSAGE_TIMEOUT_MS) c.limits.userMessageTimeoutMs = Number(env.RP_USER_MESSAGE_TIMEOUT_MS);
	if (env.RP_MAX_BUFFERED_BYTES) c.limits.maxBufferedBytes = Number(env.RP_MAX_BUFFERED_BYTES);
	if (env.RP_HARD_BUFFERED_BYTES) c.limits.hardBufferedBytes = Number(env.RP_HARD_BUFFERED_BYTES);
	if (env.RP_HOST_REQUEST_TIMEOUT_MS) c.limits.hostRequestTimeoutMs = Number(env.RP_HOST_REQUEST_TIMEOUT_MS);
	if (env.RP_HELLO_TIMEOUT_MS) c.limits.helloTimeoutMs = Number(env.RP_HELLO_TIMEOUT_MS);
	if (env.RP_PAIR_ATTEMPTS_PER_MINUTE) c.limits.pairAttemptsPerMinute = Number(env.RP_PAIR_ATTEMPTS_PER_MINUTE);
	if (env.RP_MAX_WS_PER_DEVICE) c.limits.maxWsPerDevice = Number(env.RP_MAX_WS_PER_DEVICE);
	if (env.RP_MAX_WS_PER_MACHINE) c.limits.maxWsPerMachine = Number(env.RP_MAX_WS_PER_MACHINE);
	if (env.RP_MAX_WS_TOTAL) c.limits.maxWsTotal = Number(env.RP_MAX_WS_TOTAL);
	if (env.RP_DIRECT_PING_MS) c.limits.directPingMs = Number(env.RP_DIRECT_PING_MS);
	if (env.RP_DIRECT_PONG_TIMEOUT_MS) c.limits.directPongTimeoutMs = Number(env.RP_DIRECT_PONG_TIMEOUT_MS);
	return c;
}

export const SINGLE_HOST_DEFAULT_DIRECT_PING_MS = 45_000;

/** Normaliza (aplica defaults) y valida un objeto de configuración. */
export function parseConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): Config {
	if (raw !== undefined && raw !== null && !isPlainObject(raw)) {
		throw new Error("configuración inválida:\n  /: debe ser un objeto JSON");
	}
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
	const cfg = cleaned as Config;
	const trimmedPublicUrl = cfg.publicUrl.trim();
	if (trimmedPublicUrl.length === 0) {
		throw new Error("configuración inválida:\n  /publicUrl: no puede estar vacía");
	}
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(trimmedPublicUrl);
	} catch {
		throw new Error(`configuración inválida:\n  /publicUrl: URL inválida (${cfg.publicUrl})`);
	}
	if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
		throw new Error(`configuración inválida:\n  /publicUrl: debe usar esquema http: o https: (${cfg.publicUrl})`);
	}
	if (cfg.limits.maxBufferedBytes > cfg.limits.hardBufferedBytes) {
		throw new Error("configuración inválida:\n  /limits/maxBufferedBytes: no puede superar hardBufferedBytes");
	}
	if (cfg.limits.directPongTimeoutMs >= cfg.limits.directPingMs) {
		throw new Error("configuración inválida:\n  /limits/directPongTimeoutMs: debe ser menor que directPingMs");
	}
	if (
		cfg.listen.httpPort !== undefined &&
		cfg.listen.httpPort > 0 &&
		cfg.listen.port > 0 &&
		cfg.listen.httpPort === cfg.listen.port
	) {
		throw new Error("configuración inválida:\n  /listen/httpPort: no puede coincidir con listen.port");
	}
	return cfg;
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
