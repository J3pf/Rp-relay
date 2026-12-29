import type { AgentSubagentSummary, SubagentUpdateEvent } from "@j3pf/rp-protocol";
import type { Ctx } from "../context.js";

const MAX_SUBAGENT_TRACKED_AGENTS = 2_000;
const MAX_SUBAGENTS_PER_AGENT = 200;
const MAX_SUBAGENT_SUMMARIES = 5;
const HYDRATE_EVENTS_LIMIT = 1_000;
const ACTIVE_SUBAGENT_STATUSES = new Set(["running", "waiting", "waiting_input"]);

interface TrackedSubagent {
	summary: AgentSubagentSummary | null;
	event: SubagentUpdateEvent;
}

interface SubagentBucket {
	epoch: string;
	items: Map<string, TrackedSubagent>;
}

function normalizeSubagentSummary(
	raw: Record<string, unknown>,
	prev?: AgentSubagentSummary | null,
	redacted = false,
): AgentSubagentSummary | null {
	if (typeof raw.taskId !== "string" || raw.taskId.trim().length === 0) return null;
	if (typeof raw.agent !== "string" || raw.agent.trim().length === 0) return null;
	if (typeof raw.status !== "string" || raw.status.trim().length === 0) return null;
	const taskId = raw.taskId.trim().slice(0, 128);
	const agent = raw.agent.trim().slice(0, 200);
	const status = raw.status.trim().slice(0, 32);
	const rawLabel =
		typeof raw.label === "string" ? raw.label.trim().slice(0, 200) : raw.label === null ? null : undefined;
	const label = redacted ? undefined : rawLabel !== undefined ? rawLabel : prev?.label;
	const startedAt =
		typeof raw.startedAt === "number" && Number.isFinite(raw.startedAt)
			? raw.startedAt
			: raw.startedAt === null
				? null
				: prev?.startedAt;
	const endedAt =
		typeof raw.endedAt === "number" && Number.isFinite(raw.endedAt)
			? raw.endedAt
			: raw.endedAt === null
				? null
				: prev?.endedAt;
	return {
		taskId,
		agent,
		status,
		...(label !== undefined && label !== null && label.length > 0 ? { label } : {}),
		...(startedAt !== undefined && startedAt !== null ? { startedAt } : {}),
		...(endedAt !== undefined && endedAt !== null ? { endedAt } : {}),
	};
}

function normalizeSubagentEvent(
	raw: Record<string, unknown>,
	summary: AgentSubagentSummary | null,
	redacted: boolean,
): SubagentUpdateEvent | null {
	if (typeof raw.taskId !== "string" || raw.taskId.trim().length === 0) return null;
	if (typeof raw.status !== "string" || raw.status.trim().length === 0) return null;
	const base = { ...(raw as Record<string, unknown>) };
	if (redacted) {
		delete base.label;
		delete base.error;
		delete base.result;
	}
	const taskId = summary?.taskId ?? raw.taskId.trim().slice(0, 128);
	const agent = summary?.agent ?? (typeof raw.agent === "string" ? raw.agent.trim().slice(0, 200) : "");
	const status = summary?.status ?? raw.status.trim().slice(0, 32);
	return {
		...(base as Partial<SubagentUpdateEvent>),
		type: "subagent_update",
		taskId,
		agent,
		status,
		...(!redacted && summary?.label !== undefined ? { label: summary.label ?? undefined } : {}),
		...(summary?.startedAt !== undefined ? { startedAt: summary.startedAt } : {}),
		...(summary?.endedAt !== undefined ? { endedAt: summary.endedAt } : {}),
	};
}

/** Shared bounded subagent cache used by both `AgentService` (eager summaries) and `MeshService` (topology nodes). */
export class SubagentTracker {
	private buckets = new Map<string, SubagentBucket>();

	constructor(private c: () => Ctx) {}

	/** Seeds an empty bucket for a newly activated epoch so subsequent upserts avoid redundant DB hydration. */
	resetEpoch(agentId: string, epoch: string): void {
		this.putBucket(agentId, { epoch, items: new Map() });
	}

	/** Seeds subagent summaries advertised in `agent.hello`. */
	seedFromHello(agentId: string, epoch: string, items: AgentSubagentSummary[], redacted: boolean): void {
		const map = new Map<string, TrackedSubagent>();
		for (const raw of items) {
			const record: Record<string, unknown> = { ...raw };
			const summary = normalizeSubagentSummary(record, undefined, redacted);
			const event = normalizeSubagentEvent(record, summary, redacted);
			if (!summary || !event) continue;
			map.delete(summary.taskId);
			map.set(summary.taskId, { summary, event });
			if (map.size >= MAX_SUBAGENTS_PER_AGENT) break;
		}
		this.putBucket(agentId, { epoch, items: map });
	}

	/** Upserts a `subagent_update` event, hydrating from persisted events first on cache miss. */
	upsert(agentId: string, epoch: string, raw: Record<string, unknown>, redacted: boolean): boolean {
		const bucket = this.ensureBucket(agentId, epoch);
		const key = typeof raw.taskId === "string" ? raw.taskId.trim().slice(0, 128) : "";
		if (!key) return false;
		const prev = bucket.items.get(key);
		const summary = normalizeSubagentSummary(raw, prev?.summary, redacted);
		const event = normalizeSubagentEvent(raw, summary, redacted);
		if (!event) return false;
		bucket.items.delete(event.taskId);
		bucket.items.set(event.taskId, { summary, event });
		this.evictItems(bucket.items);
		this.putBucket(agentId, bucket);
		return summary !== null;
	}

	/** Returns up to 5 active/recent subagent summaries for `AgentSummary`, hydrating lazily if needed. */
	summaries(agentId: string, epoch: string, redacted: boolean): AgentSubagentSummary[] {
		const bucket = this.ensureBucket(agentId, epoch);
		if (bucket.items.size === 0) return [];
		const ordered = [...bucket.items.values()].reverse();
		const active: AgentSubagentSummary[] = [];
		const failed: AgentSubagentSummary[] = [];
		const rest: AgentSubagentSummary[] = [];
		for (const tracked of ordered) {
			const item = tracked.summary;
			if (!item) continue;
			if (ACTIVE_SUBAGENT_STATUSES.has(item.status)) active.push(item);
			else if (item.status === "error") failed.push(item);
			else rest.push(item);
		}
		const picked = [...active, ...failed, ...rest].slice(0, MAX_SUBAGENT_SUMMARIES);
		if (!redacted) return picked;
		return picked.map(({ label: _label, ...safe }) => safe);
	}

	/** Returns tracked `SubagentUpdateEvent` records for `MeshService`, hydrating lazily if needed. */
	events(agentId: string, epoch: string): SubagentUpdateEvent[] {
		const bucket = this.ensureBucket(agentId, epoch);
		if (bucket.items.size === 0) return [];
		return [...bucket.items.values()].map((item) => item.event);
	}

	clearAgent(agentId: string): void {
		this.buckets.delete(agentId);
	}

	clear(): void {
		this.buckets.clear();
	}

	private ensureBucket(agentId: string, epoch: string): SubagentBucket {
		const existing = this.buckets.get(agentId);
		if (existing && existing.epoch === epoch) {
			this.buckets.delete(agentId);
			this.buckets.set(agentId, existing);
			return existing;
		}
		const { repos } = this.c();
		const items = new Map<string, TrackedSubagent>();
		for (const ev of repos.events.listByTypes(agentId, epoch, ["subagent_update"], HYDRATE_EVENTS_LIMIT)) {
			let payload: Record<string, unknown>;
			try {
				const parsed: unknown = JSON.parse(ev.payload);
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
				payload = parsed as Record<string, unknown>;
			} catch {
				continue;
			}
			if (payload.type !== "subagent_update") continue;
			const key = typeof payload.taskId === "string" ? payload.taskId.trim().slice(0, 128) : "";
			if (!key) continue;
			const prev = items.get(key);
			const summary = normalizeSubagentSummary(payload, prev?.summary, false);
			const event = normalizeSubagentEvent(payload, summary, false);
			if (!event) continue;
			items.delete(event.taskId);
			items.set(event.taskId, { summary, event });
			this.evictItems(items);
		}
		const bucket: SubagentBucket = { epoch, items };
		this.putBucket(agentId, bucket);
		return bucket;
	}

	private evictItems(items: Map<string, TrackedSubagent>): void {
		while (items.size > MAX_SUBAGENTS_PER_AGENT) {
			let evictKey: string | undefined;
			for (const [taskId, tracked] of items) {
				if (!ACTIVE_SUBAGENT_STATUSES.has(tracked.event.status)) {
					evictKey = taskId;
					break;
				}
			}
			evictKey ??= items.keys().next().value;
			if (evictKey === undefined) break;
			items.delete(evictKey);
		}
	}

	private putBucket(agentId: string, bucket: SubagentBucket): void {
		this.buckets.delete(agentId);
		this.buckets.set(agentId, bucket);
		while (this.buckets.size > MAX_SUBAGENT_TRACKED_AGENTS) {
			const oldest = this.buckets.keys().next().value;
			if (oldest === undefined) break;
			this.buckets.delete(oldest);
		}
	}
}
