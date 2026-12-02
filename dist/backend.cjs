// Whisper dictation: settings and the transcription proxy (Node, CommonJS).
// The browser module sends base64 WAV through ctx.call("transcribe"); this side
// forwards it to the configured server so the key never reaches the browser.
const fs = require("node:fs");
const path = require("node:path");

const SERVER_TYPES = ["whisper-cpp", "openai"];
const DEFAULTS = { type: "whisper-cpp", url: "http://127.0.0.1:8080/inference", model: "", apiKey: "" };
/** One chunk is at most ~4 minutes of 16 kHz mono PCM (~7.7 MB); allow headroom. */
const MAX_AUDIO_BYTES = 12 * 1024 * 1024;
const TIMEOUT_MS = 180_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;

function normalizeUrl(value) {
	if (typeof value !== "string") return null;
	let url;
	try { url = new URL(value.trim()); } catch { return null; }
	if (url.protocol !== "http:" && url.protocol !== "https:") return null;
	if (url.username || url.password || url.hash) return null;
	return url.toString();
}

/** App language → Whisper's plain ISO-639-1 code; null = detect automatically. */
function isoLanguage(language) {
	if (typeof language !== "string" || !language || language === "multi") return null;
	return language.split("-")[0].toLowerCase();
}

function mask(key) {
	return key ? `•••• ${key.slice(-4)}` : "";
}

/** Build the request for one server type. Exported for tests. */
function buildForm(settings, audio, language) {
	const form = new FormData();
	form.append("file", new Blob([audio], { type: "audio/wav" }), "dictation.wav");
	form.append("response_format", "json");
	const iso = isoLanguage(language);
	if (settings.type === "whisper-cpp") {
		// whisper.cpp falls back to its startup language (English by default)
		// unless told to detect, so Multilingual must say "auto".
		form.append("language", iso ?? "auto");
	} else {
		// OpenAI-style APIs require a model and reject "auto": omit the language.
		form.append("model", settings.model);
		if (iso) form.append("language", iso);
	}
	return form;
}

function describeError(parsed, body) {
	if (parsed && typeof parsed.error === "string") return parsed.error;
	if (parsed && parsed.error && typeof parsed.error.message === "string") return parsed.error.message;
	if (parsed && typeof parsed.message === "string") return parsed.message;
	return (body || "").slice(0, 200);
}

async function readBounded(res) {
	const reader = res.body && res.body.getReader();
	if (!reader) return "";
	const chunks = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > MAX_RESPONSE_BYTES) { await reader.cancel().catch(() => {}); throw new Error("Whisper server response is too large"); }
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString("utf8");
}

exports.buildForm = buildForm;
exports.isoLanguage = isoLanguage;

exports.activate = (ctx) => {
	const file = path.join(ctx.dataDirectory, "settings.json");

	function load() {
		try {
			const raw = JSON.parse(fs.readFileSync(file, "utf8"));
			return {
				type: SERVER_TYPES.includes(raw.type) ? raw.type : DEFAULTS.type,
				url: normalizeUrl(raw.url) ?? DEFAULTS.url,
				model: typeof raw.model === "string" ? raw.model : "",
				apiKey: typeof raw.apiKey === "string" ? raw.apiKey : "",
			};
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
			return { ...DEFAULTS };
		}
	}
	function save(settings) {
		fs.mkdirSync(ctx.dataDirectory, { recursive: true });
		fs.writeFileSync(file + ".tmp", JSON.stringify(settings, null, "\t"), { mode: 0o600 });
		fs.renameSync(file + ".tmp", file);
	}
	const view = (settings) => ({ type: settings.type, url: settings.url, model: settings.model, apiKey: mask(settings.apiKey) });

	ctx.handle("settings.get", () => view(load()));

	ctx.handle("settings.set", (input) => {
		if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected a settings object");
		const next = load();
		if (input.type !== undefined) {
			if (!SERVER_TYPES.includes(input.type)) throw new Error("Unknown server type");
			next.type = input.type;
		}
		if (input.url !== undefined) {
			const url = normalizeUrl(input.url);
			if (!url) throw new Error("Enter a full http(s) URL without credentials or #fragment");
			next.url = url;
		}
		if (input.model !== undefined) {
			if (typeof input.model !== "string" || input.model.length > 200 || /[\u0000-\u001f\u007f]/.test(input.model)) throw new Error("Invalid model name");
			next.model = input.model.trim();
		}
		// The masked value coming back unchanged keeps the saved key.
		if (input.apiKey !== undefined && input.apiKey !== mask(next.apiKey)) {
			if (typeof input.apiKey !== "string" || /\s/.test(input.apiKey.trim())) throw new Error("The key must not contain spaces");
			next.apiKey = input.apiKey.trim();
		}
		save(next);
		return view(next);
	});

	ctx.handle("transcribe", async (input) => {
		if (!input || typeof input.audio !== "string") throw new Error("Expected base64 audio");
		const audio = Buffer.from(input.audio, "base64");
		if (audio.byteLength === 0) return { text: "" };
		if (audio.byteLength > MAX_AUDIO_BYTES) throw new Error("Audio chunk is too large");
		const settings = load();
		if (settings.type === "openai" && !settings.model) throw new Error("Set a model in Whisper dictation settings (OpenAI-compatible servers need one)");
		const headers = settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {};
		let res;
		try {
			res = await fetch(settings.url, {
				method: "POST", headers, body: buildForm(settings, audio, input.language),
				redirect: "error", // never forward audio or the key to another host
				signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(TIMEOUT_MS)]),
			});
		} catch (error) {
			if (error && error.name === "TimeoutError") throw new Error("Whisper server timed out");
			throw new Error(`Whisper server unreachable at ${settings.url}`);
		}
		const body = await readBounded(res);
		let parsed = null;
		try { parsed = JSON.parse(body); } catch { parsed = null; }
		if (!res.ok || (parsed && parsed.error)) {
			const detail = describeError(parsed, body);
			throw new Error(`Whisper failed (${res.status})${detail ? `: ${detail}` : ""}`);
		}
		if (!parsed || typeof parsed.text !== "string") throw new Error("Whisper returned no transcript");
		return { text: parsed.text.trim() };
	});
};
