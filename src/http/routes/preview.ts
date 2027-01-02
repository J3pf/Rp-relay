import { validateHeaderName, validateHeaderValue } from "node:http";
import type { HostTunnelHttpRes } from "@j3pf/rp-protocol";
import { Type } from "@sinclair/typebox";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Ctx } from "../../context.js";
import type { TypeBoxFastifyInstance } from "../server.js";

const PreviewTokenParams = Type.Object({
	token: Type.String({ pattern: "^[0-9a-f]{64}$" }),
});
const PreviewWildcardParams = Type.Object({
	token: Type.String({ pattern: "^[0-9a-f]{64}$" }),
	"*": Type.Optional(Type.String({ maxLength: 4096 })),
});

const MAX_REQ_BODY_BYTES = 512 * 1024;
const ALLOWED_HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const PREVIEW_COOKIE_NAME = "__rp_preview";
const PREVIEW_COOKIE_RE = /(?:^|;\s*)__rp_preview=([0-9a-f]{64})(?:;|$)/;
const RESERVED_RELAY_PREFIXES = ["/v1", "/admin", "/ws", "/preview", "/healthz"];

const STRIP_REQ_HEADERS = new Set([
	"host",
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"authorization",
	"cookie",
	"content-length",
	"x-forwarded-for",
	"x-forwarded-host",
	"x-forwarded-proto",
	"forwarded",
]);

const STRIP_RES_HEADERS = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"content-length",
	"cache-control",
	"referrer-policy",
	"x-robots-tag",
	"set-cookie",
	"service-worker-allowed",
	"access-control-expose-headers",
	"strict-transport-security",
	"clear-site-data",
	"nel",
	"report-to",
	"cross-origin-resource-policy",
]);

const ALLOWED_MUTATING_FETCH_SITES = new Set(["same-origin", "none"]);

function headerText(value: string | string[] | undefined): string {
	if (typeof value === "string") return value.trim();
	if (Array.isArray(value)) return value.join(", ").trim();
	return "";
}

function isServiceWorkerRequest(req: FastifyRequest): boolean {
	if (headerText(req.headers["service-worker"]).length > 0) return true;
	return headerText(req.headers["sec-fetch-dest"]).toLowerCase() === "serviceworker";
}

function isSameOriginHeader(originHeader: string, req: FastifyRequest): boolean {
	try {
		const parsed = new URL(originHeader);
		const host = headerText(req.headers.host);
		const expectedProtocol = `${req.protocol.toLowerCase()}:`;
		return (
			Boolean(host) &&
			parsed.protocol.toLowerCase() === expectedProtocol &&
			parsed.host.toLowerCase() === host.toLowerCase()
		);
	} catch {
		return false;
	}
}

function extractTargetPath(rawUrl: string, token: string): string | null {
	const prefix = `/preview/${token}`;
	if (!rawUrl.startsWith(prefix)) return null;
	const rest = rawUrl.slice(prefix.length);
	if (!rest) return "/";
	if (rest.startsWith("?")) return `/${rest}`;
	if (!rest.startsWith("/")) return null;
	if (rest.startsWith("//") || rest.startsWith("/\\")) return null;
	return rest;
}

function sanitizeRequestHeaders(headers: FastifyRequest["headers"]): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [rawKey, rawVal] of Object.entries(headers)) {
		const key = rawKey.toLowerCase();
		if (STRIP_REQ_HEADERS.has(key) || key.startsWith("proxy-")) continue;
		if (rawVal === undefined) continue;
		out[key] = Array.isArray(rawVal) ? rawVal.join(", ") : String(rawVal);
	}
	return out;
}

function encodeRequestBody(body: unknown): { ok: true; bodyBase64?: string } | { ok: false } {
	if (body === undefined || body === null) return { ok: true };
	let buf: Buffer;
	if (Buffer.isBuffer(body)) {
		buf = body;
	} else if (typeof body === "string") {
		buf = Buffer.from(body, "utf8");
	} else {
		buf = Buffer.from(JSON.stringify(body), "utf8");
	}
	if (buf.length > MAX_REQ_BODY_BYTES) return { ok: false };
	return buf.length > 0 ? { ok: true, bodyBase64: buf.toString("base64") } : { ok: true };
}

function isReservedRelayPath(urlPath: string): boolean {
	const clean = urlPath.split("?")[0] ?? "/";
	for (const prefix of RESERVED_RELAY_PREFIXES) {
		if (clean === prefix || clean.startsWith(`${prefix}/`)) return true;
	}
	return false;
}

function extractPreviewCookie(cookieHeader: string | string[] | undefined): string | null {
	if (!cookieHeader) return null;
	const raw = Array.isArray(cookieHeader) ? cookieHeader.join("; ") : cookieHeader;
	const match = PREVIEW_COOKIE_RE.exec(raw);
	return match?.[1] ?? null;
}

function trySetHeader(reply: FastifyReply, key: string, value: string): void {
	try {
		validateHeaderName(key);
		validateHeaderValue(key, value);
		reply.header(key, value);
	} catch {
		// Ignore invalid upstream header name or value
	}
}

function buildPreviewSessionCookie(token: string, expiresAt: number, req: FastifyRequest): string {
	const isHttps = req.protocol === "https";
	const maxAge = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
	return `${PREVIEW_COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps ? "; Secure" : ""}`;
}

function buildClearPreviewSessionCookie(req: FastifyRequest): string {
	const isHttps = req.protocol === "https";
	return `${PREVIEW_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isHttps ? "; Secure" : ""}`;
}

type ReadRawBodyResult = { ok: true; body?: Buffer } | { ok: false; reason: "too_large" | "aborted" };

async function readRawRequestBody(req: FastifyRequest): Promise<ReadRawBodyResult> {
	if (req.raw.readableEnded) return { ok: true };
	if (req.raw.aborted || req.raw.destroyed) return { ok: false, reason: "aborted" };
	const chunks: Buffer[] = [];
	let total = 0;
	try {
		for await (const chunk of req.raw) {
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			total += buf.length;
			if (total > MAX_REQ_BODY_BYTES) return { ok: false, reason: "too_large" };
			chunks.push(buf);
		}
	} catch (err) {
		const code = (err as { code?: string } | null)?.code;
		if (
			req.raw.aborted ||
			req.raw.destroyed ||
			code === "ERR_STREAM_PREMATURE_CLOSE" ||
			code === "ECONNRESET" ||
			code === "ABORT_ERR"
		) {
			return { ok: false, reason: "aborted" };
		}
		throw err;
	}
	return chunks.length > 0 ? { ok: true, body: Buffer.concat(chunks, total) } : { ok: true };
}

async function proxyPreviewRequest(
	req: FastifyRequest,
	reply: FastifyReply,
	c: () => Ctx,
	token: string,
	targetPath: string,
	opts: { setCookie: boolean; rewriteLocations: boolean; clearCookieOnNotFound?: boolean; bodyOverride?: unknown },
) {
	if (isServiceWorkerRequest(req)) {
		return reply
			.code(403)
			.header("X-Robots-Tag", "noindex, nofollow")
			.header("Cache-Control", "no-store")
			.header("Cross-Origin-Resource-Policy", "same-origin")
			.type("text/plain; charset=utf-8")
			.send("Service worker requests are not allowed in preview");
	}
	const method = req.method.toUpperCase();
	if (!ALLOWED_HTTP_METHODS.has(method)) {
		return reply.code(405).type("text/plain; charset=utf-8").send("Method Not Allowed");
	}
	const check = c().preview.validate(token);
	if (!check.ok) {
		if (opts.clearCookieOnNotFound && check.status === 404) {
			reply.header("Set-Cookie", buildClearPreviewSessionCookie(req));
		}
		return reply
			.code(check.status)
			.header("X-Robots-Tag", "noindex, nofollow")
			.header("Cache-Control", "no-store")
			.type("text/plain; charset=utf-8")
			.send(check.message);
	}
	if (
		!targetPath.startsWith("/") ||
		targetPath.startsWith("//") ||
		targetPath.startsWith("/\\") ||
		targetPath.length > 4096
	) {
		return reply.code(400).type("text/plain; charset=utf-8").send("Invalid preview path");
	}

	const encoded = encodeRequestBody(opts.bodyOverride !== undefined ? opts.bodyOverride : req.body);
	if (!encoded.ok) {
		return reply.code(413).type("text/plain; charset=utf-8").send("Request body too large");
	}

	const ac = new AbortController();
	const onClose = () => {
		if (!reply.raw.writableEnded) ac.abort();
	};
	reply.raw.once("close", onClose);
	let res: Awaited<ReturnType<Ctx["hosts"]["request"]>>;
	try {
		res = await c().hosts.request(
			check.session.machineId,
			"host.tunnel.http.req",
			{
				port: check.session.port,
				method,
				path: targetPath,
				headers: sanitizeRequestHeaders(req.headers),
				...(encoded.bodyBase64 ? { bodyBase64: encoded.bodyBase64 } : {}),
			},
			{ signal: ac.signal },
		);
	} finally {
		reply.raw.off("close", onClose);
	}

	if (ac.signal.aborted || reply.raw.destroyed) {
		reply.hijack();
		return;
	}

	reply
		.header("X-Robots-Tag", "noindex, nofollow")
		.header("Cache-Control", "no-store")
		.header("Referrer-Policy", "no-referrer")
		.header("Cross-Origin-Resource-Policy", "same-origin");

	if (!res.ok) {
		const status = res.code === "host_offline" ? 502 : res.code === "timeout" ? 504 : 502;
		return reply.code(status).type("text/plain; charset=utf-8").send(res.message);
	}

	const payload = res.d as HostTunnelHttpRes & { bodyBuffer?: Buffer };
	const rawStatus = payload.status;
	const validUpstreamStatus =
		typeof rawStatus === "number" && Number.isInteger(rawStatus) && rawStatus >= 200 && rawStatus <= 599
			? rawStatus
			: null;
	if (payload.error && !payload.bodyBase64 && !payload.bodyBuffer) {
		return reply
			.code(validUpstreamStatus ?? 502)
			.type("text/plain; charset=utf-8")
			.send(payload.error);
	}
	if (typeof rawStatus === "number" && validUpstreamStatus === null) {
		return reply.code(502).type("text/plain; charset=utf-8").send("Bad Gateway");
	}

	for (const [rawKey, rawVal] of Object.entries(payload.headers ?? {})) {
		const key = rawKey.toLowerCase();
		if (STRIP_RES_HEADERS.has(key) || key.startsWith("access-control-allow-")) continue;
		if (key === "location") {
			const loc = rawVal.trim();
			if (!loc.startsWith("/") || loc.startsWith("//") || loc.startsWith("/\\")) {
				continue;
			}
			trySetHeader(reply, "location", opts.rewriteLocations ? `/preview/${token}${loc}` : loc);
			continue;
		}
		trySetHeader(reply, key, rawVal);
	}

	// Re-assert relay security headers last so proxied responses can never overwrite them.
	reply
		.header("X-Robots-Tag", "noindex, nofollow")
		.header("Cache-Control", "no-store")
		.header("Referrer-Policy", "no-referrer")
		.header("Cross-Origin-Resource-Policy", "same-origin");
	if (opts.setCookie) {
		reply.header("Set-Cookie", buildPreviewSessionCookie(token, check.session.expiresAt, req));
	}

	const bodyBuf =
		payload.bodyBuffer ?? (payload.bodyBase64 ? Buffer.from(payload.bodyBase64, "base64") : Buffer.alloc(0));
	return reply.code(validUpstreamStatus ?? 200).send(bodyBuf);
}

/**
 * Serves SPA root-relative assets and API calls (`/assets/...`, `/src/...`, `/_next/...`)
 * when no relay route matches and the browser carries a valid HttpOnly `__rp_preview` cookie.
 * Returns `true` if handled, or `false` so the caller can emit standard relay 404.
 */
export async function tryHandlePreviewFallback(
	req: FastifyRequest,
	reply: FastifyReply,
	c: () => Ctx,
): Promise<boolean> {
	const rawUrl = req.raw.url ?? req.url;
	if (!rawUrl || isReservedRelayPath(rawUrl)) return false;
	const token = extractPreviewCookie(req.headers.cookie);
	if (!token) return false;

	if (isServiceWorkerRequest(req)) {
		await reply
			.code(403)
			.header("X-Robots-Tag", "noindex, nofollow")
			.header("Cache-Control", "no-store")
			.header("Cross-Origin-Resource-Policy", "same-origin")
			.type("text/plain; charset=utf-8")
			.send("Service worker requests are not allowed in preview");
		return true;
	}

	const method = req.method.toUpperCase();
	let bodyOverride: Buffer | undefined;
	if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
		const fetchSite = headerText(req.headers["sec-fetch-site"]).toLowerCase();
		const originHeader = headerText(req.headers.origin);
		const allowed =
			fetchSite !== ""
				? ALLOWED_MUTATING_FETCH_SITES.has(fetchSite)
				: originHeader !== "" && isSameOriginHeader(originHeader, req);
		if (!allowed) {
			await reply
				.code(403)
				.header("X-Robots-Tag", "noindex, nofollow")
				.header("Cache-Control", "no-store")
				.header("Cross-Origin-Resource-Policy", "same-origin")
				.type("text/plain; charset=utf-8")
				.send("Cross-site preview request blocked");
			return true;
		}
		// Validate the preview token before buffering any request body to avoid unauthenticated memory consumption.
		const check = c().preview.validate(token);
		if (!check.ok) {
			if (check.status === 404) {
				reply.header("Set-Cookie", buildClearPreviewSessionCookie(req));
			}
			await reply
				.code(check.status)
				.header("X-Robots-Tag", "noindex, nofollow")
				.header("Cache-Control", "no-store")
				.header("Cross-Origin-Resource-Policy", "same-origin")
				.type("text/plain; charset=utf-8")
				.send(check.message);
			return true;
		}
		if (req.body === undefined) {
			const rawRead = await readRawRequestBody(req);
			if (!rawRead.ok) {
				if (rawRead.reason === "aborted" || reply.raw.destroyed) {
					reply.hijack();
					return true;
				}
				await reply
					.code(413)
					.header("X-Robots-Tag", "noindex, nofollow")
					.header("Cache-Control", "no-store")
					.header("Cross-Origin-Resource-Policy", "same-origin")
					.type("text/plain; charset=utf-8")
					.send("Request body too large");
				return true;
			}
			bodyOverride = rawRead.body;
		}
	}

	await proxyPreviewRequest(req, reply, c, token, rawUrl, {
		setCookie: false,
		rewriteLocations: false,
		clearCookieOnNotFound: true,
		bodyOverride,
	});
	return true;
}

export function registerPreview(app: TypeBoxFastifyInstance, c: () => Ctx): void {
	app.register(async (scope) => {
		scope.removeAllContentTypeParsers();
		scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: MAX_REQ_BODY_BYTES }, (_req, body, done) => {
			done(null, body);
		});

		const handler = async (req: FastifyRequest<{ Params: { token: string } }>, reply: FastifyReply) => {
			const token = req.params.token;
			const targetPath = extractTargetPath(req.raw.url ?? req.url, token);
			if (!targetPath) {
				return reply.code(400).type("text/plain; charset=utf-8").send("Invalid preview path");
			}
			return proxyPreviewRequest(req, reply, c, token, targetPath, { setCookie: true, rewriteLocations: true });
		};

		scope.all("/preview/:token", { schema: { params: PreviewTokenParams } }, handler);
		scope.all("/preview/:token/*", { schema: { params: PreviewWildcardParams } }, handler);
	});
}
