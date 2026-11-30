import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileCaptions, sceneCaptions } from "../cli/lib/captions/index.mjs";
import { compileMusic, ensureMusicBeats, loadMusicGrid, prepareMusic } from "../cli/lib/audio/music.mjs";
import { encodeWav } from "../cli/lib/audio/wav.mjs";
import { synthesize } from "../cli/lib/voice/providers.mjs";
import { ttsConfig } from "../cli/lib/voice/tts.mjs";
import { compileSceneVisuals } from "../cli/lib/assets/compile.mjs";
import { requireApiKey, resolveApiKey, viaApiBase } from "../cli/lib/core/http.mjs";

test("narration defaults to the official MiMo endpoint and its dedicated key", () => {
  const voice = ttsConfig({});
  assert.equal(viaApiBase(voice.baseUrl), "https://api.xiaomimimo.com/v1");
  assert.equal(voice.model, "mimo-v2.5-tts");
  assert.equal(voice.protocol, "chat");
  assert.equal(voice.keyEnv, "MIMO_API_KEY");
});

test("MiMo credentials are scoped to the official HTTPS origin", (ctx) => {
  const saved = process.env;
  ctx.after(() => { process.env = saved; });
  process.env = { ...saved, MIMO_API_KEY: "test-mimo", MANGO_API_KEY: "test-relay",
    ONEVIDEO_KEY_HOSTS: "api.xiaomimimo.com", ONEVIDEO_API_BASE: "https://relay.example/v1" };
  const t = ttsConfig({});
  assert.equal(requireApiKey(t.keyEnv, viaApiBase(t.baseUrl)), "test-mimo");
  assert.equal(resolveApiKey(t.keyEnv, t.baseUrl + "\n"), null);
  for (const url of ["https://other.example/v1", "http://api.xiaomimimo.com/v1", "https://api.xiaomimimo.com:444/v1"]) {
    assert.throws(() => requireApiKey(t.keyEnv, url), /MIMO_API_KEY/);
  }
  delete process.env.MIMO_API_KEY;
  assert.throws(() => requireApiKey(t.keyEnv, t.baseUrl), /set MIMO_API_KEY/);
});

test("explicit relay and custom TTS endpoints keep their credential selection", () => {
  const relay = ttsConfig({ tts: { baseUrl: "https://api.mangoqwq.com/v1" } });
  assert.equal(relay.keyEnv, "MANGO_API_KEY");
  const custom = ttsConfig({ tts: { baseUrl: "https://voice.example/v1", keyEnv: "CUSTOM_TTS_KEY", protocol: "speech" } });
  assert.equal(custom.keyEnv, "CUSTOM_TTS_KEY");
  assert.equal(custom.protocol, "speech");
});

test("existing TTS projects with only a key override keep sending it to the relay", () => {
  for (const keyEnv of ["MANGO_API_KEY", "PROJECT_RELAY_KEY"]) {
    const voice = ttsConfig({ tts: { keyEnv } });
    assert.equal(voice.baseUrl, "https://api.mangoqwq.com/v1");
    assert.equal(voice.keyEnv, keyEnv);
  }
  assert.equal(ttsConfig({ tts: { keyEnv: "MIMO_API_KEY" } }).baseUrl, "https://api.xiaomimimo.com/v1");
  const explicit = ttsConfig({ tts: { baseUrl: "https://api.xiaomimimo.com/v1", keyEnv: "PROJECT_MIMO_KEY" } });
  assert.equal(explicit.keyEnv, "PROJECT_MIMO_KEY");
  assert.equal(explicit.baseUrl, "https://api.xiaomimimo.com/v1");
});

test("existing speech protocol projects keep their relay endpoint", () => {
  const voice = ttsConfig({ tts: { protocol: "speech", model: "tts-1", voice: "alloy" } });
  assert.equal(voice.baseUrl, "https://api.mangoqwq.com/v1");
  assert.equal(voice.keyEnv, "MANGO_API_KEY");
});

test("caption placement can change without changing measured narration spans", () => {
  const lines = [{ text: "你好！", start: 0.04, end: 1.2 }];
  const scene = { id: "q", from: 2, type: "quote", props: { text: "你好" }, lines };
  assert.equal(sceneCaptions(scene, lines), false);
  assert.equal(sceneCaptions({ ...scene, captions: true }, lines), true);
  const result = compileCaptions([scene], { style: "karaoke" }, {
    fps: 24,
    place(scenes, items, { fps }) {
      assert.equal(scenes[0], scene);
      assert.equal(fps, 24);
      items[0].top = true;
    },
  });
  assert.deepEqual(result, { enabled: true, style: "karaoke", items: [{ scene: "q", text: "你好！", start: 0.123, end: 1.283, top: true }] });
  assert.deepEqual(lines, [{ text: "你好！", start: 0.04, end: 1.2 }]);
});

test("TTS protocol providers normalize distinct responses to the same WAV contract", async () => {
  const wav = encodeWav({ samples: new Int16Array(80), sampleRate: 8000, channels: 1 });
  const baseUrl = "https://voice.example/v1/";
  const chat = ttsConfig({ tts: { baseUrl, protocol: "chat" } });
  const speech = ttsConfig({ tts: { baseUrl, protocol: "speech", instructions: "plain", speed: 1.1 } });
  assert.deepEqual(await synthesize("Line", chat, null, async (url, opts) => {
    assert.equal(url, "https://voice.example/v1/chat/completions");
    assert.deepEqual(opts.json.messages, [{ role: "assistant", content: "Line" }]);
    return { body: Buffer.from(JSON.stringify({ choices: [{ message: { audio: { data: wav.toString("base64") } } }] })) };
  }), wav);
  assert.deepEqual(await synthesize("Line", speech, null, async (url, opts) => {
    assert.equal(url, "https://voice.example/v1/audio/speech");
    assert.equal(opts.json.input, "Line");
    assert.equal(opts.json.instructions, "plain");
    assert.equal(opts.json.speed, 1.1);
    return { body: wav };
  }), wav);
  await assert.rejects(synthesize("Line", speech, null, async () => ({ body: Buffer.from("invalid") })), /non-WAV/);
});

test("procedural and provided music use the same track and beat-grid contract", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "onevideo-music-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = { root, p: (...parts) => join(root, ...parts), config: {}, paths: { musicDir: join(root, "public", "music") } };
  await prepareMusic(project, { duration: 1 }, {});
  const file = "music/bgm.wav";
  const grid = loadMusicGrid(root, project.config.music);
  assert.equal(grid.source, "synth:ambient");
  const opts = { root, offset: 0.5, grid, scenes: [], warnings: [] };
  const procedural = compileMusic(project.config.music, opts);
  assert.equal(procedural.src, file);
  assert.equal(procedural.credit, "OneVideo 程序化合成");

  project.config.music = { file, credit: "Licensed track" };
  await prepareMusic(project, {}, {});
  assert.deepEqual(await ensureMusicBeats(root, project.config.music), grid);
  assert.deepEqual(compileMusic(project.config.music, opts), { ...procedural, credit: "Licensed track" });
  assert.equal(compileMusic({ enabled: false }, opts), null);
  assert.deepEqual(loadMusicGrid(root, { enabled: false }), {});
  assert.deepEqual(opts.warnings, []);
});

test("each scene resolves its footage, still or generated art to the same visual asset contract", () => {
  const assetById = new Map([
    ["clip", { kind: "video", file: "assets/clip.mp4", license: "CC0" }],
    ["still", { kind: "image", file: "assets/still.jpg", license: "CC0" }],
    ["art", { kind: "image", file: "assets/art.png", license: "generated" }],
  ]);
  const ctx = { assetById, usedAssets: {}, errors: [], warnings: [] };
  const scenes = [
    [{ id: "a", type: "footage" }, { asset: "clip" }],
    [{ id: "b", type: "parallax" }, { asset: "still" }],
    [{ id: "c", type: "quote", backdrop: { asset: "art" } }, {}],
  ];
  const compiled = scenes.map(([scene, props]) => compileSceneVisuals(scene, props, [], ctx));
  assert.deepEqual(compiled.map((scene) => scene.opaque), [true, true, true]);
  assert.deepEqual(compiled[2].backdrop, { asset: "art", blur: 0, dim: 0.62, motion: "in", startFrom: 0 });
  assert.deepEqual(ctx.usedAssets, {
    clip: { kind: "video", src: "assets/clip.mp4", credit: "CC0" },
    still: { kind: "image", src: "assets/still.jpg", credit: "CC0" },
    art: { kind: "image", src: "assets/art.png", credit: null, generated: true },
  });
  assert.deepEqual(ctx.errors, []);
});
