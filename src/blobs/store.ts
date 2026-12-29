import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, statSync } from "node:fs";
import { readdir, rename, rm, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ulid } from "ulid";
import type { BlobRow } from "../db/repos/blobs.js";
import type { Repos } from "../db/repos/index.js";
import { RelayError } from "../util/errors.js";
import { DAY, HOUR } from "../util/time.js";

export const BLOB_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const AGENT_MEDIA_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const SAFE_MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/i;

export function detectRasterImageMime(head: Buffer): string | null {
	if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
		return "image/png";
	}
	if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
		return "image/jpeg";
	}
	if (head.length >= 6) {
		const sig = head.subarray(0, 6).toString("ascii");
		if (sig === "GIF87a" || sig === "GIF89a") return "image/gif";
	}
	if (
		head.length >= 12 &&
		head.subarray(0, 4).toString("ascii") === "RIFF" &&
		head.subarray(8, 12).toString("ascii") === "WEBP"
	) {
		return "image/webp";
	}
	return null;
}

export function sanitizeMime(mime: string | undefined): string {
	const base = (mime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
	return SAFE_MIME_RE.test(base) ? base : "application/octet-stream";
}

const isControl = (ch: string): boolean => {
	const c = ch.charCodeAt(0);
	return c < 0x20 || c === 0x7f;
};

export function sanitizeName(name: string | undefined): string {
	const base = (name ?? "archivo").split(/[\\/]/).pop() ?? "archivo";
	const clean = [...base]
		.filter((ch) => !isControl(ch) && ch !== '"')
		.join("")
		.trim()
		.slice(0, 200);
	return clean || "archivo";
}

export class BlobStore {
	private resolvedDir: string;
	private inFlightBytes = 0;
	private committedBytes = 0;
	private gcInFlight: Promise<number> | null = null;
	constructor(
		private dir: string,
		private repos: Repos,
		private limits: { blobMaxBytes: number; blobTotalMaxBytes?: number; blobTtlDays: number },
	) {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		this.resolvedDir = resolve(dir);
	}

	path(id: string): string {
		if (!BLOB_ID_RE.test(id)) throw new RelayError("not_found", "adjunto no encontrado");
		const full = resolve(this.resolvedDir, id);
		if (!full.startsWith(`${this.resolvedDir}${sep}`)) {
			throw new RelayError("not_found", "adjunto no encontrado");
		}
		return full;
	}

	async save(
		stream: Readable,
		meta: { name?: string; mime?: string; uploadedBy: string; requireRasterImage?: boolean },
	): Promise<BlobRow> {
		const id = ulid();
		const tmp = join(this.dir, `${id}.part`);
		const hash = createHash("sha256");
		let size = 0;
		let accounted = 0;
		const headBuf = meta.requireRasterImage ? Buffer.alloc(12) : null;
		let headLen = 0;
		let magicChecked = false;
		const declaredMime = sanitizeMime(meta.mime);
		const max = this.limits.blobMaxBytes;
		const totalMax = this.limits.blobTotalMaxBytes ?? 1_073_741_824;
		let activeBytes = this.repos.blobs.totalActiveBytes(Date.now());
		let committedBase = this.committedBytes;
		let earlyError: unknown;
		let hasEarlyError = false;
		const onEarlyError = (err: unknown) => {
			if (!hasEarlyError) {
				earlyError = err;
				hasEarlyError = true;
			}
		};
		stream.on("error", onEarlyError);
		try {
			if (activeBytes + (this.committedBytes - committedBase) + this.inFlightBytes + max > totalMax) {
				await this.gc();
				activeBytes = this.repos.blobs.totalActiveBytes(Date.now());
				committedBase = this.committedBytes;
			}
			const prePipelineError = hasEarlyError ? earlyError : stream.errored;
			if (prePipelineError !== null && prePipelineError !== undefined) {
				if (prePipelineError instanceof RelayError) throw prePipelineError;
				if ((prePipelineError as { code?: string }).code === "FST_REQ_FILE_TOO_LARGE") {
					throw new RelayError("too_large", `el archivo supera ${max} bytes`);
				}
				throw prePipelineError;
			}
			if (hasEarlyError) {
				throw earlyError;
			}
			if (stream.destroyed) {
				throw Object.assign(new Error("Premature close"), { code: "ERR_STREAM_PREMATURE_CLOSE" });
			}
			if (activeBytes + (this.committedBytes - committedBase) + this.inFlightBytes > totalMax) {
				activeBytes = this.repos.blobs.totalActiveBytes(Date.now());
				committedBase = this.committedBytes;
				if (activeBytes + this.inFlightBytes > totalMax) {
					stream.destroy();
					throw new RelayError("too_large", `la cuota total de adjuntos supera ${totalMax} bytes`);
				}
			}
		} finally {
			if (stream.errored && !hasEarlyError) {
				stream.once("error", () => {});
			}
			stream.off("error", onEarlyError);
		}
		const onData = (chunk: Buffer) => {
			size += chunk.length;
			accounted += chunk.length;
			this.inFlightBytes += chunk.length;
			hash.update(chunk);
			if (headBuf && headLen < headBuf.length) {
				const copyLen = Math.min(chunk.length, headBuf.length - headLen);
				chunk.copy(headBuf, headLen, 0, copyLen);
				headLen += copyLen;
				if (headLen >= headBuf.length && !magicChecked) {
					magicChecked = true;
					const sniffed = detectRasterImageMime(headBuf);
					if (!sniffed || sniffed !== declaredMime) {
						stream.destroy(new RelayError("bad_request", "el archivo no es una imagen raster válida"));
						return;
					}
				}
			}
			if (size > max) {
				stream.destroy(new RelayError("too_large", `el archivo supera ${max} bytes`));
			} else if (activeBytes + (this.committedBytes - committedBase) + this.inFlightBytes > totalMax) {
				// Re-check live persisted bytes in case concurrent GC freed space while streaming.
				activeBytes = this.repos.blobs.totalActiveBytes(Date.now());
				committedBase = this.committedBytes;
				if (activeBytes + this.inFlightBytes > totalMax) {
					stream.destroy(new RelayError("too_large", `la cuota total de adjuntos supera ${totalMax} bytes`));
				}
			}
		};
		stream.on("data", onData);
		try {
			try {
				await pipeline(stream, createWriteStream(tmp, { mode: 0o600 }));
				if ((stream as { truncated?: boolean }).truncated)
					throw new RelayError("too_large", `el archivo supera ${max} bytes`);
				if (headBuf && !magicChecked) {
					const sniffed = detectRasterImageMime(headBuf.subarray(0, headLen));
					if (!sniffed || sniffed !== declaredMime) {
						throw new RelayError("bad_request", "el archivo no es una imagen raster válida");
					}
				}
			} catch (e) {
				await rm(tmp, { force: true });
				if (e instanceof RelayError) throw e;
				if ((e as { code?: string }).code === "FST_REQ_FILE_TOO_LARGE")
					throw new RelayError("too_large", `el archivo supera ${max} bytes`);
				throw e;
			}

			// Enforce cumulative quota across persisted active blobs and concurrent in-flight uploads.
			const overQuota = () => this.repos.blobs.totalActiveBytes(Date.now()) + this.inFlightBytes > totalMax;
			if (overQuota()) {
				await this.gc();
				if (overQuota()) {
					await rm(tmp, { force: true });
					throw new RelayError("too_large", `la cuota total de adjuntos supera ${totalMax} bytes`);
				}
			}

			try {
				await rename(tmp, this.path(id));
			} catch (e) {
				await rm(tmp, { force: true });
				throw e;
			}

			const now = Date.now();
			const row: BlobRow = {
				id,
				sha256: hash.digest("hex"),
				name: sanitizeName(meta.name),
				mime: sanitizeMime(meta.mime),
				size,
				uploaded_by: meta.uploadedBy,
				created_at: now,
				expires_at: now + this.limits.blobTtlDays * DAY,
			};
			try {
				this.repos.blobs.insert(row);
				this.committedBytes += row.size;
			} catch (e) {
				await rm(this.path(id), { force: true });
				throw e;
			}
			return row;
		} finally {
			stream.off("data", onData);
			this.inFlightBytes -= accounted;
		}
	}

	open(id: string) {
		const p = this.path(id);
		const st = statSync(p, { throwIfNoEntry: false });
		if (!st) return null;
		return { stream: createReadStream(p), size: st.size };
	}

	/** Borra blobs caducados (archivo + fila) y archivos huérfanos o `.part` viejos. */
	gc(now = Date.now(), statFn: (path: string) => Promise<{ mtimeMs: number }> = stat): Promise<number> {
		if (this.gcInFlight) return this.gcInFlight;
		const run = this.runGc(now, statFn).finally(() => {
			if (this.gcInFlight === run) this.gcInFlight = null;
		});
		this.gcInFlight = run;
		return run;
	}

	private async runGc(now: number, statFn: (path: string) => Promise<{ mtimeMs: number }>): Promise<number> {
		let n = 0;
		for (const b of this.repos.blobs.expired(now)) {
			await rm(this.path(b.id), { force: true });
			this.repos.blobs.delete(b.id);
			n++;
		}
		const files = await readdir(this.dir);
		const known = new Set(this.repos.blobs.all().map((b) => b.id));
		for (const f of files) {
			const isPart = f.endsWith(".part");
			const id = isPart ? f.slice(0, -5) : f;
			if (!isPart && known.has(id)) continue;
			const full = join(this.dir, f);
			const st = await statFn(full).catch(() => null);
			if (!st) continue;
			const age = now - st.mtimeMs;
			if (age > HOUR) {
				await rm(full, { force: true });
				n++;
			}
		}
		return n;
	}
}
