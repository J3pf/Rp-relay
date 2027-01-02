import {
	carriesSealedText,
	envelope,
	isSealed,
	type NotifyCategory,
	type PushKind,
	type PushPromptBody,
} from "@j3pf/rp-protocol";
import type { Logger } from "pino";
import { ulid } from "ulid";
import type { Ctx } from "../context.js";
import type { DeviceRow, PromptRow } from "../db/repos/index.js";
import { withoutSealedContent } from "../domain/summaries.js";
import { HOUR, MINUTE } from "../util/time.js";
import { APNS_BAD_TOKEN, type ApnsSender, BAD_DEVICE_TOKEN, fitApnsCollapseId } from "./apns.js";
import { encryptPush } from "./crypto.js";
import { FCM_UNREGISTERED, type FcmSender } from "./fcm.js";
import { parsePrefs, type QuietHours, shouldNotify } from "./prefs.js";

export type PushKindName = PushKind;

export interface PushTarget {
	machineId: string;
	category: NotifyCategory;
	danger?: "low" | "medium" | "high";
	/** `agentId` al que se refiere la notificación (para la supresión de "terminado" si se está viendo) */
	agentId?: string;
}

export interface PushResult {
	deviceId: string;
	direct: "sent" | "queued" | "off";
	fcm: "sent" | "failed" | "off";
	apns: "sent" | "failed" | "off";
	error?: string;
}

const TTL_PROMPT = HOUR;
const TTL_OTHER = 10 * MINUTE;
const MAX_BODY_BYTES = 3000;
const APNS_MAX_BODY_BYTES = 2900;
const DEFAULT_PUSH_RETRY_DELAY_MS = 250;
const DEFAULT_MAX_CONCURRENCY = 32;
const DEFAULT_MAX_PENDING = 256;
const DEFAULT_CIRCUIT_BREAKER_THRESHOLD = 5;
const DEFAULT_CIRCUIT_BREAKER_COOLDOWN_MS = 15_000;
const MAX_TRACKED_PROMPTS = 10_000;
const PUSH_ID_PLACEHOLDER = "0".repeat(26);
const FIT_BODY_CLIP_PRIORITY = [
	"message",
	"title",
	"detail",
	"preview",
	"options",
	"agentLabel",
	"machineContext",
	"machineName",
] as const;
const FIT_BODY_DROP_PRIORITY = [
	"detail",
	"preview",
	"agentLabel",
	"machineContext",
	"machineName",
	"title",
	"message",
	"options",
] as const;
const FIT_BODY_REQUIRED_KEYS = new Set(["promptId", "agentId", "pushId", "machineId", "kind", "category"]);
const FIT_BODY_PROTECTED_KEYS = new Set([...FIT_BODY_REQUIRED_KEYS, "danger"]);
const RETRYABLE_TRANSPORT_CODES = new Set(["ECONNRESET", "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "ECONNREFUSED"]);
const RETRYABLE_FCM_CODES = new Set([
	"messaging/internal-error",
	"messaging/server-unavailable",
	"messaging/timeout",
	"messaging/quota-exceeded",
	"messaging/message-rate-exceeded",
	"app/network-error",
	"app/network-timeout",
]);
const FCM_TIMEOUT_CODES = new Set(["messaging/timeout", "app/network-timeout", "ETIMEDOUT"]);
const APNS_TIMEOUT_CODES = new Set(["apns/timeout", "ETIMEDOUT"]);

export interface PushDispatcherOptions {
	retryDelayMs?: number;
	maxConcurrency?: number;
	maxPending?: number;
	circuitBreakerThreshold?: number;
	circuitBreakerCooldownMs?: number;
	now?: () => number;
}

interface PendingDelivery {
	kind: PushKindName;
	resolve: (acquired: boolean) => void;
}

interface PromptPushData {
	contentIsSealed: boolean;
	sealedByDevice: Map<string, unknown>;
}

class TimeoutCircuitBreaker {
	private consecutiveTimeouts = 0;
	private openUntil = 0;

	constructor(
		private readonly threshold: number,
		private readonly cooldownMs: number,
		private readonly now: () => number,
	) {}

	isOpen(): boolean {
		if (this.threshold <= 0 || this.cooldownMs <= 0) return false;
		if (this.openUntil === 0) return false;
		if (this.now() >= this.openUntil) {
			this.openUntil = 0;
			this.consecutiveTimeouts = 0;
			return false;
		}
		return true;
	}

	recordSuccess(): void {
		this.consecutiveTimeouts = 0;
		this.openUntil = 0;
	}

	recordError(isTimeout: boolean): void {
		if (!isTimeout) {
			this.consecutiveTimeouts = 0;
			return;
		}
		if (this.threshold <= 0 || this.cooldownMs <= 0) return;
		this.consecutiveTimeouts += 1;
		if (this.consecutiveTimeouts >= this.threshold) {
			this.openUntil = this.now() + this.cooldownMs;
		}
	}

	reset(): void {
		this.consecutiveTimeouts = 0;
		this.openUntil = 0;
	}
}

function isRetryableApnsError(err: { code?: string; status?: number }): boolean {
	const code = err.code ?? "";
	if (code === "apns/closed") return false;
	if (
		code === "apns/timeout" ||
		code === "apns/stream-closed" ||
		code === "apns/session-error" ||
		RETRYABLE_TRANSPORT_CODES.has(code) ||
		code.startsWith("ERR_HTTP2_")
	) {
		return true;
	}
	const status = err.status ?? 0;
	return status === 429 || status >= 500;
}

function isRetryableFcmError(err: { code?: string; status?: number }): boolean {
	const code = err.code ?? "";
	if (RETRYABLE_FCM_CODES.has(code) || RETRYABLE_TRANSPORT_CODES.has(code)) {
		return true;
	}
	const status = err.status ?? 0;
	return status === 429 || status >= 500;
}

function isFcmTimeoutError(err: { code?: string }): boolean {
	return FCM_TIMEOUT_CODES.has(err.code ?? "");
}

function isApnsTimeoutError(err: { code?: string }): boolean {
	return APNS_TIMEOUT_CODES.has(err.code ?? "");
}

function jitteredDelayMs(baseMs: number): number {
	if (baseMs <= 0) return 0;
	return Math.max(1, Math.round(baseMs * (0.5 + Math.random() * 0.5)));
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	if (ms <= 0) return Promise.resolve(true);
	return new Promise<boolean>((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve(false);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve(true);
		}, ms);
		timer.unref();
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

async function sendWithRetry(
	send: () => Promise<void>,
	isRetryable: (err: { code?: string; status?: number }) => boolean,
	retryDelayMs: number,
	opts: { signal?: AbortSignal; shouldContinue?: () => boolean } = {},
): Promise<void> {
	try {
		await send();
	} catch (firstErr) {
		if (!isRetryable(firstErr as { code?: string; status?: number })) throw firstErr;
		if (opts.signal?.aborted || (opts.shouldContinue && !opts.shouldContinue())) throw firstErr;
		const delay = jitteredDelayMs(retryDelayMs);
		if (delay > 0) {
			const completed = await sleepAbortable(delay, opts.signal);
			if (!completed) throw firstErr;
		}
		if (opts.signal?.aborted || (opts.shouldContinue && !opts.shouldContinue())) throw firstErr;
		await send();
	}
}

type StringRef = { get: () => string; set: (value: string) => void };

function serializedBytes(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value));
}

function applyLegacyTrim(out: Record<string, unknown>, maxBytes: number): void {
	if (typeof out.message === "string") {
		const over = serializedBytes(out) - maxBytes;
		const keep = Math.max(0, Buffer.byteLength(out.message) - over - 3);
		out.message = `${Buffer.from(out.message).subarray(0, keep).toString("utf8").replace(/�$/, "")}…`;
	}
	if (serializedBytes(out) > maxBytes && Array.isArray(out.options))
		out.options = (out.options as unknown[]).slice(0, 3);
	if (serializedBytes(out) > maxBytes && typeof out.title === "string" && out.title.length > 120)
		out.title = `${out.title.slice(0, 120)}…`;
}

function collectStringRefs(value: unknown, set: (next: unknown) => void, refs: StringRef[], inOption = false): void {
	if (typeof value === "string") {
		refs.push({ get: () => value, set: (next) => set(next) });
	} else if (Array.isArray(value)) {
		for (let index = 0; index < value.length; index++) {
			collectStringRefs(value[index], (next) => (value[index] = next), refs, inOption);
		}
	} else if (value && typeof value === "object") {
		if (isSealed(value)) return;
		const keys = Object.keys(value).sort();
		const orderedKeys = inOption && keys.includes("label") ? ["label", ...keys.filter((k) => k !== "label")] : keys;
		for (const key of orderedKeys) {
			if (inOption && key === "id") continue;
			collectStringRefs(
				(value as Record<string, unknown>)[key],
				(next) => ((value as Record<string, unknown>)[key] = next),
				refs,
				false,
			);
		}
	}
}

function clipStringRefToBudget(out: Record<string, unknown>, ref: StringRef, maxBytes: number): void {
	const chars = Array.from(ref.get());
	let low = 0;
	let high = chars.length;
	let best: string | undefined;
	while (low <= high) {
		const mid = Math.floor((low + high) / 2);
		const candidate = `${chars.slice(0, mid).join("")}${mid < chars.length ? "…" : ""}`;
		ref.set(candidate);
		if (serializedBytes(out) <= maxBytes) {
			best = candidate;
			low = mid + 1;
		} else {
			high = mid - 1;
		}
	}
	ref.set(best ?? "");
}

function clipBodyStrings(out: Record<string, unknown>, maxBytes: number): void {
	const clipOrder = [...FIT_BODY_CLIP_PRIORITY, ...Object.keys(out).sort()];
	for (const key of new Set(clipOrder)) {
		if (serializedBytes(out) <= maxBytes) break;
		if (!(key in out) || FIT_BODY_PROTECTED_KEYS.has(key)) continue;
		const refs: StringRef[] = [];
		collectStringRefs(out[key], (next) => (out[key] = next), refs, key === "options");
		for (const ref of refs) {
			if (serializedBytes(out) <= maxBytes) break;
			clipStringRefToBudget(out, ref, maxBytes);
		}
	}
}

function dropOverflowFields(out: Record<string, unknown>, maxBytes: number): void {
	for (const key of new Set([...FIT_BODY_DROP_PRIORITY, ...Object.keys(out).sort()])) {
		if (serializedBytes(out) <= maxBytes) break;
		if (!FIT_BODY_REQUIRED_KEYS.has(key)) delete out[key];
	}
	for (const key of Object.keys(out).sort()) {
		if (serializedBytes(out) <= maxBytes) break;
		delete out[key];
	}
}

/**
 * Fits the serialized body to its channel budget. Preserves the legacy trim order (message, options, title), then
 * clips remaining non-protected strings in priority order (message, title, detail, preview, options[].label,
 * agentLabel, machineContext, machineName, then sorted keys) without mutating required routing/schema fields or
 * `Sealed` ciphertexts; if structured fields still overflow, drops optional fields before any remaining keys.
 */
export function fitBody<T extends Record<string, unknown>>(body: T, maxBytes = MAX_BODY_BYTES): T {
	const out: Record<string, unknown> = { ...body };
	if (serializedBytes(out) <= maxBytes) return out as T;
	applyLegacyTrim(out, maxBytes);
	if (serializedBytes(out) <= maxBytes) return out as T;

	const cloned = structuredClone(out);
	clipBodyStrings(cloned, maxBytes);
	if (serializedBytes(cloned) > maxBytes) {
		dropOverflowFields(cloned, maxBytes);
	}
	return cloned as T;
}

function wrapApnsPayload(enc: { n: string; c: string }, kind: PushKindName) {
	return {
		aps: {
			"mutable-content": 1,
			alert: { title: "RemotePi", body: "Tienes una notificación pendiente" },
		},
		v: "1",
		k: kind,
		...enc,
	};
}

export function buildApnsPayload(pushKey: Buffer, kind: PushKindName, body: Record<string, unknown>) {
	return wrapApnsPayload(encryptPush(pushKey, fitBody(body, APNS_MAX_BODY_BYTES)), kind);
}

export class PushDispatcher {
	private fcm: FcmSender | null;
	private apns: ApnsSender | null;
	private retryDelayMs: number;
	private maxConcurrency: number;
	private maxPending: number;
	private closed = false;
	private abortController = new AbortController();
	private inFlight = new Set<Promise<unknown>>();
	private activeDeliveries = 0;
	private pendingDeliveries: PendingDelivery[] = [];
	private fcmBreaker: TimeoutCircuitBreaker;
	private apnsBreaker: TimeoutCircuitBreaker;
	private deliveredPromptDevices = new Map<string, Set<string>>();

	constructor(
		private c: () => Ctx,
		private log: Logger,
		fcm: FcmSender | null = null,
		apns: ApnsSender | null = null,
		opts: PushDispatcherOptions = {},
	) {
		this.fcm = fcm;
		this.apns = apns;
		this.retryDelayMs = opts.retryDelayMs ?? DEFAULT_PUSH_RETRY_DELAY_MS;
		this.maxConcurrency = Math.max(1, opts.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY);
		this.maxPending = Math.max(0, opts.maxPending ?? DEFAULT_MAX_PENDING);
		const threshold = opts.circuitBreakerThreshold ?? DEFAULT_CIRCUIT_BREAKER_THRESHOLD;
		const cooldownMs = opts.circuitBreakerCooldownMs ?? DEFAULT_CIRCUIT_BREAKER_COOLDOWN_MS;
		const now = opts.now ?? Date.now;
		this.fcmBreaker = new TimeoutCircuitBreaker(threshold, cooldownMs, now);
		this.apnsBreaker = new TimeoutCircuitBreaker(threshold, cooldownMs, now);
	}

	setFcm(sender: FcmSender | null): void {
		this.fcm = sender;
		this.fcmBreaker.reset();
	}
	get fcmEnabled(): boolean {
		return this.fcm !== null;
	}
	get apnsEnabled(): boolean {
		return this.apns !== null;
	}
	close(): void {
		this.closed = true;
		if (!this.abortController.signal.aborted) {
			this.abortController.abort();
		}
		this.clearPendingQueue();
		this.deliveredPromptDevices.clear();
		this.fcmBreaker.reset();
		this.apnsBreaker.reset();
		try {
			void Promise.resolve(this.fcm?.close?.()).catch(() => {});
		} catch {
			// ignore synchronous close errors during shutdown
		}
		this.apns?.close?.();
	}

	async drain(timeoutMs = 5_000): Promise<void> {
		if (this.inFlight.size === 0) return;
		let timedOut = false;
		let timer: NodeJS.Timeout | undefined;
		const timeoutPromise = new Promise<void>((resolve) => {
			timer = setTimeout(
				() => {
					timedOut = true;
					resolve();
				},
				Math.max(0, timeoutMs),
			);
			timer.unref();
		});
		try {
			while (this.inFlight.size > 0 && !timedOut) {
				const snapshot = [...this.inFlight];
				await Promise.race([Promise.allSettled(snapshot), timeoutPromise]);
			}
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	private clearPendingQueue(): void {
		while (this.pendingDeliveries.length > 0) {
			const next = this.pendingDeliveries.shift()!;
			next.resolve(false);
		}
	}

	private acquireDeliverySlot(kind: PushKindName): Promise<boolean> {
		if (this.closed) return Promise.resolve(false);
		if (this.activeDeliveries < this.maxConcurrency) {
			this.activeDeliveries += 1;
			return Promise.resolve(true);
		}
		if (this.maxPending <= 0) {
			this.log.warn({ kind, maxConcurrency: this.maxConcurrency }, "cola de push llena: envío descartado");
			return Promise.resolve(false);
		}
		if (this.pendingDeliveries.length >= this.maxPending) {
			const nonPromptIdx = this.pendingDeliveries.findIndex((item) => item.kind !== "prompt");
			if (nonPromptIdx !== -1) {
				const [dropped] = this.pendingDeliveries.splice(nonPromptIdx, 1);
				dropped!.resolve(false);
				this.log.warn(
					{ droppedKind: dropped!.kind, incomingKind: kind, maxPending: this.maxPending },
					"cola de push llena: descartada notificación no-prompt más antigua",
				);
			} else if (kind !== "prompt") {
				this.log.warn(
					{ droppedKind: kind, maxPending: this.maxPending },
					"cola de push llena con prompts: descartada notificación no-prompt",
				);
				return Promise.resolve(false);
			} else {
				const dropped = this.pendingDeliveries.shift()!;
				dropped.resolve(false);
				this.log.warn(
					{ droppedKind: dropped.kind, incomingKind: kind, maxPending: this.maxPending },
					"cola de push llena: descartado prompt pendiente más antiguo",
				);
			}
		}
		return new Promise<boolean>((resolve) => {
			this.pendingDeliveries.push({ kind, resolve });
		});
	}

	private releaseDeliverySlot(): void {
		this.activeDeliveries = Math.max(0, this.activeDeliveries - 1);
		while (this.activeDeliveries < this.maxConcurrency && this.pendingDeliveries.length > 0) {
			const next = this.pendingDeliveries.shift()!;
			if (this.closed) {
				next.resolve(false);
				continue;
			}
			this.activeDeliveries += 1;
			next.resolve(true);
		}
	}

	private recordPromptDelivery(promptId: string, devices: DeviceRow[]): void {
		let set = this.deliveredPromptDevices.get(promptId);
		if (set) {
			this.deliveredPromptDevices.delete(promptId);
		} else {
			set = new Set();
		}
		for (const d of devices) set.add(d.id);
		this.deliveredPromptDevices.set(promptId, set);
		while (this.deliveredPromptDevices.size > MAX_TRACKED_PROMPTS) {
			const oldest = this.deliveredPromptDevices.keys().next().value;
			if (oldest === undefined) break;
			this.deliveredPromptDevices.delete(oldest);
		}
	}

	// ---- eventos de dominio ----
	promptOpened(p: PromptRow): void {
		const { summaries, repos } = this.c();
		const agentRow = repos.agents.get(p.agent_id);
		if (!agentRow || agentRow.archived_at != null) return;
		const redacted = agentRow.redacted === 1;
		const prompt = summaries.prompt(p);
		const buttons = prompt.kind === "confirm" || (prompt.options?.length ?? 0) <= 3;
		const body: PushPromptBody & { pushId?: string; redacted?: boolean } = {
			promptId: p.id,
			agentId: p.agent_id,
			agentLabel: prompt.agentLabel,
			machineId: prompt.machineId,
			machineName: prompt.machineName,
			machineContext: prompt.machineContext,
			kind: prompt.kind,
			category: prompt.category,
			title: redacted ? prompt.agentLabel : prompt.title,
			message: redacted
				? null
				: typeof prompt.message === "string"
					? prompt.message.slice(0, 500) || null
					: (prompt.message ?? null),
			options:
				redacted || prompt.kind === "questionnaire" || !buttons
					? []
					: (prompt.options ?? []).slice(0, 3).map((o) => ({ id: o.id, label: o.label })),
			allowFreeText: redacted ? false : (prompt.allowFreeText ?? false),
			danger: prompt.danger,
			...(redacted ? { redacted: true } : {}),
		};
		repos.prompts.bumpPush(p.id);
		const category: NotifyCategory = prompt.category === "permission" ? "permission" : "question";
		void this.fanOut("prompt", p.id, body, {
			machineId: prompt.machineId,
			category,
			danger: prompt.danger,
			agentId: p.agent_id,
		});
	}

	/** Re-push de un prompt `danger=high` que sigue abierto. */
	promptRepush(p: PromptRow): void {
		this.c().repos.outbox.dropPromptDeliveries(p.id, Date.now());
		this.promptOpened(p);
	}

	promptCancelled(promptId: string, excludeDevice?: string | null): void {
		const { repos } = this.c();
		repos.outbox.dropPromptDeliveries(promptId, Date.now());
		const delivered = this.deliveredPromptDevices.get(promptId);
		if (delivered) {
			const targets = excludeDevice ? [...delivered].filter((id) => id !== excludeDevice) : [...delivered];
			for (const id of targets) delivered.delete(id);
			if (delivered.size === 0) this.deliveredPromptDevices.delete(promptId);
			if (targets.length === 0) return;
			void this.fanOut("cancel", promptId, { promptId }, null, { only: targets });
			return;
		}
		void this.fanOut("cancel", promptId, { promptId }, null, { exclude: excludeDevice ?? undefined });
	}

	private notifyAgentEvent(
		agentId: string,
		kind: "settled" | "error" | "terminal_wait",
		field: "preview" | "detail" | "title",
		value: string | null,
	): void {
		const { repos, summaries } = this.c();
		const a = repos.agents.get(agentId);
		const m = a ? repos.machines.get(a.machine_id) : undefined;
		if (!a || a.archived_at !== null || !m) return;
		const redacted = a.redacted === 1;
		void this.fanOut(
			kind,
			agentId,
			{
				agentId,
				agentLabel: summaries.agentLabel(a),
				[field]: redacted ? null : value,
				machineId: m.id,
				machineName: m.name,
				machineContext: m.context,
				...(redacted ? { redacted: true } : {}),
			},
			{ machineId: m.id, category: kind, agentId },
		);
	}

	settled(agentId: string, preview: string | null): void {
		this.notifyAgentEvent(agentId, "settled", "preview", preview);
	}

	agentError(agentId: string, detail: string | null): void {
		this.notifyAgentEvent(agentId, "error", "detail", detail);
	}

	terminalWait(agentId: string, title: string | null): void {
		this.notifyAgentEvent(agentId, "terminal_wait", "title", title);
	}

	terminalWaitCleared(agentId: string): void {
		this.c().repos.outbox.dropByRefAndKind(agentId, "terminal_wait", Date.now());
	}

	/** Notificación de prueba: ignora preferencias y devuelve el resultado por canal. */
	async test(deviceId?: string): Promise<PushResult[]> {
		const { repos } = this.c();
		const devices = deviceId
			? [repos.devices.get(deviceId)].filter((d): d is DeviceRow => !!d && !d.revoked_at)
			: repos.devices.active();
		return this.fanOut("test", "test", { message: "Notificación de prueba de rp-relay", relayTime: Date.now() }, null, {
			only: devices.map((d) => d.id),
		});
	}

	// ---- núcleo ----
	/** Nunca rechaza: un fallo de envío no debe tumbar el flujo de dominio que lo originó. */
	private fanOut(
		kind: PushKindName,
		ref: string,
		body: Record<string, unknown>,
		target: PushTarget | null,
		opts: { exclude?: string; only?: string[] } = {},
	): Promise<PushResult[]> {
		const task = this.fanOutGuarded(kind, ref, body, target, opts);
		this.inFlight.add(task);
		void task.finally(() => {
			this.inFlight.delete(task);
		});
		return task;
	}

	private async fanOutGuarded(
		kind: PushKindName,
		ref: string,
		body: Record<string, unknown>,
		target: PushTarget | null,
		opts: { exclude?: string; only?: string[] } = {},
	): Promise<PushResult[]> {
		try {
			return await this.fanOutInner(kind, ref, body, target, opts);
		} catch (e) {
			this.log.error({ err: (e as Error).message, kind, ref }, "fallo al despachar la notificación");
			return [];
		}
	}

	private async fanOutInner(
		kind: PushKindName,
		ref: string,
		body: Record<string, unknown>,
		target: PushTarget | null,
		opts: { exclude?: string; only?: string[] } = {},
	): Promise<PushResult[]> {
		const { repos, hub } = this.c();
		if (this.closed || !repos.db.open) return [];
		const now = Date.now();
		const machine = target ? repos.machines.get(target.machineId) : undefined;
		if (target && (!machine || machine.revoked_at !== null)) return [];
		let quiet: QuietHours | null = null;
		if (machine?.quiet_hours) {
			try {
				quiet = JSON.parse(machine.quiet_hours) as QuietHours;
			} catch {
				quiet = null;
			}
		}
		// "terminado" sólo si ningún dispositivo tiene la app en primer plano viendo ese agente (PLAN-RELAY §5.5)
		if (target?.category === "settled" && target.agentId && hub.devicesViewing(target.agentId).size > 0) return [];
		const eligible: DeviceRow[] = [];
		for (const d of repos.devices.active()) {
			if (opts.only && !opts.only.includes(d.id)) continue;
			if (opts.exclude && d.id === opts.exclude) continue;
			if (target) {
				if (
					!shouldNotify({
						prefs: parsePrefs(d.notify_prefs),
						machineId: target.machineId,
						machineQuiet: quiet,
						category: target.category,
						danger: target.danger,
						now,
					})
				)
					continue;
			}
			eligible.push(d);
		}
		if (kind === "prompt") this.recordPromptDelivery(ref, eligible);
		if (eligible.length === 0) return [];
		const agentRedacted = body.redacted === true;
		const promptData = kind === "prompt" ? this.readPromptPushData(ref) : null;
		const contentIsSealed =
			kind === "prompt" &&
			((promptData?.contentIsSealed ?? false) || carriesSealedText(body as Parameters<typeof carriesSealedText>[0]));
		// Strip sealed content BEFORE fitting so large Sealed ciphertexts cannot force fitBody() to drop
		// required metadata (agentLabel, machineName, machineContext) from the opaque fallback template.
		const templateBase = contentIsSealed
			? withoutSealedContent({ ...body, pushId: PUSH_ID_PLACEHOLDER })
			: { ...body, pushId: PUSH_ID_PLACEHOLDER };
		const hasApnsTarget = Boolean(this.apns && eligible.some((d) => Boolean(d.apns_token)));
		const preFitted = fitBody(templateBase, MAX_BODY_BYTES);
		const preFittedApns = hasApnsTarget ? fitBody(preFitted, APNS_MAX_BODY_BYTES) : null;
		const opaquePreFitted =
			contentIsSealed || !promptData || promptData.sealedByDevice.size === 0
				? preFitted
				: fitBody(withoutSealedContent({ ...body, pushId: PUSH_ID_PLACEHOLDER }), MAX_BODY_BYTES);
		const opaquePreFittedApns = hasApnsTarget
			? contentIsSealed || !promptData || promptData.sealedByDevice.size === 0
				? preFittedApns
				: fitBody(opaquePreFitted, APNS_MAX_BODY_BYTES)
			: null;
		return Promise.all(
			eligible.map((d) =>
				this.deliver(
					d,
					kind,
					ref,
					preFitted,
					preFittedApns,
					opaquePreFitted,
					opaquePreFittedApns,
					promptData,
					agentRedacted,
					now,
				),
			),
		);
	}

	private async deliver(
		d: DeviceRow,
		kind: PushKindName,
		ref: string,
		preFitted: Record<string, unknown>,
		preFittedApns: Record<string, unknown> | null,
		opaquePreFitted: Record<string, unknown>,
		opaquePreFittedApns: Record<string, unknown> | null,
		promptData: PromptPushData | null,
		agentRedacted: boolean,
		now: number,
	): Promise<PushResult> {
		const res: PushResult = { deviceId: d.id, direct: "off", fcm: "off", apns: "off" };
		const acquired = await this.acquireDeliverySlot(kind);
		if (!acquired) {
			res.error = this.closed ? "dispatcher closed" : "push queue overflow";
			return res;
		}
		try {
			if (this.closed) {
				res.error = "dispatcher closed";
				return res;
			}
			const shouldContinue = (): boolean => {
				if (this.closed) return false;
				const currentRepos = this.c().repos;
				if (!currentRepos.db.open) return false;
				const currentDevice = currentRepos.devices.get(d.id);
				if (!currentDevice || currentDevice.revoked_at !== null) return false;
				if (kind !== "prompt") return true;
				return currentRepos.prompts.get(ref)?.state === "open";
			};
			if (!shouldContinue()) {
				return res;
			}
			const { repos, hub } = this.c();
			const pushId = ulid();
			// PROTOCOLO-V2 §10: la máquina puede sellar el cuerpo para un dispositivo concreto; si no lo hizo,
			// el sobre v1 (o el fallback opaco sin contenido si el prompt lleva campos sellados) sigue siendo el camino.
			// La redacción manda: un dispositivo que pidió contenido redactado no recibe el cuerpo sellado completo.
			const sealed = agentRedacted || kind !== "prompt" ? null : (promptData?.sealedByDevice.get(d.id) ?? null);
			const sealedCandidate = sealed ? { pushId, enc: sealed } : null;
			const full: Record<string, unknown> = sealedCandidate ?? { ...preFitted, pushId };
			const fcmBody: Record<string, unknown> =
				sealedCandidate && serializedBytes(sealedCandidate) > MAX_BODY_BYTES ? { ...opaquePreFitted, pushId } : full;
			const ttl = kind === "prompt" ? TTL_PROMPT : TTL_OTHER;

			if (d.direct_enabled && !this.closed && repos.db.open) {
				repos.outbox.insert({
					push_id: pushId,
					device_id: d.id,
					kind,
					ref_id: ref,
					body: JSON.stringify(full),
					created_at: now,
					expires_at: now + ttl,
				});
				const conns = hub.appsOfDevice(d.id, "direct").filter((c) => c.ready);
				let sent = false;
				for (const c of conns) if (c.send(envelope("push.notify", { pushId, k: kind, body: full }))) sent = true;
				res.direct = sent ? "sent" : "queued";
			}

			const providerTasks: Promise<void>[] = [];
			let fcmError: string | undefined;
			let apnsError: string | undefined;

			if (this.fcm && d.fcm_token) {
				const fcm = this.fcm;
				const fcmToken = d.fcm_token;
				providerTasks.push(
					(async () => {
						if (this.fcmBreaker.isOpen()) {
							res.fcm = "failed";
							fcmError = "FCM circuit breaker open";
							this.log.warn({ deviceId: d.id, code: "fcm/circuit-open" }, "envío FCM omitido por circuit breaker");
							return;
						}
						try {
							const enc = encryptPush(d.push_key, fcmBody);
							const fcmMsg = {
								token: fcmToken,
								data: { v: "1", k: kind, n: enc.n, c: enc.c },
								android: {
									priority: kind === "prompt" || kind === "test" ? ("high" as const) : ("normal" as const),
									ttl,
									collapseKey: ref,
								},
							};
							await sendWithRetry(() => fcm.send(fcmMsg), isRetryableFcmError, this.retryDelayMs, {
								signal: this.abortController.signal,
								shouldContinue,
							});
							this.fcmBreaker.recordSuccess();
							res.fcm = "sent";
						} catch (e) {
							res.fcm = "failed";
							const err = e as { code?: string; status?: number; message?: string };
							fcmError = err.message;
							if (!this.closed) this.fcmBreaker.recordError(isFcmTimeoutError(err));
							if (err.code === FCM_UNREGISTERED) {
								if (!this.closed && repos.db.open) repos.devices.clearFcm(d.id);
								this.log.info({ deviceId: d.id }, "token FCM no registrado: eliminado");
							} else {
								this.log.warn(
									{ deviceId: d.id, code: err.code, status: err.status, err: err.message },
									"fallo al enviar FCM",
								);
							}
						}
					})(),
				);
			}

			if (this.apns && d.apns_token) {
				const apns = this.apns;
				const apnsToken = d.apns_token;
				providerTasks.push(
					(async () => {
						if (this.apnsBreaker.isOpen()) {
							res.apns = "failed";
							apnsError = "APNs circuit breaker open";
							this.log.warn({ deviceId: d.id, code: "apns/circuit-open" }, "envío APNs omitido por circuit breaker");
							return;
						}
						try {
							const apnsConfig = this.c().config.apns;
							const environment = d.apns_env ?? apnsConfig?.env ?? "production";
							// `wrapApnsPayload` pone el diccionario `aps` fuera del cuerpo: aquí sólo va el sobre, sin mezclar
							// contenido del prompt con el cifrado. La redacción por opacidad también manda en APNs.
							const apnsBody = sealedCandidate
								? serializedBytes(sealedCandidate) <= APNS_MAX_BODY_BYTES
									? sealedCandidate
									: opaquePreFittedApns
										? { ...opaquePreFittedApns, pushId }
										: { ...opaquePreFitted, pushId }
								: preFittedApns
									? { ...preFittedApns, pushId }
									: full;
							const apnsMsg = {
								host: (environment === "sandbox" ? "api.development.push.apple.com" : "api.push.apple.com") as
									| "api.push.apple.com"
									| "api.development.push.apple.com",
								token: apnsToken,
								payload: wrapApnsPayload(encryptPush(d.push_key, apnsBody), kind),
								headers: {
									topic: apnsConfig?.bundleId ?? "",
									collapseId: fitApnsCollapseId(ref),
									pushType: "alert",
									priority: kind === "prompt" || kind === "test" ? (10 as const) : (5 as const),
									expiration: Math.floor((now + ttl) / 1000),
								},
							};
							await sendWithRetry(() => apns.send(apnsMsg), isRetryableApnsError, this.retryDelayMs, {
								signal: this.abortController.signal,
								shouldContinue,
							});
							this.apnsBreaker.recordSuccess();
							res.apns = "sent";
						} catch (e) {
							res.apns = "failed";
							const err = e as { code?: string; status?: number; message?: string };
							apnsError = err.message;
							if (!this.closed) this.apnsBreaker.recordError(isApnsTimeoutError(err));
							if (err.code === APNS_BAD_TOKEN || err.code === BAD_DEVICE_TOKEN || err.status === 410) {
								if (!this.closed && repos.db.open) repos.devices.clearApns(d.id);
								this.log.info({ deviceId: d.id, status: err.status }, "token APNs no registrado: eliminado");
							} else {
								this.log.warn(
									{ deviceId: d.id, code: err.code, status: err.status, err: err.message },
									"fallo al enviar APNs",
								);
							}
						}
					})(),
				);
			}

			if (providerTasks.length > 0) {
				await Promise.allSettled(providerTasks);
			}
			const combinedError = [fcmError, apnsError].filter(Boolean).join("; ");
			if (combinedError.length > 0) res.error = combinedError;
			return res;
		} finally {
			this.releaseDeliverySlot();
		}
	}

	/** Parsea el payload del prompt una sola vez por fan-out para extraer sellado y cuerpos por dispositivo. */
	private readPromptPushData(promptId: string): PromptPushData {
		const sealedByDevice = new Map<string, unknown>();
		const row = this.c().repos.prompts.get(promptId);
		if (!row) return { contentIsSealed: false, sealedByDevice };
		try {
			const payload = JSON.parse(row.payload) as Parameters<typeof carriesSealedText>[0] & {
				push?: Array<{ deviceId?: unknown; body?: unknown }>;
			};
			const contentIsSealed = carriesSealedText(payload);
			if (Array.isArray(payload.push)) {
				for (const entry of payload.push) {
					if (
						entry &&
						typeof entry.deviceId === "string" &&
						entry.body !== undefined &&
						!sealedByDevice.has(entry.deviceId)
					) {
						sealedByDevice.set(entry.deviceId, entry.body);
					}
				}
			}
			return { contentIsSealed, sealedByDevice };
		} catch {
			return { contentIsSealed: false, sealedByDevice };
		}
	}

	/** Al conectarse un canal directo: reenvía lo pendiente (prompts resueltos, agentes archivados y máquinas revocadas se descartan). */
	flushDirect(deviceId: string, send: (msg: ReturnType<typeof envelope>) => boolean): number {
		const { repos } = this.c();
		const now = Date.now();
		const pending = repos.outbox.pendingFor(deviceId, now);
		if (pending.length === 0) return 0;
		const stalePushIds: string[] = [];
		const toSend: Array<{ pushId: string; kind: string; body: unknown }> = [];
		for (const row of pending) {
			if (row.kind === "prompt" && row.ref_id) {
				const p = repos.prompts.get(row.ref_id);
				const a = p ? repos.agents.get(p.agent_id) : undefined;
				const m = a ? repos.machines.get(a.machine_id) : undefined;
				if (p?.state !== "open" || a?.archived_at != null || m?.revoked_at != null) {
					stalePushIds.push(row.push_id);
					continue;
				}
			} else if (row.ref_id && row.kind !== "cancel" && row.kind !== "test") {
				// settled / error / terminal_wait: el `ref_id` es el agentId, y un agente archivado o de máquina revocada ya no notifica.
				const a = repos.agents.get(row.ref_id);
				const m = a ? repos.machines.get(a.machine_id) : undefined;
				if (a?.archived_at != null || m?.revoked_at != null) {
					stalePushIds.push(row.push_id);
					continue;
				}
			}
			let parsedBody: unknown;
			try {
				parsedBody = JSON.parse(row.body);
			} catch {
				stalePushIds.push(row.push_id);
				continue;
			}
			const bodyMachineId =
				parsedBody &&
				typeof parsedBody === "object" &&
				typeof (parsedBody as { machineId?: unknown }).machineId === "string"
					? (parsedBody as { machineId: string }).machineId
					: null;
			if (bodyMachineId && repos.machines.get(bodyMachineId)?.revoked_at != null) {
				stalePushIds.push(row.push_id);
				continue;
			}
			toSend.push({ pushId: row.push_id, kind: row.kind, body: parsedBody });
		}
		if (stalePushIds.length > 0) {
			repos.db.transaction(() => {
				for (const pushId of stalePushIds) repos.outbox.ack(pushId, deviceId, now);
			})();
		}
		let n = 0;
		for (const item of toSend) {
			if (send(envelope("push.notify", { pushId: item.pushId, k: item.kind, body: item.body }))) n++;
		}
		return n;
	}

	ackDirect(deviceId: string, pushId: string): void {
		this.c().repos.outbox.ack(pushId, deviceId, Date.now());
	}
}
