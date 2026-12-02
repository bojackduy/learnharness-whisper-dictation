// Whisper dictation: the browser side. Registers a LearnHarness dictation
// engine and a settings page. Audio arrives as 16 kHz mono Int16 frames; it is
// wrapped in WAV and sent to this plugin's backend, which calls the server.

const SAMPLE_RATE = 16000;
/** Long dictations are sent in chunks while still talking (bounded requests,
 *  shorter wait at stop). A normal dictation is one request on stop. */
const CHUNK_BYTES = 4 * 60 * SAMPLE_RATE * 2;

/** Wrap 16-bit little-endian mono PCM frames in a WAV file. Copies BYTES
 *  (frames are Int16Array views), never element values. */
export function pcm16ToWav(frames, sampleRate = SAMPLE_RATE) {
	const dataBytes = frames.reduce((sum, frame) => sum + frame.byteLength, 0);
	const out = new ArrayBuffer(44 + dataBytes);
	const view = new DataView(out);
	const ascii = (offset, text) => { for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i)); };
	ascii(0, "RIFF"); view.setUint32(4, 36 + dataBytes, true); ascii(8, "WAVE");
	ascii(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
	view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
	ascii(36, "data"); view.setUint32(40, dataBytes, true);
	const bytes = new Uint8Array(out);
	let offset = 44;
	for (const frame of frames) {
		bytes.set(new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength), offset);
		offset += frame.byteLength;
	}
	return out;
}

/** Base64 for ctx.call (JSON only), in slices to stay within argument limits. */
export function toBase64(buffer) {
	const bytes = new Uint8Array(buffer);
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}

/** The engine, separated from ctx registration for tests. */
export function createWhisperEngine(call) {
	return {
		id: "whisper",
		label: "Whisper (self-hosted)",
		start({ language, sampleRate, signal }) {
			let frames = [];
			let bytes = 0;
			const chunks = [];
			const send = () => {
				if (!bytes) return;
				const audio = toBase64(pcm16ToWav(frames, sampleRate));
				frames = []; bytes = 0;
				const pending = call("transcribe", { audio, language });
				pending.catch(() => {}); // surfaced by finish(); never unhandled
				chunks.push(pending);
			};
			return {
				push(frame) {
					if (signal.aborted) return;
					frames.push(frame);
					bytes += frame.byteLength;
					if (bytes >= CHUNK_BYTES) send();
				},
				async finish() {
					send();
					const results = await Promise.all(chunks);
					if (signal.aborted) return "";
					return results.map((result) => (result && typeof result.text === "string" ? result.text.trim() : "")).filter(Boolean).join(" ");
				},
			};
		},
	};
}

const TYPE_OPTIONS = [
	{ value: "whisper-cpp", label: "whisper.cpp server" },
	{ value: "openai", label: "OpenAI-compatible" },
];

export function activate(ctx) {
	if (typeof ctx.registerDictationEngine !== "function") {
		throw new Error("This LearnHarness version cannot use plugin dictation engines yet");
	}
	ctx.cleanup(ctx.registerDictationEngine(createWhisperEngine((operation, input) => ctx.call(operation, input))));

	let current = { type: "whisper-cpp", url: "", model: "", apiKey: "" };
	const save = async (patch) => {
		current = await ctx.call("settings.set", patch);
		handle.update({ rows: rows() });
	};
	const rows = () => [
		{ key: "type", label: "Server type", type: "dropdown", value: current.type, options: TYPE_OPTIONS,
			description: "whisper.cpp's built-in server, or any server with an OpenAI-style /v1/audio/transcriptions endpoint.",
			onChange: (type) => save({ type }) },
		{ key: "url", label: "Transcription URL", type: "text", value: current.url,
			description: current.type === "whisper-cpp" ? "For example http://127.0.0.1:8080/inference" : "For example http://127.0.0.1:8000/v1/audio/transcriptions",
			validate: (url) => (/^https?:\/\/\S+$/.test(url.trim()) ? undefined : "Enter a full http(s) URL"),
			onChange: (url) => save({ url }) },
		{ key: "model", label: "Model", type: "text", value: current.model,
			description: current.type === "openai" ? "Required, for example whisper-large-v3-turbo." : "Not used by whisper.cpp (it uses the model it was started with).",
			onChange: (model) => save({ model }) },
		{ key: "apiKey", label: "API key", type: "text", value: current.apiKey,
			description: "Optional bearer token, only for servers or proxies that check one. Stored in this plugin's private data folder.",
			onChange: (apiKey) => save({ apiKey }) },
	];
	const handle = ctx.registerSettings({ rows: rows() });
	ctx.call("settings.get").then((settings) => {
		current = settings;
		if (!ctx.signal.aborted) handle.update({ rows: rows() });
	}).catch(() => {});
}
