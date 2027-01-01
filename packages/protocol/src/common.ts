import { type Static, type TSchema, Type } from "@sinclair/typebox";
import { Sealed, SealedText } from "./e2e.js";

export const Nullable = <T extends TSchema>(t: T) => Type.Union([t, Type.Null()]);
export const OptNullable = <T extends TSchema>(t: T) => Type.Optional(Type.Union([t, Type.Null()]));

export const Id = Type.String({ minLength: 1, maxLength: 256 });

export const QuotaPaceStatus = Type.Union([Type.Literal("reserve"), Type.Literal("on-pace"), Type.Literal("deficit")]);
export type QuotaPaceStatus = Static<typeof QuotaPaceStatus>;

export const QuotaProvenance = Type.Union([
	Type.Literal("live-api"),
	Type.Literal("cli-usage"),
	Type.Literal("statusline"),
	Type.Literal("sticky-cache"),
]);
export type QuotaProvenance = Static<typeof QuotaProvenance>;

export const QuotaSpend = Type.Object({
	used: Type.Number(),
	limit: OptNullable(Type.Number()),
	currency: OptNullable(Type.String()),
});
export type QuotaSpend = Static<typeof QuotaSpend>;

export const QuotaWindow = Type.Object({
	id: Type.String(),
	label: OptNullable(Type.String()),
	usedPercent: Type.Number(),
	remainingPercent: Type.Number(),
	resetsAt: OptNullable(Type.String()),
	resetsInSec: OptNullable(Type.Integer()),
	note: OptNullable(Type.String()),
	sparkline: OptNullable(Type.String()),
	burnPctPerHour: OptNullable(Type.Number()),
	paceStatus: OptNullable(QuotaPaceStatus),
	runsOutInSec: OptNullable(Type.Integer()),
	unlimited: Type.Optional(Type.Boolean()),
});
export type QuotaWindow = Static<typeof QuotaWindow>;

export const MachineQuota = Type.Object({
	family: Type.String(),
	label: Type.String(),
	plan: OptNullable(Type.String()),
	ok: Type.Boolean(),
	notConfigured: Type.Optional(Type.Boolean()),
	error: OptNullable(Type.String()),
	primaryWindowId: OptNullable(Type.String()),
	windows: Type.Array(QuotaWindow),
	updatedAt: OptNullable(Type.String()),
	recommended: Type.Optional(Type.Boolean()),
	recommendedReason: OptNullable(Type.String()),
	resetCredits: OptNullable(Type.Number()),
	staleAgeSec: OptNullable(Type.Integer()),
	incident: OptNullable(Type.String()),
	provenance: OptNullable(QuotaProvenance),
	spend: OptNullable(QuotaSpend),
});
export type MachineQuota = Static<typeof MachineQuota>;

export const Option = Type.Object({
	id: Type.String(),
	/** Texto en claro (v1) o sellado (v2, PROTOCOLO-V2 §4). */
	label: SealedText,
	description: Type.Optional(Type.String()),
	preview: Type.Optional(Type.String()),
});
export type Option = Static<typeof Option>;

export const Question = Type.Object({
	/** Texto en claro (v1) o sellado (v2, PROTOCOLO-V2 §4). */
	question: SealedText,
	header: Type.Optional(SealedText),
	multiSelect: Type.Optional(Type.Boolean()),
	allowFreeText: Type.Optional(Type.Boolean()),
	options: Type.Array(Option),
});

/** Respuesta a un prompt (PROTOCOLO §5). */
export const Answer = Type.Union([
	Type.Object({
		optionIds: Type.Array(Type.String({ maxLength: 256 }), { maxItems: 64 }),
		text: Type.Optional(SealedText),
	}),
	Type.Object({ confirmed: Type.Boolean() }),
	Type.Object({ text: SealedText }),
	Type.Object({ cancelled: Type.Boolean() }),
	Type.Object({
		answers: Type.Array(
			Type.Union([
				Type.Object({
					questionIndex: Type.Integer({ minimum: 0 }),
					optionIds: Type.Array(Type.String({ maxLength: 256 }), { maxItems: 64 }),
					text: Type.Optional(SealedText),
				}),
				Type.Object({ questionIndex: Type.Integer({ minimum: 0 }), text: SealedText }),
			]),
			{ minItems: 1, maxItems: 16 },
		),
	}),
]);
export type Answer = Static<typeof Answer>;

export const AgentStatus = Type.Union([
	Type.Literal("idle"),
	Type.Literal("working"),
	Type.Literal("waiting_input"),
	Type.Literal("compacting"),
	Type.Literal("error"),
	Type.Literal("done"),
]);
export type AgentStatus = Static<typeof AgentStatus>;

export const Danger = Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")]);
export const PromptKind = Type.Union([
	Type.Literal("confirm"),
	Type.Literal("select"),
	Type.Literal("input"),
	Type.Literal("questionnaire"),
]);
export const PromptCategory = Type.Union([
	Type.Literal("permission"),
	Type.Literal("question"),
	Type.Literal("dialog"),
]);

/** Structured context attached to a prompt; every prose field accepts plaintext (v1) or SealedText (v2). */
export const PromptContext = Type.Object({
	happening: OptNullable(SealedText),
	done: OptNullable(SealedText),
	risk: OptNullable(SealedText),
	recommendation: OptNullable(SealedText),
	ifUnanswered: OptNullable(SealedText),
});
export type PromptContext = Static<typeof PromptContext>;

/** Per-device sealed projection of a prompt carried upstream (`agent -> relay`) and stripped before app delivery. */
export const PromptSealedView = Type.Object({
	deviceId: Id,
	title: SealedText,
	message: OptNullable(SealedText),
	context: OptNullable(PromptContext),
	options: Type.Optional(Type.Array(Option)),
	questions: OptNullable(Type.Array(Question, { minItems: 1, maxItems: 4 })),
	allowFreeText: Type.Optional(Type.Boolean()),
});
export type PromptSealedView = Static<typeof PromptSealedView>;

/** Cuerpo de `prompt.open` (PROTOCOLO §4). */
export const PromptOpen = Type.Object({
	promptId: Id,
	agentId: Type.Optional(Id),
	kind: PromptKind,
	category: PromptCategory,
	title: SealedText,
	message: OptNullable(SealedText),
	context: OptNullable(PromptContext),
	/**
	 * Dispositivo para el que se sella el contenido (PROTOCOLO-V2 §4): la clave es del par
	 * (máquina, dispositivo), así que sólo ese dispositivo puede abrirlo. Sin este campo, el contenido
	 * sellado no se difunde a ninguna conexión y viaja únicamente en el push de cada dispositivo.
	 */
	sealedFor: Type.Optional(Id),
	/**
	 * Per-device sealed prompt views for multi-device E2E delivery (PROTOCOLO-V2 §10).
	 * The relay strips this field before broadcasting and projects each matching viewer's own view.
	 */
	sealedViews: Type.Optional(Type.Array(PromptSealedView, { maxItems: 64 })),
	options: Type.Optional(Type.Array(Option)),
	allowFreeText: Type.Optional(Type.Boolean()),
	placeholder: OptNullable(Type.String()),
	questions: OptNullable(Type.Array(Question, { minItems: 1, maxItems: 4 })),
	source: Type.Optional(
		Type.Object({
			extension: Type.Optional(Type.String()),
			tool: Type.Optional(Type.String()),
			subagent: Type.Optional(Type.Boolean()),
		}),
	),
	tool: Type.Optional(Type.Object({ name: Type.String(), args: Type.Optional(Type.Unknown()) })),
	danger: Type.Optional(Danger),
	expiresAt: OptNullable(Type.Number()),
	/**
	 * Cuerpos de push ya sellados por la máquina, uno por dispositivo (PROTOCOLO-V2 §10).
	 * El relay los reenvía sin interpretarlos; si falta el de un dispositivo, ese recibe el cuerpo v1.
	 */
	push: Type.Optional(Type.Array(Type.Object({ deviceId: Id, body: Sealed }), { maxItems: 64 })),
});
export type PromptOpen = Static<typeof PromptOpen>;

export const PromptState = Type.Union([
	Type.Literal("open"),
	Type.Literal("answered"),
	Type.Literal("resolved"),
	Type.Literal("cancelled"),
	Type.Literal("expired"),
]);
export type PromptState = Static<typeof PromptState>;

/** Prompt tal como lo ven las apps: `prompt.open` (sin `push` ni `sealedViews`) + estado y contexto de la PC. */
const PromptPublicFields = Type.Composite([
	Type.Omit(PromptOpen, ["push", "sealedViews"]),
	Type.Object({
		agentId: Id,
		state: PromptState,
		createdAt: Type.Number(),
		resolvedAt: OptNullable(Type.Number()),
		machineId: Id,
		machineName: Type.String(),
		machineContext: Type.String(),
		agentLabel: Type.String(),
		redacted: Type.Optional(Type.Boolean()),
	}),
]);
export const Prompt = Type.Intersect([
	PromptPublicFields,
	Type.Not(Type.Object({ push: Type.Unknown() })),
	Type.Not(Type.Object({ sealedViews: Type.Unknown() })),
]);
export type Prompt = Static<typeof PromptPublicFields>;

/** Entrada normalizada del historial de Pi (PROTOCOLO §4, `agent.snapshot`). */
export const Entry = Type.Object({
	eid: Type.String(),
	kind: Type.Union([
		Type.Literal("user"),
		Type.Literal("assistant"),
		Type.Literal("tool_result"),
		Type.Literal("bash"),
		Type.Literal("custom"),
		Type.Literal("compaction"),
		Type.Literal("branch_summary"),
		Type.Literal("model_change"),
	]),
	at: Type.Number(),
	msg: Type.Unknown(),
});
export type Entry = Static<typeof Entry>;

/** Evento de Pi reenviado: se exige `type`; el resto es transparente. */
export const PiEvent = Type.Object({ type: Type.String({ minLength: 1 }) }, { additionalProperties: true });
export type PiEvent = Static<typeof PiEvent>;

export const Attachment = Type.Object({
	blobId: Id,
	name: Type.String(),
	mime: Type.String(),
	size: Type.Number({ minimum: 0 }),
});
export type Attachment = Static<typeof Attachment>;

export const Delivery = Type.Union([Type.Literal("auto"), Type.Literal("steer"), Type.Literal("followUp")]);
export const Method = Type.Union([
	Type.Literal("auto"),
	Type.Literal("api"),
	Type.Literal("interactive"),
	Type.Literal("herdr"),
]);

export const UserMessageBody = Type.Object({
	clientMsgId: Id,
	deviceId: Type.Optional(Id),
	/** Texto en claro (v1) o sellado (v2, PROTOCOLO-V2 §4). */
	text: SealedText,
	attachments: Type.Optional(Type.Array(Attachment)),
	delivery: Type.Optional(Delivery),
	method: Type.Optional(Method),
	asCommand: Type.Optional(Type.Boolean()),
});

export const UserMessageAck = Type.Object({
	clientMsgId: Id,
	disposition: Type.Union([
		Type.Literal("sent"),
		Type.Literal("queued_steer"),
		Type.Literal("queued_followup"),
		Type.Literal("typed"),
		Type.Literal("typed_after_dialog"),
		Type.Literal("command"),
		Type.Literal("duplicate"),
		Type.Literal("rejected"),
	]),
	method: Type.Optional(Type.Union([Type.Literal("api"), Type.Literal("interactive"), Type.Literal("herdr")])),
	error: OptNullable(
		Type.Union([
			Type.Literal("agent_blocked"),
			Type.Literal("herdr_unavailable"),
			Type.Literal("interactive_unavailable"),
			Type.Literal("e2e_unseal_failed"),
		]),
	),
});
export type UserMessageAck = Static<typeof UserMessageAck>;

export const AnswerBody = Type.Object({ promptId: Id, answer: Answer, deviceId: Type.Optional(Id) });
export type AnswerBody = Static<typeof AnswerBody>;

export const PromptResolved = Type.Object({
	promptId: Id,
	by: Type.Union([Type.Literal("local"), Type.Literal("remote"), Type.Literal("timeout"), Type.Literal("cancelled")]),
	answer: OptNullable(Answer),
	byDeviceId: Type.Optional(Id),
});
export type PromptResolved = Static<typeof PromptResolved>;

export const NotifyCategoryMap = Type.Partial(
	Type.Object({
		permission: Type.Boolean(),
		question: Type.Boolean(),
		settled: Type.Boolean(),
		error: Type.Boolean(),
		terminal_wait: Type.Boolean(),
	}),
);

export const TodoTask = Type.Object({
	id: Type.Union([Type.String(), Type.Number()]),
	title: Type.String(),
	status: Type.Union([
		Type.Literal("pending"),
		Type.Literal("in_progress"),
		Type.Literal("blocked"),
		Type.Literal("done"),
		Type.Literal("dropped"),
		Type.String(),
	]),
	note: OptNullable(Type.String()),
});
export type TodoTask = Static<typeof TodoTask>;

export const TodoUpdateEvent = Type.Object({
	type: Type.Literal("todo_update"),
	tasks: Type.Array(TodoTask),
});
export type TodoUpdateEvent = Static<typeof TodoUpdateEvent>;

export const SubagentTokens = Type.Object({
	prompt: Type.Optional(Type.Number()),
	completion: Type.Optional(Type.Number()),
	total: Type.Optional(Type.Number()),
});
export type SubagentTokens = Static<typeof SubagentTokens>;

export const AgentSubagentSummary = Type.Object({
	taskId: Type.String({ minLength: 1, maxLength: 128 }),
	agent: Type.String({ minLength: 1, maxLength: 200 }),
	label: OptNullable(Type.String({ maxLength: 200 })),
	status: Type.Union([
		Type.Literal("running"),
		Type.Literal("done"),
		Type.Literal("error"),
		Type.Literal("stopped"),
		Type.String({ minLength: 1, maxLength: 32 }),
	]),
	startedAt: OptNullable(Type.Number()),
	endedAt: OptNullable(Type.Number()),
});
export type AgentSubagentSummary = Static<typeof AgentSubagentSummary>;

export const SubagentUpdateEvent = Type.Object({
	type: Type.Literal("subagent_update"),
	taskId: Type.String(),
	agent: Type.String(),
	label: Type.Optional(Type.String()),
	status: Type.Union([
		Type.Literal("running"),
		Type.Literal("done"),
		Type.Literal("error"),
		Type.Literal("stopped"),
		Type.String(),
	]),
	model: OptNullable(Type.String()),
	thinking: OptNullable(Type.String()),
	startedAt: OptNullable(Type.Number()),
	endedAt: OptNullable(Type.Number()),
	durationMs: OptNullable(Type.Number()),
	turns: OptNullable(Type.Integer()),
	toolCalls: OptNullable(Type.Integer()),
	tokens: OptNullable(SubagentTokens),
	cost: OptNullable(Type.Number()),
	error: OptNullable(Type.String()),
	result: OptNullable(Type.Unknown()),
	tools: OptNullable(Type.Array(Type.String())),
	swarmRole: OptNullable(Type.String()),
	workflowPhase: OptNullable(Type.String()),
});
export type SubagentUpdateEvent = Static<typeof SubagentUpdateEvent>;
