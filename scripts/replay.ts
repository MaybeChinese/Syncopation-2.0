// scripts/replay.ts — replays a timestamped transcript through the live engine (predict.ts), with audio off.
//
//   npm run replay                                  tests/fixtures/story1.txt against public/library.json, live Claude
//   CLAUDE_MOCK=tests/fixtures/claude-mock.json npm run replay      offline, canned Claude answers
//   npm run replay -- --demo                        the built-in demo library instead of public/library.json
//   npm run replay -- --story <file> --library <library.json> --rate 2 --setup <setup.json> --quiet
//   npm run replay -- --trace                       also one JSON line per partial transcript the engine receives (eval latency)
//
// Each sentence goes through the same path as `npm run type -- --stream`: partial transcripts word by word
// (instant + early paths), then the final sentence (decide + arbiter paths, Claude's background prediction).
// Nothing is scraped or generated (SYNC_NO_SCRAPE=1) and nothing is played (SYNC_AUDIO=off).
//
// stdout: one JSON line per fire {sentenceIdx, word, soundId, path, msSinceStart}, then a summary (and, with --json,
//         the summary as one final JSON line). The engine's own log goes to stderr (hide it with 2>/dev/null or --quiet).
// Exit code: 0 = ran to the end; 1 = crashed, or the engine reported an internal error; 2 = bad arguments / story file.

import { existsSync, readFileSync } from "node:fs";

type Line = { idx: number; t: number; text: string; moments: string[] };
type Fire = { sentenceIdx: number; word: string; soundId: string; path: string; msSinceStart: number };

const args = process.argv.slice(2);
const opt = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const has = (name: string) => args.includes(`--${name}`);
const storyFile = opt("story") ?? "tests/fixtures/story1.txt";
const libraryFile = has("demo") ? "__demo_library__" : opt("library") ?? "public/library.json"; // a missing file = the built-in demo library
const rate = Number(opt("rate") ?? 1) || 1; // 2 = twice as fast as the timestamps
const quiet = has("quiet");
const setupFile = opt("setup");

const out = (s: string) => process.stdout.write(s + "\n");
const fail = (code: number, msg: string): never => { process.stderr.write(`[replay] ${msg}\n`); process.exit(code); };

function parseStory(file: string): Line[] {
  if (!existsSync(file)) fail(2, `story file not found: ${file}`);
  const lines: Line[] = [];
  for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || l.startsWith("#")) continue;
    const m = l.match(/^\[(\d+):(\d+(?:\.\d+)?)\]\s*(?:\{([^}]*)\}\s*)?(.+)$/);
    if (!m) fail(2, `bad story line (expected "[mm:ss.s] {moments} text"): ${l}`);
    lines.push({ idx: lines.length, t: Number(m![1]) * 60 + Number(m![2]), moments: (m![3] ?? "").split(",").map(s => s.trim()).filter(Boolean), text: m![4].trim() });
  }
  if (!lines.length) fail(2, `no sentences in ${file}`);
  return lines;
}

async function run(): Promise<number> {
  const story = parseStory(storyFile);
  // predict.ts reads these at import time
  process.env.SYNC_AUDIO = "off";
  process.env.SYNC_NO_SCRAPE = "1";
  process.argv = [process.argv[0], process.argv[1], "--library", libraryFile, ...(has("verbose") ? ["--verbose"] : [])];

  // the engine logs to stderr (or nowhere with --quiet); stdout carries only fires + summary
  const toErr = (...a: any[]) => { if (!quiet) process.stderr.write(a.map(x => (typeof x === "string" ? x : JSON.stringify(x))).join(" ") + "\n"); };
  const errors: string[] = [];
  const origError = console.error.bind(console);
  console.log = toErr; console.info = toErr; console.warn = toErr;
  console.table = (d: any) => toErr(JSON.stringify(d));
  console.error = (...a: any[]) => { const s = a.map(x => (typeof x === "string" ? x : x instanceof Error ? x.stack ?? x.message : JSON.stringify(x))).join(" "); errors.push(s); if (!quiet) origError(s); else if (/^\s*(\[claude\]|!!|\[prep\]|\[embedder\])/.test(s)) origError(s); };

  const { engine } = await import("../predict");
  const { claudeStats, isClaudeMocked } = await import("../lib/claude");
  const mode = isClaudeMocked() ? `mock (${process.env.CLAUDE_MOCK})` : "live";

  const preset = setupFile ? JSON.parse(readFileSync(setupFile, "utf8")) : {
    summary: "A spooky campfire story about two friends exploring an abandoned house on a stormy night. Slow build, one big scare at the end.",
    keywords: ["door", "storm", "footsteps", "stairs", "ghost"], tone: "eerie, slow build, one big scare", density: "normal",
    minutes: Math.max(1, Math.ceil((story[story.length - 1].t + 6) / 60 / rate)),
  };
  engine.applyPreset(preset);
  const t0 = Date.now();
  await engine.startup();
  const startupMs = Date.now() - t0;

  const fires: Fire[] = [];
  let feeding = -1, startedAt = 0;
  engine.onFire(e => {
    // which sentence fired it: the one whose text this partial / final transcript is (a prefix of)
    const owner = [...story].reverse().find(l => l.idx <= Math.max(feeding, 0) && (l.text === e.text || l.text.startsWith(e.text))) ?? story[Math.max(feeding, 0)];
    const f: Fire = { sentenceIdx: owner.idx, word: e.word, soundId: e.soundId, path: e.path, msSinceStart: e.at - startedAt };
    fires.push(f);
    out(JSON.stringify(f));
  });

  // --trace: when each partial transcript reached the engine (scripts/eval.ts measures cue word → fire from these)
  if (has("trace")) (engine as any).onHeard?.((text: string, final: boolean, at: number) => {
    if (!final) out(JSON.stringify({ heard: text, sentenceIdx: Math.max(feeding, 0), msSinceStart: at - startedAt }));
  });
  engine.start();
  startedAt = Date.now();
  for (const l of story) {
    const due = startedAt + (l.t * 1000) / rate;
    if (due > Date.now()) await new Promise(r => setTimeout(r, due - Date.now()));
    feeding = l.idx;
    const next = story[l.idx + 1];
    const words = l.text.split(/\s+/).length;
    const span = next ? ((next.t - l.t) * 1000) / rate : 4000 / rate;
    engine.streamLine(l.text, Math.max(20, Math.min(250 / rate, span / (words + 2))));
  }
  await engine.drain(); // every sentence handled, every background Claude reply landed
  engine.saveWeights(); // like /end: only writes weights.learned.json with LEARN_PERSIST=1
  engine.saveLibraryStats(); // like /end: planned / fired / hindsight / learned phrases back into the master library (SYNC_MASTER=off: nothing)
  const totalMs = Date.now() - startedAt;

  // ---- summary ----
  const firstMoment = story.find(l => l.moments.length);
  const first = fires[0];
  const byPath: Record<string, number> = {};
  for (const f of fires) byPath[f.path] = (byPath[f.path] ?? 0) + 1;
  const claudeErrors = errors.filter(e => /^\s*\[claude\]/.test(e));
  const lib = engine.library();
  out("");
  out("──── replay summary ────");
  out(`story ${storyFile} (${story.length} sentences, ${story.filter(l => l.moments.length).length} with sound moments) | library ${lib.file} (${lib.sounds} sounds; effects: ${lib.cues.join(", ")})`);
  out(`claude ${mode}: ${claudeStats.calls} calls, ${claudeStats.failures} failed, ${claudeStats.attempts} attempts (${Object.entries(claudeStats.byLabel).map(([k, v]) => `${k} ${v}`).join(", ")}) | startup ${startupMs} ms | replay ${totalMs} ms`);
  out(`fires: ${fires.length} (${Object.entries(byPath).map(([k, v]) => `${k} ${v}`).join(", ") || "none"})`);
  out(`first fire: ${first ? `sentence ${first.sentenceIdx}, ${first.soundId} on "${first.word}" via ${first.path} at ${first.msSinceStart} ms` : "NONE"}`);
  out(`first sentence with a sound moment: ${firstMoment ? `${firstMoment.idx} {${firstMoment.moments.join(", ")}}` : "none marked"} → ${first && firstMoment ? (first.sentenceIdx === firstMoment.idx ? "LATCHED on it" : first.sentenceIdx < firstMoment.idx ? "fired EARLIER than it" : "MISSED it (latched later)") : "-"}`);
  for (const l of story) {
    const fs = fires.filter(f => f.sentenceIdx === l.idx);
    out(`  [${String(l.idx).padStart(2)}] ${(l.moments.length ? `{${l.moments.join(", ")}}` : "").padEnd(14)} ${(fs.map(f => `${f.soundId}/${f.path}`).join(" + ") || "·").padEnd(28)} ${l.text.slice(0, 60)}`);
  }
  if (claudeErrors.length) out(`claude errors logged: ${claudeErrors.length} (first: ${claudeErrors[0].trim().slice(0, 140)})`);
  const engineErrors = engine.errors();
  if (engineErrors) out(`ENGINE ERRORS: ${engineErrors} (see stderr)`);
  if (has("json")) out(JSON.stringify({ summary: { mode, sentences: story.length, fires: fires.length, byPath, first: first ?? null, firstMomentIdx: firstMoment?.idx ?? null, claude: claudeStats, engineErrors } }));
  return engineErrors ? 1 : 0;
}

process.on("unhandledRejection", e => { process.stderr.write(`[replay] CRASH (unhandled rejection): ${(e as Error)?.stack ?? e}\n`); process.exit(1); });
process.on("uncaughtException", e => { process.stderr.write(`[replay] CRASH: ${e?.stack ?? e}\n`); process.exit(1); });
run().then(code => process.exit(code), e => { process.stderr.write(`[replay] CRASH: ${(e as Error)?.stack ?? e}\n`); process.exit(1); });
