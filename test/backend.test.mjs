import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const backend = createRequire(import.meta.url)("../dist/backend.cjs");

// A real local HTTP server stands in for whisper.cpp / OpenAI-style servers.
let seen = [];
let reply = (res) => json(res, 200, { text: " hello \n" });
function json(res, status, body) { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); }
const server = http.createServer((req, res) => {
	const chunks = [];
	req.on("data", (c) => chunks.push(c));
	req.on("end", async () => {
		const form = await new Response(Buffer.concat(chunks), { headers: { "content-type": req.headers["content-type"] } }).formData();
		const fields = {};
		let file;
		for (const [name, value] of form) {
			if (typeof value === "string") fields[name] = value;
			else file = { name: value.name, type: value.type, bytes: (await value.arrayBuffer()).byteLength };
		}
		seen.push({ url: req.url, authorization: req.headers.authorization, fields, file });
		reply(res);
	});
});
let base = "";
let dataDirectory = "";
let handlers = {};
before(async () => {
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => {
	seen = [];
	reply = (res) => json(res, 200, { text: " hello \n" });
	dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "whisper-dictation-"));
	handlers = {};
	backend.activate({ dataDirectory, signal: new AbortController().signal, handle: (name, fn) => { handlers[name] = fn; } });
});
const audio = Buffer.from("RIFF....WAVEfake").toString("base64");

test("whisper.cpp: multipart to /inference, plain ISO language, 'auto' for Multilingual, no model", async () => {
	await handlers["settings.set"]({ type: "whisper-cpp", url: `${base}/inference` });
	assert.deepEqual(await handlers.transcribe({ audio, language: "en-US" }), { text: "hello" });
	assert.equal(seen[0].url, "/inference");
	assert.deepEqual(seen[0].fields, { response_format: "json", language: "en" });
	assert.deepEqual(seen[0].file, { name: "dictation.wav", type: "audio/wav", bytes: 16 });
	await handlers.transcribe({ audio, language: "multi" });
	assert.equal(seen[1].fields.language, "auto");
});

test("OpenAI-compatible: model required, language omitted for Multilingual, bearer key sent", async () => {
	await handlers["settings.set"]({ type: "openai", url: `${base}/v1/audio/transcriptions` });
	await assert.rejects(handlers.transcribe({ audio, language: "vi" }), /need one/);
	const view = await handlers["settings.set"]({ model: "whisper-large-v3-turbo", apiKey: "sk-test-12345678" });
	assert.equal(view.apiKey, "•••• 5678", "the key is never returned in full");
	await handlers.transcribe({ audio, language: "vi" });
	assert.deepEqual(seen[0].fields, { response_format: "json", model: "whisper-large-v3-turbo", language: "vi" });
	assert.equal(seen[0].authorization, "Bearer sk-test-12345678");
	await handlers.transcribe({ audio, language: "multi" });
	assert.equal(seen[1].fields.language, undefined, "OpenAI-style APIs reject 'auto'");
	await handlers["settings.set"]({ apiKey: view.apiKey });
	await handlers.transcribe({ audio, language: "en" });
	assert.equal(seen[2].authorization, "Bearer sk-test-12345678", "saving the masked value keeps the key");
});

test("settings persist privately and invalid input is refused", async () => {
	await handlers["settings.set"]({ url: `${base}/inference` });
	const file = path.join(dataDirectory, "settings.json");
	assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).url, `${base}/inference`);
	assert.equal(fs.statSync(file).mode & 0o777, 0o600);
	await assert.rejects(async () => handlers["settings.set"]({ url: "file:///etc/passwd" }), /http\(s\)/);
	await assert.rejects(async () => handlers["settings.set"]({ url: "http://user:pw@host/x" }), /credentials/);
	await assert.rejects(async () => handlers["settings.set"]({ type: "assemblyai" }), /Unknown server type/);
	await assert.rejects(async () => handlers["settings.set"]({ apiKey: "has space" }), /spaces/);
});

test("server errors, redirects and unreachable servers become clear errors", async () => {
	await handlers["settings.set"]({ type: "whisper-cpp", url: `${base}/inference` });
	reply = (res) => json(res, 200, { error: "failed to read WAV file" });
	await assert.rejects(handlers.transcribe({ audio, language: "en" }), /Whisper failed \(200\): failed to read WAV file/);
	reply = (res) => json(res, 500, { error: { message: "model not loaded" } });
	await assert.rejects(handlers.transcribe({ audio, language: "en" }), /\(500\): model not loaded/);
	reply = (res) => { res.writeHead(307, { location: "http://example.invalid/" }); res.end(); };
	await assert.rejects(handlers.transcribe({ audio, language: "en" }), /unreachable/);
	await handlers["settings.set"]({ url: "http://127.0.0.1:9/inference" });
	await assert.rejects(handlers.transcribe({ audio, language: "en" }), /unreachable at http:\/\/127\.0\.0\.1:9\/inference/);
	assert.deepEqual(await handlers.transcribe({ audio: "", language: "en" }), { text: "" });
});
