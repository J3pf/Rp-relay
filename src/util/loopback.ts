import { isIP } from "node:net";

const LOOPBACK_IPV4_RE = /^127\.(?:\d{1,3}\.){2}\d{1,3}$/;
const PROXY_HEADERS = [
	"x-forwarded-for",
	"x-forwarded-host",
	"x-forwarded-proto",
	"forwarded",
	"x-real-ip",
	"cf-connecting-ip",
	"cf-ray",
	"true-client-ip",
	"via",
] as const;

export function normalizeIp(ip: string): string {
	const trimmed = ip.trim();
	if (trimmed.toLowerCase().startsWith("::ffff:")) {
		const v4 = trimmed.slice(7);
		if (isIP(v4) === 4) return v4;
	}
	return trimmed;
}

/** Returns true for IPv4 loopback (127.0.0.0/8, including ::ffff:-mapped) and IPv6 loopback (::1). */
export function isLoopbackAddress(addr: string | null | undefined): boolean {
	if (!addr) return false;
	const norm = normalizeIp(addr);
	if (norm === "::1") return true;
	return isIP(norm) === 4 && LOOPBACK_IPV4_RE.test(norm);
}

/** Returns true for loopback hostnames or IP literals (localhost, 127.0.0.0/8, ::1, [::1]). */
export function isLoopbackHost(host: string | null | undefined): boolean {
	if (!host) return false;
	const trimmed = host.trim().toLowerCase();
	if (trimmed === "localhost") return true;
	const unbracketed = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
	return isLoopbackAddress(unbracketed);
}

/** Returns true if any standard reverse-proxy client-IP header is present. */
export function hasProxyHeaders(headers: Record<string, string | string[] | undefined>): boolean {
	for (const name of PROXY_HEADERS) {
		if (headers[name] !== undefined) return true;
	}
	return false;
}
