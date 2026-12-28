import { type Static, Type } from "@sinclair/typebox";
import {
	AgentStatus,
	AgentSubagentSummary,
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
import { MAX_PREVIEW_CHARS } from "./constants.js";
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
	lastError: OptNullable(Type.String({ maxLength: MAX_PREVIEW_CHARS })),
	subagents: Type.Optional(Type.Array(AgentSubagentSummary, { maxItems: 20 })),
	openPrompts: Type.Optional(Type.Array(PromptOpen)),
	caps: Type.Optional(Caps),
});
export type AgentHello = Static<typeof AgentHello>;

export const AgentSnapshot = Type.Object({
	epoch: Id,
	seq: Type.Integer({ minimum: 0 }),
	entries: Type.Array(Entry),
	truncated: Type.Optional(Type.Boolean()),
	historyBefore: OptNullable(Type.String({ minLength: 1, maxLength: 256 })),
	lastActivityAt: OptNullable(Type.Number()),
});
export type AgentSnapshot = Static<typeof AgentSnapshot>;

export const AgentHistoryEarlierRequest = Type.Object({
	reqId: Id,
	deviceId: Type.Optional(Id),
	beforeCursor: Type.String({ minLength: 1, maxLength: 256 }),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
});
export type AgentHistoryEarlierRequest = Static<typeof AgentHistoryEarlierRequest>;

export const AgentHistoryEarlierResult = Type.Object({
	reqId: Id,
	entries: Type.Array(Entry, { maxItems: 200 }),
	historyBefore: OptNullable(Type.String({ minLength: 1, maxLength: 256 })),
	hasMore: Type.Boolean(),
	error: Type.Optional(Type.String({ maxLength: 500 })),
});
export type AgentHistoryEarlierResult = Static<typeof AgentHistoryEarlierResult>;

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
	Type.Literal("get_profile_editor"),
	Type.Literal("save_profile"),
	Type.Literal("list_sessions"),
	Type.Literal("switch_session"),
	Type.Literal("list_jobs"),
	Type.Literal("get_job_output"),
	Type.Literal("cancel_job"),
	Type.Literal("get_changes"),
	Type.Literal("get_change_diff"),
	Type.Literal("get_subagent_thread"),
	Type.Literal("get_background_subagents"),
	Type.Literal("set_background_subagents"),
	Type.Literal("get_update_status"),
	Type.Literal("list_models"),
	Type.Literal("set_model"),
	Type.Literal("get_queue"),
	Type.Literal("edit_queued"),
	Type.Literal("send_queued_now"),
	Type.Literal("set_effort"),
	Type.Literal("set_thinking"),
	Type.Literal("set_agy_mode"),
	Type.Literal("rename_session"),
	Type.Literal("compact_conversations"),
]);
export type AgentControlAction = Static<typeof AgentControlAction>;

export const AgyEffortLevel = Type.Union([
	Type.Literal("none"),
	Type.Literal("low"),
	Type.Literal("medium"),
	Type.Literal("high"),
	Type.Literal("xhigh"),
	Type.Literal("max"),
]);
export type AgyEffortLevel = Static<typeof AgyEffortLevel>;

export const AgyExecutionMode = Type.Union([
	Type.Literal("default"),
	Type.Literal("accept-edits"),
	Type.Literal("auto"),
	Type.Literal("plan"),
]);
export type AgyExecutionMode = Static<typeof AgyExecutionMode>;

export const GentleProfileMode = Type.Union([Type.Literal("session"), Type.Literal("default")]);
export type GentleProfileMode = Static<typeof GentleProfileMode>;

export const GentleSessionsScope = Type.Union([Type.Literal("project"), Type.Literal("all")]);
export type GentleSessionsScope = Static<typeof GentleSessionsScope>;

export const GentleBackgroundPolicy = Type.Union([Type.Literal("on"), Type.Literal("off")]);
export type GentleBackgroundPolicy = Static<typeof GentleBackgroundPolicy>;

export const AgentQueueKind = Type.Union([Type.Literal("steer"), Type.Literal("followUp")]);
export type AgentQueueKind = Static<typeof AgentQueueKind>;

export const GentleProfileDraft = Type.Object({
	config: Type.Record(Type.String(), Type.Unknown()),
	orchestratorMode: OptNullable(Type.String({ maxLength: 64 })),
	controlledEngineering: OptNullable(Type.Boolean()),
});
export type GentleProfileDraft = Static<typeof GentleProfileDraft>;

export const AgentControlPayload = Type.Object({
	action: AgentControlAction,
	mode: Type.Optional(GentlePermissionMode),
	enabled: Type.Optional(Type.Boolean()),
	scope: Type.Optional(GentleReviewScope),
	taskId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	profile: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	profileMode: Type.Optional(GentleProfileMode),
	profileDraft: Type.Optional(GentleProfileDraft),
	profileBase: OptNullable(Type.Record(Type.String(), Type.Unknown())),
	confirmation: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	sessionScope: Type.Optional(GentleSessionsScope),
	sessionId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
	jobId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	rootId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	filePath: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
	sinceVersion: Type.Optional(Type.Integer({ minimum: 0 })),
	policy: Type.Optional(GentleBackgroundPolicy),
	provider: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	modelId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
	queueKind: Type.Optional(AgentQueueKind),
	queueIndex: Type.Optional(Type.Integer({ minimum: 0, maximum: 500 })),
	effort: Type.Optional(AgyEffortLevel),
	agyMode: Type.Optional(AgyExecutionMode),
	name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
	conversationIds: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 50 })),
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

export const GentleJobItem = Type.Object({
	id: Type.String({ minLength: 1, maxLength: 128 }),
	label: Type.String({ maxLength: 256 }),
	status: Type.String({ maxLength: 32 }),
	startedAt: Type.Optional(Type.Number({ minimum: 0 })),
	elapsedMs: Type.Optional(Type.Number({ minimum: 0 })),
	finishedAt: Type.Optional(Type.Number({ minimum: 0 })),
	exitCode: OptNullable(Type.Integer()),
});
export type GentleJobItem = Static<typeof GentleJobItem>;

export const GentleJobsState = Type.Object({
	available: Type.Boolean(),
	running: Type.Array(GentleJobItem, { maxItems: 50 }),
	recent: Type.Array(GentleJobItem, { maxItems: 50 }),
});
export type GentleJobsState = Static<typeof GentleJobsState>;

export const GentleJobOutput = Type.Object({
	id: Type.String({ minLength: 1, maxLength: 128 }),
	label: Type.Optional(Type.String({ maxLength: 256 })),
	status: Type.Optional(Type.String({ maxLength: 32 })),
	output: Type.String({ maxLength: 131_072 }),
	truncated: Type.Boolean(),
});
export type GentleJobOutput = Static<typeof GentleJobOutput>;

export const GentleChangeRoot = Type.Object({
	id: Type.String({ minLength: 1, maxLength: 128 }),
	label: Type.String({ maxLength: 256 }),
});
export type GentleChangeRoot = Static<typeof GentleChangeRoot>;

export const GentleChangeFile = Type.Object({
	root: Type.String({ minLength: 1, maxLength: 128 }),
	path: Type.String({ minLength: 1, maxLength: 1024 }),
	status: Type.String({ maxLength: 32 }),
	added: Type.Optional(Type.Integer({ minimum: 0 })),
	deleted: Type.Optional(Type.Integer({ minimum: 0 })),
});
export type GentleChangeFile = Static<typeof GentleChangeFile>;

export const GentleChangesState = Type.Object({
	available: Type.Boolean(),
	roots: Type.Array(GentleChangeRoot, { maxItems: 32 }),
	files: Type.Array(GentleChangeFile, { maxItems: 250 }),
	truncated: Type.Boolean(),
});
export type GentleChangesState = Static<typeof GentleChangesState>;

export const GentleChangeDiff = Type.Object({
	root: Type.String({ minLength: 1, maxLength: 128 }),
	path: Type.String({ minLength: 1, maxLength: 1024 }),
	diff: Type.String({ maxLength: 131_072 }),
	truncated: Type.Boolean(),
});
export type GentleChangeDiff = Static<typeof GentleChangeDiff>;

export const GentleSubagentThreadItem = Type.Object({
	kind: Type.String({ maxLength: 32 }),
	text: Type.Optional(Type.String({ maxLength: 16_384 })),
	name: Type.Optional(Type.String({ maxLength: 128 })),
	args: Type.Optional(Type.String({ maxLength: 4096 })),
	running: Type.Optional(Type.Boolean()),
	isError: Type.Optional(Type.Boolean()),
	output: Type.Optional(Type.String({ maxLength: 16_384 })),
});
export type GentleSubagentThreadItem = Static<typeof GentleSubagentThreadItem>;

export const GentleSubagentThread = Type.Object({
	id: Type.String({ minLength: 1, maxLength: 128 }),
	version: Type.Integer({ minimum: 0 }),
	items: Type.Array(GentleSubagentThreadItem, { maxItems: 200 }),
	dropped: Type.Optional(Type.Integer({ minimum: 0 })),
	truncated: Type.Boolean(),
});
export type GentleSubagentThread = Static<typeof GentleSubagentThread>;

export const GentleBackgroundSubagentsState = Type.Object({
	available: Type.Boolean(),
	effective: Type.Boolean(),
	source: Type.Optional(Type.String({ maxLength: 32 })),
	capability: Type.Optional(Type.String({ maxLength: 32 })),
	status: Type.Optional(Type.String({ maxLength: 64 })),
	confirmation: Type.Optional(Type.String({ maxLength: 128 })),
	message: Type.Optional(Type.String({ maxLength: 500 })),
});
export type GentleBackgroundSubagentsState = Static<typeof GentleBackgroundSubagentsState>;

export const GentleUpdateStatus = Type.Object({
	available: Type.Boolean(),
	current: Type.Optional(Type.String({ maxLength: 64 })),
	latest: Type.Optional(Type.String({ maxLength: 64 })),
	updateAvailable: Type.Optional(Type.Boolean()),
	notes: Type.Optional(Type.String({ maxLength: 1000 })),
});
export type GentleUpdateStatus = Static<typeof GentleUpdateStatus>;

export const AgentModelInfo = Type.Object({
	provider: Type.String({ minLength: 1, maxLength: 128 }),
	id: Type.String({ minLength: 1, maxLength: 256 }),
	name: Type.String({ maxLength: 256 }),
	reasoning: Type.Optional(Type.Boolean()),
	thinkingLevelMap: OptNullable(Type.Record(Type.String(), Type.String())),
	inputCost: Type.Optional(Type.Number({ minimum: 0 })),
	outputCost: Type.Optional(Type.Number({ minimum: 0 })),
	cacheReadCost: Type.Optional(Type.Number({ minimum: 0 })),
	cacheWriteCost: Type.Optional(Type.Number({ minimum: 0 })),
	active: Type.Optional(Type.Boolean()),
});
export type AgentModelInfo = Static<typeof AgentModelInfo>;

export const GentleProfileBinding = Type.Object({
	session: OptNullable(Type.String({ maxLength: 128 })),
	default: OptNullable(Type.String({ maxLength: 128 })),
	repo: OptNullable(Type.String({ maxLength: 128 })),
	effective: OptNullable(Type.String({ maxLength: 128 })),
	source: OptNullable(Type.String({ maxLength: 64 })),
});
export type GentleProfileBinding = Static<typeof GentleProfileBinding>;

export const GentleAgentDefinition = Type.Object({
	name: Type.String({ minLength: 1, maxLength: 128 }),
	role: OptNullable(Type.String({ maxLength: 128 })),
	description: OptNullable(Type.String({ maxLength: 500 })),
	job: OptNullable(Type.String({ maxLength: 64 })),
	defaultModel: OptNullable(Type.String({ maxLength: 256 })),
	defaultThinking: OptNullable(Type.String({ maxLength: 32 })),
});
export type GentleAgentDefinition = Static<typeof GentleAgentDefinition>;

export const GentleProfileEditorState = Type.Object({
	canEdit: Type.Boolean(),
	profiles: Type.Record(Type.String(), Type.Unknown()),
	workflow: OptNullable(Type.Unknown()),
	active: OptNullable(Type.String({ maxLength: 128 })),
	binding: OptNullable(GentleProfileBinding),
	agentDefinitions: Type.Optional(Type.Array(GentleAgentDefinition, { maxItems: 128 })),
	models: Type.Optional(Type.Array(AgentModelInfo, { maxItems: 500 })),
	revision: OptNullable(Type.String({ maxLength: 128 })),
});
export type GentleProfileEditorState = Static<typeof GentleProfileEditorState>;

export const GentleProfileSaveResult = Type.Object({
	profile: Type.Optional(Type.String({ maxLength: 128 })),
	status: Type.Union([Type.Literal("saved"), Type.Literal("stale"), Type.Literal("not_saved")]),
	notes: Type.Optional(Type.Array(GentleProfileNote, { maxItems: 20 })),
});
export type GentleProfileSaveResult = Static<typeof GentleProfileSaveResult>;

export const AgentModelsState = Type.Object({
	available: Type.Boolean(),
	activeProvider: OptNullable(Type.String({ maxLength: 128 })),
	activeModelId: OptNullable(Type.String({ maxLength: 256 })),
	items: Type.Array(AgentModelInfo, { maxItems: 500 }),
});
export type AgentModelsState = Static<typeof AgentModelsState>;

export const AgentQueueState = Type.Object({
	available: Type.Boolean(),
	canEdit: Type.Boolean(),
	steering: Type.Array(Type.String({ maxLength: 8192 }), { maxItems: 64 }),
	followUp: Type.Array(Type.String({ maxLength: 8192 }), { maxItems: 64 }),
	poppedText: OptNullable(Type.String({ maxLength: 8192 })),
});
export type AgentQueueState = Static<typeof AgentQueueState>;

export const AgyControlState = Type.Object({
	available: Type.Boolean(),
	effort: OptNullable(AgyEffortLevel),
	availableEfforts: Type.Optional(Type.Array(AgyEffortLevel, { maxItems: 8 })),
	showThinking: Type.Optional(Type.Boolean()),
	mode: OptNullable(AgyExecutionMode),
	conversationId: OptNullable(Type.String({ maxLength: 128 })),
	conversationTitle: OptNullable(Type.String({ maxLength: 200 })),
	acpBacked: Type.Optional(Type.Boolean()),
	serverAvailable: Type.Optional(Type.Boolean()),
});
export type AgyControlState = Static<typeof AgyControlState>;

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
	profileEditor: Type.Optional(GentleProfileEditorState),
	profileSave: Type.Optional(GentleProfileSaveResult),
	sessions: Type.Optional(GentleSessionsState),
	jobs: Type.Optional(GentleJobsState),
	jobOutput: Type.Optional(GentleJobOutput),
	changes: Type.Optional(GentleChangesState),
	changeDiff: Type.Optional(GentleChangeDiff),
	subagentThread: Type.Optional(GentleSubagentThread),
	backgroundSubagents: Type.Optional(GentleBackgroundSubagentsState),
	updateStatus: Type.Optional(GentleUpdateStatus),
	models: Type.Optional(AgentModelsState),
	queue: Type.Optional(AgentQueueState),
	agy: Type.Optional(AgyControlState),
	desktopRpcAvailable: Type.Optional(Type.Boolean()),
	error: Type.Optional(Type.String({ maxLength: 500 })),
});
export type AgentControlResult = Static<typeof AgentControlResult>;

export { Answer, AnswerBody, PromptOpen, PromptResolved, UserMessageAck, UserMessageBody };
