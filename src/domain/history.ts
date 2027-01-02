import type { AgentHistoryEarlierResult, Entry } from "@j3pf/rp-protocol";
import type { Ctx } from "../context.js";
import type { EventRow } from "../db/repos/events.js";
import { RelayError } from "../util/errors.js";

export const FRAME_BUDGET = 900_000; // por debajo del máx. de 1 MiB por frame
export const TAIL_PAGE_BYTE_BUDGET = 180_000; // ventana móvil rápida (~180 KB) cuando el cliente pagina
const ENVELOPE_BASE_BYTES = 24;
const EVENT_ROW_OVERHEAD_BYTES = 32;
export const DEFAULT_OLDER_LIMIT = 50;
export const MAX_OLDER_LIMIT = 200;
const MAX_CURSOR_LEN = 256;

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

export function emptyHistoryPage(
	agentId: string,
	epoch: string | null,
	opts: {
		oldestEntryIndex?: number | null;
		hasEarlierHistory?: boolean;
		historyBefore?: string | null;
	} = {},
): HistoryPageResult {
	return {
		agentId,
		epoch,
		entries: [],
		events: [],
		hasMoreOlder: false,
		oldestSeq: null,
		oldestEntryIndex: opts.oldestEntryIndex ?? null,
		...(opts.hasEarlierHistory !== undefined ? { hasEarlierHistory: opts.hasEarlierHistory } : {}),
		...(opts.historyBefore !== undefined ? { historyBefore: opts.historyBefore } : {}),
	};
}

/**
 * Constructs a bounded placeholder copy of an oversized `Entry` using ONLY whitelisted fields
 * (`eid`, `kind`, `at`, `msg`) and verifies the resulting serialized JSON fits within `maxBytes`.
 */
export function buildBoundedEntry(candidate: Entry, maxBytes = FRAME_BUDGET): Entry {
	const rawMsg =
		candidate.msg && typeof candidate.msg === "object" && !Array.isArray(candidate.msg)
			? (candidate.msg as Record<string, unknown>)
			: null;
	const role =
		rawMsg && typeof rawMsg.role === "string" && rawMsg.role.length > 0 ? rawMsg.role.slice(0, 64) : undefined;
	const safeEid = typeof candidate.eid === "string" ? candidate.eid.slice(0, MAX_CURSOR_LEN) : "";
	const safeAt = typeof candidate.at === "number" && Number.isFinite(candidate.at) ? candidate.at : 0;
	const bounded: Entry = {
		eid: safeEid,
		kind: candidate.kind,
		at: safeAt,
		msg: {
			...(role ? { role } : {}),
			truncated: true,
			content: [{ type: "text", text: "[contenido truncado por tamaño]" }],
		},
	};
	if (Buffer.byteLength(JSON.stringify(bounded), "utf8") + 1 <= maxBytes) {
		return bounded;
	}
	return {
		eid: safeEid.slice(0, 64),
		kind: candidate.kind,
		at: safeAt,
		msg: { truncated: true, content: [{ type: "text", text: "[truncado]" }] },
	};
}

/** Caps an agent's pre-compaction earlier history response to fit mobile and WS frame budgets. */
export function capEarlierHistoryResult(result: AgentHistoryEarlierResult): AgentHistoryEarlierResult {
	const raw = Array.isArray(result.entries) ? result.entries : [];
	const cappedByCount = raw.length > MAX_OLDER_LIMIT ? raw.slice(raw.length - MAX_OLDER_LIMIT) : raw;
	const trimmedByCount = cappedByCount.length < raw.length;
	let trimmedByBytes = false;
	let totalBytes = 0;
	let startIdx = cappedByCount.length;
	let singleBoundedEntry: Entry | null = null;
	for (let i = cappedByCount.length - 1; i >= 0; i--) {
		const candidate = cappedByCount[i]!;
		const size = Buffer.byteLength(JSON.stringify(candidate), "utf8") + 1;
		if (totalBytes + size > TAIL_PAGE_BYTE_BUDGET) {
			if (startIdx === cappedByCount.length) {
				if (size <= FRAME_BUDGET) {
					totalBytes += size;
					startIdx = i;
				} else {
					singleBoundedEntry = buildBoundedEntry(candidate, FRAME_BUDGET);
					startIdx = i;
				}
				if (i > 0) trimmedByBytes = true;
			} else {
				trimmedByBytes = true;
			}
			break;
		}
		totalBytes += size;
		startIdx = i;
	}
	const entries: Entry[] = singleBoundedEntry ? [singleBoundedEntry] : cappedByCount.slice(startIdx);
	const trimmed = trimmedByCount || trimmedByBytes;
	if (trimmed) {
		const oldestOriginalEid = entries.length > 0 ? cappedByCount[startIdx]?.eid : undefined;
		const nextCursor =
			typeof oldestOriginalEid === "string" &&
			oldestOriginalEid.length > 0 &&
			oldestOriginalEid.length <= MAX_CURSOR_LEN
				? oldestOriginalEid
				: null;
		return {
			...result,
			entries,
			hasMore: entries.length > 0 && nextCursor !== null,
			historyBefore: nextCursor,
		};
	}
	return {
		...result,
		entries,
		historyBefore: result.historyBefore ?? null,
	};
}

function resolveEarlierHistory(
	snapPayload: { entries: unknown[]; truncated?: boolean; historyBefore?: string | null },
	liveAgentOnline: boolean,
	entryStart: number,
): { hasEarlierHistory?: boolean; historyBefore?: string | null } {
	if (entryStart !== 0 || !snapPayload.truncated || !liveAgentOnline) return {};
	const explicit =
		typeof snapPayload.historyBefore === "string" &&
		snapPayload.historyBefore.length > 0 &&
		snapPayload.historyBefore.length <= MAX_CURSOR_LEN
			? snapPayload.historyBefore
			: null;
	const oldest = (snapPayload.entries as Entry[])[0];
	const fallback =
		oldest && typeof oldest.eid === "string" && oldest.eid.length > 0 && oldest.eid.length <= MAX_CURSOR_LEN
			? oldest.eid
			: null;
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
	let singleBounded: Entry | null = null;
	for (let i = endExclusive - 1; i >= 0 && taken < maxCount; i--) {
		const candidate = rawEntries[i]!;
		const size = Buffer.byteLength(JSON.stringify(candidate), "utf8") + 1;
		if (totalBytes + size > byteBudget) {
			if (taken === 0 && allowSingleOversize) {
				if (initialBytes + size <= FRAME_BUDGET) {
					totalBytes += size;
					entryStart = i;
					taken++;
				} else {
					singleBounded = buildBoundedEntry(candidate, Math.max(256, FRAME_BUDGET - initialBytes));
					entryStart = i;
					taken++;
				}
			}
			break;
		}
		totalBytes += size;
		entryStart = i;
		taken++;
	}
	return {
		entries: singleBounded ? [singleBounded] : taken > 0 ? rawEntries.slice(entryStart, endExclusive) : [],
		entryStart,
	};
}

/**
 * Constructs a bounded placeholder copy of an oversized persisted `EventRow` so history loading and
 * backward pagination never brick when a single stored event exceeds `FRAME_BUDGET`.
 */
export function buildBoundedEventRow(row: EventRow, maxBytes = FRAME_BUDGET): EventRow {
	const safeType = typeof row.type === "string" && row.type.length > 0 ? row.type.slice(0, 64) : "unknown";
	let role: string | undefined;
	if (safeType === "message_end") {
		try {
			const parsed = JSON.parse(row.payload) as { message?: { role?: unknown } };
			if (typeof parsed?.message?.role === "string" && parsed.message.role.length > 0) {
				role = parsed.message.role.slice(0, 64);
			}
		} catch {
			// ignore malformed oversized payload
		}
	}
	const placeholder: Record<string, unknown> = {
		type: safeType,
		truncated: true,
		...(safeType === "message_end"
			? {
					message: {
						...(role ? { role } : {}),
						truncated: true,
						content: [{ type: "text", text: "[contenido truncado por tamaño]" }],
					},
				}
			: { text: "[contenido truncado por tamaño]" }),
	};
	let payload = JSON.stringify(placeholder);
	if (Buffer.byteLength(payload, "utf8") + EVENT_ROW_OVERHEAD_BYTES > maxBytes) {
		payload = JSON.stringify({ type: safeType, truncated: true });
	}
	return {
		...row,
		type: safeType,
		payload,
	};
}

function takeBudgetedEvents(
	rows: Iterable<EventRow>,
	limit: number,
	byteBudget: number,
): {
	kept: EventRow[];
	eventBytes: number;
	overflowed: boolean;
	rowsBudgetExceeded: boolean;
	boundedPlaceholderUsed: boolean;
} {
	const keptDesc: EventRow[] = [];
	let eventBytes = 0;
	let overflowed = false;
	let rowsBudgetExceeded = false;
	let boundedPlaceholderUsed = false;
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
			if (keptDesc.length === 0) {
				if (ENVELOPE_BASE_BYTES + rowSize <= FRAME_BUDGET) {
					keptDesc.push(row);
					eventBytes += rowSize;
				} else {
					const bounded = buildBoundedEventRow(row, Math.max(256, FRAME_BUDGET - ENVELOPE_BASE_BYTES));
					keptDesc.push(bounded);
					eventBytes += Buffer.byteLength(bounded.payload, "utf8") + EVENT_ROW_OVERHEAD_BYTES;
					boundedPlaceholderUsed = true;
				}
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
	return { kept: keptDesc, eventBytes, overflowed, rowsBudgetExceeded, boundedPlaceholderUsed };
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

		const { kept, eventBytes, overflowed, rowsBudgetExceeded, boundedPlaceholderUsed } = takeBudgetedEvents(
			repos.events.iterateLatest(agentId, cur, from, limit + 1),
			limit,
			byteBudget,
		);

		let entries: Entry[] = [];
		let truncated =
			Boolean(snapMeta && !canResume && (snapMeta.truncated || snapPruned)) ||
			overflowed ||
			rowsBudgetExceeded ||
			boundedPlaceholderUsed;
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

		if (kept.length === 0 && oldestSeq === null && oldestEntryIndex === null) {
			hasMoreOlder = false;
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
			return emptyHistoryPage(agentId, cur);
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
				return emptyHistoryPage(agentId, cur, { oldestEntryIndex: 0 });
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

		return emptyHistoryPage(agentId, cur);
	}

	/**
	 * Orchestrates `beforeCursor` pre-compaction history paging against the live agent,
	 * re-checking epoch post-await and propagating agent-reported errors when no entries were returned.
	 */
	async buildEarlierPage(
		deviceId: string,
		opts: {
			agentId: string;
			epoch?: string | null;
			beforeCursor: string;
			limit?: number | null;
			appConnId?: string;
		},
	): Promise<HistoryPageResult> {
		const { repos, messages } = this.c();
		const a = repos.agents.get(opts.agentId);
		const m = a ? repos.machines.get(a.machine_id) : undefined;
		if (!a || !m || m.revoked_at) throw new RelayError("not_found", "agente desconocido");

		if (opts.epoch !== undefined && opts.epoch !== null && opts.epoch !== a.epoch) {
			return emptyHistoryPage(opts.agentId, a.epoch, { hasEarlierHistory: false, historyBefore: null });
		}

		const preEpoch = a.epoch;
		const result = await messages.requestEarlierHistory(deviceId, {
			agentId: opts.agentId,
			beforeCursor: opts.beforeCursor,
			limit: opts.limit ?? null,
			appConnId: opts.appConnId,
		});

		const latestAgent = repos.agents.get(opts.agentId);
		if (!latestAgent || latestAgent.epoch !== preEpoch) {
			return emptyHistoryPage(opts.agentId, latestAgent?.epoch ?? null, {
				hasEarlierHistory: false,
				historyBefore: null,
			});
		}
		if (!result) {
			return emptyHistoryPage(opts.agentId, latestAgent.epoch, {
				oldestEntryIndex: 0,
				hasEarlierHistory: false,
				historyBefore: null,
			});
		}
		if (result.error && result.entries.length === 0) {
			throw new RelayError("internal", result.error);
		}
		return {
			agentId: opts.agentId,
			epoch: latestAgent.epoch,
			entries: result.entries,
			events: [],
			hasMoreOlder: false,
			oldestSeq: null,
			oldestEntryIndex: 0,
			hasEarlierHistory: result.hasMore,
			historyBefore: result.historyBefore ?? null,
		};
	}
}
