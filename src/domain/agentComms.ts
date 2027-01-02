import { CommEvent } from "@j3pf/rp-protocol";
import { TypeCompiler } from "@sinclair/typebox/compiler";
import type { Ctx } from "../context.js";
import type { CommInput, CommRow } from "../db/repos/comms.js";
import type { AgentRow } from "../db/repos/index.js";
import { DAY } from "../util/time.js";
import type { AgentConn } from "../ws/conn.js";
import { commMayMatchAgent, resolvePeerAgentId, resolvePeerAgentIdFromReply } from "./peerResolution.js";

const UNRESOLVED_COMM_LIMIT = 500;
const INTERCOM_COMM_ACTIONS = new Set(["send", "ask", "reply", "handover"]);
const checkCommEvent = TypeCompiler.Compile(CommEvent);

export type EventPayload = { type: string; [k: string]: unknown };

export interface PreparedCommEvent {
	/** Event payload safe to persist into `events` and broadcast as `agent.event` (never mutates input). */
	event: EventPayload;
	/** Validated row to upsert into `comms` once `events.insert` succeeds. */
	commInput?: CommInput;
}

function activeMachineState(ctx: Ctx): { activeMachineIds: Set<string>; activeAgents: AgentRow[] } {
	const activeMachineIds = new Set(
		ctx.repos.machines
			.list()
			.filter((m) => !m.revoked_at)
			.map((m) => m.id),
	);
	const activeAgents = ctx.repos.agents.list().filter((a) => activeMachineIds.has(a.machine_id));
	return { activeMachineIds, activeAgents };
}

function resolveCommPeer(
	ctx: Ctx,
	agentId: string,
	machineId: string,
	comm: CommEvent,
	allAgents: AgentRow[],
): string | null {
	let peerAgentId = resolvePeerAgentId(agentId, machineId, comm.peer, allAgents);
	if (!peerAgentId && comm.replyTo) {
		peerAgentId = resolvePeerAgentIdFromReply(agentId, ctx.repos.comms.findByMessageId(comm.replyTo), allAgents);
	}
	return peerAgentId;
}

/**
 * Validates a `comm` event and resolves both emitter and peer redaction BEFORE persisting into
 * `events` or broadcasting `agent.event`, returning a scrubbed copy with `text: null` when either
 * endpoint is redacted.
 */
export function prepareCommEvent(
	ctx: Ctx,
	conn: AgentConn,
	agentId: string,
	seq: number,
	e: EventPayload,
): PreparedCommEvent {
	const { repos, log } = ctx;
	if (!checkCommEvent.Check(e)) {
		log.warn({ agentId, seq }, "invalid comm event payload; skipping comm persistence");
		const emitterRedacted = repos.agents.get(agentId)?.redacted === 1;
		return { event: emitterRedacted ? { ...e, text: null } : e };
	}
	const comm = e;
	const validAction =
		comm.channel === "orchestrator" ? comm.action === "message" : INTERCOM_COMM_ACTIONS.has(comm.action);
	if (!validAction) {
		log.warn(
			{ agentId, commId: comm.commId, channel: comm.channel, action: comm.action },
			"invalid comm channel/action combination; skipping comm persistence",
		);
		const emitterRedacted = repos.agents.get(agentId)?.redacted === 1;
		return { event: emitterRedacted ? { ...e, text: null } : e };
	}
	const { activeAgents } = activeMachineState(ctx);
	const peerAgentId = resolveCommPeer(ctx, agentId, conn.machineId, comm, activeAgents);
	const emitterAgent = activeAgents.find((a) => a.id === agentId) ?? repos.agents.get(agentId);
	const peerAgent = peerAgentId
		? (activeAgents.find((a) => a.id === peerAgentId) ?? repos.agents.get(peerAgentId))
		: undefined;
	const shouldRedact = emitterAgent?.redacted === 1 || peerAgent?.redacted === 1;
	const sanitizedEvent: EventPayload = shouldRedact ? { ...e, text: null } : e;
	return {
		event: sanitizedEvent,
		commInput: {
			agent_id: agentId,
			comm_id: comm.commId,
			machine_id: conn.machineId,
			direction: comm.direction,
			channel: comm.channel,
			action: comm.action,
			peer_session_id: comm.peer.sessionId,
			peer_name: comm.peer.name,
			peer_cwd: comm.peer.cwd,
			peer_ref: comm.peer.ref,
			peer_agent_id: peerAgentId,
			message_id: comm.messageId,
			reply_to: comm.replyTo,
			expects_reply: comm.expectsReply,
			text: shouldRedact ? null : comm.text,
			truncated: comm.truncated,
			delivered: comm.delivered ?? null,
			at: comm.at,
		},
	};
}

/** Retroactively links unresolved comms once a matching peer agent connects or renames its session. */
export function resolveUnresolvedComms(ctx: Ctx, target?: AgentRow): void {
	const { repos } = ctx;
	const { activeMachineIds, activeAgents } = activeMachineState(ctx);
	if (target && !activeMachineIds.has(target.machine_id)) return;
	const unresolved = repos.comms.listUnresolved(Date.now() - DAY, UNRESOLVED_COMM_LIMIT);
	if (unresolved.length === 0) return;
	const matching = (target ? unresolved.filter((comm) => commMayMatchAgent(comm, target)) : unresolved).filter((comm) =>
		activeMachineIds.has(comm.machine_id),
	);
	if (matching.length === 0) return;
	const agentsById = new Map(activeAgents.map((agent) => [agent.id, agent]));
	const replyCache = new Map<string, CommRow | undefined>();
	const updates: { agentId: string; commId: string; peerAgentId: string; shouldRedact: boolean }[] = [];
	for (const comm of matching) {
		let peerAgentId = resolvePeerAgentId(
			comm.agent_id,
			comm.machine_id,
			{
				sessionId: comm.peer_session_id,
				name: comm.peer_name,
				ref: comm.peer_ref,
				cwd: comm.peer_cwd,
			},
			activeAgents,
		);
		if (!peerAgentId && comm.reply_to) {
			if (!replyCache.has(comm.reply_to)) {
				replyCache.set(comm.reply_to, repos.comms.findByMessageId(comm.reply_to));
			}
			peerAgentId = resolvePeerAgentIdFromReply(comm.agent_id, replyCache.get(comm.reply_to), activeAgents);
		}
		if (peerAgentId) {
			const shouldRedact = agentsById.get(peerAgentId)?.redacted === 1 || agentsById.get(comm.agent_id)?.redacted === 1;
			updates.push({ agentId: comm.agent_id, commId: comm.comm_id, peerAgentId, shouldRedact });
		}
	}
	if (updates.length > 0) {
		repos.db.transaction(() => {
			for (const u of updates) {
				repos.comms.setPeerAgentId(u.agentId, u.commId, u.peerAgentId, u.shouldRedact);
			}
		})();
	}
}
