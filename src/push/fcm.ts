import { readFileSync } from "node:fs";
import type { Logger } from "pino";

export interface FcmMessage {
	token: string;
	data: Record<string, string>;
	android: { priority: "high" | "normal"; ttl: number; collapseKey: string };
}

/** Abstracción del envío FCM; inyectable en tests (`FcmSender`). */
export interface FcmSender {
	send(msg: FcmMessage): Promise<void>;
	close?(): Promise<void> | void;
}

export class FcmError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly status?: number,
	) {
		super(message);
		this.name = "FcmError";
	}
}

export const FCM_UNREGISTERED = "messaging/registration-token-not-registered";
const FCM_TIMEOUT_MS = 10_000;

export async function runFcmSend(fn: () => Promise<unknown>, timeoutMs = FCM_TIMEOUT_MS): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	let settled = false;
	const sendPromise: Promise<unknown> = Promise.resolve().then(fn);
	// Prevent unhandled rejection if the underlying SDK call settles after timeout.
	sendPromise.catch(() => {});
	const timeoutPromise = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			reject(new FcmError("messaging/timeout", "timeout al enviar FCM"));
		}, timeoutMs);
		timer.unref();
	});
	try {
		await Promise.race([sendPromise, timeoutPromise]);
		settled = true;
	} catch (e) {
		settled = true;
		if (e instanceof FcmError) throw e;
		const err = e as {
			code?: string;
			message?: string;
			status?: number;
			statusCode?: number;
			errorInfo?: { status?: number };
		};
		const status = err.status ?? err.statusCode ?? err.errorInfo?.status;
		throw new FcmError(err.code ?? "messaging/unknown", err.message ?? "error FCM", status);
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
		}
	}
}

interface FirebaseServiceAccount {
	project_id?: string;
	[key: string]: unknown;
}

interface FirebaseApp {
	name: string;
	delete?(): Promise<void> | void;
}

interface FirebaseMessaging {
	send(msg: FcmMessage): Promise<unknown>;
}

interface FirebaseAdminModule {
	apps?: Array<FirebaseApp | null | undefined>;
	credential: { cert(serviceAccount: FirebaseServiceAccount): unknown };
	initializeApp(options: { credential: unknown }, name: string): FirebaseApp;
	messaging(app: FirebaseApp): FirebaseMessaging;
	default?: FirebaseAdminModule;
}

/** Envío real con `firebase-admin` (dependencia opcional, FCM HTTP v1). */
export async function createFirebaseSender(serviceAccountFile: string, log: Logger): Promise<FcmSender> {
	const sa = JSON.parse(readFileSync(serviceAccountFile, "utf8")) as FirebaseServiceAccount;
	let admin: FirebaseAdminModule;
	try {
		admin = (await import("firebase-admin")) as unknown as FirebaseAdminModule;
	} catch (e) {
		throw new Error(
			`firebase-admin no está instalado (${(e as Error).message}); instálalo o quita "fcm" de la configuración`,
		);
	}
	const mod = admin.default ?? admin;
	const appName = `rp-relay-${sa.project_id ?? "default"}`;
	const existing = Array.isArray(mod.apps) ? mod.apps.find((a) => a?.name === appName) : undefined;
	const app = existing ?? mod.initializeApp({ credential: mod.credential.cert(sa) }, appName);
	const messaging = mod.messaging(app);
	log.info({ project: sa.project_id }, "FCM habilitado");
	let closed = false;
	return {
		async send(msg) {
			await runFcmSend(
				() =>
					messaging.send({
						token: msg.token,
						data: msg.data,
						android: { priority: msg.android.priority, ttl: msg.android.ttl, collapseKey: msg.android.collapseKey },
					}),
				FCM_TIMEOUT_MS,
			);
		},
		async close() {
			if (closed) return;
			closed = true;
			await app.delete?.();
		},
	};
}
