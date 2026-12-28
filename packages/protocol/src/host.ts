import { type Static, Type } from "@sinclair/typebox";
import { AgentModelInfo, AgyEffortLevel, AgyExecutionMode } from "./agent.js";
import { Id, MachineQuota, Nullable, OptNullable } from "./common.js";

export const HostBackends = Type.Object({
	herdr: OptNullable(Type.String()),
	rex: OptNullable(Type.String()),
	tmux: OptNullable(Type.String()),
	wt: Type.Optional(Type.Boolean()),
	console: Type.Optional(Type.Boolean()),
	acp: OptNullable(Type.String()),
});
export type HostBackends = Static<typeof HostBackends>;

export const HostHello = Type.Object({
	machineId: Id,
	hostname: Type.String(),
	roots: Type.Array(Type.String()),
	backends: HostBackends,
	defaultBackend: Type.Optional(Type.String()),
	launchers: Type.Array(Type.String()),
	defaultLauncher: Type.Optional(Type.String()),
	quotas: Type.Optional(Type.Array(MachineQuota)),
});
export type HostHello = Static<typeof HostHello>;

export const HostQuotas = Type.Object({
	quotas: Type.Array(MachineQuota),
});
export type HostQuotas = Static<typeof HostQuotas>;

export const HostListDirs = Type.Object({ machineId: Id, path: Type.String() });
export const HostWorkspace = Type.Object({
	name: Type.String({ minLength: 1, maxLength: 120 }),
	path: Type.String({ minLength: 1, maxLength: 1024 }),
	active: Type.Optional(Type.Boolean()),
	tabs: Type.Optional(Type.Integer({ minimum: 0 })),
	source: Type.Optional(Type.String({ maxLength: 32 })),
});
export type HostWorkspace = Static<typeof HostWorkspace>;
export const HostDirs = Type.Object({
	path: Type.String(),
	dirs: Type.Array(Type.String()),
	workspaces: Type.Optional(Type.Array(HostWorkspace, { maxItems: 64 })),
});
export const HostHerdrLayout = Type.Object({ machineId: Id });
export const HostHerdrClose = Type.Object({ machineId: Id, paneId: Type.String({ minLength: 1 }) });
export const HostHerdrClosed = Type.Object({
	paneId: Type.String(),
	ok: Type.Boolean(),
	error: OptNullable(Type.String()),
});
const Pane = Type.Object({ id: Type.String(), agent: Type.Optional(Type.String()) });
const Tab = Type.Object({ id: Type.String(), label: Type.String(), panes: Type.Array(Pane) });
export const HostHerdrLayoutResult = Type.Object({
	workspaces: Type.Array(
		Type.Object({ id: Type.String(), label: Type.String(), cwd: OptNullable(Type.String()), tabs: Type.Array(Tab) }),
	),
});
export const HerdrTarget = Type.Union([
	Type.Object({ type: Type.Literal("workspace") }),
	Type.Object({ type: Type.Literal("tab"), workspaceId: Type.String() }),
	Type.Object({
		type: Type.Literal("split"),
		paneId: Type.String(),
		direction: Type.Union([Type.Literal("right"), Type.Literal("down")]),
	}),
]);
export const HostWorktreeSpec = Type.Object({
	branch: Type.String({ minLength: 1, maxLength: 120 }),
	baseRef: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
});
export type HostWorktreeSpec = Static<typeof HostWorktreeSpec>;

export const HostSpawn = Type.Object({
	machineId: Id,
	cwd: Type.String(),
	name: Type.Optional(Type.String()),
	launcher: Type.Optional(Type.String()),
	backend: Type.Optional(
		Type.Union([
			Type.Literal("herdr"),
			Type.Literal("rex"),
			Type.Literal("tmux"),
			Type.Literal("wt"),
			Type.Literal("console"),
			Type.Literal("acp"),
		]),
	),
	herdrTarget: Type.Optional(HerdrTarget),
	initialPrompt: Type.Optional(Type.String()),
	sessionId: Type.Optional(Type.String()),
	continueLast: Type.Optional(Type.Boolean()),
	worktree: Type.Optional(HostWorktreeSpec),
	model: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
	effort: Type.Optional(AgyEffortLevel),
	mode: Type.Optional(AgyExecutionMode),
	sandbox: Type.Optional(Type.Boolean()),
	agent: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	addDirs: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), { maxItems: 16 })),
	resumeConversationId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
});
export type HostSpawn = Static<typeof HostSpawn>;
export const HostSpawned = Type.Object({
	spawnId: Id,
	backend: Type.String(),
	herdr: OptNullable(Type.Object({ workspaceId: Type.String(), paneId: Type.String() })),
	tmuxSession: OptNullable(Type.String()),
	rex: OptNullable(
		Type.Object({
			sessionId: Type.String(),
			windowId: OptNullable(Type.String()),
			blockId: Type.String(),
		}),
	),
	worktreePath: OptNullable(Type.String()),
	worktreeBranch: OptNullable(Type.String()),
});
export const HostKill = Type.Object({ machineId: Id, spawnId: Id });
export const HostGitDiff = Type.Object({
	machineId: Id,
	cwd: Type.String(),
	path: Type.Optional(Type.String()),
});
export type HostGitDiff = Static<typeof HostGitDiff>;

export const HostGitDiffFile = Type.Object({
	path: Type.String(),
	status: Type.Union([
		Type.Literal("modified"),
		Type.Literal("added"),
		Type.Literal("deleted"),
		Type.Literal("renamed"),
	]),
	additions: Type.Number(),
	deletions: Type.Number(),
	patch: Type.String(),
});
export type HostGitDiffFile = Static<typeof HostGitDiffFile>;

export const HostGitDiffResult = Type.Object({
	branch: OptNullable(Type.String()),
	files: Type.Array(HostGitDiffFile),
	totalAdditions: Type.Number(),
	totalDeletions: Type.Number(),
});
export type HostGitDiffResult = Static<typeof HostGitDiffResult>;

export const HostGitDiscard = Type.Object({
	machineId: Id,
	cwd: Type.String(),
	path: Type.String(),
});
export type HostGitDiscard = Static<typeof HostGitDiscard>;

export const HostGitDiscardResult = Type.Object({
	ok: Type.Boolean(),
	path: Type.String(),
});
export type HostGitDiscardResult = Static<typeof HostGitDiscardResult>;

export const HostFileExport = Type.Object({
	machineId: Id,
	cwd: Type.String({ minLength: 1 }),
	path: Type.String({ minLength: 1, maxLength: 1024 }),
});
export type HostFileExport = Static<typeof HostFileExport>;

export const HostFileExportResult = Type.Object({
	blobId: Id,
	name: Type.String({ minLength: 1, maxLength: 200 }),
	mime: Type.String({ minLength: 1, maxLength: 128 }),
	size: Type.Integer({ minimum: 0 }),
	sha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
});
export type HostFileExportResult = Static<typeof HostFileExportResult>;

export const HostFilesList = Type.Object({
	machineId: Id,
	cwd: Type.String({ minLength: 1 }),
	query: Type.Optional(Type.String({ maxLength: 200 })),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
});
export type HostFilesList = Static<typeof HostFilesList>;

export const HostFileEntry = Type.Object({
	path: Type.String({ minLength: 1, maxLength: 1024 }),
	size: Type.Optional(Type.Integer({ minimum: 0 })),
});
export type HostFileEntry = Static<typeof HostFileEntry>;

export const HostFilesListResult = Type.Object({
	cwd: Type.String(),
	files: Type.Array(HostFileEntry),
	truncated: Type.Boolean(),
});
export type HostFilesListResult = Static<typeof HostFilesListResult>;

export const HostFileRead = Type.Object({
	machineId: Id,
	cwd: Type.String({ minLength: 1 }),
	path: Type.String({ minLength: 1, maxLength: 1024 }),
	maxBytes: Type.Optional(Type.Integer({ minimum: 1, maximum: 131_072 })),
});
export type HostFileRead = Static<typeof HostFileRead>;

export const HostFileReadResult = Type.Object({
	path: Type.String(),
	content: Type.String(),
	size: Type.Integer({ minimum: 0 }),
	truncated: Type.Boolean(),
	binary: Type.Optional(Type.Boolean()),
});
export type HostFileReadResult = Static<typeof HostFileReadResult>;

const TermBackend = Type.Union([Type.Literal("herdr"), Type.Literal("rex"), Type.Literal("tmux")]);

export const HostTermSnapshot = Type.Object({
	machineId: Id,
	paneId: Type.String({ minLength: 1, maxLength: 128 }),
	backend: Type.Optional(TermBackend),
	lines: Type.Optional(Type.Integer({ minimum: 10, maximum: 500 })),
	ifNoneMatch: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
});
export type HostTermSnapshot = Static<typeof HostTermSnapshot>;

export const HostTermSnapshotResult = Type.Object({
	paneId: Type.String(),
	content: Type.String(),
	ok: Type.Boolean(),
	truncated: Type.Optional(Type.Boolean()),
	etag: Type.Optional(Type.String({ maxLength: 64 })),
	unchanged: Type.Optional(Type.Boolean()),
	error: Type.Optional(Type.String()),
});
export type HostTermSnapshotResult = Static<typeof HostTermSnapshotResult>;

export const HostTermInput = Type.Object({
	machineId: Id,
	paneId: Type.String({ minLength: 1, maxLength: 128 }),
	backend: Type.Optional(TermBackend),
	text: Type.Optional(Type.String({ maxLength: 2048 })),
	keys: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 32 }), { maxItems: 16 })),
});
export type HostTermInput = Static<typeof HostTermInput>;

export const HostTermInputResult = Type.Object({
	ok: Type.Boolean(),
	error: Type.Optional(Type.String()),
});
export type HostTermInputResult = Static<typeof HostTermInputResult>;

export const HostPreviewOpen = Type.Object({
	machineId: Id,
	agentId: Id,
	port: Type.Integer({ minimum: 1, maximum: 65535 }),
});
export type HostPreviewOpen = Static<typeof HostPreviewOpen>;

export const HostPreviewOpened = Type.Object({
	url: Type.String(),
	path: Type.String(),
	port: Type.Integer({ minimum: 1, maximum: 65535 }),
	expiresAt: Type.Integer({ minimum: 0 }),
});
export type HostPreviewOpened = Static<typeof HostPreviewOpened>;

export const HostTunnelHttpReq = Type.Object({
	port: Type.Integer({ minimum: 1, maximum: 65535 }),
	method: Type.String({ minLength: 1, maxLength: 16 }),
	path: Type.String({ minLength: 1, maxLength: 4096 }),
	headers: Type.Record(Type.String(), Type.String()),
	bodyBase64: Type.Optional(Type.String({ maxLength: 800_000 })),
});
export type HostTunnelHttpReq = Static<typeof HostTunnelHttpReq>;

export const HostTunnelHttpRes = Type.Object({
	status: Type.Integer({ minimum: 100, maximum: 599 }),
	headers: Type.Record(Type.String(), Type.String()),
	bodyBase64: Type.Optional(Type.String({ maxLength: 900_000 })),
	streamId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
	error: Type.Optional(Type.String()),
});
export type HostTunnelHttpRes = Static<typeof HostTunnelHttpRes>;

export const HostTunnelHttpChunk = Type.Object({
	streamId: Type.String({ minLength: 1, maxLength: 64 }),
	seq: Type.Integer({ minimum: 0, maximum: 1000 }),
	dataBase64: Type.String({ maxLength: 800_000 }),
	done: Type.Boolean(),
});
export type HostTunnelHttpChunk = Static<typeof HostTunnelHttpChunk>;

export const HostWorktreeRemove = Type.Object({
	machineId: Id,
	path: Type.String({ minLength: 1, maxLength: 1024 }),
	force: Type.Optional(Type.Boolean()),
});
export type HostWorktreeRemove = Static<typeof HostWorktreeRemove>;

export const HostWorktreeRemoveResult = Type.Object({
	ok: Type.Boolean(),
	path: Type.String(),
	branch: Type.Optional(Type.String()),
	dirty: Type.Optional(Type.Boolean()),
	error: Type.Optional(Type.String()),
});
export type HostWorktreeRemoveResult = Static<typeof HostWorktreeRemoveResult>;

export const HostMemoryQuery = Type.Object({
	machineId: Id,
	cwd: Type.Optional(Type.String({ minLength: 1 })),
	project: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	allProjects: Type.Optional(Type.Boolean()),
	query: Type.Optional(Type.String({ maxLength: 200 })),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});
export type HostMemoryQuery = Static<typeof HostMemoryQuery>;

export const HostMemoryObservation = Type.Object({
	id: Type.Integer(),
	type: Type.String(),
	title: Type.String(),
	content: Type.String(),
	project: OptNullable(Type.String()),
	scope: Type.Optional(Type.String()),
	topicKey: OptNullable(Type.String()),
	revisionCount: Type.Optional(Type.Integer({ minimum: 0 })),
	createdAt: Type.Optional(Type.String()),
	updatedAt: Type.Optional(Type.String()),
});
export type HostMemoryObservation = Static<typeof HostMemoryObservation>;

export const HostMemoryResult = Type.Object({
	project: Nullable(Type.String()),
	observations: Type.Array(HostMemoryObservation),
	hasMore: Type.Boolean(),
	error: Type.Optional(Type.String()),
});
export type HostMemoryResult = Static<typeof HostMemoryResult>;

export const HostGentleSessionsAction = Type.Union([
	Type.Literal("list"),
	Type.Literal("wake"),
	Type.Literal("hibernate"),
	Type.Literal("close"),
	Type.Literal("undo"),
	Type.Literal("details"),
	Type.Literal("get_close_asleep"),
	Type.Literal("set_close_asleep"),
	Type.Literal("hold"),
	Type.Literal("restart_if_idle"),
]);
export type HostGentleSessionsAction = Static<typeof HostGentleSessionsAction>;

export const HostGentleSessions = Type.Object({
	machineId: Id,
	action: HostGentleSessionsAction,
	sessionId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
	undoSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 600 })),
	seconds: Type.Optional(Type.Integer({ minimum: 0, maximum: 604_800 })),
	subagentId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
	resume: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
});
export type HostGentleSessions = Static<typeof HostGentleSessions>;

export const HostGentleSessionTodo = Type.Object({
	done: Type.Integer({ minimum: 0 }),
	doing: Type.Integer({ minimum: 0 }),
	blocked: Type.Integer({ minimum: 0 }),
	total: Type.Integer({ minimum: 0 }),
	now: OptNullable(Type.String({ maxLength: 256 })),
});
export type HostGentleSessionTodo = Static<typeof HostGentleSessionTodo>;

export const HostGentleSessionQuestion = Type.Object({
	id: Type.String({ minLength: 1, maxLength: 128 }),
	method: Type.String({ minLength: 1, maxLength: 64 }),
	title: Type.String({ maxLength: 256 }),
});
export type HostGentleSessionQuestion = Static<typeof HostGentleSessionQuestion>;

export const HostGentleSessionSubagent = Type.Object({
	id: Type.String({ minLength: 1, maxLength: 128 }),
	name: Type.String({ maxLength: 128 }),
	agent: Type.String({ maxLength: 128 }),
	state: Type.String({ maxLength: 32 }),
	task: OptNullable(Type.String({ maxLength: 256 })),
});
export type HostGentleSessionSubagent = Static<typeof HostGentleSessionSubagent>;

export const HostGentleSessionSubagents = Type.Object({
	shown: Type.Array(HostGentleSessionSubagent, { maxItems: 20 }),
	more: Type.Integer({ minimum: 0 }),
});
export type HostGentleSessionSubagents = Static<typeof HostGentleSessionSubagents>;

export const HostGentleSessionItem = Type.Object({
	id: Type.String({ minLength: 1, maxLength: 256 }),
	title: Type.String({ maxLength: 256 }),
	cwd: OptNullable(Type.String({ maxLength: 1024 })),
	state: OptNullable(Type.String({ maxLength: 32 })),
	since: Type.Optional(Type.Number({ minimum: 0 })),
	error: OptNullable(Type.String({ maxLength: 500 })),
	hibernated: Type.Optional(Type.Boolean()),
	restored: Type.Optional(Type.Boolean()),
	closed: Type.Optional(Type.Boolean()),
	failed: OptNullable(Type.String({ maxLength: 500 })),
	todo: OptNullable(HostGentleSessionTodo),
	question: OptNullable(HostGentleSessionQuestion),
	subagents: OptNullable(HostGentleSessionSubagents),
	sessionFile: OptNullable(Type.String({ maxLength: 1024 })),
});
export type HostGentleSessionItem = Static<typeof HostGentleSessionItem>;

export const HostGentleSessionDetails = Type.Object({
	asked: OptNullable(Type.String({ maxLength: 4000 })),
	did: OptNullable(Type.Unknown()),
	said: OptNullable(Type.String({ maxLength: 8000 })),
	context: OptNullable(Type.Unknown()),
	todo: OptNullable(HostGentleSessionTodo),
	subagents: OptNullable(HostGentleSessionSubagents),
	question: OptNullable(HostGentleSessionQuestion),
	dialog: OptNullable(Type.Unknown()),
	subagent: OptNullable(Type.Unknown()),
});
export type HostGentleSessionDetails = Static<typeof HostGentleSessionDetails>;

export const HostGentleSessionsCapabilities = Type.Object({
	closeUndo: Type.Optional(Type.Boolean()),
	closeAsleep: Type.Optional(Type.Boolean()),
	holdsAsleep: Type.Optional(Type.Boolean()),
	restartIfIdle: Type.Optional(Type.Boolean()),
});
export type HostGentleSessionsCapabilities = Static<typeof HostGentleSessionsCapabilities>;

export const HostGentleSessionsResult = Type.Object({
	available: Type.Boolean(),
	ok: Type.Boolean(),
	action: HostGentleSessionsAction,
	sessions: Type.Optional(Type.Array(HostGentleSessionItem, { maxItems: 200 })),
	sessionId: Type.Optional(Type.String({ maxLength: 256 })),
	details: OptNullable(HostGentleSessionDetails),
	closeAsleepSeconds: OptNullable(Type.Integer({ minimum: 0, maximum: 604_800 })),
	capabilities: Type.Optional(HostGentleSessionsCapabilities),
	error: Type.Optional(Type.String({ maxLength: 500 })),
});
export type HostGentleSessionsResult = Static<typeof HostGentleSessionsResult>;

export const HostGentleBotsAction = Type.Union([
	Type.Literal("list"),
	Type.Literal("create"),
	Type.Literal("delete"),
	Type.Literal("list_assignments"),
	Type.Literal("submit_assignment"),
	Type.Literal("start_assignment"),
	Type.Literal("list_replies"),
	Type.Literal("append_reply"),
	Type.Literal("get_daily"),
	Type.Literal("set_daily"),
]);
export type HostGentleBotsAction = Static<typeof HostGentleBotsAction>;

export const HostGentleBots = Type.Object({
	machineId: Id,
	action: HostGentleBotsAction,
	botId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
	name: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
	instructions: Type.Optional(Type.String({ maxLength: 8000 })),
	cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
	assignmentId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
	text: Type.Optional(Type.String({ maxLength: 8000 })),
	workKey: Type.Optional(Type.String({ maxLength: 128 })),
	time: Type.Optional(Type.String({ maxLength: 16 })),
	days: Type.Optional(Type.Array(Type.Integer({ minimum: 0, maximum: 6 }), { maxItems: 7 })),
	enabled: Type.Optional(Type.Boolean()),
});
export type HostGentleBots = Static<typeof HostGentleBots>;

export const HostGentleBot = Type.Object({
	id: Type.String({ minLength: 1, maxLength: 64 }),
	name: Type.String({ maxLength: 120 }),
	instructions: Type.String({ maxLength: 8000 }),
	cwd: Type.String({ maxLength: 1024 }),
});
export type HostGentleBot = Static<typeof HostGentleBot>;

export const HostGentleBotAssignment = Type.Object({
	id: Type.String({ minLength: 1, maxLength: 64 }),
	botId: Type.String({ minLength: 1, maxLength: 64 }),
	text: Type.String({ maxLength: 8000 }),
	state: Type.String({ maxLength: 32 }),
	runState: OptNullable(Type.String({ maxLength: 32 })),
	sessionId: OptNullable(Type.String({ maxLength: 256 })),
	sessionAvailable: Type.Optional(Type.Boolean()),
	reason: OptNullable(Type.String({ maxLength: 500 })),
});
export type HostGentleBotAssignment = Static<typeof HostGentleBotAssignment>;

export const HostGentleBotReply = Type.Object({
	id: Type.String({ maxLength: 64 }),
	text: Type.String({ maxLength: 8000 }),
	createdAt: Type.Optional(Type.Number({ minimum: 0 })),
});
export type HostGentleBotReply = Static<typeof HostGentleBotReply>;

export const HostGentleBotDaily = Type.Object({
	enabled: Type.Boolean(),
	workKey: Type.Optional(Type.String({ maxLength: 128 })),
	text: Type.Optional(Type.String({ maxLength: 8000 })),
	time: Type.Optional(Type.String({ maxLength: 16 })),
	days: Type.Optional(Type.Array(Type.Integer({ minimum: 0, maximum: 6 }), { maxItems: 7 })),
	clockTime: Type.Optional(Type.String({ maxLength: 16 })),
});
export type HostGentleBotDaily = Static<typeof HostGentleBotDaily>;

export const HostGentleBotsResult = Type.Object({
	available: Type.Boolean(),
	ok: Type.Boolean(),
	action: HostGentleBotsAction,
	bots: Type.Optional(Type.Array(HostGentleBot, { maxItems: 100 })),
	bot: OptNullable(HostGentleBot),
	assignments: Type.Optional(Type.Array(HostGentleBotAssignment, { maxItems: 100 })),
	assignment: OptNullable(HostGentleBotAssignment),
	replies: Type.Optional(Type.Array(HostGentleBotReply, { maxItems: 200 })),
	daily: OptNullable(HostGentleBotDaily),
	error: Type.Optional(Type.String({ maxLength: 500 })),
});
export type HostGentleBotsResult = Static<typeof HostGentleBotsResult>;

export const HostAgyConversation = Type.Object({
	id: Type.String({ minLength: 1, maxLength: 128 }),
	title: Type.String({ maxLength: 256 }),
	status: OptNullable(Type.String({ maxLength: 32 })),
	sizeLabel: OptNullable(Type.String({ maxLength: 32 })),
	modifiedAt: OptNullable(Type.String({ maxLength: 64 })),
});
export type HostAgyConversation = Static<typeof HostAgyConversation>;

export const HostAgyCatalog = Type.Object({
	machineId: Id,
	refresh: Type.Optional(Type.Boolean()),
});
export type HostAgyCatalog = Static<typeof HostAgyCatalog>;

export const HostAgyCatalogResult = Type.Object({
	available: Type.Boolean(),
	models: Type.Array(AgentModelInfo, { maxItems: 200 }),
	agents: Type.Array(Type.String({ maxLength: 128 }), { maxItems: 200 }),
	conversations: Type.Array(HostAgyConversation, { maxItems: 200 }),
	acpAvailable: Type.Optional(Type.Boolean()),
	serverRunning: Type.Optional(Type.Boolean()),
	error: Type.Optional(Type.String({ maxLength: 500 })),
});
export type HostAgyCatalogResult = Static<typeof HostAgyCatalogResult>;

export const HostAgyArtifact = Type.Object({
	name: Type.String({ minLength: 1, maxLength: 256 }),
	path: Type.String({ minLength: 1, maxLength: 1024 }),
	size: Type.Integer({ minimum: 0 }),
	mtimeMs: Type.Number({ minimum: 0 }),
	kind: Type.Union([Type.Literal("markdown"), Type.Literal("image"), Type.Literal("other")]),
});
export type HostAgyArtifact = Static<typeof HostAgyArtifact>;

export const HostAgyArtifacts = Type.Object({
	machineId: Id,
	conversationId: Type.String({ minLength: 1, maxLength: 128 }),
});
export type HostAgyArtifacts = Static<typeof HostAgyArtifacts>;

export const HostAgyArtifactsResult = Type.Object({
	available: Type.Boolean(),
	conversationId: Type.String({ minLength: 1, maxLength: 128 }),
	artifacts: Type.Array(HostAgyArtifact, { maxItems: 200 }),
	error: Type.Optional(Type.String({ maxLength: 500 })),
});
export type HostAgyArtifactsResult = Static<typeof HostAgyArtifactsResult>;

export const HostSummary = Type.Object({
	machineId: Id,
	hostname: Type.String(),
	roots: Type.Array(Type.String()),
	backends: OptNullable(HostBackends),
	defaultBackend: OptNullable(Type.String()),
	launchers: Type.Optional(Type.Array(Type.String())),
	defaultLauncher: OptNullable(Type.String()),
	online: Type.Boolean(),
});
export type HostSummary = Static<typeof HostSummary>;

export const HostsUpdate = Type.Object({
	upsert: Type.Array(HostSummary),
	remove: Type.Array(Id),
});
export type HostsUpdate = Static<typeof HostsUpdate>;
