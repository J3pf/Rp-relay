import { type Static, Type } from "@sinclair/typebox";
import { Danger, Id, OptNullable, PromptCategory, PromptKind } from "./common.js";
import { Sealed, SealedText } from "./e2e.js";

export const PushKind = Type.Union([
	Type.Literal("prompt"),
	Type.Literal("cancel"),
	Type.Literal("settled"),
	Type.Literal("error"),
	Type.Literal("terminal_wait"),
	Type.Literal("test"),
]);
export type PushKind = Static<typeof PushKind>;

/** Cuerpo (descifrado) de `k=prompt` (PROTOCOLO §8.1). */
export const PushPromptBody = Type.Object({
	pushId: Type.Optional(Id),
	promptId: Id,
	agentId: Id,
	agentLabel: Type.String(),
	machineId: Id,
	machineName: Type.String(),
	machineContext: Type.String(),
	kind: PromptKind,
	category: PromptCategory,
	/** Texto en claro (v1) o sellado para el dispositivo (v2, PROTOCOLO-V2 §10). */
	title: SealedText,
	message: OptNullable(Type.Union([Type.String({ maxLength: 500 }), Sealed])),
	options: Type.Array(Type.Object({ id: Type.String(), label: SealedText })),
	allowFreeText: Type.Boolean(),
	danger: Type.Optional(Danger),
	redacted: Type.Optional(Type.Boolean()),
});
export type PushPromptBody = Static<typeof PushPromptBody>;

export const PushCancelBody = Type.Object({
	pushId: Type.Optional(Id),
	promptId: Id,
});
export const PushSettledBody = Type.Object({
	pushId: Type.Optional(Id),
	agentId: Id,
	agentLabel: Type.String(),
	preview: OptNullable(Type.String()),
	machineId: Type.Optional(Id),
	machineName: Type.Optional(Type.String()),
	machineContext: Type.Optional(Type.String()),
	redacted: Type.Optional(Type.Boolean()),
});
export const PushErrorBody = Type.Object({
	pushId: Type.Optional(Id),
	agentId: Id,
	agentLabel: Type.String(),
	detail: OptNullable(Type.String()),
	machineId: Type.Optional(Id),
	machineName: Type.Optional(Type.String()),
	machineContext: Type.Optional(Type.String()),
	redacted: Type.Optional(Type.Boolean()),
});
export const PushTerminalWaitBody = Type.Object({
	pushId: Type.Optional(Id),
	agentId: Id,
	agentLabel: Type.String(),
	title: OptNullable(Type.String()),
	machineId: Type.Optional(Id),
	machineName: Type.Optional(Type.String()),
	machineContext: Type.Optional(Type.String()),
	redacted: Type.Optional(Type.Boolean()),
});
export const PushTestBody = Type.Object({
	pushId: Type.Optional(Id),
	message: Type.String(),
	relayTime: Type.Optional(Type.Number()),
});

/** Mensaje del canal directo: `push.notify` (PROTOCOLO §8). */
export const PushNotify = Type.Object({
	pushId: Id,
	k: PushKind,
	body: Type.Unknown(),
});

/** Datos FCM (todos los valores string). */
export const FcmData = Type.Object({
	v: Type.Literal("1"),
	k: PushKind,
	n: Type.String(),
	c: Type.String(),
});
export type FcmData = Static<typeof FcmData>;

/**
 * Cuerpo de push opaco (PROTOCOLO-V2 §10): la máquina sella el `PushPromptBody` completo con la clave
 * del par (dispositivo, máquina). El relay no puede leer nada de aquí; el móvil descifra al despertar.
 */
export const PushSealed = Type.Object({ pushId: Id, enc: Sealed });
export type PushSealed = Static<typeof PushSealed>;
