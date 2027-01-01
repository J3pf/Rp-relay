import type {
	AgentSummary,
	ArchivedAgentSummary,
	DevPort,
	HostSummary,
	MachineQuota,
	MachineSummary,
	Prompt,
	PromptOpen,
} from "@j3pf/rp-protocol";
import { CAP_ENC, carriesSealedText, truncatePreview } from "@j3pf/rp-protocol";
import type { Ctx } from "../context.js";
import type { AgentRow, MachineRow, PromptRow } from "../db/repos/index.js";
import { agentDisplayName, basename, disambiguateAgentNames } from "./agentNames.js";

const parse = <T>(s: string | null): T | null => {
	if (!s) return null;
	try {
		return JSON.parse(s) as T;
	} catch {
		return null;
	}
};

function parseContextSpec(spec: string | null | undefined): {
	contextTokens: number;
	contextWindow: number;
	contextPercent: number;
} | null {
	if (!spec) return null;
	const match = /^(\d+)\/(\d+)$/.exec(spec.trim());
	if (!match) return null;
	const tokens = Number.parseInt(match[1]!, 10);
	const window = Number.parseInt(match[2]!, 10);
	if (!Number.isFinite(tokens) || !Number.isFinite(window) || tokens < 0 || window <= 0) return null;
	const percent = Math.min(100, Math.max(0, Math.round((tokens / window) * 100)));
	return { contextTokens: tokens, contextWindow: window, contextPercent: percent };
}

export function parseProgressSpec(spec: string | null | undefined): number | null {
	if (!spec || typeof spec !== "string") return null;
	const trimmed = spec.trim();
	if (!/^\d{1,3}$/.test(trimmed)) return null;
	const value = Number.parseInt(trimmed, 10);
	if (!Number.isInteger(value) || value < 0 || value > 100) return null;
	return value;
}

export function parseDevPortsSpec(spec: string | null | undefined): DevPort[] {
	if (!spec || typeof spec !== "string") return [];
	const seen = new Set<number>();
	const out: DevPort[] = [];
	for (const rawEntry of spec.split(",")) {
		const trimmed = rawEntry.trim();
		if (!trimmed) continue;
		const colonIdx = trimmed.indexOf(":");
		const portStr = colonIdx >= 0 ? trimmed.slice(0, colonIdx).trim() : trimmed;
		const rawLabel = colonIdx >= 0 ? trimmed.slice(colonIdx + 1).trim() : "";
		if (!/^\d{1,5}$/.test(portStr)) continue;
		const port = Number.parseInt(portStr, 10);
		if (!Number.isInteger(port) || port < 1 || port > 65535 || seen.has(port)) continue;
		seen.add(port);
		const label = rawLabel ? rawLabel.slice(0, 40) : null;
		out.push({ port, label });
		if (out.length >= 16) break;
	}
	return out;
}

function extractContextFromRow(
	statuses: Record<string, string> | null,
	herdr: Record<string, unknown> | null,
): { contextTokens: number; contextWindow: number; contextPercent: number } | null {
	const fromStatus = parseContextSpec(statuses?.["rp:context"]);
	if (fromStatus) return fromStatus;
	const tabId = typeof herdr?.tabId === "string" ? herdr.tabId : null;
	if (tabId) {
		const m = /@(\d+\/\d+)(?=\||$)/.exec(tabId);
		if (m) return parseContextSpec(m[1]);
	}
	return null;
}

export { basename };

export class Summaries {
	constructor(private c: () => Ctx) {}

	agentLabel(a: AgentRow, namesForMachine?: Map<string, string>): string {
		if (namesForMachine) {
			return namesForMachine.get(a.id) ?? agentDisplayName(a);
		}
		const { repos } = this.c();
		const m = repos.machines.get(a.machine_id);
		if (!m || m.revoked_at) return agentDisplayName(a);
		const names = disambiguateAgentNames(repos.agents.byMachine(a.machine_id));
		return names.get(a.id) ?? agentDisplayName(a);
	}

	machine(
		m: MachineRow,
		counts?: Map<string, { total: number; online: number }>,
		openByMachine?: Map<string, number>,
	): MachineSummary {
		const { repos, hub } = this.c();
		const cs = counts ?? repos.agents.counts();
		const obm = openByMachine ?? repos.prompts.countOpenByMachine();
		const c = cs.get(m.id) ?? { total: 0, online: 0 };
		const open = obm.get(m.id) ?? 0;
		const hostOnline = hub.hosts.has(m.id);
		const liveAgents = hub.agentsOfMachine(m.id);
		const agentOnline = liveAgents.length > 0;
		const hasExplicitLiveClearOnly =
			liveAgents.length > 0 && liveAgents.every((a) => a.caps !== undefined && !a.caps.includes(CAP_ENC));
		const machineEnc1 = Boolean(m.pubkey) && !hasExplicitLiveClearOnly;
		const quotas = m.quotas ? parse<MachineQuota[]>(m.quotas) : null;
		return {
			machineId: m.id,
			name: m.name,
			context: m.context,
			color: m.color,
			icon: m.icon,
			online: hostOnline || agentOnline,
			agentCount: c.total,
			openPromptCount: open,
			hostOnline,
			relayId: repos.meta.relayId(),
			quotas: quotas ?? undefined,
			pubkey: m.pubkey ?? undefined,
			caps: machineEnc1 ? [CAP_ENC] : undefined,
		};
	}

	agent(a: AgentRow, machine?: MachineRow, openByAgent?: Map<string, number>): AgentSummary {
		const { repos, hub, agents } = this.c();
		const m = machine ?? repos.machines.get(a.machine_id)!;
		const open = openByAgent ? (openByAgent.get(a.id) ?? 0) : repos.prompts.countOpenForAgent(a.id);
		const gitBranch =
			a.git_branch && a.git_dirty === 1 && !a.git_branch.endsWith(" *") ? `${a.git_branch} *` : a.git_branch;
		const herdr = parse<Record<string, unknown>>(a.herdr);
		const statuses = parse<Record<string, string>>(a.statuses);
		const liveConn = hub.agents.get(a.id);
		const online = liveConn !== undefined;
		const ctxUsage = extractContextFromRow(statuses, herdr);
		const devPorts = online && a.redacted !== 1 ? parseDevPortsSpec(statuses?.["rp:ports"]) : [];
		const progress = online ? parseProgressSpec(statuses?.["rp:progress"]) : null;
		const lastError = a.redacted === 1 || !a.last_error ? null : truncatePreview(a.last_error);
		const lastSeq = Math.max(a.last_seq, liveConn?.lastSeq ?? 0);
		const lastDoneSeq = a.last_done_seq ?? null;
		const subagentSummaries = agents.subagentSummaries(a.id, a.epoch, a.redacted === 1);
		return {
			agentId: a.id,
			machineId: a.machine_id,
			machineName: m.name,
			machineContext: m.context,
			machineColor: m.color,
			sessionName: a.session_name,
			cwd: a.cwd,
			gitBranch,
			model: a.model,
			status: a.status as AgentSummary["status"],
			online,
			lastSeenAt: a.last_seen_at,
			openPromptCount: open,
			lastMessagePreview: a.redacted === 1 ? null : a.last_preview,
			launcher: a.launcher,
			herdr,
			gentleMode: a.gentle_mode,
			redacted: a.redacted === 1,
			spawnedByHost: a.spawn_id !== null,
			kind: a.kind,
			...(online && liveConn.caps !== undefined ? { caps: liveConn.caps } : {}),
			...(a.status === "working" && a.status_detail && a.redacted !== 1 ? { activeTask: a.status_detail } : {}),
			...(ctxUsage ?? {}),
			...(devPorts.length > 0 ? { devPorts } : {}),
			...(progress !== null ? { progress } : {}),
			...(lastError !== null ? { lastError } : {}),
			lastSeq,
			...(lastDoneSeq !== null ? { lastDoneSeq } : {}),
			...(subagentSummaries.length > 0 ? { subagentSummaries } : {}),
		};
	}

	prompt(
		p: PromptRow,
		batch?: {
			agents: Map<string, AgentRow | undefined>;
			machines: Map<string, MachineRow | undefined>;
			namesByMachine: Map<string, Map<string, string>>;
		},
	): UnprojectedPrompt {
		const { repos } = this.c();
		const a = batch ? batch.agents.get(p.agent_id) : repos.agents.get(p.agent_id);
		const m = a ? (batch ? batch.machines.get(a.machine_id) : repos.machines.get(a.machine_id)) : undefined;
		const body = parse<PromptOpen>(p.payload) ?? ({} as PromptOpen);
		const { push: _push, ...cleanBody } = body;
		let namesForMachine: Map<string, string> | undefined;
		if (batch && a && m && !m.revoked_at) {
			namesForMachine = batch.namesByMachine.get(a.machine_id);
			if (!namesForMachine) {
				namesForMachine = disambiguateAgentNames(repos.agents.byMachine(a.machine_id));
				batch.namesByMachine.set(a.machine_id, namesForMachine);
			}
		}
		const prompt: UnprojectedPrompt = {
			...cleanBody,
			agentId: p.agent_id,
			state: p.state,
			createdAt: p.created_at,
			resolvedAt: p.resolved_at,
			machineId: a?.machine_id ?? "",
			machineName: m?.name ?? "",
			machineContext: m?.context ?? "personal",
			agentLabel: a ? this.agentLabel(a, namesForMachine) : agentDisplayName({ id: p.agent_id }),
		};
		if (a?.redacted === 1) {
			return withoutSealedContent(prompt);
		}
		return prompt;
	}

	allMachines(): MachineSummary[] {
		const { repos } = this.c();
		const counts = repos.agents.counts();
		const openByMachine = repos.prompts.countOpenByMachine();
		return repos.machines.list().map((m) => this.machine(m, counts, openByMachine));
	}

	host(m: MachineRow): HostSummary {
		const { hub } = this.c();
		const info = parse<Partial<HostSummary>>(m.host_info) ?? {};
		return {
			machineId: m.id,
			hostname: info.hostname ?? m.hostname ?? m.name,
			roots: Array.isArray(info.roots) ? info.roots : [],
			online: hub.hosts.has(m.id),
			backends: info.backends ?? null,
			defaultBackend: info.defaultBackend ?? null,
			launchers: Array.isArray(info.launchers) ? info.launchers : [],
			defaultLauncher: info.defaultLauncher ?? null,
		};
	}

	allHosts(): HostSummary[] {
		const { repos, hub } = this.c();
		return repos.machines
			.list()
			.filter((m) => m.host_info || hub.hosts.has(m.id))
			.map((m) => this.host(m));
	}

	allAgents(): AgentSummary[] {
		const { repos } = this.c();
		const ob = repos.prompts.countOpenByAgent();
		const machines = new Map(repos.machines.list(true).map((m) => [m.id, m]));
		return repos.agents
			.list()
			.filter((a) => machines.get(a.machine_id) && !machines.get(a.machine_id)!.revoked_at)
			.map((a) => this.agent(a, machines.get(a.machine_id), ob));
	}

	archived(rows: AgentRow[]): ArchivedAgentSummary[] {
		const { repos } = this.c();
		const machines = new Map(repos.machines.list().map((m) => [m.id, m]));
		const validRows = rows.filter((a) => machines.has(a.machine_id) && a.archived_at !== null);
		if (validRows.length === 0) return [];
		const eventCounts = repos.events.countsByAgent(validRows.map((a) => a.id));
		return validRows.map((a) => {
			const m = machines.get(a.machine_id)!;
			return {
				agentId: a.id,
				machineId: a.machine_id,
				machineName: m.name,
				sessionName: a.session_name,
				cwd: a.cwd,
				archivedAt: a.archived_at!,
				lastSeenAt: a.last_seen_at,
				lastMessagePreview: a.redacted === 1 ? null : a.last_preview,
				messageCount: eventCounts.get(a.id) ?? 0,
			};
		});
	}

	prompts(rows: PromptRow[], viewer?: { deviceId: string; enc1: boolean }): Prompt[] {
		const { repos } = this.c();
		if (rows.length === 0) return [];
		const batch = {
			agents: new Map<string, AgentRow | undefined>(),
			machines: new Map<string, MachineRow | undefined>(),
			namesByMachine: new Map<string, Map<string, string>>(),
		};
		for (const p of rows) {
			if (!batch.agents.has(p.agent_id)) {
				const a = repos.agents.get(p.agent_id);
				batch.agents.set(p.agent_id, a);
				if (a && !batch.machines.has(a.machine_id)) {
					batch.machines.set(a.machine_id, repos.machines.get(a.machine_id));
				}
			}
		}
		const out: Prompt[] = [];
		for (const p of rows) {
			const a = batch.agents.get(p.agent_id);
			const m = a ? batch.machines.get(a.machine_id) : undefined;
			if (!a || !m || m.revoked_at !== null) continue;
			const built = this.prompt(p, batch);
			if (viewer) {
				out.push(projectPromptForViewer(built, viewer, { redacted: a.redacted === 1 }));
			} else {
				const { push: _push, sealedViews: _sealedViews, ...clean } = built;
				out.push(clean);
			}
		}
		return out;
	}

	openPrompts(viewer?: { deviceId: string; enc1: boolean }): Prompt[] {
		return this.prompts(this.c().repos.prompts.list(["open", "answered"]), viewer);
	}
}

/** Projects an `AgentSummary` for the direct channel (preview only while working/compacting). */
export function toDirectAgentSummary(s: AgentSummary): AgentSummary {
	const isWorking = s.status === "working" || s.status === "compacting";
	return { ...s, lastMessagePreview: isWorking ? s.lastMessagePreview : null };
}

type SealablePromptLike = {
	title?: unknown;
	message?: unknown;
	options?: unknown;
	questions?: unknown;
	allowFreeText?: unknown;
	redacted?: unknown;
	push?: unknown;
	sealedViews?: unknown;
	tool?: unknown;
	placeholder?: unknown;
	sealedFor?: unknown;
	context?: unknown;
	agentLabel?: unknown;
	[key: string]: unknown;
};

/** Variante sin contenido para quien no puede abrir el contenido sellado (PROTOCOLO-V2 §11). */
export function withoutSealedContent<T extends SealablePromptLike>(p: T): T {
	const {
		push: _push,
		sealedViews: _sealedViews,
		tool: _tool,
		placeholder: _placeholder,
		sealedFor: _sealedFor,
		context: _context,
		...rest
	} = p;
	const redacted: SealablePromptLike = {
		...rest,
		title: typeof p.agentLabel === "string" ? p.agentLabel : "",
		message: null,
		options: [],
		questions: null,
		allowFreeText: false,
		redacted: true,
	};
	return redacted as T;
}

export type UnprojectedPrompt = Prompt & Pick<PromptOpen, "push" | "sealedViews">;

/** Proyecta un prompt abierto para un dispositivo concreto: siempre quita `push[]` y `sealedViews[]`, y redacta sellados ajenos. */
export function projectPromptForViewer(
	prompt: UnprojectedPrompt,
	viewer: { deviceId: string; enc1: boolean },
	opts?: { redacted?: boolean },
): Prompt {
	const { push: _push, sealedViews, ...base } = prompt;
	if (opts?.redacted || base.redacted === true) {
		return withoutSealedContent(base);
	}
	if (Array.isArray(sealedViews) && sealedViews.length > 0) {
		if (viewer.enc1) {
			const match = sealedViews.find((v) => Boolean(v && v.deviceId === viewer.deviceId));
			if (match) {
				const projected: Prompt = {
					...base,
					sealedFor: viewer.deviceId,
					title: match.title,
				};
				if (match.message !== undefined) projected.message = match.message;
				else delete projected.message;
				if (match.context !== undefined) projected.context = match.context;
				else delete projected.context;
				if (match.options !== undefined) projected.options = match.options;
				else delete projected.options;
				if (match.questions !== undefined) projected.questions = match.questions;
				else delete projected.questions;
				if (match.allowFreeText !== undefined) projected.allowFreeText = match.allowFreeText;
				return projected;
			}
		}
		return withoutSealedContent(base);
	}
	if (
		!carriesSealedText({
			title: base.title,
			message: base.message,
			context: base.context,
			options: base.options,
			questions: base.questions ?? undefined,
		})
	) {
		return base;
	}
	const sealedFor = typeof base.sealedFor === "string" ? base.sealedFor : null;
	if (sealedFor && viewer.enc1 && viewer.deviceId === sealedFor) {
		return base;
	}
	return withoutSealedContent(base);
}
