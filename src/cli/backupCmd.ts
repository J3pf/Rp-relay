import { parseArgs } from "node:util";
import { backupNow, listBackups, pruneBackups, restoreBackup, verifyDb } from "../backup/index.js";
import { backupsDir, dbPath, loadConfig } from "../config.js";
import { c, fmtTime, healthzProbe, openReadOnly } from "./util.js";

export async function backup(argv: string[]): Promise<void> {
	const [sub] = argv;
	if (sub === "list") {
		const config = loadConfig();
		const list = listBackups(backupsDir(config));
		for (const b of list) console.log(`${b.file}  ${fmtTime(b.mtimeMs)}  ${(b.size / 1024).toFixed(0)} KiB`);
		if (!list.length) console.log("No hay copias.");
		return;
	}
	if (sub && sub !== "now") throw new Error("uso: rp-relay backup now | list");
	const { config, repos, close } = openReadOnly();
	try {
		const f = backupNow(repos.db, backupsDir(config));
		const pruned = pruneBackups(backupsDir(config), config.backup.keepDays);
		console.log(c.green(`✓ copia creada: ${f}`) + (pruned ? c.dim(` (${pruned} antiguas eliminadas)`) : ""));
	} finally {
		close();
	}
}

/** `rp-relay restore <archivo>`: verifica `integrity_check` y reemplaza la base (relay parado). */
export async function restore(argv: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: { force: { type: "boolean" } },
	});
	const file = positionals[0];
	if (!file) throw new Error("uso: rp-relay restore <archivo.db> [--force]");
	const config = loadConfig();
	const v = verifyDb(file);
	if (!v.ok) throw new Error(`la copia no es válida: ${v.detail}`);
	console.log(c.green("✓ integrity_check: ok"));
	let live: Awaited<ReturnType<typeof healthzProbe>> = null;
	try {
		live = await healthzProbe(config);
	} catch (err) {
		if (!values.force) {
			throw new Error(
				`no se pudo verificar si el relay está detenido (${(err as Error).message}); para el servicio o usa --force`,
			);
		}
	}
	if (live && !values.force)
		throw new Error("el relay está en marcha: páralo antes de restaurar (systemctl stop rp-relay) o usa --force");
	const r = restoreBackup(file, dbPath(config), new Date(), { force: values.force });
	console.log(c.green(`✓ base restaurada en ${dbPath(config)}`));
	if (r.previous) console.log(c.dim(`  la base anterior se guardó en ${r.previous}`));
}
