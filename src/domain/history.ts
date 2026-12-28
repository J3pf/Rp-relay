import type { Entry } from "@j3pf/rp-protocol";
import type { Ctx } from "../context.js";
import type { EventRow } from "../db/repos/events.js";

const FRAME_BUDGET = 900_000; // por debajo del máx. de 1 MiB por frame
const TAIL_PAGE_BYTE_BUDGET = 180_000; // ventana móvil rápida (~180 KB) cuando el cliente pagina
const ENVELOPE_BASE_BYTES = 24;
const EVENT_ROW_OVERHEAD_BYTES = 32;
const DEFAULT_OLDER_LIMIT = 50;
const MAX_OLDER_LIMIT = 200;

export interface HistoryResult {
	agentId: string;
	epoch: string | null;
	entries: Entry[];
	events: { seq: number; ts: number; e: unknown }[];
	liveFromSeq: number;
	truncated?: boolean;
	hasMoreOlder: boolean;
	oldestSeq?: number | null;
	oldestEntryIndex?: number | null;
	hasEarlierHistory?: boolean;
	historyBefore?: string | null;
	needsResync: boolean;
}

export interface HistoryOlderOptions {
	epoch?: string | null;
	beforeSeq?: number | null;
	beforeEntryIndex?: number | null;
	limit?: number | null;
}

export interface HistoryPageResult {
	agentId: string;
	epoch: string | null;
	entries: Entry[];
	events: { seq: number; ts: number; e: unknown }[];
	hasMoreOlder: boolean;
	oldestSeq?: number | null;
	oldestEntryIndex?: number | null;
	hasEarlierHistory?: boolean;
	historyBefore?: string | null;
}

function resolveEarlierHistory(
	snapPayload: { entries: unknown[]; truncated?: boolean; historyBefore?: string | null },
	liveAgentOnline: boolean,
	entryStart: number,
): { hasEarlierHistory?: boolean; historyBefore?: string | null } {
	if (entryStart !== 0 || !snapPayload.truncated || !liveAgentOnline) return {};
	const explicit =
		typeof snapPayload.historyBefore === "string" && snapPayload.historyBefore.length > 0
			? snapPayload.historyBefore.slice(0, 256)
			: null;
	const oldest = (snapPayload.entries as Entry[])[0];
	const fallback = oldest && typeof oldest.eid === "string" && oldest.eid.length > 0 ? oldest.eid.slice(0, 256) : null;
	const cursor = explicit ?? fallback;
	if (!cursor) return {};
	return { hasEarlierHistory: true, historyBefore: cursor };
}

function takeTailEntries(
	rawEntries: Entry[],
	endExclusive: number,
	maxCount: number,
	initialBytes: number,
	byteBudget: number,
	allowSingleOversize: boolean,
): { entries: Entry[]; entryStart: number } {
	if (endExclusive <= 0 || maxCount <= 0) {
		return { entries: [], entryStart: Math.max(0, endExclusive) };
	}
	let totalBytes = initialBytes;
	let taken = 0;
	let entryStart = endExclusive;
	for (let i = endExclusive - 1; i >= 0 && taken < maxCount; i--) {
		const size = Buffer.byteLength(JSON.stringify(rawEntries[i]), "utf8") + 1;
		if (totalBytes + size > byteBudget) {
			if (taken === 0 && allowSingleOversize && initialBytes + size <= FRAME_BUDGET) {
				totalBytes += size;
				entryStart = i;
				taken++;
			}
			break;
		}
		totalBytes += size;
		entryStart = i;
		taken++;
	}
	return {
		entries: taken > 0 ? rawEntries.slice(entryStart, endExclusive) : [],
		entryStart,
	};
}

function takeBudgetedEvents(
	rows: Iterable<EventRow>,
	limit: number,
	byteBudget: number,
): { kept: EventRow[]; eventBytes: number; overflowed: boolean; rowsBudgetExceeded: boolean } {
	const keptDesc: EventRow[] = [];
	let eventBytes = 0;
	let overflowed = false;
	let rowsBudgetExceeded = false;
	let singleOversizeKept = false;
	let seenRows = 0;
	for (const row of rows) {
		if (singleOversizeKept) {
			rowsBudgetExceeded = true;
			break;
		}
		seenRows++;
		if (seenRows > limit) {
			overflowed = true;
			break;
		}
		const rowSize = Buffer.byteLength(row.payload, "utf8") + EVENT_ROW_OVERHEAD_BYTES;
		if (ENVELOPE_BASE_BYTES + eventBytes + rowSize > byteBudget) {
			if (keptDesc.length === 0 && ENVELOPE_BASE_BYTES + rowSize <= FRAME_BUDGET) {
				keptDesc.push(row);
				eventBytes += rowSize;
				singleOversizeKept = true;
				continue;
			}
			rowsBudgetExceeded = true;
			break;
		}
		keptDesc.push(row);
		eventBytes += rowSize;
	}
	keptDesc.reverse();
	return { kept: keptDesc, eventBytes, overflowed, rowsBudgetExceeded };
}

function parseEventRows(rows: EventRow[]): { seq: number; ts: number; e: unknown }[] {
	return rows.map((r) => ({ seq: r.seq, ts: r.ts, e: JSON.parse(r.payload) as unknown }));
}

/** Construye la respuesta de `agent.subscribe` (PLAN-RELAY §5.4) y páginas previas bajo demanda. */
export class HistoryService {
	constructor(private c: () => Ctx) {}

	build(
		agentId: string,
		sinceSeq: number | null,
		epoch: string | null,
		requestedLimit: number | null = null,
	): HistoryResult {
		const { repos, config, hub } = this.c();
		const a = repos.agents.get(agentId)!;
		const cur = a.epoch;
		const snapMeta = repos.events.snapshotMeta(agentId, cur);
		const first = repos.events.firstSeq(agentId, cur);
		const paginated = requestedLimit !== null && requestedLimit > 0;
		const limit = paginated ? Math.min(requestedLimit, config.limits.eventsPerAgent) : config.limits.eventsPerAgent;
		const byteBudget = paginated ? Math.min(FRAME_BUDGET, TAIL_PAGE_BYTE_BUDGET) : FRAME_BUDGET;

		const snapPruned = Boolean(snapMeta?.pruned);
		const latestSeq = Math.max(a.last_seq, hub.agents.get(agentId)?.lastSeq ?? 0);
		const coversSnapshot = snapMeta === null || sinceSeq === null || sinceSeq >= snapMeta.seq;
		const canResume =
			sinceSeq !== null &&
			epoch === cur &&
			coversSnapshot &&
			((first !== null && sinceSeq >= first - 1 && (!snapPruned || sinceSeq >= first)) ||
				(first === null && snapMeta !== null && !snapPruned && sinceSeq >= snapMeta.seq && latestSeq <= snapMeta.seq) ||
				sinceSeq >= latestSeq);
		const from = canResume ? sinceSeq! : snapMeta ? snapMeta.seq : 0;

		const { kept, eventBytes, overflowed, rowsBudgetExceeded } = takeBudgetedEvents(
			repos.events.iterateLatest(agentId, cur, from, limit + 1),
			limit,
			byteBudget,
		);

		let entries: Entry[] = [];
		let truncated =
			Boolean(snapMeta && !canResume && (snapMeta.truncated || snapPruned)) || overflowed || rowsBudgetExceeded;
		let hasMoreOlder = overflowed || rowsBudgetExceeded;
		let oldestSeq: number | null = kept.length > 0 ? kept[0]!.seq : null;
		let oldestEntryIndex: number | null = null;
		let earlier: { hasEarlierHistory?: boolean; historyBefore?: string | null } = {};

		if (!canResume && snapMeta !== null && !overflowed && !rowsBudgetExceeded) {
			const snap = repos.events.snapshot(agentId, cur);
			if (snap) {
				const rawEntries = snap.payload.entries as Entry[];
				const remainingSlots = paginated ? Math.max(0, limit - kept.length) : rawEntries.length;
				const { entries: picked, entryStart } = takeTailEntries(
					rawEntries,
					rawEntries.length,
					remainingSlots,
					ENVELOPE_BASE_BYTES + eventBytes,
					byteBudget,
					kept.length === 0,
				);
				entries = picked;
				if (entryStart > 0) {
					hasMoreOlder = true;
					if (!paginated) truncated = true;
				}
				// All post-snapshot events were exhausted in this branch; pagination continues in snapshot entries.
				oldestSeq = null;
				if (picked.length > 0) {
					oldestEntryIndex = entryStart;
				} else if (rawEntries.length > 0) {
					hasMoreOlder = true;
					oldestEntryIndex = rawEntries.length;
				} else {
					oldestEntryIndex = 0;
				}
				if (oldestEntryIndex === 0) {
					hasMoreOlder = false;
					earlier = resolveEarlierHistory(snap.payload, hub.agents.has(agentId), 0);
				}
			}
		}

		const events = parseEventRows(kept);
		const out: HistoryResult = {
			agentId,
			epoch: cur,
			entries,
			events,
			liveFromSeq: Math.max(a.last_seq, hub.agents.get(agentId)?.lastSeq ?? 0),
			hasMoreOlder,
			oldestSeq,
			oldestEntryIndex,
			...earlier,
			needsResync: !snapMeta || snapPruned,
		};
		if (truncated) out.truncated = true;
		return out;
	}

	buildOlder(agentId: string, opts: HistoryOlderOptions): HistoryPageResult {
		const { repos, hub } = this.c();
		const a = repos.agents.get(agentId)!;
		const cur = a.epoch;
		if (opts.epoch !== undefined && opts.epoch !== null && opts.epoch !== cur) {
			return {
				agentId,
				epoch: cur,
				entries: [],
				events: [],
				hasMoreOlder: false,
				oldestSeq: null,
				oldestEntryIndex: null,
			};
		}

		const limit = Math.min(Math.max(1, opts.limit ?? DEFAULT_OLDER_LIMIT), MAX_OLDER_LIMIT);
		const byteBudget = Math.min(FRAME_BUDGET, TAIL_PAGE_BYTE_BUDGET);
		const snapMeta = repos.events.snapshotMeta(agentId, cur);
		const snapSeq = snapMeta ? snapMeta.seq : 0;

		if (opts.beforeSeq !== undefined && opts.beforeSeq !== null) {
			const { kept, eventBytes, overflowed, rowsBudgetExceeded } = takeBudgetedEvents(
				repos.events.iterateBefore(agentId, cur, snapSeq, opts.beforeSeq, limit + 1),
				limit,
				byteBudget,
			);

			if (overflowed || rowsBudgetExceeded) {
				const nextOldestSeq = kept.length > 0 ? kept[0]!.seq : null;
				return {
					agentId,
					epoch: cur,
					entries: [],
					events: parseEventRows(kept),
					hasMoreOlder: nextOldestSeq !== null,
					oldestSeq: nextOldestSeq,
					oldestEntryIndex: null,
				};
			}

			let entries: Entry[] = [];
			let hasMoreOlder = false;
			let oldestEntryIndex: number | null = null;
			let earlier: { hasEarlierHistory?: boolean; historyBefore?: string | null } = {};
			if (snapMeta !== null) {
				const snap = repos.events.snapshot(agentId, cur);
				if (snap) {
					const rawEntries = snap.payload.entries as Entry[];
					const remainingSlots = Math.max(0, limit - kept.length);
					const { entries: picked, entryStart } = takeTailEntries(
						rawEntries,
						rawEntries.length,
						remainingSlots,
						ENVELOPE_BASE_BYTES + eventBytes,
						byteBudget,
						kept.length === 0,
					);
					entries = picked;
					hasMoreOlder = entryStart > 0;
					oldestEntryIndex = rawEntries.length > 0 ? entryStart : 0;
					if (oldestEntryIndex === 0) {
						hasMoreOlder = false;
						earlier = resolveEarlierHistory(snap.payload, hub.agents.has(agentId), 0);
					}
				}
			}

			return {
				agentId,
				epoch: cur,
				entries,
				events: parseEventRows(kept),
				hasMoreOlder,
				oldestSeq: null,
				oldestEntryIndex,
				...earlier,
			};
		}

		if (opts.beforeEntryIndex !== undefined && opts.beforeEntryIndex !== null && opts.beforeEntryIndex > 0) {
			const snap = repos.events.snapshot(agentId, cur);
			if (!snap) {
				return {
					agentId,
					epoch: cur,
					entries: [],
					events: [],
					hasMoreOlder: false,
					oldestSeq: null,
					oldestEntryIndex: 0,
				};
			}
			const rawEntries = snap.payload.entries as Entry[];
			const endExclusive = Math.min(opts.beforeEntryIndex, rawEntries.length);
			const { entries, entryStart } = takeTailEntries(
				rawEntries,
				endExclusive,
				limit,
				ENVELOPE_BASE_BYTES,
				byteBudget,
				true,
			);
			const hasMoreOlder = entries.length > 0 && entryStart > 0;
			const earlier = entryStart === 0 ? resolveEarlierHistory(snap.payload, hub.agents.has(agentId), 0) : {};
			return {
				agentId,
				epoch: cur,
				entries,
				events: [],
				hasMoreOlder,
				oldestSeq: null,
				oldestEntryIndex: entryStart,
				...earlier,
			};
		}

		return {
			agentId,
			epoch: cur,
			entries: [],
			events: [],
			hasMoreOlder: false,
			oldestSeq: null,
			oldestEntryIndex: null,
		};
	}
}
