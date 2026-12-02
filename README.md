# Whisper dictation for LearnHarness

A LearnHarness community plugin that adds a **Whisper (self-hosted)** dictation engine.
Speech goes to your own server instead of Deepgram:

- **whisper.cpp server** (`whisper-server`, endpoint `/inference`)
- any **OpenAI-compatible** `/v1/audio/transcriptions` endpoint (speaches,
  faster-whisper-server, LocalAI, Groq, OpenAI, or a router in front of them)

Requires a LearnHarness build with plugin dictation engines
(`ctx.registerDictationEngine`). Older versions report that the plugin cannot load.

## Install

From this folder, using the installer in a LearnHarness checkout:

```sh
node /path/to/learnharness/scripts/install-plugin-local.mjs "<plugins directory>"
```

The plugins directory is shown under **Settings → Community plugins** (normally
`<learning data>/plugins`). Then:

1. **Settings → Community plugins**: refresh and enable **Whisper dictation**.
2. Open its settings (gear icon): choose the server type and enter the full URL,
   e.g. `http://127.0.0.1:8080/inference` for whisper.cpp. OpenAI-compatible servers
   also need a **model** (e.g. `whisper-large-v3-turbo`). The API key is optional.
3. **Settings → Providers → Dictation → Engine**: choose **Whisper (self-hosted)**.

## How it works

- LearnHarness records 16 kHz mono audio and hands it to the plugin. On Stop, the
  plugin wraps it in a WAV file and sends it to its own backend (`ctx.call`), which
  forwards it to your server. The key stays server-side.
- Dictations longer than 4 minutes are sent in 4-minute pieces while you are still
  talking and joined in order. Words exactly at a piece boundary may be less accurate.
- Language: the app's code is sent as a plain ISO code (`en-US` becomes `en`).
  For **Multilingual**, whisper.cpp gets `language=auto`; OpenAI-style servers get no
  language field (they reject `auto`).
- Redirects are not followed. Each request times out after 3 minutes.
- Settings, including the key, are stored in the plugin's private data folder
  (`<plugins directory>/whisper-dictation/data/settings.json`, mode 600). The settings
  page only shows the last four characters of the key.

## Develop

No build step and no dependencies: `dist/` is the plugin. Run the tests with:

```sh
npm test
```
