import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, connectAgent, pairDevice, pairMachine, startRelay, type TestRelay } from "./helpers.js";

// Minimal valid 1x1 PNG (67 bytes)
const TINY_PNG = Buffer.from(
	"89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082",
	"hex",
);
// Minimal valid JPEG header + EOI
const TINY_JPEG = Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex");
// Minimal valid WebP RIFF header
const TINY_WEBP = Buffer.concat([
	Buffer.from("RIFF"),
	Buffer.from([0x10, 0x00, 0x00, 0x00]),
	Buffer.from("WEBPVP8 "),
	Buffer.alloc(8),
]);
// Minimal valid GIF89a header
const TINY_GIF = Buffer.from("47494638396101000100800000000000ffffff2c00000000010001000002024401003b", "hex");

let t: TestRelay;
beforeEach(async () => {
	t = await startRelay({ limits: { blobMaxBytes: 16 * 1024 } });
});
afterEach(async () => {
	await t.stop();
	cleanup(t);
});

async function uploadBlob(
	token: string,
	content: Buffer | string,
	opts: { name?: string; mime?: string; headers?: Record<string, string> } = {},
) {
	const fd = new FormData();
	const mime = opts.mime ?? "image/png";
	const name = opts.name ?? "shot.png";
	fd.append("file", new Blob([new Uint8Array(Buffer.from(content))], { type: mime }), name);
	const res = await fetch(`${t.http}/v1/blobs`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			...(opts.headers ?? {}),
		},
		body: fd,
	});
	return { status: res.status, json: (await res.json()) as any };
}

describe("agent_media blob scope", () => {
	it("allows machine upload of raster images for owned non-redacted agent and paired device download", async () => {
		const dev = await pairDevice(t);
		const machine = await pairMachine(t);
		const agent = await connectAgent(t, machine, "media-1");

		for (const [name, mime, bytes] of [
			["a.png", "image/png", TINY_PNG],
			["b.jpg", "image/jpeg", TINY_JPEG],
			["c.webp", "image/webp", TINY_WEBP],
			["d.gif", "image/gif", TINY_GIF],
		] as const) {
			const up = await uploadBlob(machine.machineToken, bytes, {
				name,
				mime,
				headers: { "x-rp-blob-scope": "agent_media", "x-rp-agent-id": agent.agentId },
			});
			expect(up.status).toBe(201);
			expect(up.json).toMatchObject({
				mime,
				size: bytes.length,
				sha256: createHash("sha256").update(bytes).digest("hex"),
			});
			const row = t.relay.ctx.repos.blobs.get(up.json.blobId);
			expect(row?.uploaded_by).toBe(`agent_media:${agent.agentId}`);

			const dl = await fetch(`${t.http}/v1/blobs/${up.json.blobId}`, {
				headers: { authorization: `Bearer ${dev.deviceToken}` },
			});
			expect(dl.status).toBe(200);
			expect(Buffer.from(await dl.arrayBuffer()).equals(bytes)).toBe(true);
			expect(dl.headers.get("content-type")).toBe(mime);
			expect(dl.headers.get("x-content-type-options")).toBe("nosniff");
			expect(dl.headers.get("etag")).toBe(`"${up.json.sha256}"`);
		}

		agent.client.close();
	});

	it("rejects SVG, non-image MIME types, and spoofed magic bytes with 400 and leaves no files on disk", async () => {
		const machine = await pairMachine(t);
		const agent = await connectAgent(t, machine, "media-mime");
		const headers = { "x-rp-blob-scope": "agent_media", "x-rp-agent-id": agent.agentId };

		const svg = await uploadBlob(machine.machineToken, "<svg xmlns='http://www.w3.org/2000/svg'/>", {
			name: "evil.svg",
			mime: "image/svg+xml",
			headers,
		});
		expect(svg.status).toBe(400);

		const html = await uploadBlob(machine.machineToken, "<html><body>hi</body></html>", {
			name: "evil.html",
			mime: "text/html",
			headers,
		});
		expect(html.status).toBe(400);

		const spoofed = await uploadBlob(machine.machineToken, "<svg><script>alert(1)</script></svg>", {
			name: "fake.png",
			mime: "image/png",
			headers,
		});
		expect(spoofed.status).toBe(400);

		expect(readdirSync(join(t.dir, "blobs"))).toEqual([]);
		expect(t.relay.ctx.repos.blobs.all()).toEqual([]);

		agent.client.close();
	});

	it("rejects upload with 403 for redacted agent and dynamically blocks download when agent becomes redacted", async () => {
		const dev = await pairDevice(t);
		const machine = await pairMachine(t);
		const redactedAgent = await connectAgent(t, machine, "media-redacted", { redacted: true });

		const blocked = await uploadBlob(machine.machineToken, TINY_PNG, {
			headers: { "x-rp-blob-scope": "agent_media", "x-rp-agent-id": redactedAgent.agentId },
		});
		expect(blocked.status).toBe(403);
		expect(blocked.json.error.code).toBe("forbidden");
		expect(readdirSync(join(t.dir, "blobs"))).toEqual([]);

		// Upload while non-redacted, then flip agent to redacted -> download must be 404
		const openAgent = await connectAgent(t, machine, "media-open", { redacted: false });
		const up = await uploadBlob(machine.machineToken, TINY_PNG, {
			headers: { "x-rp-blob-scope": "agent_media", "x-rp-agent-id": openAgent.agentId },
		});
		expect(up.status).toBe(201);

		const before = await fetch(`${t.http}/v1/blobs/${up.json.blobId}`, {
			headers: { authorization: `Bearer ${dev.deviceToken}` },
		});
		expect(before.status).toBe(200);

		t.relay.db.prepare("UPDATE agents SET redacted=1 WHERE id=?").run(openAgent.agentId);

		const after = await fetch(`${t.http}/v1/blobs/${up.json.blobId}`, {
			headers: { authorization: `Bearer ${dev.deviceToken}` },
		});
		expect(after.status).toBe(404);

		redactedAgent.client.close();
		openAgent.client.close();
	});

	it("blocks download with 404 when the owning machine is revoked or agent is deleted", async () => {
		const dev = await pairDevice(t);
		const machine = await pairMachine(t);
		const agent = await connectAgent(t, machine, "media-revoke");

		const up = await uploadBlob(machine.machineToken, TINY_PNG, {
			headers: { "x-rp-blob-scope": "agent_media", "x-rp-agent-id": agent.agentId },
		});
		expect(up.status).toBe(201);

		const beforeRevoke = await fetch(`${t.http}/v1/blobs/${up.json.blobId}`, {
			headers: { authorization: `Bearer ${dev.deviceToken}` },
		});
		expect(beforeRevoke.status).toBe(200);

		t.relay.ctx.repos.machines.revoke(machine.machineId, Date.now());
		const afterRevoke = await fetch(`${t.http}/v1/blobs/${up.json.blobId}`, {
			headers: { authorization: `Bearer ${dev.deviceToken}` },
		});
		expect(afterRevoke.status).toBe(404);

		// Unrevoke machine, delete agent -> still 404
		t.relay.db.prepare("UPDATE machines SET revoked_at=NULL WHERE id=?").run(machine.machineId);
		t.relay.ctx.repos.agents.delete(agent.agentId);
		const afterDelete = await fetch(`${t.http}/v1/blobs/${up.json.blobId}`, {
			headers: { authorization: `Bearer ${dev.deviceToken}` },
		});
		expect(afterDelete.status).toBe(404);

		agent.client.close();
	});

	it("rejects foreign/unknown agentId (404), unknown scope or missing agentId (400), and device scope spoofing (400)", async () => {
		const dev = await pairDevice(t);
		const m1 = await pairMachine(t);
		const m2 = await pairMachine(t);
		const agentM2 = await connectAgent(t, m2, "m2-agent");

		const foreign = await uploadBlob(m1.machineToken, TINY_PNG, {
			headers: { "x-rp-blob-scope": "agent_media", "x-rp-agent-id": agentM2.agentId },
		});
		expect(foreign.status).toBe(404);

		const unknown = await uploadBlob(m1.machineToken, TINY_PNG, {
			headers: { "x-rp-blob-scope": "agent_media", "x-rp-agent-id": "nonexistent-agent" },
		});
		expect(unknown.status).toBe(404);

		const missingAgentId = await uploadBlob(m1.machineToken, TINY_PNG, {
			headers: { "x-rp-blob-scope": "agent_media" },
		});
		expect(missingAgentId.status).toBe(400);

		const badScope = await uploadBlob(m1.machineToken, TINY_PNG, {
			headers: { "x-rp-blob-scope": "public", "x-rp-agent-id": agentM2.agentId },
		});
		expect(badScope.status).toBe(400);

		const deviceSpoof = await uploadBlob(dev.deviceToken, TINY_PNG, {
			headers: { "x-rp-blob-scope": "agent_media", "x-rp-agent-id": agentM2.agentId },
		});
		expect(deviceSpoof.status).toBe(400);

		agentM2.client.close();
	});

	it("does not weaken host.file_export isolation: plain machine uploads still require blob_device_grants", async () => {
		const dev = await pairDevice(t);
		const machine = await pairMachine(t);

		const plainUp = await uploadBlob(machine.machineToken, TINY_PNG, { name: "export.png", mime: "image/png" });
		expect(plainUp.status).toBe(201);
		expect(t.relay.ctx.repos.blobs.get(plainUp.json.blobId)?.uploaded_by).toBe(`machine:${machine.machineId}`);

		const denied = await fetch(`${t.http}/v1/blobs/${plainUp.json.blobId}`, {
			headers: { authorization: `Bearer ${dev.deviceToken}` },
		});
		expect(denied.status).toBe(404);

		t.relay.ctx.repos.blobs.grantDevice(plainUp.json.blobId, dev.deviceId);
		const granted = await fetch(`${t.http}/v1/blobs/${plainUp.json.blobId}`, {
			headers: { authorization: `Bearer ${dev.deviceToken}` },
		});
		expect(granted.status).toBe(200);
	});

	it("aborts large spoofed SVG mid-stream with 400 and blocks revoked devices (401) and foreign machines (404)", async () => {
		const dev = await pairDevice(t);
		const m1 = await pairMachine(t);
		const m2 = await pairMachine(t);
		const agent = await connectAgent(t, m1, "media-stream-probe");

		const bigSvg = `<svg xmlns='http://www.w3.org/2000/svg'>${"A".repeat(12_000)}</svg>`;
		const rejected = await uploadBlob(m1.machineToken, bigSvg, {
			name: "evil.png",
			mime: "image/png",
			headers: { "x-rp-blob-scope": "agent_media", "x-rp-agent-id": agent.agentId },
		});
		expect(rejected.status).toBe(400);
		expect(readdirSync(join(t.dir, "blobs"))).toEqual([]);

		const up = await uploadBlob(m1.machineToken, TINY_PNG, {
			headers: { "x-rp-blob-scope": "agent_media", "x-rp-agent-id": agent.agentId },
		});
		expect(up.status).toBe(201);

		const m2Get = await fetch(`${t.http}/v1/blobs/${up.json.blobId}`, {
			headers: { authorization: `Bearer ${m2.machineToken}` },
		});
		expect(m2Get.status).toBe(404);

		t.relay.ctx.repos.devices.revoke(dev.deviceId, Date.now());
		const revDevGet = await fetch(`${t.http}/v1/blobs/${up.json.blobId}`, {
			headers: { authorization: `Bearer ${dev.deviceToken}` },
		});
		expect(revDevGet.status).toBe(401);

		agent.client.close();
	});
});
