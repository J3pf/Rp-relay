import { type TSchema, Type } from "@sinclair/typebox";
import { TypeCompiler } from "@sinclair/typebox/compiler";
import {
	AgentClosed,
	AgentControlRequest,
	AgentControlResult,
	AgentDevicesUpdate,
	AgentEvent,
	AgentHello,
	AgentHistoryEarlierRequest,
	AgentHistoryEarlierResult,
	AgentSnapshot,
	AgentStatuses,
	AgentStatusMsg,
	AgentWelcome,
	Empty,
	PromptAck,
	PromptCancel,
} from "./agent.js";
import {
	AgentArchived,
	AgentArchivedList,
	AgentClose,
	AgentHistory,
	AgentHistoryOlder,
	AgentHistoryPage,
	AgentPurge,
	AgentRef,
	AgentSubscribe,
	AgentsUpdate,
	AppAgentControl,
	AppAgentEvent,
	AppHello,
	AppPromptAnswer,
	AppState,
	AppUserMessage,
	AppWelcome,
	MachinesUpdate,
	PromptAnswerResult,
	PushAck,
	TerminalWait,
} from "./app.js";
import { AnswerBody, Prompt, PromptOpen, PromptResolved, UserMessageAck, UserMessageBody } from "./common.js";
import type { Envelope } from "./envelope.js";
import { ErrorBody } from "./envelope.js";
import {
	HostAgyArtifacts,
	HostAgyArtifactsResult,
	HostAgyCatalog,
	HostAgyCatalogResult,
	HostDirs,
	HostFileExport,
	HostFileExportResult,
	HostFileRead,
	HostFileReadResult,
	HostFilesList,
	HostFilesListResult,
	HostGentleBots,
	HostGentleBotsResult,
	HostGentleSessions,
	HostGentleSessionsResult,
	HostGitDiff,
	HostGitDiffResult,
	HostGitDiscard,
	HostGitDiscardResult,
	HostHello,
	HostHerdrClose,
	HostHerdrClosed,
	HostHerdrLayout,
	HostHerdrLayoutResult,
	HostKill,
	HostListDirs,
	HostMemoryQuery,
	HostMemoryResult,
	HostPreviewOpen,
	HostPreviewOpened,
	HostQuotas,
	HostSpawn,
	HostSpawned,
	HostsUpdate,
	HostTermInput,
	HostTermInputResult,
	HostTermSnapshot,
	HostTermSnapshotResult,
	HostTunnelHttpChunk,
	HostTunnelHttpReq,
	HostTunnelHttpRes,
	HostWorktreeRemove,
	HostWorktreeRemoveResult,
} from "./host.js";
import { MeshComm, MeshSnapshot, MeshSubscribe, MeshUnsubscribe, MeshUpdate } from "./mesh.js";
import { PushNotify } from "./push.js";

/**
 * Canales (dirección) del protocolo. Los fixtures se nombran `<canal>__<t>__<etiqueta>.(valid|invalid).json`.
 *  - `up`       plugin → relay (`/ws/agent`)
 *  - `down`     relay → plugin
 *  - `appUp`    app → relay (`/ws/app`)
 *  - `appDown`  relay → app
 *  - `hostUp`   rp-host → relay (`/ws/host`)
 *  - `hostDown` relay → rp-host
 */
export type Channel = "up" | "down" | "appUp" | "appDown" | "hostUp" | "hostDown";
export const CHANNELS: readonly Channel[] = ["up", "down", "appUp", "appDown", "hostUp", "hostDown"];

const Ack = Type.Optional(Type.Object({}));

export const SCHEMAS: Record<Channel, Record<string, TSchema>> = {
	up: {
		"agent.hello": AgentHello,
		"agent.snapshot": AgentSnapshot,
		"agent.event": AgentEvent,
		"agent.closed": AgentClosed,
		"agent.status": AgentStatusMsg,
		"agent.statuses": AgentStatuses,
		"prompt.open": PromptOpen,
		"prompt.resolved": PromptResolved,
		"prompt.ack": PromptAck,
		"user.message.ack": UserMessageAck,
		"agent.control.result": AgentControlResult,
		"agent.history.earlier.result": AgentHistoryEarlierResult,
	},
	down: {
		"agent.welcome": AgentWelcome,
		"agent.devices.update": AgentDevicesUpdate,
		"agent.resync": Empty,
		"user.message": UserMessageBody,
		"agent.control": AgentControlRequest,
		"agent.history.earlier": AgentHistoryEarlierRequest,
		"agent.abort": Empty,
		"prompt.answer": AnswerBody,
		"prompt.cancel": PromptCancel,
		error: ErrorBody,
	},
	appUp: {
		"app.hello": AppHello,
		"app.state": AppState,
		"agent.subscribe": AgentSubscribe,
		"agent.history.older": AgentHistoryOlder,
		"agent.unsubscribe": AgentRef,
		"user.message": AppUserMessage,
		"agent.control": AppAgentControl,
		"agent.abort": AgentRef,
		"prompt.answer": AppPromptAnswer,
		"agent.forget": AgentRef,
		"agent.close": AgentClose,
		"agent.archived": AgentArchived,
		"agent.purge": AgentPurge,
		"push.ack": PushAck,
		"host.list_dirs": HostListDirs,
		"host.herdr_layout": HostHerdrLayout,
		"host.spawn": HostSpawn,
		"host.kill": HostKill,
		"host.git_diff": HostGitDiff,
		"host.git_discard": HostGitDiscard,
		"host.file_export": HostFileExport,
		"host.files.list": HostFilesList,
		"host.file.read": HostFileRead,
		"host.term.snapshot": HostTermSnapshot,
		"host.term.input": HostTermInput,
		"host.preview.open": HostPreviewOpen,
		"host.worktree.remove": HostWorktreeRemove,
		"host.memory.query": HostMemoryQuery,
		"host.gentle_sessions": HostGentleSessions,
		"host.gentle_bots": HostGentleBots,
		"host.agy_catalog": HostAgyCatalog,
		"host.agy_artifacts": HostAgyArtifacts,
		"mesh.subscribe": MeshSubscribe,
		"mesh.unsubscribe": MeshUnsubscribe,
	},
	appDown: {
		"app.welcome": AppWelcome,
		"agent.history": AgentHistory,
		"agent.history.page": AgentHistoryPage,
		"agent.archived.list": AgentArchivedList,
		"machines.update": MachinesUpdate,
		"agents.update": AgentsUpdate,
		"agent.event": AppAgentEvent,
		"prompt.opened": Prompt,
		"prompt.resolved": PromptResolved,
		terminal_wait: TerminalWait,
		"user.message.ack": UserMessageAck,
		"agent.control.result": AgentControlResult,
		"prompt.answer.result": PromptAnswerResult,
		ack: Ack,
		error: ErrorBody,
		"push.notify": PushNotify,
		"hosts.update": HostsUpdate,
		"host.dirs": HostDirs,
		"host.herdr_layout.result": HostHerdrLayoutResult,
		"host.spawned": HostSpawned,
		"host.git_diff.result": HostGitDiffResult,
		"host.git_discard.result": HostGitDiscardResult,
		"host.file_export.result": HostFileExportResult,
		"host.files.list.result": HostFilesListResult,
		"host.file.read.result": HostFileReadResult,
		"host.term.snapshot.result": HostTermSnapshotResult,
		"host.term.input.result": HostTermInputResult,
		"host.preview.opened": HostPreviewOpened,
		"host.worktree.remove.result": HostWorktreeRemoveResult,
		"host.memory.result": HostMemoryResult,
		"host.gentle_sessions.result": HostGentleSessionsResult,
		"host.gentle_bots.result": HostGentleBotsResult,
		"host.agy_catalog.result": HostAgyCatalogResult,
		"host.agy_artifacts.result": HostAgyArtifactsResult,
		"mesh.snapshot": MeshSnapshot,
		"mesh.update": MeshUpdate,
		"mesh.comm": MeshComm,
	},
	hostUp: {
		"host.hello": HostHello,
		"host.dirs": HostDirs,
		"host.herdr_layout.result": HostHerdrLayoutResult,
		"host.spawned": HostSpawned,
		"host.herdr_closed": HostHerdrClosed,
		"host.git_diff.result": HostGitDiffResult,
		"host.git_discard.result": HostGitDiscardResult,
		"host.file_export.result": HostFileExportResult,
		"host.files.list.result": HostFilesListResult,
		"host.file.read.result": HostFileReadResult,
		"host.term.snapshot.result": HostTermSnapshotResult,
		"host.term.input.result": HostTermInputResult,
		"host.tunnel.http.res": HostTunnelHttpRes,
		"host.tunnel.http.chunk": HostTunnelHttpChunk,
		"host.worktree.remove.result": HostWorktreeRemoveResult,
		"host.memory.result": HostMemoryResult,
		"host.gentle_sessions.result": HostGentleSessionsResult,
		"host.gentle_bots.result": HostGentleBotsResult,
		"host.agy_catalog.result": HostAgyCatalogResult,
		"host.agy_artifacts.result": HostAgyArtifactsResult,
		"host.quotas": HostQuotas,
		ack: Ack,
		error: ErrorBody,
	},
	hostDown: {
		"host.list_dirs": HostListDirs,
		"host.herdr_layout": HostHerdrLayout,
		"host.herdr_close": HostHerdrClose,
		"host.spawn": HostSpawn,
		"host.kill": HostKill,
		"host.git_diff": HostGitDiff,
		"host.git_discard": HostGitDiscard,
		"host.file_export": HostFileExport,
		"host.files.list": HostFilesList,
		"host.file.read": HostFileRead,
		"host.term.snapshot": HostTermSnapshot,
		"host.term.input": HostTermInput,
		"host.tunnel.http.req": HostTunnelHttpReq,
		"host.worktree.remove": HostWorktreeRemove,
		"host.memory.query": HostMemoryQuery,
		"host.gentle_sessions": HostGentleSessions,
		"host.gentle_bots": HostGentleBots,
		"host.agy_catalog": HostAgyCatalog,
		"host.agy_artifacts": HostAgyArtifacts,
		error: ErrorBody,
	},
};

type Checker = ReturnType<typeof TypeCompiler.Compile>;
const compiled = new Map<string, Checker>();
function checker(channel: Channel, t: string): Checker | undefined {
	const key = `${channel}\u0000${t}`;
	let c = compiled.get(key);
	if (!c) {
		const table = SCHEMAS[channel];
		if (!Object.hasOwn(table, t)) return undefined;
		const schema = table[t];
		if (!schema) return undefined;
		c = TypeCompiler.Compile(schema);
		compiled.set(key, c);
	}
	return c;
}

export type ValidationResult = { ok: true } | { ok: false; unknown: boolean; message: string };

/** Valida el cuerpo `d` de un sobre contra el esquema de su tipo `t` en el canal dado. */
export function validateMessage(channel: Channel, env: Envelope): ValidationResult {
	const c = checker(channel, env.t);
	if (!c) return { ok: false, unknown: true, message: `tipo desconocido: ${env.t}` };
	const body = env.d === undefined ? {} : env.d;
	if (c.Check(body)) return { ok: true };
	const first = c.Errors(body).First();
	return { ok: false, unknown: false, message: first ? `${first.path || "/"}: ${first.message}` : "cuerpo inválido" };
}

const schemaCompiled = new WeakMap<TSchema, Checker>();

/** Compila y valida un valor suelto contra un esquema (rutas HTTP, tests). */
export function validateSchema(schema: TSchema, value: unknown): ValidationResult {
	let c = schemaCompiled.get(schema);
	if (!c) {
		c = TypeCompiler.Compile(schema);
		schemaCompiled.set(schema, c);
	}
	if (c.Check(value)) return { ok: true };
	const first = c.Errors(value).First();
	return { ok: false, unknown: false, message: first ? `${first.path || "/"}: ${first.message}` : "valor inválido" };
}

export function knownTypes(channel: Channel): string[] {
	return Object.keys(SCHEMAS[channel]);
}
