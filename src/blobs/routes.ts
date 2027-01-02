import { Type } from "@sinclair/typebox";
import type { Ctx } from "../context.js";
import type { HttpAuth } from "../http/auth.js";
import type { TypeBoxFastifyInstance } from "../http/server.js";
import { RelayError } from "../util/errors.js";
import { AGENT_MEDIA_MIMES, BLOB_ID_RE, sanitizeMime } from "./store.js";

const AGENT_MEDIA_PREFIX = "agent_media:";
const MACHINE_UPLOAD_PREFIX = "machine:";
const BlobUploadHeaders = Type.Object({
	"x-rp-blob-scope": Type.Optional(Type.String({ maxLength: 64 })),
	"x-rp-agent-id": Type.Optional(Type.String({ maxLength: 256 })),
});

function headerString(v: string | string[] | undefined): string {
	if (typeof v === "string") return v.trim();
	if (Array.isArray(v)) return (v[0] ?? "").trim();
	return "";
}

export function registerBlobRoutes(app: TypeBoxFastifyInstance, c: () => Ctx, auth: HttpAuth): void {
	app.post(
		"/v1/blobs",
		{
			schema: { headers: BlobUploadHeaders },
			preHandler: auth.deviceOrMachine,
			config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
		},
		async (req, reply) => {
			const rawScope = headerString(req.headers["x-rp-blob-scope"]);
			const isAgentMedia = rawScope.length > 0;
			let uploadedBy = req.device ? req.device.id : `machine:${req.machine!.id}`;

			if (isAgentMedia) {
				if (rawScope !== "agent_media") {
					throw new RelayError("bad_request", "scope de adjunto inválido");
				}
				if (!req.machine) {
					throw new RelayError("bad_request", "solo una máquina puede usar scope agent_media");
				}
				const agentId = headerString(req.headers["x-rp-agent-id"]);
				if (!agentId) {
					throw new RelayError("bad_request", "falta la cabecera X-Rp-Agent-Id");
				}
				const agent = c().repos.agents.get(agentId);
				if (!agent || agent.machine_id !== req.machine.id || agent.archived_at !== null) {
					throw new RelayError("not_found", "agente no encontrado");
				}
				if (agent.redacted === 1) {
					return reply.code(403).send({
						error: { code: "forbidden", message: "el agente está redactado y no puede subir media" },
					});
				}
				uploadedBy = `${AGENT_MEDIA_PREFIX}${agent.id}`;
			}

			const part = await req.file();
			if (!part) throw new RelayError("bad_request", "falta el campo multipart 'file'");
			if (isAgentMedia) {
				const mime = sanitizeMime(part.mimetype);
				if (!AGENT_MEDIA_MIMES.has(mime)) {
					part.file.resume();
					throw new RelayError("bad_request", "tipo de imagen no permitido para agent_media");
				}
			}
			const row = await c().blobs.save(part.file, {
				name: part.filename,
				mime: part.mimetype,
				uploadedBy,
				requireRasterImage: isAgentMedia,
			});
			return reply.code(201).send({ blobId: row.id, sha256: row.sha256, size: row.size, mime: row.mime });
		},
	);

	app.get(
		"/v1/blobs/:id",
		{ schema: { params: Type.Object({ id: Type.String() }) }, preHandler: auth.deviceOrMachine },
		async (req, reply) => {
			if (!BLOB_ID_RE.test(req.params.id)) throw new RelayError("not_found", "adjunto no encontrado");
			const { repos, blobs } = c();
			const row = repos.blobs.get(req.params.id);
			if (!row || row.expires_at <= Date.now()) throw new RelayError("not_found", "adjunto no encontrado o caducado");
			if (req.device) {
				const isOwn = row.uploaded_by === req.device.id;
				let isGranted = repos.blobs.grantedToDevice(row.id, req.device.id);
				if (isGranted && row.uploaded_by?.startsWith(MACHINE_UPLOAD_PREFIX)) {
					const machineId = row.uploaded_by.slice(MACHINE_UPLOAD_PREFIX.length);
					const machine = machineId ? repos.machines.get(machineId) : undefined;
					if (!machine || machine.revoked_at !== null) {
						isGranted = false;
					}
				}
				let isAllowedAgentMedia = false;
				if (!isOwn && !isGranted && row.uploaded_by?.startsWith(AGENT_MEDIA_PREFIX)) {
					const agentId = row.uploaded_by.slice(AGENT_MEDIA_PREFIX.length);
					const agent = agentId ? repos.agents.get(agentId) : undefined;
					const machine = agent ? repos.machines.get(agent.machine_id) : undefined;
					if (agent && machine && !machine.revoked_at && agent.redacted !== 1) {
						isAllowedAgentMedia = true;
					}
				}
				if (!isOwn && !isGranted && !isAllowedAgentMedia) {
					throw new RelayError("not_found", "adjunto no encontrado");
				}
			}
			if (req.machine && !repos.blobs.granted(row.id, req.machine.id))
				throw new RelayError("not_found", "adjunto no encontrado");
			const f = blobs.open(row.id);
			if (!f) {
				repos.blobs.delete(row.id);
				throw new RelayError("not_found", "adjunto no encontrado");
			}
			const filename = encodeURIComponent(row.name ?? row.id);
			return reply
				.header("Content-Type", row.mime ?? "application/octet-stream")
				.header("Content-Length", f.size)
				.header("Content-Disposition", `attachment; filename*=UTF-8''${filename}`)
				.header("ETag", `"${row.sha256}"`)
				.header("X-Content-Type-Options", "nosniff")
				.header("Cache-Control", "private, max-age=3600")
				.send(f.stream);
		},
	);
}
