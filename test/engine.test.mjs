import assert from "node:assert/strict";
import { test } from "node:test";
import { createWhisperEngine, pcm16ToWav, toBase64 } from "../dist/main.js";

const session = (signal = new AbortController().signal) => ({ language: "vi", sampleRate: 16000, signal });

test("pcm16ToWav copies Int16Array bytes (including offset views) behind a 16 kHz mono header", () => {
	const offsetView = new Int16Array(new Int16Array([9, 9, 500, -500]).buffer, 4, 2);
	const wav = pcm16ToWav([new Int16Array([32767, -32768]), offsetView]);
	const view = new DataView(wav);
	assert.equal(String.fromCharCode(...new Uint8Array(wav, 0, 4)), "RIFF");
	assert.equal(view.getUint32(24, true), 16000);
	assert.equal(view.getUint16(22, true), 1);
	assert.equal(view.getUint32(40, true), 8);
	assert.deepEqual([...new Int16Array(wav, 44)], [32767, -32768, 500, -500]);
});

test("a short dictation is one transcribe call on finish, with the app language", async () => {
	const calls = [];
	const engine = createWhisperEngine(async (operation, input) => { calls.push({ operation, input }); return { text: " xin chào " }; });
	const run = engine.start(session());
	run.push(new Int16Array([1, 2]));
	run.push(new Int16Array([3]));
	assert.equal(calls.length, 0, "nothing is sent while talking");
	assert.equal(await run.finish(), "xin chào");
	assert.equal(calls.length, 1);
	assert.equal(calls[0].operation, "transcribe");
	assert.equal(calls[0].input.language, "vi");
	const wav = Buffer.from(calls[0].input.audio, "base64");
	assert.deepEqual([...new Int16Array(wav.buffer, wav.byteOffset + 44, 3)], [1, 2, 3]);
	assert.equal(toBase64(new Uint8Array([1, 2, 3]).buffer), "AQID");
});

test("long dictations are sent in 4-minute chunks and joined in order", async () => {
	const sent = [];
	const engine = createWhisperEngine(async (_operation, input) => { sent.push(input.audio.length); return { text: `part${sent.length}` }; });
	const run = engine.start(session());
	const frame = new Int16Array(16000); // one second
	for (let i = 0; i < 4 * 60 + 5; i++) run.push(frame);
	assert.equal(sent.length, 1, "the first 4 minutes went out while still talking");
	assert.equal(await run.finish(), "part1 part2");
	assert.equal(sent.length, 2);
});

test("finish() rejects with the backend's error; an aborted run returns nothing", async () => {
	const failing = createWhisperEngine(async () => { throw new Error("Whisper server unreachable at http://127.0.0.1:8080/inference"); });
	const run = failing.start(session());
	run.push(new Int16Array([1]));
	await assert.rejects(run.finish(), /unreachable/);

	const controller = new AbortController();
	const engine = createWhisperEngine(async () => ({ text: "late" }));
	const aborted = engine.start(session(controller.signal));
	aborted.push(new Int16Array([1]));
	controller.abort();
	assert.equal(await aborted.finish(), "");
});

test("an empty recording sends nothing", async () => {
	let calls = 0;
	const engine = createWhisperEngine(async () => { calls++; return { text: "x" }; });
	assert.equal(await engine.start(session()).finish(), "");
	assert.equal(calls, 0);
});
