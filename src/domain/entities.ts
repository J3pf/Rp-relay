import { CloseCode } from "@j3pf/rp-protocol";
import type { Ctx } from "../context.js";
import type { MachinePatchRow } from "../db/repos/machines.js";

/** Operaciones sobre dispositivos y PCs compartidas por la API HTTP, la API de administración y el CLI. */
export class EntityService {
	constructor(private c: () => Ctx) {}

	revokeDevice(id: string, actor?: string): boolean {
		const { repos, hub, agents, preview, log } = this.c();
		const ok = repos.db.transaction(() => {
			const revoked = repos.devices.revoke(id, Date.now());
			if (!revoked) return false;
			repos.pairing.deleteUnusedByCreator(id);
			repos.blobs.revokeDeviceGrants(id);
			repos.outbox.deleteForDevice(id);
			return true;
		})();
		if (ok) {
			preview.revokeDevice(id);
			hub.closeDevice(id, CloseCode.Unauthorized, "device revoked");
			agents.broadcastDevicesDirectory();
			log.info({ audit: "device.revoked", actor: actor ?? "system", targetId: id }, "device revoked");
		}
		return ok;
	}

	revokeMachine(id: string, actor?: string): boolean {
		const { repos, hub, prompts, publisher, hosts, mesh, messages, preview, log, agents: agentService } = this.c();
		const agents = repos.agents.byMachine(id);
		const liveAgentIds = new Set<string>();
		for (const conn of hub.agentsOfMachine(id)) {
			if (conn.agentId) {
				repos.agents.setSeq(conn.agentId, conn.lastSeq);
				liveAgentIds.add(conn.agentId);
			}
		}
		const ok = repos.machines.revoke(id, Date.now());
		if (!ok) return false;
		preview.revokeMachine(id);
		hub.closeMachine(id, CloseCode.Unauthorized, "machine revoked");
		hosts.onMachineRevoked(id);
		repos.blobs.revokeMachineGrants(id);
		const affectedIds = new Set<string>([...agents.map((a) => a.id), ...liveAgentIds]);
		for (const agentId of affectedIds) {
			agentService.clearAgentState(agentId);
			mesh.clearAgent(agentId);
			hub.clearAgentSubscribers(agentId);
			messages.forget(agentId);
			prompts.cancelOpenOfAgent(agentId, ["open", "answered"]);
			repos.agents.setOffline(agentId, Date.now());
			publisher.agentRemoved(agentId);
		}
		mesh.invalidate();
		publisher.hostRemoved(id);
		publisher.machineRemoved(id);
		log.info({ audit: "machine.revoked", actor: actor ?? "system", targetId: id }, "machine revoked");
		return true;
	}

	patchMachine(id: string, patch: MachinePatchRow): boolean {
		const { repos, publisher, mesh } = this.c();
		if (!repos.machines.patch(id, patch)) return false;
		mesh.invalidate();
		publisher.machine(id);
		publisher.machineAgents(id);
		return true;
	}
}
