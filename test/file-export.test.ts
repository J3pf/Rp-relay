import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client, cleanup, connectApp, pairDevice, pairMachine, startRelay, type TestRelay } from "./helpers.js";

async function uploadBlob(baseUrl: string, token: string, filename: string, content: string, mime = "text/plain") {
	const form = new FormData();
	form.append("file", new Blob([content], { type: mime }), filename);
	const res = await fetch(`${baseUrl}/v1/blobs`, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}` },
		body: form,
	});
	const json = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
	return { status: res.status, json };
}

async function downloadBlob(baseUrl: string, token: string, blobId: string) {
	const res = await fetch(`${baseUrl}/v1/blobs/${blobId}`, {
		headers: { Authorization: `Bearer ${token}` },
	});
	const text = await res.text();
	return { status: res.status, text, contentType: res.headers.get("content-type") };
}

async function connectHost(t: TestRelay, m: { machineId: string; machineToken: string }) {
	const host = await Client.connect(`${t.ws}/ws/host`, m.machineToken);
	host.send("host.hello", {
		machineId: m.machineId,
		hostname: "devbox",
		roots: ["/home/u/projects"],
		backends: { herdr: null, rex: "0.1.0", tmux: null, wt: false, console: false },
		defaultBackend: "rex",
		launchers: ["pi"],
		defaultLauncher: "pi",
	});
	return host;
}

describe("host.file_export and blob_device_grants security", () => {
	let t: TestRelay;
	beforeEach(async () => {
		t = await startRelay();
	});
	afterEach(async () => {
		await t.stop();
		cleanup(t);
	});

	it("grants download exclusively to the requesting device after machine upload and host reply", async () => {
		const deviceA = await pairDevice(t);
		const deviceB = await pairDevice(t);
		const machine = await pairMachine(t);
		const host = await connectHost(t, machine);
		const { client: appA } = await connectApp(t, deviceA);

		// Machine uploads blob via POST /v1/blobs
		const up = await uploadBlob(t.http, machine.machineToken, "report.txt", "hello export", "text/plain");
		expect(up.status).toBe(201);
		const blobId = up.json.blobId as string;

		// Before host.file_export.result, neither deviceA nor deviceB may download it
		expect((await downloadBlob(t.http, deviceA.deviceToken, blobId)).status).toBe(404);
		expect((await downloadBlob(t.http, deviceB.deviceToken, blobId)).status).toBe(404);

		// Device A requests host.file_export; host replies with its uploaded blobId
		const reqId = appA.send("host.file_export", {
			machineId: machine.machineId,
			cwd: "/home/u/projects/demo",
			path: "dist/report.txt",
		});
		const hostReq = await host.next("host.file_export");
		host.send(
			"host.file_export.result",
			{
				blobId,
				name: "report.txt",
				mime: "text/plain",
				size: up.json.size,
				sha256: up.json.sha256,
			},
			{ re: hostReq.id },
		);

		const appReply = await appA.next((e) => e.t === "host.file_export.result" && e.re === reqId);
		expect((appReply.d as { blobId: string }).blobId).toBe(blobId);

		// Now deviceA can download (200), while deviceB is still denied (404)
		const dlA = await downloadBlob(t.http, deviceA.deviceToken, blobId);
		expect(dlA.status).toBe(200);
		expect(dlA.text).toBe("hello export");
		expect((await downloadBlob(t.http, deviceB.deviceToken, blobId)).status).toBe(404);

		// Deleting blob cascades/cleans blob_device_grants
		t.relay.ctx.repos.blobs.delete(blobId);
		expect(t.relay.ctx.repos.blobs.grantedToDevice(blobId, deviceA.deviceId)).toBe(false);

		host.close();
		appA.close();
	});

	it("blocks a compromised host from smuggling another device's or another machine's blobId", async () => {
		const deviceVictim = await pairDevice(t);
		const deviceAttacker = await pairDevice(t);
		const machineA = await pairMachine(t, "box-a");
		const machineB = await pairMachine(t, "box-b");
		const hostA = await connectHost(t, machineA);
		const { client: appAttacker } = await connectApp(t, deviceAttacker);

		// Blob uploaded by victim device and blob uploaded by machineB
		const victimUp = await uploadBlob(t.http, deviceVictim.deviceToken, "secret.txt", "victim-secret");
		expect(victimUp.status).toBe(201);
		const otherMachineUp = await uploadBlob(t.http, machineB.machineToken, "other.txt", "machine-b-secret");
		expect(otherMachineUp.status).toBe(201);

		for (const foreignBlob of [victimUp.json, otherMachineUp.json]) {
			const reqId = appAttacker.send("host.file_export", {
				machineId: machineA.machineId,
				cwd: "/home/u/projects/demo",
				path: "fake.txt",
			});
			const hostReq = await hostA.next("host.file_export");
			hostA.send(
				"host.file_export.result",
				{
					blobId: foreignBlob.blobId,
					name: "fake.txt",
					mime: "text/plain",
					size: foreignBlob.size,
					sha256: foreignBlob.sha256,
				},
				{ re: hostReq.id },
			);
			const err = await appAttacker.next((e) => e.t === "error" && e.re === reqId);
			expect((err.d as { code: string }).code).toBe("not_found");
			expect((await downloadBlob(t.http, deviceAttacker.deviceToken, foreignBlob.blobId)).status).toBe(404);
		}

		// Also reject host.file_export.result smuggled as a reply to a different RPC (host.list_dirs)
		const ownUp = await uploadBlob(t.http, machineA.machineToken, "own.txt", "own-content");
		expect(ownUp.status).toBe(201);
		const listReqId = appAttacker.send("host.list_dirs", { machineId: machineA.machineId, path: "/" });
		const hostListReq = await hostA.next("host.list_dirs");
		hostA.send(
			"host.file_export.result",
			{
				blobId: ownUp.json.blobId,
				name: "own.txt",
				mime: "text/plain",
				size: ownUp.json.size,
				sha256: ownUp.json.sha256,
			},
			{ re: hostListReq.id },
		);
		const mismatchErr = await appAttacker.next((e) => e.t === "error" && e.re === listReqId);
		expect((mismatchErr.d as { code: string }).code).toBe("not_found");
		expect((await downloadBlob(t.http, deviceAttacker.deviceToken, ownUp.json.blobId)).status).toBe(404);

		hostA.close();
		appAttacker.close();
	});

	it("rejects spoofed size or sha256 metadata and pins canonical blob mime on host.file_export.result", async () => {
		const device = await pairDevice(t);
		const machine = await pairMachine(t, "box-integrity");
		const host = await connectHost(t, machine);
		const { client: app } = await connectApp(t, device);

		const up = await uploadBlob(t.http, machine.machineToken, "report.txt", "canonical payload", "text/plain");
		expect(up.status).toBe(201);
		const blobId = up.json.blobId as string;

		// 1. Spoofed size must be rejected and must NOT grant download access
		const badSizeReq = app.send("host.file_export", {
			machineId: machine.machineId,
			cwd: "/home/u/projects/demo",
			path: "report.txt",
		});
		const hostBadSizeReq = await host.next("host.file_export");
		host.send(
			"host.file_export.result",
			{
				blobId,
				name: "report.txt",
				mime: "text/plain",
				size: (up.json.size as number) + 1,
				sha256: up.json.sha256,
			},
			{ re: hostBadSizeReq.id },
		);
		const sizeErr = await app.next((e) => e.t === "error" && e.re === badSizeReq);
		expect((sizeErr.d as { code: string }).code).toBe("not_found");
		expect((await downloadBlob(t.http, device.deviceToken, blobId)).status).toBe(404);

		// 2. Spoofed sha256 must be rejected and must NOT grant download access
		const badShaReq = app.send("host.file_export", {
			machineId: machine.machineId,
			cwd: "/home/u/projects/demo",
			path: "report.txt",
		});
		const hostBadShaReq = await host.next("host.file_export");
		host.send(
			"host.file_export.result",
			{
				blobId,
				name: "report.txt",
				mime: "text/plain",
				size: up.json.size,
				sha256: "0".repeat(64),
			},
			{ re: hostBadShaReq.id },
		);
		const shaErr = await app.next((e) => e.t === "error" && e.re === badShaReq);
		expect((shaErr.d as { code: string }).code).toBe("not_found");
		expect((await downloadBlob(t.http, device.deviceToken, blobId)).status).toBe(404);

		// 3. Matching size & sha256 succeeds and pins canonical mime/size/sha256 from blob row
		const spoofMimeReq = app.send("host.file_export", {
			machineId: machine.machineId,
			cwd: "/home/u/projects/demo",
			path: "report.txt",
		});
		const hostSpoofMimeReq = await host.next("host.file_export");
		host.send(
			"host.file_export.result",
			{
				blobId,
				name: "report.txt",
				mime: "application/vnd.android.package-archive",
				size: up.json.size,
				sha256: up.json.sha256,
			},
			{ re: hostSpoofMimeReq.id },
		);
		const okReply = await app.next((e) => e.t === "host.file_export.result" && e.re === spoofMimeReq);
		expect(okReply.d).toMatchObject({
			blobId,
			name: "report.txt",
			mime: "text/plain",
			size: up.json.size,
			sha256: up.json.sha256,
		});
		expect((await downloadBlob(t.http, device.deviceToken, blobId)).status).toBe(200);

		host.close();
		app.close();
	});
});
