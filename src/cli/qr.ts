import qrcode from "qrcode-terminal";

/** `rp-relay qr <texto>`: pinta en el terminal el QR de cualquier texto (lo usa el modo directo). */
export async function qr(argv: string[]): Promise<void> {
	const text = argv.join(" ").trim();
	if (!text) {
		console.error("uso: rp-relay qr <texto>");
		process.exitCode = 1;
		return;
	}
	await new Promise<void>((resolve) =>
		qrcode.generate(text, { small: true }, (out: string) => {
			console.log(out);
			resolve();
		}),
	);
}
