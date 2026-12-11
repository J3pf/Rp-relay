import type { Logger } from "pino";
import { type Config, parseConfig } from "./config.js";
import { Relay } from "./relay.js";
import { createLogger } from "./util/log.js";

export interface EmbeddedOptions {
	dataDir: string;
	publicUrl?: string;
	relayName?: string;
	host?: string;
	port?: number;
	logLevel?: string;
	log?: Logger;
}

export interface EmbeddedHandle {
	relay: Relay;
	config: Config;
	baseUrl: string;
	publicUrl: string;
	port: number;
	stop(): Promise<void>;
}

export async function startEmbedded(opts: EmbeddedOptions): Promise<EmbeddedHandle> {
	const port = opts.port ?? 0;
	const config = parseConfig(
		{
			profile: "single-host",
			dataDir: opts.dataDir,
			relayName: opts.relayName ?? "rp-host",
			logLevel: opts.logLevel ?? "info",
			publicUrl: opts.publicUrl ?? `http://127.0.0.1:${port}`,
			listen: { host: opts.host ?? "127.0.0.1", port },
			backup: { enabled: false },
		},
		{},
	);
	const relay = await Relay.create({ config, log: opts.log ?? createLogger(config.logLevel) });
	try {
		await relay.start();
	} catch (err) {
		await relay.stop().catch(() => {});
		throw err;
	}

	if (opts.publicUrl === undefined) config.publicUrl = relay.baseUrl;
	let stopping: Promise<void> | undefined;

	return {
		relay,
		config,
		baseUrl: relay.baseUrl,
		publicUrl: config.publicUrl,
		port: relay.address.port,
		stop: () => (stopping ??= relay.stop()),
	};
}
