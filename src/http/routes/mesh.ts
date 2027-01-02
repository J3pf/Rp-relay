import {
	AgentCommsQuery,
	type CommView,
	MeshConversationQuery,
	type MeshConversationRes,
	MeshQuery,
	type MeshSnapshot,
} from "@j3pf/rp-protocol";
import { Type } from "@sinclair/typebox";
import type { Ctx } from "../../context.js";
import type { CommRow } from "../../db/repos/comms.js";
import { buildCommView } from "../../domain/mesh/service.js";
import { deduplicateCommRows } from "../../domain/mesh/topology.js";
import { RelayError } from "../../util/errors.js";
import type { HttpAuth } from "../auth.js";
import type { TypeBoxFastifyInstance } from "../server.js";

const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 50;

function clampedLimit(limit: number | undefined): number {
	return Math.max(1, Math.min(MAX_LIMIT, limit ?? DEFAULT_LIMIT));
}

function isAgentMachineRevoked(ctx: Ctx, agentId: string): boolean {
	const agent = ctx.repos.agents.get(agentId);
	if (!agent) return false;
	const machine = ctx.repos.machines.get(agent.machine_id);
	return !machine || machine.revoked_at !== null;
}

function toCommViews(comms: CommRow[], c: () => Ctx): CommView[] {
	if (comms.length === 0) return [];
	const ctx = c();
	const snapshot = ctx.mesh.getSnapshot(null);
	const nodesById = new Map(snapshot.nodes.map((node) => [node.agentId, node]));
	const agentCache = new Map<string, ReturnType<typeof ctx.repos.agents.get>>();
	const agent = (agentId: string) => {
		if (!agentCache.has(agentId)) agentCache.set(agentId, ctx.repos.agents.get(agentId));
		return agentCache.get(agentId);
	};
	return comms.map((comm) =>
		buildCommView(comm, {
			getAgent: agent,
			getNode: (agentId) => nodesById.get(agentId),
		}),
	);
}

export function registerMesh(app: TypeBoxFastifyInstance, c: () => Ctx, auth: HttpAuth): void {
	app.get(
		"/v1/mesh",
		{ schema: { querystring: MeshQuery }, preHandler: auth.device },
		async (req): Promise<MeshSnapshot> => c().mesh.getSnapshot(req.query.machineId ?? null),
	);

	app.get(
		"/v1/mesh/conversation",
		{ schema: { querystring: MeshConversationQuery }, preHandler: auth.device },
		async (req): Promise<MeshConversationRes> => {
			const { a, b } = req.query;
			let before: number | undefined;
			if (req.query.before !== undefined) {
				const beforeNum = Number(req.query.before);
				if (!Number.isFinite(beforeNum) || beforeNum <= 0) {
					throw new RelayError("bad_request", "before debe ser un timestamp numérico válido");
				}
				before = beforeNum;
			}
			const ctx = c();
			if (isAgentMachineRevoked(ctx, a) || isAgentMachineRevoked(ctx, b)) {
				return { items: [], nextBefore: null };
			}
			const limit = clampedLimit(req.query.limit);
			const beforeCommId = req.query.beforeCommId;
			const fetchedRows = ctx.repos.comms.listConversation(a, b, before, limit + 1, beforeCommId);
			const deduped = deduplicateCommRows(fetchedRows);
			const hasNextPage = deduped.length > limit;
			const page = deduped.slice(0, limit);
			const items = toCommViews(page, c);
			const last = hasNextPage ? page.at(-1) : undefined;
			return {
				items,
				nextBefore: last?.at ?? null,
				...(last ? { nextBeforeCommId: last.comm_id } : {}),
			};
		},
	);

	app.get(
		"/v1/mesh/agents/:agentId/comms",
		{
			schema: {
				params: Type.Object({ agentId: Type.String() }),
				querystring: AgentCommsQuery,
			},
			preHandler: auth.device,
		},
		async (req) => {
			const agentId = req.params.agentId;
			const ctx = c();
			if (isAgentMachineRevoked(ctx, agentId)) {
				return { items: [] };
			}
			const limit = clampedLimit(req.query.limit);
			const comms = ctx.repos.comms.listByAgent(agentId, limit);
			return { items: toCommViews(deduplicateCommRows(comms).slice(0, limit), c) };
		},
	);
}
