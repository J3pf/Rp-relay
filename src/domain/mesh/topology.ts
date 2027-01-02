import { posix } from "node:path";
import {
	type MeshEdge,
	type MeshGroup,
	type MeshNode,
	type MeshSnapshot,
	type SubagentUpdateEvent,
	type TodoTask,
	truncatePreview,
} from "@j3pf/rp-protocol";
import type { AgentRow } from "../../db/repos/agents.js";
import type { CommRow } from "../../db/repos/comms.js";
import type { MachineRow } from "../../db/repos/machines.js";
import { DAY } from "../../util/time.js";
import { agentDisplayName, disambiguateAgentNames, groupDisplayLabel } from "../agentNames.js";

export const MESH_EDGE_ACTIVE_MS = 20_000;
export const INITIATION_ACTIONS = new Set(["send", "ask", "handover", "message"]);

type TopologyMessage = {
	fromAgentId: string;
	toAgentId: string;
	messageId: string | null;
	replyTo: string | null;
	action: CommRow["action"];
	text: string | null;
	at: number;
	commId: string;
};

type InternalEdge = {
	a: string;
	b: string;
	messages: TopologyMessage[];
};

export interface BuildTopologyOptions {
	agents: AgentRow[];
	machines: MachineRow[];
	comms: CommRow[];
	now?: number;
	onlineAgentIds?: ReadonlySet<string>;
	openPromptsByAgent?: Record<string, number>;
	latestTodosByAgent?: Record<string, TodoTask[]>;
	latestSubagentsByAgent?: Record<string, SubagentUpdateEvent[]>;
	machineFilter?: string | null;
}

export function commEndpoints(comm: CommRow): { from: string | null; to: string | null } {
	return comm.direction === "out"
		? { from: comm.agent_id, to: comm.peer_agent_id }
		: { from: comm.peer_agent_id, to: comm.agent_id };
}

function compareAscii(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function compareRows(a: CommRow, b: CommRow): number {
	if (a.direction !== b.direction) return a.direction === "out" ? -1 : 1;
	if (a.at !== b.at) return a.at - b.at;
	return compareAscii(a.comm_id, b.comm_id) || compareAscii(a.agent_id, b.agent_id);
}

function deduplicateCommRowsUnsorted(comms: CommRow[]): CommRow[] {
	const byMessageId = new Map<string, CommRow[]>();
	const unique: CommRow[] = [];
	for (const comm of comms) {
		if (comm.message_id === null) {
			unique.push(comm);
			continue;
		}
		const rows = byMessageId.get(comm.message_id) ?? [];
		rows.push(comm);
		byMessageId.set(comm.message_id, rows);
	}
	for (const rows of byMessageId.values()) {
		const ordered = rows.length === 1 ? rows : [...rows].sort(compareRows);
		const primary = ordered[0]!;
		const peerAgentId =
			primary.peer_agent_id ??
			(primary.direction === "out"
				? (ordered.find((row) => row.direction === "in" && row.agent_id !== primary.agent_id)?.agent_id ?? null)
				: (ordered.find((row) => row.direction === "out" && row.agent_id !== primary.agent_id)?.agent_id ?? null));
		unique.push({
			...primary,
			peer_agent_id: peerAgentId,
			reply_to: primary.reply_to ?? ordered.find((row) => row.reply_to !== null)?.reply_to ?? null,
			text:
				ordered.find((row) => row.direction === primary.direction && row.text !== null)?.text ??
				ordered.find((row) => row.text !== null)?.text ??
				null,
			at: Math.min(...ordered.map((row) => row.at)),
		});
	}
	return unique;
}

export function deduplicateCommRows(comms: CommRow[]): CommRow[] {
	return deduplicateCommRowsUnsorted(comms).sort(
		(a, b) => b.at - a.at || compareAscii(b.comm_id, a.comm_id) || compareAscii(a.agent_id, b.agent_id),
	);
}

function deduplicateMessages(comms: CommRow[], agentIds: Set<string>): TopologyMessage[] {
	const messages: TopologyMessage[] = [];
	for (const row of deduplicateCommRowsUnsorted(comms)) {
		const ep = commEndpoints(row);
		if (!ep.from || !ep.to) continue;
		if (!agentIds.has(ep.from) || !agentIds.has(ep.to) || ep.from === ep.to) continue;
		messages.push({
			fromAgentId: ep.from,
			toAgentId: ep.to,
			messageId: row.message_id,
			replyTo: row.reply_to,
			action: row.action,
			text: row.text,
			at: row.at,
			commId: row.comm_id,
		});
	}

	return messages.sort(
		(a, b) =>
			a.at - b.at ||
			(a.messageId ?? a.commId).localeCompare(b.messageId ?? b.commId) ||
			a.fromAgentId.localeCompare(b.fromAgentId) ||
			a.toAgentId.localeCompare(b.toAgentId),
	);
}

function orderedPair(first: string, second: string): [string, string] {
	return first < second ? [first, second] : [second, first];
}

function edgeKey(a: string, b: string): string {
	return `${a}\u0000${b}`;
}

function formatEdgeId(a: string, b: string): string {
	if (!a.includes("|") && !b.includes("|")) return `${a}|${b}`;
	const escapePart = (value: string) => value.replaceAll("%", "%25").replaceAll("|", "%7C");
	return `${escapePart(a)}|${escapePart(b)}`;
}

function connectedComponents(neighbors: Map<string, Set<string>>): string[][] {
	const components: string[][] = [];
	const visited = new Set<string>();
	for (const start of [...neighbors.keys()].sort()) {
		if (visited.has(start)) continue;
		const component: string[] = [];
		const queue = [start];
		visited.add(start);
		while (queue.length > 0) {
			const current = queue.pop()!;
			component.push(current);
			for (const neighbor of neighbors.get(current) ?? []) {
				if (visited.has(neighbor)) continue;
				visited.add(neighbor);
				queue.push(neighbor);
			}
		}
		components.push(component.sort());
	}
	return components;
}

function edgeNeighbors(edges: Map<string, InternalEdge>): Map<string, Set<string>> {
	const neighbors = new Map<string, Set<string>>();
	for (const { a, b } of edges.values()) {
		if (!a || !b) continue;
		(neighbors.get(a) ?? neighbors.set(a, new Set()).get(a)!).add(b);
		(neighbors.get(b) ?? neighbors.set(b, new Set()).get(b)!).add(a);
	}
	return neighbors;
}

const WINDOWS_DRIVE_RE = /^[A-Za-z]:(?:\/|$)/;

function normalizeCwd(cwd: string): string {
	const slashed = cwd.replaceAll("\\", "/");
	const normalized = posix.normalize(slashed);
	if (WINDOWS_DRIVE_RE.test(normalized)) {
		return `${normalized[0]!.toLowerCase()}${normalized.slice(1)}`;
	}
	return normalized;
}

function cwdDepth(cwd: string): number {
	return normalizeCwd(cwd).split("/").filter(Boolean).length;
}

function isStrictAncestor(parent: string, child: string): boolean {
	const normParent = normalizeCwd(parent);
	const normChild = normalizeCwd(child);
	const parentWin = WINDOWS_DRIVE_RE.test(normParent);
	const childWin = WINDOWS_DRIVE_RE.test(normChild);
	if (parentWin !== childWin) return false;
	if (!parentWin && posix.isAbsolute(normParent) !== posix.isAbsolute(normChild)) return false;
	const p = parentWin ? `/${normParent}` : normParent;
	const c = childWin ? `/${normChild}` : normChild;
	const relative = posix.relative(p, c);
	return (
		relative !== "" &&
		relative !== "." &&
		relative !== ".." &&
		!relative.startsWith(`..${posix.sep}`) &&
		!posix.isAbsolute(relative)
	);
}

function todoSummary(tasks: TodoTask[] | undefined, redacted = false): MeshNode["todos"] {
	const valid = tasks?.filter((task): task is TodoTask => Boolean(task && typeof task === "object"));
	if (!valid?.length) return null;
	return {
		total: valid.length,
		done: valid.filter((task) => task.status === "done").length,
		inProgress: valid.filter((task) => task.status === "in_progress").length,
		blocked: valid.filter((task) => task.status === "blocked").length,
		pending: valid.filter((task) => task.status === "pending").length,
		current: redacted ? null : (valid.find((task) => task.status === "in_progress")?.title ?? null),
	};
}

function latestSubagents(events: SubagentUpdateEvent[] | undefined, redacted = false): MeshNode["subagents"] {
	if (!events?.length) return [];
	const latestByTask = new Map<string, { event: SubagentUpdateEvent; index: number }>();
	for (const [index, event] of events.entries()) {
		if (!event || typeof event.taskId !== "string" || event.taskId.length === 0) continue;
		latestByTask.set(event.taskId, { event, index });
	}
	return [...latestByTask.values()]
		.sort(
			(a, b) =>
				Number(b.event.status === "running") - Number(a.event.status === "running") ||
				b.index - a.index ||
				String(a.event.taskId ?? "").localeCompare(String(b.event.taskId ?? "")),
		)
		.slice(0, 10)
		.map(({ event }) => {
			const { type: _type, ...subagent } = event;
			if (redacted) {
				const { label: _label, error: _error, result: _result, ...safe } = subagent;
				return {
					...safe,
					agent: typeof safe.agent === "string" ? safe.agent : "",
				};
			}
			return {
				...subagent,
				agent: typeof subagent.agent === "string" ? subagent.agent : "",
			};
		});
}

function compareInitiators(
	a: AgentRow,
	b: AgentRow,
	stats: Map<string, { distinctPeers: number; total: number }>,
): number {
	const aStats = stats.get(a.id)!;
	const bStats = stats.get(b.id)!;
	return (
		bStats.distinctPeers - aStats.distinctPeers ||
		bStats.total - aStats.total ||
		a.first_seen_at - b.first_seen_at ||
		a.id.localeCompare(b.id)
	);
}

function cycleWouldForm(nodeId: string, parentId: string, parents: Map<string, string | null>): boolean {
	const seen = new Set<string>();
	let current: string | null | undefined = parentId;
	while (current) {
		if (current === nodeId || seen.has(current)) return true;
		seen.add(current);
		current = parents.get(current);
	}
	return false;
}

function commsParents(
	members: AgentRow[],
	messages: TopologyMessage[],
	orchestratorId: string | null,
): Map<string, string | null> {
	const ids = new Set(members.map((agent) => agent.id));
	const initiated = new Map<string, Map<string, number>>();
	const totals = new Map<string, number>();
	for (const message of messages) {
		if (!INITIATION_ACTIONS.has(message.action)) continue;
		if (!ids.has(message.fromAgentId) || !ids.has(message.toAgentId)) continue;
		const outgoing = initiated.get(message.fromAgentId) ?? new Map<string, number>();
		outgoing.set(message.toAgentId, (outgoing.get(message.toAgentId) ?? 0) + 1);
		initiated.set(message.fromAgentId, outgoing);
		totals.set(message.fromAgentId, (totals.get(message.fromAgentId) ?? 0) + 1);
	}
	const agentById = new Map(members.map((agent) => [agent.id, agent]));
	const parents = new Map<string, string | null>(members.map((agent) => [agent.id, null]));
	const childInitiators = new Map<string, { id: string; count: number }[]>();
	for (const [from, destinations] of initiated) {
		for (const [to, count] of destinations) {
			const candidates = childInitiators.get(to) ?? [];
			candidates.push({ id: from, count });
			childInitiators.set(to, candidates);
		}
	}
	const totalInitiationsById = new Map(members.map((agent) => [agent.id, totals.get(agent.id) ?? 0]));
	const compareParentCandidates = (a: { id: string; count: number }, b: { id: string; count: number }) => {
		const aAgent = agentById.get(a.id)!;
		const bAgent = agentById.get(b.id)!;
		return (
			b.count - a.count ||
			Number(b.id === orchestratorId) - Number(a.id === orchestratorId) ||
			totalInitiationsById.get(b.id)! - totalInitiationsById.get(a.id)! ||
			aAgent.first_seen_at - bAgent.first_seen_at ||
			a.id.localeCompare(b.id)
		);
	};

	if (orchestratorId) parents.set(orchestratorId, null);
	for (const agent of [...members].sort((a, b) => a.id.localeCompare(b.id))) {
		if (agent.id === orchestratorId) continue;
		const candidates = (childInitiators.get(agent.id) ?? []).sort(compareParentCandidates);
		for (const candidate of candidates) {
			if (candidate.id === orchestratorId || !cycleWouldForm(agent.id, candidate.id, parents)) {
				parents.set(agent.id, candidate.id);
				break;
			}
		}
	}
	return parents;
}

function commsGroup(
	members: AgentRow[],
	messages: TopologyMessage[],
): { group: MeshGroup; parents: Map<string, string | null>; roles: Map<string, MeshNode["role"]> } {
	const stats = new Map<string, { distinctPeers: number; total: number }>();
	const distinctPeers = new Map<string, Set<string>>();
	const totalInitiations = new Map<string, number>();
	for (const message of messages) {
		if (!INITIATION_ACTIONS.has(message.action)) continue;
		const peers = distinctPeers.get(message.fromAgentId) ?? new Set<string>();
		peers.add(message.toAgentId);
		distinctPeers.set(message.fromAgentId, peers);
		totalInitiations.set(message.fromAgentId, (totalInitiations.get(message.fromAgentId) ?? 0) + 1);
	}
	for (const member of members) {
		stats.set(member.id, {
			distinctPeers: distinctPeers.get(member.id)?.size ?? 0,
			total: totalInitiations.get(member.id) ?? 0,
		});
	}
	const eligible = members
		.filter((member) => (stats.get(member.id)?.total ?? 0) > 0)
		.sort((a, b) => compareInitiators(a, b, stats));
	const orchestrator = eligible[0] ?? null;
	const memberIds = members.map((member) => member.id).sort();
	const groupId = orchestrator?.id ?? `group-${memberIds[0]}`;
	const label = groupDisplayLabel(orchestrator, members);
	const parents = commsParents(members, messages, orchestrator?.id ?? null);
	const roles = new Map<string, MeshNode["role"]>();
	for (const member of members) {
		roles.set(
			member.id,
			member.id === orchestrator?.id ? "orchestrator" : parents.get(member.id) ? "subordinate" : "solo",
		);
	}
	return {
		group: {
			groupId,
			label,
			orchestratorAgentId: orchestrator?.id ?? null,
			machineIds: [...new Set(members.map((member) => member.machine_id))].sort(),
			memberAgentIds: memberIds,
			confidence: "comms",
		},
		parents,
		roles,
	};
}

function cwdGroups(members: AgentRow[]): {
	groups: MeshGroup[];
	parents: Map<string, string | null>;
	roles: Map<string, MeshNode["role"]>;
} {
	const eligible = members.filter((agent) => Boolean(agent.cwd));
	const neighbors = new Map<string, Set<string>>();
	for (const a of eligible) {
		for (const b of eligible) {
			if (a.id === b.id || a.machine_id !== b.machine_id || !isStrictAncestor(a.cwd!, b.cwd!)) continue;
			(neighbors.get(a.id) ?? neighbors.set(a.id, new Set()).get(a.id)!).add(b.id);
			(neighbors.get(b.id) ?? neighbors.set(b.id, new Set()).get(b.id)!).add(a.id);
		}
	}
	const groups: MeshGroup[] = [];
	const parents = new Map<string, string | null>();
	const roles = new Map<string, MeshNode["role"]>();
	const byId = new Map(eligible.map((agent) => [agent.id, agent]));
	for (const ids of connectedComponents(neighbors)) {
		const component = ids.map((id) => byId.get(id)!).sort((a, b) => a.id.localeCompare(b.id));
		if (component.length < 2) continue;
		const roots = component
			.filter(
				(agent) =>
					!component.some((other) => other.machine_id === agent.machine_id && isStrictAncestor(other.cwd!, agent.cwd!)),
			)
			.sort(
				(a, b) => cwdDepth(a.cwd!) - cwdDepth(b.cwd!) || a.first_seen_at - b.first_seen_at || a.id.localeCompare(b.id),
			);
		const root = roots[0]!;
		const memberIds = component.map((agent) => agent.id).sort();
		for (const member of component) {
			if (member.id === root.id) {
				parents.set(member.id, null);
				roles.set(member.id, "orchestrator");
				continue;
			}
			const ancestors = component
				.filter(
					(other) =>
						other.id !== member.id &&
						other.machine_id === member.machine_id &&
						isStrictAncestor(other.cwd!, member.cwd!),
				)
				.sort(
					(a, b) =>
						cwdDepth(b.cwd!) - cwdDepth(a.cwd!) || a.first_seen_at - b.first_seen_at || a.id.localeCompare(b.id),
				);
			const parentId = ancestors[0]?.id ?? root.id;
			parents.set(member.id, parentId);
			roles.set(member.id, "subordinate");
		}
		const label = groupDisplayLabel(root, component);
		groups.push({
			groupId: root.id,
			label,
			orchestratorAgentId: root.id,
			machineIds: [...new Set(component.map((agent) => agent.machine_id))].sort(),
			memberAgentIds: memberIds,
			confidence: "cwd",
		});
	}
	return { groups, parents, roles };
}

function buildMeshEdges(
	edgesById: Map<string, InternalEdge>,
	agentsById: Map<string, AgentRow>,
	now: number,
): MeshEdge[] {
	return [...edgesById.values()]
		.map((edge) => {
			const { a, b } = edge;
			const orderedMessages = edge.messages;
			const latest = orderedMessages[orderedMessages.length - 1]!;
			const replies = new Set<string>();
			const asks: TopologyMessage[] = [];
			let aToB = 0;
			let bToA = 0;
			for (const message of orderedMessages) {
				if (message.fromAgentId === a && message.toAgentId === b) aToB++;
				else if (message.fromAgentId === b && message.toAgentId === a) bToA++;
				if (message.action === "reply" && message.replyTo !== null) {
					replies.add(message.replyTo);
				} else if (message.action === "ask") {
					asks.push(message);
				}
			}
			const latestSender = agentsById.get(latest.fromAgentId);
			const latestReceiver = agentsById.get(latest.toAgentId);
			const latestPreview =
				latestSender?.redacted || latestReceiver?.redacted
					? null
					: latest.text === null
						? null
						: truncatePreview(latest.text);
			return {
				edgeId: formatEdgeId(a, b),
				a,
				b,
				count: orderedMessages.length,
				aToB,
				bToA,
				lastAt: latest.at,
				lastFrom: latest.fromAgentId,
				lastAction: latest.action,
				lastPreview: latestPreview,
				pendingAsk: asks.some((message) => !message.messageId || !replies.has(message.messageId)),
				active: now - latest.at <= MESH_EDGE_ACTIVE_MS,
			};
		})
		.sort((x, y) => x.a.localeCompare(y.a) || x.b.localeCompare(y.b));
}

function buildMeshNodes(opts: {
	agents: AgentRow[];
	machinesById: Map<string, MachineRow>;
	disambiguatedNames: Map<string, string>;
	roleByAgent: Map<string, MeshNode["role"]>;
	parentByAgent: Map<string, string | null>;
	groupIdByAgent: Map<string, string>;
	lastCommAtByAgent: Map<string, number>;
	onlineAgentIds?: ReadonlySet<string>;
	openPromptsByAgent?: Record<string, number>;
	latestTodosByAgent?: Record<string, TodoTask[]>;
	latestSubagentsByAgent?: Record<string, SubagentUpdateEvent[]>;
}): MeshNode[] {
	return opts.agents.map((agent) => {
		const machine = opts.machinesById.get(agent.machine_id);
		const redacted = Boolean(agent.redacted);
		return {
			agentId: agent.id,
			machineId: agent.machine_id,
			machineName: machine?.name ?? agent.machine_id,
			machineColor: machine?.color ?? "#808080",
			name: opts.disambiguatedNames.get(agent.id) ?? agentDisplayName(agent),
			cwd: agent.cwd,
			gitBranch: agent.git_branch,
			model: agent.model,
			status: agent.status as MeshNode["status"],
			activity: redacted ? null : agent.last_preview,
			online: opts.onlineAgentIds ? opts.onlineAgentIds.has(agent.id) : Boolean(agent.online),
			role: opts.roleByAgent.get(agent.id) ?? "solo",
			parentAgentId: opts.parentByAgent.get(agent.id) ?? null,
			groupId: opts.groupIdByAgent.get(agent.id) ?? null,
			todos: todoSummary(opts.latestTodosByAgent?.[agent.id], redacted),
			subagents: latestSubagents(opts.latestSubagentsByAgent?.[agent.id], redacted),
			lastCommAt: opts.lastCommAtByAgent.get(agent.id) ?? null,
			openPromptCount: Math.max(0, Math.trunc(opts.openPromptsByAgent?.[agent.id] ?? 0)),
		};
	});
}

export function buildMeshSnapshot(options: BuildTopologyOptions): MeshSnapshot {
	const now = options.now ?? Date.now();
	const machineFilter = options.machineFilter ?? null;
	const machinesById = new Map(options.machines.map((machine) => [machine.id, machine]));
	const agents = options.agents
		.filter((agent) => {
			const machine = machinesById.get(agent.machine_id);
			if (!machine || machine.revoked_at) return false;
			return machineFilter === null || agent.machine_id === machineFilter;
		})
		.sort((a, b) => a.id.localeCompare(b.id));
	const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
	const disambiguatedNames = disambiguateAgentNames(agents);
	const recentComms = options.comms.filter((comm) => comm.at >= now - DAY);
	const messages = deduplicateMessages(recentComms, new Set(agentsById.keys()));
	const edgesById = new Map<string, InternalEdge>();
	for (const message of messages) {
		const [a, b] = orderedPair(message.fromAgentId, message.toAgentId);
		const key = edgeKey(a, b);
		let edge = edgesById.get(key);
		if (!edge) {
			edge = { a, b, messages: [] };
			edgesById.set(key, edge);
		}
		edge.messages.push(message);
	}

	const components = connectedComponents(edgeNeighbors(edgesById));
	const componentByAgent = new Map<string, number>();
	for (let i = 0; i < components.length; i++) {
		for (const id of components[i]!) componentByAgent.set(id, i);
	}
	const messagesByComponent: TopologyMessage[][] = Array.from({ length: components.length }, () => []);
	for (const message of messages) {
		const compIdx = componentByAgent.get(message.fromAgentId);
		if (compIdx !== undefined && componentByAgent.get(message.toAgentId) === compIdx) {
			messagesByComponent[compIdx]!.push(message);
		}
	}
	const groups: MeshGroup[] = [];
	const groupIdByAgent = new Map<string, string>();
	const roleByAgent = new Map<string, MeshNode["role"]>();
	const parentByAgent = new Map<string, string | null>();
	for (let i = 0; i < components.length; i++) {
		const ids = components[i]!;
		const members = ids.map((id) => agentsById.get(id)!).filter(Boolean);
		const componentMessages = messagesByComponent[i]!;
		const topology = commsGroup(members, componentMessages);
		groups.push(topology.group);
		for (const member of members) {
			groupIdByAgent.set(member.id, topology.group.groupId);
			roleByAgent.set(member.id, topology.roles.get(member.id) ?? "solo");
			parentByAgent.set(member.id, topology.parents.get(member.id) ?? null);
		}
	}

	const noComms = agents.filter((agent) => !groupIdByAgent.has(agent.id));
	const cwd = cwdGroups(noComms);
	groups.push(...cwd.groups);
	for (const group of cwd.groups) {
		for (const memberId of group.memberAgentIds) {
			groupIdByAgent.set(memberId, group.groupId);
		}
	}
	for (const [id, role] of cwd.roles) {
		roleByAgent.set(id, role);
		parentByAgent.set(id, cwd.parents.get(id) ?? null);
	}
	for (const agent of agents) {
		if (roleByAgent.has(agent.id)) continue;
		roleByAgent.set(agent.id, "solo");
		parentByAgent.set(agent.id, null);
	}

	const lastCommAtByAgent = new Map<string, number>();
	for (const message of messages) {
		lastCommAtByAgent.set(
			message.fromAgentId,
			Math.max(lastCommAtByAgent.get(message.fromAgentId) ?? -Infinity, message.at),
		);
		lastCommAtByAgent.set(
			message.toAgentId,
			Math.max(lastCommAtByAgent.get(message.toAgentId) ?? -Infinity, message.at),
		);
	}

	const edges = buildMeshEdges(edgesById, agentsById, now);
	const nodes = buildMeshNodes({
		agents,
		machinesById,
		disambiguatedNames,
		roleByAgent,
		parentByAgent,
		groupIdByAgent,
		lastCommAtByAgent,
		onlineAgentIds: options.onlineAgentIds,
		openPromptsByAgent: options.openPromptsByAgent,
		latestTodosByAgent: options.latestTodosByAgent,
		latestSubagentsByAgent: options.latestSubagentsByAgent,
	});

	return {
		machineId: machineFilter,
		generatedAt: now,
		groups: groups.sort((a, b) => a.groupId.localeCompare(b.groupId)),
		nodes,
		edges,
	};
}
