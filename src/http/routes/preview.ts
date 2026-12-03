import type { HostTunnelHttpRes } from "@j3pf/rp-protocol";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Ctx } from "../../context.js";
import type { TypeBoxFastifyInstance } from "../server.js";

const MAX_REQ_BODY_BYTES = 512 * 1024;
const ALLOWED_HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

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
]);

function extractTargetPath(rawUrl: string, token: string): string | null {
	const prefix = `/preview/${token}`;
	if (!rawUrl.startsWith(prefix)) return null;
	const rest = rawUrl.slice(prefix.length);
	if (!rest) return "/";
	if (rest.startsWith("?")) return `/${rest}`;
	if (!rest.startsWith("/")) return null;
	if (rest.startsWith("//")) return null;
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

export function registerPreview(app: TypeBoxFastifyInstance, c: () => Ctx): void {
	app.register(async (scope) => {
		scope.removeAllContentTypeParsers();
		scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: MAX_REQ_BODY_BYTES }, (_req, body, done) => {
			done(null, body);
		});

		const handler = async (req: FastifyRequest<{ Params: { token: string } }>, reply: FastifyReply) => {
			const method = req.method.toUpperCase();
			if (!ALLOWED_HTTP_METHODS.has(method)) {
				return reply.code(405).type("text/plain; charset=utf-8").send("Method Not Allowed");
			}
			const token = req.params.token;
			const check = c().preview.validate(token);
			if (!check.ok) {
				return reply
					.code(check.status)
					.header("X-Robots-Tag", "noindex, nofollow")
					.header("Cache-Control", "no-store")
					.type("text/plain; charset=utf-8")
					.send(check.message);
			}

			const targetPath = extractTargetPath(req.raw.url ?? req.url, token);
			if (!targetPath || targetPath.length > 4096) {
				return reply.code(400).type("text/plain; charset=utf-8").send("Invalid preview path");
			}

			let bodyBase64: string | undefined;
			if (req.body !== undefined && req.body !== null) {
				const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body), "utf8");
				if (buf.length > MAX_REQ_BODY_BYTES) {
					return reply.code(413).type("text/plain; charset=utf-8").send("Request body too large");
				}
				if (buf.length > 0) bodyBase64 = buf.toString("base64");
			}

			const res = await c().hosts.request(check.session.machineId, "host.tunnel.http.req", {
				port: check.session.port,
				method,
				path: targetPath,
				headers: sanitizeRequestHeaders(req.headers),
				...(bodyBase64 ? { bodyBase64 } : {}),
			});

			reply
				.header("X-Robots-Tag", "noindex, nofollow")
				.header("Cache-Control", "no-store")
				.header("Referrer-Policy", "no-referrer");

			if (!res.ok) {
				const status = res.code === "host_offline" ? 502 : res.code === "timeout" ? 504 : 502;
				return reply.code(status).type("text/plain; charset=utf-8").send(res.message);
			}

			const payload = res.d as HostTunnelHttpRes;
			if (payload.error && !payload.bodyBase64) {
				return reply
					.code(payload.status || 502)
					.type("text/plain; charset=utf-8")
					.send(payload.error);
			}

			for (const [rawKey, rawVal] of Object.entries(payload.headers ?? {})) {
				const key = rawKey.toLowerCase();
				if (STRIP_RES_HEADERS.has(key)) continue;
				if (key === "location") {
					if (rawVal.startsWith("//")) continue;
					if (rawVal.startsWith("/")) {
						reply.header("location", `/preview/${token}${rawVal}`);
						continue;
					}
				}
				reply.header(key, rawVal);
			}

			// Re-assert relay security headers last so proxied responses can never overwrite them.
			reply
				.header("X-Robots-Tag", "noindex, nofollow")
				.header("Cache-Control", "no-store")
				.header("Referrer-Policy", "no-referrer");

			const bodyBuf = payload.bodyBase64 ? Buffer.from(payload.bodyBase64, "base64") : Buffer.alloc(0);
			return reply.code(payload.status || 200).send(bodyBuf);
		};

		scope.all("/preview/:token", handler);
		scope.all("/preview/:token/*", handler);
	});
}
