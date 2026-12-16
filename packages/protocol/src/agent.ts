import { type Static, Type } from "@sinclair/typebox";
import {
	AgentStatus,
	Answer,
	AnswerBody,
	Entry,
	Id,
	Nullable,
	OptNullable,
	PiEvent,
	PromptOpen,
	PromptResolved,
	UserMessageAck,
	UserMessageBody,
} from "./common.js";
import { Caps, PubKey } from "./e2e.js";

// ---- Plugin → Relay (PROTOCOLO §4) ----

export const AgentHello = Type.Object({
	agentId: Id,
	kind: Type.Optional(Type.String()),
	instance: Id,
	epoch: Id,
	pi: Type.Object({ version: Type.String(), mode: Type.String() }),
	plugin: Type.Object({ version: Type.String(), features: Type.Array(Type.String()) }),
	session: Type.Object({ id: Id, file: OptNullable(Type.String()), name: OptNullable(Type.String()) }),
	host: Type.Object({
		hostname: Type.String(),
		user: Type.Optional(Type.String()),
		pid: Type.Optional(Type.Integer()),
		os: Type.Optional(Type.String()),
	}),
	launcher: OptNullable(Type.String()),
	herdr: OptNullable(
		Type.Object({
			paneId: OptNullable(Type.String()),
			tabId: OptNullable(Type.String()),
			workspaceId: OptNullable(Type.String()),
			session: OptNullable(Type.String()),
		}),
	),
	gentle: OptNullable(Type.Object({ version: OptNullable(Type.String()), mode: Type.Optional(Type.String()) })),
	transport: Type.Optional(Type.Union([Type.Literal("ws"), Type.Literal("longpoll")])),
	redacted: Type.Optional(Type.Boolean()),
	cwd: OptNullable(Type.String()),
	spawnId: OptNullable(Type.String()),
	git: OptNullable(Type.Object({ branch: OptNullable(Type.String()), dirty: Type.Optional(Type.Boolean()) })),
	model: OptNullable(Type.Object({ provider: Type.String(), id: Type.String() })),
	thinking: OptNullable(Type.String()),
	status: AgentStatus,
	openPrompts: Type.Optional(Type.Array(PromptOpen)),
	caps: Type.Optional(Caps),
});
export type AgentHello = Static<typeof AgentHello>;

export const AgentSnapshot = Type.Object({
	epoch: Id,
	seq: Type.Integer({ minimum: 0 }),
	entries: Type.Array(Entry),
	truncated: Type.Optional(Type.Boolean()),
	lastActivityAt: OptNullable(Type.Number()),
});
export type AgentSnapshot = Static<typeof AgentSnapshot>;

export const AgentEvent = Type.Object({
	epoch: Id,
	seq: Type.Integer({ minimum: 1 }),
	e: PiEvent,
});
export type AgentEvent = Static<typeof AgentEvent>;

export const AgentStatusMsg = Type.Object({ status: AgentStatus, detail: OptNullable(Type.String()) });
export const AgentStatuses = Type.Object({ items: Type.Record(Type.String(), Nullable(Type.String())) });
export const AgentClosed = Type.Object({ reason: Type.Literal("pane_closed") });

// ---- Relay → Plugin (PROTOCOLO §5) ----

export const AgentDeviceEntry = Type.Object({
	deviceId: Id,
	pubkey: PubKey,
	caps: Type.Optional(Caps),
});
export type AgentDeviceEntry = Static<typeof AgentDeviceEntry>;

export const AgentWelcome = Type.Object({
	serverTime: Type.Number(),
	lastSeq: Nullable(Type.Integer({ minimum: 0 })),
	pendingAnswers: Type.Array(AnswerBody),
	relayId: Type.Optional(Type.String()),
	caps: Type.Optional(Caps),
	/** Directorio inverso (PROTOCOLO-V2 §7): claves públicas de los dispositivos, para sellar el push. */
	devices: Type.Optional(Type.Array(AgentDeviceEntry, { maxItems: 64 })),
});
export type AgentWelcome = Static<typeof AgentWelcome>;

/** Actualización en vivo del directorio de dispositivos E2E hacia agentes conectados (PROTOCOLO-V2 §7). */
export const AgentDevicesUpdate = Type.Object({
	devices: Type.Array(AgentDeviceEntry, { maxItems: 64 }),
});
export type AgentDevicesUpdate = Static<typeof AgentDevicesUpdate>;

export const PromptCancel = Type.Object({ promptId: Id });
export const PromptAck = Type.Object({ promptId: Id, accepted: Type.Boolean() });
export const Empty = Type.Object({});

export const GentlePermissionMode = Type.Union([
	Type.Literal("normal"),
	Type.Literal("auto"),
	Type.Literal("yolo"),
	Type.Literal("super-yolo"),
]);
export type GentlePermissionMode = Static<typeof GentlePermissionMode>;

export const GentleReviewScope = Type.Union([Type.Literal("clone"), Type.Literal("global")]);
export type GentleReviewScope = Static<typeof GentleReviewScope>;

export const GentleReviewWireScope = Type.Union([
	Type.Literal("enabled"),
	Type.Literal("disabled"),
	Type.Literal("unset"),
	Type.Literal("unknown"),
]);
export type GentleReviewWireScope = Static<typeof GentleReviewWireScope>;

export const AgentControlAction = Type.Union([
	Type.Literal("get_state"),
	Type.Literal("set_permission_mode"),
	Type.Literal("set_review_mode"),
	Type.Literal("cancel_subagent"),
	Type.Literal("apply_profile"),
	Type.Literal("clear_profile"),
	Type.Literal("list_sessions"),
	Type.Literal("switch_session"),
]);
export type AgentControlAction = Static<typeof AgentControlAction>;

export const GentleProfileMode = Type.Union([Type.Literal("session"), Type.Literal("default")]);
export type GentleProfileMode = Static<typeof GentleProfileMode>;

export const GentleSessionsScope = Type.Union([Type.Literal("project"), Type.Literal("all")]);
export type GentleSessionsScope = Static<typeof GentleSessionsScope>;

export const AgentControlPayload = Type.Object({
	action: AgentControlAction,
	mode: Type.Optional(GentlePermissionMode),
	enabled: Type.Optional(Type.Boolean()),
	scope: Type.Optional(GentleReviewScope),
	taskId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	profile: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	profileMode: Type.Optional(GentleProfileMode),
	confirmation: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	sessionScope: Type.Optional(GentleSessionsScope),
	sessionId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
});
export type AgentControlPayload = Static<typeof AgentControlPayload>;

export const AgentControlRequest = Type.Composite([
	Type.Object({
		reqId: Id,
		deviceId: Id,
	}),
	AgentControlPayload,
]);
export type AgentControlRequest = Static<typeof AgentControlRequest>;

export const GentlePermissionsState = Type.Object({
	available: Type.Boolean(),
	mode: Type.Optional(GentlePermissionMode),
	defaultMode: Type.Optional(GentlePermissionMode),
	yolo: Type.Optional(Type.Boolean()),
});
export type GentlePermissionsState = Static<typeof GentlePermissionsState>;

export const GentleReviewState = Type.Object({
	available: Type.Boolean(),
	effective: Type.Union([Type.Literal("enabled"), Type.Literal("disabled"), Type.Literal("unknown")]),
	source: Type.Union([Type.Literal("default"), Type.Literal("global"), Type.Literal("clone"), Type.Literal("unknown")]),
	scopes: Type.Object({
		global: GentleReviewWireScope,
		clone: GentleReviewWireScope,
	}),
});
export type GentleReviewState = Static<typeof GentleReviewState>;

export const GentleSubagentUsage = Type.Object({
	total: Type.Number({ minimum: 0 }),
	cost: Type.Number({ minimum: 0 }),
	input: Type.Optional(Type.Number({ minimum: 0 })),
	output: Type.Optional(Type.Number({ minimum: 0 })),
	cache: Type.Optional(Type.Number({ minimum: 0 })),
	reasoning: Type.Optional(Type.Number({ minimum: 0 })),
});
export type GentleSubagentUsage = Static<typeof GentleSubagentUsage>;

export const GentleSubagentItem = Type.Object({
	id: Type.String({ minLength: 1, maxLength: 128 }),
	agent: Type.String({ maxLength: 200 }),
	status: Type.String({ maxLength: 32 }),
	model: Type.String({ maxLength: 128 }),
	modelSource: Type.Optional(Type.String({ maxLength: 64 })),
	fallbackFrom: Type.Optional(Type.String({ maxLength: 128 })),
	thinking: Type.Optional(Type.String({ maxLength: 32 })),
	lastStep: Type.String({ maxLength: 64 }),
	usage: GentleSubagentUsage,
	turns: Type.Optional(Type.Integer({ minimum: 0 })),
	toolCalls: Type.Optional(Type.Integer({ minimum: 0 })),
	activeTool: Type.Optional(Type.String({ maxLength: 64 })),
});
export type GentleSubagentItem = Static<typeof GentleSubagentItem>;

export const GentleSubagentsState = Type.Object({
	available: Type.Boolean(),
	items: Type.Array(GentleSubagentItem, { maxItems: 50 }),
});
export type GentleSubagentsState = Static<typeof GentleSubagentsState>;

export const GentleSubagentCancelResult = Type.Object({
	taskId: Type.String({ minLength: 1, maxLength: 128 }),
	requested: Type.Boolean(),
	changed: Type.Boolean(),
});
export type GentleSubagentCancelResult = Static<typeof GentleSubagentCancelResult>;

export const GentleProfileNote = Type.Object({
	level: Type.Union([Type.Literal("info"), Type.Literal("warning"), Type.Literal("error")]),
	text: Type.String({ maxLength: 500 }),
});
export type GentleProfileNote = Static<typeof GentleProfileNote>;

export const GentleProfilesState = Type.Object({
	available: Type.Boolean(),
	active: OptNullable(Type.String({ maxLength: 128 })),
	items: Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 64 }),
});
export type GentleProfilesState = Static<typeof GentleProfilesState>;

export const GentleProfileApplyResult = Type.Object({
	status: Type.Union([
		Type.Literal("applied"),
		Type.Literal("not_applied"),
		Type.Literal("confirmation_required"),
		Type.Literal("cleared"),
		Type.Literal("unchanged"),
		Type.Literal("unknown_profile"),
		Type.Literal("busy"),
	]),
	profile: Type.Optional(Type.String({ maxLength: 128 })),
	mode: Type.Optional(GentleProfileMode),
	title: Type.Optional(Type.String({ maxLength: 200 })),
	message: Type.Optional(Type.String({ maxLength: 1000 })),
	confirmation: Type.Optional(Type.String({ maxLength: 128 })),
	notes: Type.Optional(Type.Array(GentleProfileNote, { maxItems: 20 })),
});
export type GentleProfileApplyResult = Static<typeof GentleProfileApplyResult>;

export const GentleSessionItem = Type.Object({
	id: Type.String({ minLength: 1, maxLength: 256 }),
	name: Type.Optional(Type.String({ maxLength: 200 })),
	modified: Type.Number({ minimum: 0 }),
	messageCount: Type.Optional(Type.Integer({ minimum: 0 })),
	firstMessage: Type.String({ maxLength: 200 }),
	project: Type.String({ maxLength: 128 }),
	current: Type.Boolean(),
});
export type GentleSessionItem = Static<typeof GentleSessionItem>;

export const GentleSessionsState = Type.Object({
	available: Type.Boolean(),
	canSwitch: Type.Boolean(),
	items: Type.Array(GentleSessionItem, { maxItems: 30 }),
});
export type GentleSessionsState = Static<typeof GentleSessionsState>;

export const AgentControlResult = Type.Object({
	reqId: Id,
	agentId: Type.Optional(Id),
	ok: Type.Boolean(),
	action: AgentControlAction,
	permissions: Type.Optional(GentlePermissionsState),
	review: Type.Optional(GentleReviewState),
	subagents: Type.Optional(GentleSubagentsState),
	cancelled: Type.Optional(GentleSubagentCancelResult),
	profiles: Type.Optional(GentleProfilesState),
	profileResult: Type.Optional(GentleProfileApplyResult),
	sessions: Type.Optional(GentleSessionsState),
	error: Type.Optional(Type.String({ maxLength: 500 })),
});
export type AgentControlResult = Static<typeof AgentControlResult>;

export { Answer, AnswerBody, PromptOpen, PromptResolved, UserMessageAck, UserMessageBody };
