import pino, { type Logger } from "pino";

const REDACT_PATHS = [
	"*.authorization",
	"*.cookie",
	"*.deviceToken",
	"*.machineToken",
	"*.pushKey",
	"*.token",
	"*.fcmToken",
	"*.apnsToken",
	"d.text",
	"d.title",
	"d.message",
	"d.answer",
	"d.push",
	"d.bodyBase64",
	"d.dataBase64",
];

export function createLogger(level = "info", destination?: pino.DestinationStream): Logger {
	return pino(
		{
			level,
			base: { app: "rp-relay" },
			timestamp: pino.stdTimeFunctions.isoTime,
			redact: { paths: REDACT_PATHS, censor: "[Redacted]" },
		},
		destination,
	);
}
