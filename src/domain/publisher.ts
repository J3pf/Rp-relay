import { type AgentSummary, envelope } from "@j3pf/rp-protocol";
import type { Ctx } from "../context.js";
import { toDirectAgentSummary } from "./summaries.js";

const DEFAULT_DIRECT_COSMETIC_MS = 5_000;
const MAX_DIRECT_SIG_ENTRIES = 2_000;

export interface PublisherOptions {
	directCosmeticMs?: number;
}

function directCriticalSig(s: AgentSummary): string {
	return JSON.stringify([
		s.status,
		s.online,
		s.openPromptCount,
		s.redacted,
		s.sessionName,
		s.kind,
		s.lastError ?? null,
		s.lastDoneSeq ?? null,
	]);
}

function directCosmeticSig(s: AgentSummary, directSummary: AgentSummary): string {
	return JSON.stringify([
		s.activeTask ?? null,
		directSummary.lastMessagePreview,
		s.cwd,
		s.gitBranch,
		s.machineName,
		s.machineContext,
		s.progress ?? null,
		s.subagentSummaries ?? null,
	]);
}

function setBounded(map: Map<string, string>, key: string, value: string): void {
	map.delete(key);
	map.set(key, value);
	while (map.size > MAX_DIRECT_SIG_ENTRIES) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}

/** Difusión de cambios de estado a las apps (machines.update, agents.update, hosts.update). */
export class Publisher {
	private lastDirectCriticalSig = new Map<string, string>();
	private lastDirectCosmeticSig = new Map<string, string>();
	private pendingDirectCosmetic = new Set<string>();
	private cosmeticTimer: NodeJS.Timeout | undefined;
	private directCosmeticMs: number;

	constructor(
		private c: () => Ctx,
		opts: PublisherOptions = {},
	) {
		this.directCosmeticMs = opts.directCosmeticMs ?? DEFAULT_DIRECT_COSMETIC_MS;
	}

	setDirectCosmeticMs(ms: number): void {
		this.directCosmeticMs = Math.max(0, ms);
	}

	agent(agentId: string): void {
		const { repos, hub, summaries } = this.c();
		const row = repos.agents.get(agentId);
		if (!row || row.archived_at !== null) return;
		const m = repos.machines.get(row.machine_id);
		if (m?.revoked_at) return;
		const s = summaries.agent(row, m);
		hub.broadcastApps(envelope("agents.update", { upsert: [s], remove: [] }), { mode: "foreground" });

		if (!hub.hasApps({ mode: "direct" })) {
			if (this.lastDirectCriticalSig.size > 0 || this.pendingDirectCosmetic.size > 0) {
				this.clearDirectState();
			}
			return;
		}

		// el canal directo separa transiciones críticas (inmediatas) de progreso cosmético (coalescido y suprimido con pantalla apagada)
		const directSummary = toDirectAgentSummary(s);
		const criticalSig = directCriticalSig(s);
		const cosmeticSig = directCosmeticSig(s, directSummary);

		if (this.lastDirectCriticalSig.get(agentId) !== criticalSig) {
			setBounded(this.lastDirectCriticalSig, agentId, criticalSig);
			setBounded(this.lastDirectCosmeticSig, agentId, cosmeticSig);
			this.pendingDirectCosmetic.delete(agentId);
			if (this.pendingDirectCosmetic.size === 0 && this.cosmeticTimer) {
				clearTimeout(this.cosmeticTimer);
				this.cosmeticTimer = undefined;
			}
			hub.broadcastApps(envelope("agents.update", { upsert: [directSummary], remove: [] }), { mode: "direct" });
			return;
		}

		if (this.lastDirectCosmeticSig.get(agentId) !== cosmeticSig) {
			if (!hub.hasApps({ mode: "direct", screenOn: true })) {
				this.dropPendingCosmetic();
				return;
			}
			this.pendingDirectCosmetic.add(agentId);
			if (!this.cosmeticTimer) {
				this.cosmeticTimer = setTimeout(() => this.flushDirectCosmetic(), this.directCosmeticMs);
				this.cosmeticTimer.unref();
			}
		}
	}

	/** Broadcasts all non-archived agents of a machine in a single batched `agents.update` frame. */
	machineAgents(machineId: string): void {
		const { repos, hub, summaries } = this.c();
		const m = repos.machines.get(machineId);
		if (!m || m.revoked_at) return;
		const rows = repos.agents.byMachine(machineId);
		if (rows.length === 0) return;

		const openByAgent = repos.prompts.countOpenByAgent();
		const upsert = rows.map((row) => summaries.agent(row, m, openByAgent));
		hub.broadcastApps(envelope("agents.update", { upsert, remove: [] }), { mode: "foreground" });

		if (!hub.hasApps({ mode: "direct" })) {
			if (this.lastDirectCriticalSig.size > 0 || this.pendingDirectCosmetic.size > 0) {
				this.clearDirectState();
			}
			return;
		}

		const directCriticalUpsert: AgentSummary[] = [];
		let queuedCosmetic = false;
		const hasScreenOnDirect = hub.hasApps({ mode: "direct", screenOn: true });
		for (const s of upsert) {
			const directSummary = toDirectAgentSummary(s);
			const criticalSig = directCriticalSig(s);
			const cosmeticSig = directCosmeticSig(s, directSummary);
			if (this.lastDirectCriticalSig.get(s.agentId) !== criticalSig) {
				setBounded(this.lastDirectCriticalSig, s.agentId, criticalSig);
				setBounded(this.lastDirectCosmeticSig, s.agentId, cosmeticSig);
				this.pendingDirectCosmetic.delete(s.agentId);
				directCriticalUpsert.push(directSummary);
			} else if (this.lastDirectCosmeticSig.get(s.agentId) !== cosmeticSig) {
				if (!hasScreenOnDirect) {
					this.dropPendingCosmetic();
				} else {
					this.pendingDirectCosmetic.add(s.agentId);
					queuedCosmetic = true;
				}
			}
		}
		if (this.pendingDirectCosmetic.size === 0 && this.cosmeticTimer) {
			clearTimeout(this.cosmeticTimer);
			this.cosmeticTimer = undefined;
		} else if (queuedCosmetic && !this.cosmeticTimer) {
			this.cosmeticTimer = setTimeout(() => this.flushDirectCosmetic(), this.directCosmeticMs);
			this.cosmeticTimer.unref();
		}
		if (directCriticalUpsert.length > 0) {
			hub.broadcastApps(envelope("agents.update", { upsert: directCriticalUpsert, remove: [] }), { mode: "direct" });
		}
	}

	flushDirectCosmetic(): void {
		if (this.cosmeticTimer) {
			clearTimeout(this.cosmeticTimer);
			this.cosmeticTimer = undefined;
		}
		if (this.pendingDirectCosmetic.size === 0) return;
		const dirtyIds = [...this.pendingDirectCosmetic];
		this.pendingDirectCosmetic.clear();
		const { repos, hub, summaries } = this.c();
		if (!hub.hasApps({ mode: "direct", screenOn: true })) {
			for (const id of dirtyIds) this.lastDirectCosmeticSig.delete(id);
			return;
		}
		const upsert: AgentSummary[] = [];
		const flushedSigs: Array<[string, string]> = [];
		for (const id of dirtyIds) {
			const row = repos.agents.get(id);
			if (!row || row.archived_at !== null) continue;
			const m = repos.machines.get(row.machine_id);
			if (m?.revoked_at) continue;
			const s = summaries.agent(row, m);
			const directSummary = toDirectAgentSummary(s);
			upsert.push(directSummary);
			flushedSigs.push([id, directCosmeticSig(s, directSummary)]);
		}
		if (upsert.length === 0) return;
		hub.broadcastApps(envelope("agents.update", { upsert, remove: [] }), {
			mode: "direct",
			screenOn: true,
		});
		for (const [id, sig] of flushedSigs) {
			setBounded(this.lastDirectCosmeticSig, id, sig);
		}
	}

	private dropPendingCosmetic(): void {
		for (const id of this.pendingDirectCosmetic) {
			this.lastDirectCosmeticSig.delete(id);
		}
		this.pendingDirectCosmetic.clear();
		if (this.cosmeticTimer) {
			clearTimeout(this.cosmeticTimer);
			this.cosmeticTimer = undefined;
		}
	}

	private clearDirectState(): void {
		if (this.cosmeticTimer) {
			clearTimeout(this.cosmeticTimer);
			this.cosmeticTimer = undefined;
		}
		this.lastDirectCriticalSig.clear();
		this.lastDirectCosmeticSig.clear();
		this.pendingDirectCosmetic.clear();
	}

	stop(): void {
		this.clearDirectState();
	}

	dispose(): void {
		this.stop();
	}

	agentRemoved(agentId: string): void {
		this.lastDirectCriticalSig.delete(agentId);
		this.lastDirectCosmeticSig.delete(agentId);
		this.pendingDirectCosmetic.delete(agentId);
		this.c().hub.broadcastApps(envelope("agents.update", { upsert: [], remove: [agentId] }));
	}

	machine(machineId: string): void {
		const { repos, hub, summaries } = this.c();
		const m = repos.machines.get(machineId);
		if (!m || m.revoked_at) return;
		hub.broadcastApps(envelope("machines.update", { upsert: [summaries.machine(m)], remove: [] }), {
			mode: "foreground",
		});
	}

	machineRemoved(machineId: string): void {
		const { hub } = this.c();
		hub.broadcastApps(envelope("machines.update", { upsert: [], remove: [machineId] }), { mode: "foreground" });
	}

	host(machineId: string): void {
		const { repos, hub, summaries } = this.c();
		const m = repos.machines.get(machineId);
		if (!m || m.revoked_at) return;
		hub.broadcastApps(
			envelope("hosts.update", {
				upsert: [summaries.host(m)],
				remove: [],
			}),
			{ mode: "foreground" },
		);
	}

	hostRemoved(machineId: string): void {
		this.c().hub.broadcastApps(envelope("hosts.update", { upsert: [], remove: [machineId] }), {
			mode: "foreground",
		});
	}
}
