import { type Static, Type } from "@sinclair/typebox";
import { Id, MachineQuota, Nullable, OptNullable } from "./common.js";

export const HostBackends = Type.Object({
	herdr: OptNullable(Type.String()),
	rex: OptNullable(Type.String()),
	tmux: OptNullable(Type.String()),
	wt: Type.Optional(Type.Boolean()),
	console: Type.Optional(Type.Boolean()),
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
		]),
	),
	herdrTarget: Type.Optional(HerdrTarget),
	initialPrompt: Type.Optional(Type.String()),
	sessionId: Type.Optional(Type.String()),
	worktree: Type.Optional(HostWorktreeSpec),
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
