import { type Static, Type } from "@sinclair/typebox";
import { AgentControlPayload } from "./agent.js";
import {
	AgentStatus,
	AgentSubagentSummary,
	Answer,
	Entry,
	Id,
	MachineQuota,
	OptNullable,
	PiEvent,
	Prompt,
	UserMessageAck,
	UserMessageBody,
} from "./common.js";
import { MAX_PREVIEW_CHARS } from "./constants.js";
import { Caps, PubKey } from "./e2e.js";

export const MachineSummary = Type.Object({
	machineId: Id,
	name: Type.String(),
	context: Type.String(),
	color: Type.String({ pattern: "^#[0-9A-Fa-f]{6}$" }),
	icon: OptNullable(Type.String()),
	online: Type.Boolean(),
	agentCount: Type.Integer({ minimum: 0 }),
	openPromptCount: Type.Integer({ minimum: 0 }),
	hostOnline: Type.Boolean(),
	relayId: Type.Optional(Type.String()),
	quotas: Type.Optional(Type.Array(MachineQuota)),
	/** Clave pública P-256 de la máquina (PROTOCOLO-V2 §7). Sólo pública. */
	pubkey: Type.Optional(PubKey),
	caps: Type.Optional(Caps),
});
export type MachineSummary = Static<typeof MachineSummary>;

export const DevPort = Type.Object({
	port: Type.Integer({ minimum: 1, maximum: 65535 }),
	label: OptNullable(Type.String({ maxLength: 40 })),
});
export type DevPort = Static<typeof DevPort>;

export const AgentSummary = Type.Object({
	agentId: Id,
	machineId: Id,
	machineName: Type.String(),
	machineContext: Type.String(),
	machineColor: Type.String(),
	sessionName: OptNullable(Type.String()),
	cwd: OptNullable(Type.String()),
	gitBranch: OptNullable(Type.String()),
	model: OptNullable(Type.String()),
	status: AgentStatus,
	online: Type.Boolean(),
	lastSeenAt: Type.Number(),
	openPromptCount: Type.Integer({ minimum: 0 }),
	lastMessagePreview: OptNullable(Type.String({ maxLength: MAX_PREVIEW_CHARS })),
	launcher: OptNullable(Type.String()),
	herdr: OptNullable(Type.Unknown()),
	gentleMode: OptNullable(Type.String()),
	redacted: Type.Boolean(),
	spawnedByHost: Type.Boolean(),
	kind: Type.Optional(Type.String()),
	activeTask: OptNullable(Type.String()),
	contextTokens: OptNullable(Type.Integer({ minimum: 0 })),
	contextWindow: OptNullable(Type.Integer({ minimum: 0 })),
	contextPercent: OptNullable(Type.Integer({ minimum: 0, maximum: 100 })),
	devPorts: Type.Optional(Type.Array(DevPort, { maxItems: 16 })),
	progress: OptNullable(Type.Integer({ minimum: 0, maximum: 100 })),
	lastError: OptNullable(Type.String({ maxLength: MAX_PREVIEW_CHARS })),
	lastSeq: OptNullable(Type.Integer({ minimum: 0 })),
	lastDoneSeq: OptNullable(Type.Integer({ minimum: 0 })),
	subagentSummaries: Type.Optional(Type.Array(AgentSubagentSummary, { maxItems: 5 })),
	caps: Type.Optional(Caps),
});
export type AgentSummary = Static<typeof AgentSummary>;

export const ArchivedAgentSummary = Type.Object({
	agentId: Id,
	machineId: Id,
	machineName: Type.String(),
	sessionName: OptNullable(Type.String()),
	cwd: OptNullable(Type.String()),
	archivedAt: Type.Number(),
	lastSeenAt: Type.Number(),
	lastMessagePreview: OptNullable(Type.String({ maxLength: MAX_PREVIEW_CHARS })),
	messageCount: Type.Integer({ minimum: 0 }),
});
export type ArchivedAgentSummary = Static<typeof ArchivedAgentSummary>;

// ---- App → Relay (PROTOCOLO §6) ----

export const AppHello = Type.Object({
	deviceId: Id,
	app: Type.Object({ version: Type.String() }),
	subscriptions: Type.Optional(Type.Literal("all")),
	/** Capacidades del cliente (PROTOCOLO-V2 §6): `enc1` habilita contenido sellado. */
	caps: Type.Optional(Caps),
});
export const AppState = Type.Object({ screenOn: Type.Boolean() });
export type AppState = Static<typeof AppState>;
export const AgentSubscribe = Type.Object({
	agentId: Id,
	sinceSeq: OptNullable(Type.Integer({ minimum: 0 })),
	epoch: OptNullable(Type.String()),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000 })),
});
export const AgentHistoryOlder = Type.Object({
	agentId: Id,
	epoch: OptNullable(Type.String()),
	beforeSeq: OptNullable(Type.Integer({ minimum: 1 })),
	beforeEntryIndex: OptNullable(Type.Integer({ minimum: 0 })),
	beforeCursor: OptNullable(Type.String({ minLength: 1, maxLength: 256 })),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
});
export type AgentHistoryOlder = Static<typeof AgentHistoryOlder>;
export const AgentRef = Type.Object({ agentId: Id });
export const AgentClose = Type.Object({ agentId: Id });
export const AgentArchived = Type.Object({
	machineId: OptNullable(Id),
	before: OptNullable(Type.Number()),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});
export const AgentPurge = Type.Object({ agentId: Id });
export const AppUserMessage = Type.Composite([UserMessageBody, Type.Object({ agentId: Id })]);
export const AppAgentControl = Type.Composite([Type.Object({ agentId: Id }), AgentControlPayload]);
export type AppAgentControl = Static<typeof AppAgentControl>;
export const AppPromptAnswer = Type.Object({ promptId: Id, answer: Answer });
export const PushAck = Type.Object({ pushId: Id });

// ---- Relay → App ----

export const AgentArchivedList = Type.Object({
	agents: Type.Array(ArchivedAgentSummary),
	nextBefore: OptNullable(Type.Number()),
});
export const AppWelcome = Type.Object({
	machines: Type.Array(MachineSummary),
	agents: Type.Array(AgentSummary),
	openPrompts: Type.Array(Prompt),
	relayId: Type.Optional(Type.String()),
	relayName: Type.Optional(Type.String()),
	serverTime: Type.Optional(Type.Number()),
	caps: Type.Optional(Caps),
});
export const AgentHistory = Type.Object({
	agentId: Id,
	epoch: OptNullable(Type.String()),
	entries: Type.Array(Entry),
	events: Type.Array(Type.Object({ seq: Type.Integer(), ts: Type.Number(), e: PiEvent })),
	liveFromSeq: Type.Integer({ minimum: 0 }),
	truncated: Type.Optional(Type.Boolean()),
	hasMoreOlder: Type.Optional(Type.Boolean()),
	oldestSeq: OptNullable(Type.Integer({ minimum: 1 })),
	oldestEntryIndex: OptNullable(Type.Integer({ minimum: 0 })),
	hasEarlierHistory: Type.Optional(Type.Boolean()),
	historyBefore: OptNullable(Type.String({ minLength: 1, maxLength: 256 })),
});
export const AgentHistoryPage = Type.Object({
	agentId: Id,
	epoch: OptNullable(Type.String()),
	entries: Type.Array(Entry),
	events: Type.Array(Type.Object({ seq: Type.Integer(), ts: Type.Number(), e: PiEvent })),
	hasMoreOlder: Type.Boolean(),
	oldestSeq: OptNullable(Type.Integer({ minimum: 1 })),
	oldestEntryIndex: OptNullable(Type.Integer({ minimum: 0 })),
	hasEarlierHistory: Type.Optional(Type.Boolean()),
	historyBefore: OptNullable(Type.String({ minLength: 1, maxLength: 256 })),
});
export type AgentHistoryPage = Static<typeof AgentHistoryPage>;
export const MachinesUpdate = Type.Object({
	upsert: Type.Array(MachineSummary),
	remove: Type.Array(Id),
});
export const AgentsUpdate = Type.Object({
	upsert: Type.Array(AgentSummary),
	remove: Type.Array(Id),
});
export const AppAgentEvent = Type.Object({
	agentId: Id,
	epoch: Id,
	seq: Type.Integer({ minimum: 1 }),
	e: PiEvent,
});
export const TerminalWait = Type.Object({
	agentId: Id,
	kind: Type.Optional(Type.String()),
	title: OptNullable(Type.String()),
	active: Type.Boolean(),
});
export const PromptAnswerResult = Type.Object({
	ok: Type.Boolean(),
	reason: Type.Optional(
		Type.Union([Type.Literal("already_resolved"), Type.Literal("agent_offline_queued"), Type.Literal("not_found")]),
	),
});
export { UserMessageAck };
