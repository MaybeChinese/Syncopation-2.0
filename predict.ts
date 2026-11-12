// predict.ts — Syncopation prediction model, one file.
//
//   npx tsx predict.ts           live mic → stt.ts (speech-to-text) → this prediction model
//   npx tsx predict.ts --type    type lines instead of speaking (no mic / STT key needed)
//   --type --stream              replays typed lines word by word, to test early firing
//   /test 80                     label what you say next (e.g. 80% related to the summary) → scored per label at /end
//   --speed 10                   testing only: the clock runs 10x faster, so a short test covers a whole talk
//
// Everything a UI would do happens in the console: setup questions at the start, then /commands
// while you talk (/help lists them).
// Needs ANTHROPIC_API_KEY in the environment. Stage 1 (sound search) is hardcoded below.

import * as readline from "node:readline";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { listen, setKeyterms } from "./stt"; // live voice → text lives in stt.ts
import { createMonitor, type Found } from "./monitor";
import * as mixer from "./mixer"; // browser mixer with afplay fallback (player.ts)
import { stopAll, playerName, startMixer, waitForBrowser, pickCompatible, setMixLogger, soundProfile } from "./mixer";
import { expandLibrary, finishLibrary } from "./scripts/buildLibrary"; // extra scraping rounds while the talk is running
import { providerStatus } from "./convex/lib/pipeline";
import { callClaude, callTool, callToolStream, streamedArrayItems, logClaudeError, describeClaudeError, ClaudeError, isClaudeMocked, rateLimitedLog } from "./lib/claude";
import { getSubscription } from "./convex/lib/providers/elevenlabs";
import { FEATS, DEFAULT_TAU, DEFAULT_PARAMS, parseWeights, score as rankScore, toX, breakdown, negatedBefore, irrealisBefore, hypotheticalBefore, fitsExcludes, eventVerbIn, type Features } from "./lib/ranker";
import { EmbedCache, soundText, dot } from "./lib/semantic";
import { addWanted, copyToSession, loadIndex, masterEnabled, recordRun, scanText, sessionCovers, setMasterEmbedder, slugify, type RunUpdate } from "./lib/masterLibrary";
import { appendToLibrary } from "./scripts/buildLibrary";

// SYNC_AUDIO=off (the replay harness): every sound decision still runs, nothing is sent to a speaker
const AUDIO_OFF = process.env.SYNC_AUDIO === "off";
const playOnce: typeof mixer.playOnce = (...a) => (AUDIO_OFF ? false : mixer.playOnce(...a));
const setLoop: typeof mixer.setLoop = (...a) => { if (!AUDIO_OFF) mixer.setLoop(...a); };
const setLevel: typeof mixer.setLevel = (...a) => { if (!AUDIO_OFF) mixer.setLevel(...a); };
const duck: typeof mixer.duck = (...a) => { if (!AUDIO_OFF) mixer.duck(...a); };
const preload: typeof mixer.preload = (...a) => (AUDIO_OFF ? [] : mixer.preload(...a));
const setSpace: typeof mixer.setSpace = (...a) => { if (!AUDIO_OFF) mixer.setSpace(...a); };
// SYNC_NO_SCRAPE=1 (the replay harness): no live scraping, batch 2 or monitor fetches (no Freesound / ElevenLabs traffic)
const NO_SCRAPE = process.env.SYNC_NO_SCRAPE === "1";
// SYNC_PLAN_LIMITS=off (scripts/eval.ts): the talk plan's per-part budget and min gap never block a sound, so the eval
// measures the ranking, not the planner. It lifts the "stingers saved for later" rule too (planBlocks).
const PLAN_LIMITS_OFF = process.env.SYNC_PLAN_LIMITS === "off";
// Claude deadlines (whole call, retries included): the background calls get 8 s, the arbiter keeps its 3 s
const PREP_TIMEOUT_MS = 8000, PREDICT_TIMEOUT_MS = 8000, PLAN_TIMEOUT_MS = 8000, ARBITER_TIMEOUT_MS = 3000;

// =====================================================================
// 1. TALK + SOUND LIBRARY
//    Nothing below is tied to one story. STORY values are only defaults for the setup questions.
//    The library comes from library.json (stage 1 output, see library.example.json) or --library <file>;
//    the built-in demo library is used only when no file exists.
//    At startup Claude "reads" the library once and writes trigger phrases for every sound, so any
//    library from the sound search works without hand-written tags.
// =====================================================================
const STORY = {
  summary: "A spooky campfire story about two friends exploring an abandoned house on a stormy night. Slow build, one big scare at the end.",
  keywords: ["door", "storm", "footsteps", "stairs", "ghost"],
  tone: "eerie, slow build, one big scare",
  moods: ["calm", "uneasy", "tense", "terror"],
  density: "normal" as "subtle" | "normal" | "expressive",
};

type Sound = {
  id: string; role: "sfx" | "stinger" | "ambience" | "music"; tags: string[]; intensity: number;
  label?: string; mood?: string; setting?: string; description?: string; files?: string[]; // audio variants on disk (scraper output)
  instant?: string[] // phrases that NAME the sound or its action ("dog barks", "gunshot"): safe to fire the moment they are heard
  emphasis?: number // STORY WEIGHT 0 = incidental .. 1 = pivotal (not loudness: the scene decides how it is mixed)
  softness?: number // the sound's own character: 0 = sharp transient .. 1 = gentle, diffuse
  lengthS?: number // planner: how long the sound should last (the clip is trimmed to about this at playback)
  attack?: number // planner: 0 = instant onset .. 1 = slow swell in
  tail?: number // planner: 0 = clean cut .. 1 = long lingering fade out
  masterId?: string // the master-library entry this sound is (lib/masterLibrary.ts): end-of-run stats go back to it
  learned?: string[] // phrases that fired it in earlier runs (master learnedPhrases), added to its instant phrases on load
};
const fileOf = (s?: Sound) => (s?.files?.length ? s.files[Math.floor(Math.random() * s.files.length)] : undefined);
// Looping beds go through player.ts; a layer with no audio file (e.g. no ambience scraped) is left alone
function startBed(name: "music" | "ambience", s?: Sound) {
  const file = name === "music" && s?.files?.length ? pickCompatible(s.files) : fileOf(s);
  if (file) setLoop(name, file, name === "music" ? mix.music : mix.ambience);
}
process.on("exit", stopAll);
// End of talk: music and ambience fade out (~0.5 s) instead of cutting off, then quit
// onnxruntime (the embedding model) crashes in its own clean-up on macOS ("libc++abi … mutex lock failed") and disposing it
// races embedding calls still in flight ("Session already disposed"), so after the report the process ends without
// running native clean-up. The report and weights are written before this.
const fadeOutAndExit = () => {
  stopAll();
  setTimeout(() => process.kill(process.pid, "SIGKILL"), 1000);
};
// /end and Ctrl+C both land here; the report is printed once
let ended = false;
function endTalk() { if (ended) return; ended = true; printTimeline(); saveWeights(); saveLibraryStats(); fadeOutAndExit(); }
const DEMO_LIBRARY: Sound[] = [
  { id: "door_creak", role: "sfx", tags: ["door", "creak", "open"], intensity: 0.6 },
  { id: "footsteps_wood", role: "sfx", tags: ["footsteps", "steps", "walking", "stairs"], intensity: 0.5 },
  { id: "thunder", role: "sfx", tags: ["thunder", "storm", "lightning"], intensity: 0.8 },
  { id: "whisper", role: "sfx", tags: ["whisper", "voice", "ghost"], intensity: 0.7 },
  { id: "glass_break", role: "sfx", tags: ["glass", "break", "window", "crash"], intensity: 0.8 },
  { id: "knock", role: "sfx", tags: ["knock", "knocking"], intensity: 0.6 },
  // multi-word tags match as a phrase: "her" alone ("her cooking") must not trigger a jump scare
  { id: "riser", role: "stinger", tags: ["suddenly", "something was coming"], intensity: 0.8 },
  { id: "hit", role: "stinger", tags: ["saw her", "saw him", "standing there", "scream"], intensity: 1.0 },
  { id: "rain_amb", role: "ambience", tags: ["rain"], intensity: 0.3, setting: "storm outside" },
  { id: "house_amb", role: "ambience", tags: ["house"], intensity: 0.3, setting: "inside the house" },
  { id: "forest_amb", role: "ambience", tags: ["forest"], intensity: 0.2, setting: "forest" },
  { id: "music_calm", role: "music", tags: [], intensity: 0.2, mood: "calm" },
  { id: "music_uneasy", role: "music", tags: [], intensity: 0.4, mood: "uneasy" },
  { id: "music_tense", role: "music", tags: [], intensity: 0.7, mood: "tense" },
  { id: "music_terror", role: "music", tags: [], intensity: 0.9, mood: "terror" },
];
const libArg = process.argv.indexOf("--library");
const LIBRARY_FILE = libArg >= 0 ? process.argv[libArg + 1] : "library.json";
let LIBRARY: Sound[] = DEMO_LIBRARY;
// LIVE WRITES (master hits, the monitor's fetches, live director rounds) go to the session folder only when the library
// lives under sessions/. Any other library (public/library.json, a fixture) is never rewritten: its live additions go to
// sessions/_runtime/<runId>/ (gitignored, made on first use), which the mixer's /files route serves like a session.
const SESSIONS_DIR = resolve("sessions");
const underSessions = (() => { const f = resolve(LIBRARY_FILE), r = SESSIONS_DIR + sep; return process.platform === "win32" ? f.toLowerCase().startsWith(r.toLowerCase()) : f.startsWith(r); })();
let runtimeDir = "";
function liveDir(): string {
  if (underSessions) return dirname(LIBRARY_FILE);
  if (!runtimeDir) {
    runtimeDir = join(SESSIONS_DIR, "_runtime", `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`);
    mkdirSync(join(runtimeDir, "sounds"), { recursive: true });
    writeFileSync(join(runtimeDir, "library.json"), JSON.stringify({ note: `live additions to ${resolve(LIBRARY_FILE)}`, sounds: [] }, null, 2));
    console.log(`[library] live additions go to ${runtimeDir} (${LIBRARY_FILE} is not under sessions/, so it is never rewritten)`);
  }
  return runtimeDir;
}
// Scraper records → sounds. Several variants per slot (door_creak#0, #1) merge into one sound with many files.
// Used at startup, for batch 2 and for the live top-ups, so music / ambience / effects are always told apart the same way.
function toSounds(records: any[], dir: string): Sound[] {
  const bySlot = new Map<string, Sound>();
  for (const x of records) {
    const id = String(x.slotId ?? x.id ?? x.soundId);
    const file = x.url ? join(dir, String(x.url).replace(/^\//, "")) : undefined;
    const have = bySlot.get(id);
    if (have) { if (file && existsSync(file)) (have.files ??= []).push(file); continue; }
    const isBed = x.role ? x.role === "ambience" : x.layer !== "music" && (x.loop || /ambien|atmos|drone|background|room tone/i.test(`${id} ${x.label ?? ""}`));
    const masterId: string | undefined = x.masterId ?? (x.source === "master" ? x.sourceId : undefined);
    bySlot.set(id, {
      masterId, learned: masterId ? learnedOf(masterId) : undefined,
      id, tags: x.tags ?? [], intensity: Number(x.intensity ?? 0.5), label: x.label ? String(x.label) : undefined,
      // layer music → music bed; looping/ambience sounds → ambience bed; speculative sfx (riser/swell) → stinger; everything else → sfx
      role: x.role ?? (x.layer === "music" ? "music" : isBed ? "ambience" : x.safety === "speculative" ? "stinger" : "sfx"),
      mood: x.mood, setting: x.setting ?? (isBed ? String(x.label ?? id).toLowerCase() : undefined),
      description: x.description ?? `${x.label ?? x.title ?? ""}${Array.isArray(x.tags) && x.tags.length ? " — " + x.tags.slice(0, 6).join(", ") : ""}`,
      files: file && existsSync(file) ? [file] : [],
      emphasis: typeof x.emphasis === "number" ? x.emphasis : undefined,
      softness: typeof x.softness === "number" ? x.softness : undefined,
      lengthS: typeof x.lengthS === "number" ? x.lengthS : undefined,
      attack: typeof x.attack === "number" ? x.attack : undefined,
      tail: typeof x.tail === "number" ? x.tail : undefined,
      instant: Array.isArray(x.instant) && x.instant.length ? x.instant.map((t: any) => String(t).toLowerCase().trim()).filter(Boolean) : undefined, // phrases written by the planner
    });
  }
  return [...bySlot.values()];
}
// MASTER LIBRARY: the phrases that fired this sound in earlier runs (Claude's hindsight approved), read once per index change
function learnedOf(masterId: string): string[] | undefined {
  if (!masterEnabled()) return undefined;
  const e = loadIndex().entries.find(x => x.id === masterId);
  return e?.learnedPhrases.length ? [...e.learnedPhrases] : undefined;
}
if (existsSync(LIBRARY_FILE)) {
  try {
    const raw = JSON.parse(readFileSync(LIBRARY_FILE, "utf8"));
    LIBRARY = toSounds(Array.isArray(raw) ? raw : raw.sounds, dirname(LIBRARY_FILE));
  } catch (e) { console.error(`Couldn't read ${LIBRARY_FILE} (${(e as Error).message}) — using the demo library`); }
}
let CUES = LIBRARY.filter(s => s.role === "sfx" || s.role === "stinger");
// Music moods and ambience settings come from the LIBRARY, not from any one story
let MOODS: string[] = [];
let SETTINGS: string[] = [];
// Fallback when no AI prep exists: multi-word tags and tags that name a noise are "instant"; bare nouns (door, dog) never are
const EVENT_WORD = /^(\w*bell|bark|ring|rang|slam|crash|shot|scream|bang|smash|ding|clang|creak|thud|pop|splat|honk|boom|clap|knock|shatter|explod|gunshot|siren|alarm|thunder|whoosh|sneez|cough|laugh|gasp|buzz|beep|click|clink|squeak|snap|howl|growl|roar|splash|drip|crack|cheer|applaus|zap|blast|cackl)/;
const heuristicInstant = (s: Sound) => [...new Set([...s.tags, ...s.id.split("_")].map(t => t.toLowerCase()).filter(t => t.includes(" ") || EVENT_WORD.test(t)))];
function indexLibrary() {
  CUES = LIBRARY.filter(s => s.role === "sfx" || s.role === "stinger");
  // no AI prep → heuristic phrases; with prep, single words that ARE a noise ("thunder", "bang", "crash") are added too
  for (const s of CUES) s.instant = s.instant?.length
    ? [...new Set([...s.instant, ...[...s.tags, ...s.id.split("_")].map(t => t.toLowerCase()).filter(t => !t.includes(" ") && EVENT_WORD.test(t))])]
    : heuristicInstant(s);
  // LEARNED PHRASES (master library, docs/LIBRARY.md): what fired this sound in earlier runs joins its instant phrases;
  // only multi-word phrases and single words that ARE a noise, the same rule the instant path applies to armed words
  for (const s of CUES) if (s.learned?.length) s.instant = [...new Set([...(s.instant ?? []), ...s.learned.filter(p => p.includes(" ") || EVENT_WORD.test(p))])];
  MOODS =[...new Set(LIBRARY.filter(s => s.role === "music" && s.mood).map(s => s.mood!))];
  if (!MOODS.length) MOODS = STORY.moods;
  SETTINGS = [...new Set(LIBRARY.filter(s => s.setting).map(s => s.setting!))];
}
indexLibrary();

// LIBRARY PREP (once per library, cached): Claude writes, for every sound effect, the phrases that mean the
// sound is HAPPENING (any wording, any topic) plus a one-line description used for meaning-based matching.
// The scraper's planner already writes this metadata for every sound it fetches; this pass only covers sounds without it
// (older sessions, hand-made libraries), and runs in the background so it never delays the start of a talk.
async function prepareLibrary() {
  const todo = CUES.filter(s => !s.instant?.length || s.emphasis === undefined || s.softness === undefined);
  if (!todo.length) return "metadata came with the sounds (no prep call)";
  const cacheFile = process.env.SYNC_PREP_CACHE || "library.prepared.json"; // eval: a frozen per-fixture prep
  const key = "v4" + JSON.stringify(LIBRARY.map(s => [s.id, s.role, s.tags, s.description]));
  if (existsSync(cacheFile)) try {
    const c = JSON.parse(readFileSync(cacheFile, "utf8"));
    if (c.key === key) {
      // merge into the live sounds (never swap the library under a running talk); audio paths stay this session's
      for (const cs of c.library as Sound[]) {
        const s = LIBRARY.find(x => x.id === cs.id);
        if (s) Object.assign(s, { tags: cs.tags, instant: s.instant?.length ? s.instant : cs.instant, emphasis: s.emphasis ?? cs.emphasis, softness: s.softness ?? cs.softness, description: cs.description, intensity: cs.intensity });
      }
      indexLibrary(); return "cached";
    }
  } catch (e) { console.error(`[prep] ${cacheFile} unreadable (${(e as Error).message}), preparing again`); }
  try {
    const { input, stopReason } = await callTool({
        model: "claude-haiku-5-5", max_tokens: 8000,
        tools: [{
          name: "prep", description: "Trigger phrases per sound", input_schema: {
            type: "object", required: ["sounds"], properties: {
              sounds: {
                type: "array", items: {
                  type: "object", required: ["id", "triggers", "instant", "description", "intensity", "emphasis", "softness"], properties: {
                    id: { type: "string", enum: todo.map(s => s.id) },
                    triggers: { type: "array", maxItems: 12, items: { type: "string" }, description: "short words/phrases a speaker would say when this sound is actually happening (verbs and events, several wordings, no generic words like 'her' or 'night')" },
                    instant: { type: "array", maxItems: 6, items: { type: "string" }, description: "phrases that NAME this sound or its action so clearly the audience expects to HEAR it on that word (e.g. 'barks', 'barking', 'doorbell rings', 'gunshot', 'smoke alarm goes off'). Never a bare noun or place ('dog', 'door', 'kitchen').", },
                    description: { type: "string", description: "one line: the event this sound represents" },
                    intensity: { type: "number" },
                    emphasis: { type: "number", description: "STORY WEIGHT 0..1, not loudness: 0-0.3 incidental detail, 0.4-0.6 supporting moment, 0.7-1 a pivotal event the story turns on." },
                    softness: { type: "number", description: "0..1 the sound's own character: 0 = sharp harsh transient, 0.5 = ordinary, 1 = gentle and diffuse." }
                  }
                }
              }
            }
          }
        }],
        tool_choice: { type: "tool", name: "prep" },
        messages: [{
          role: "user", content: `Prepare this sound library for live, unscripted speech of ANY topic.\n` +
            todo.map(s => `- ${s.id} (${s.role}): ${s.description || ""} tags: ${s.tags.join(", ")}`).join("\n")
        }],
      }, { label: "prepareLibrary", timeoutMs: PREP_TIMEOUT_MS });
    const out: any[] = Array.isArray(input?.sounds) ? input.sounds : [];
    for (const o of out) {
      const s = LIBRARY.find(x => x.id === o.id);
      if (!s) continue;
      s.tags = [...new Set([...s.tags, ...(o.triggers ?? []).map((t: string) => t.toLowerCase().trim())])].filter(Boolean);
      if (Array.isArray(o.instant) && o.instant.length) s.instant = [...new Set(o.instant.map((t: string) => t.toLowerCase().trim()))].filter(Boolean) as string[];
      s.description = s.description || o.description;
      if (typeof o.intensity === "number" && !s.intensity) s.intensity = o.intensity;
      if (typeof o.emphasis === "number" && s.emphasis === undefined) s.emphasis = Math.max(0, Math.min(1, o.emphasis));
      if (typeof o.softness === "number" && s.softness === undefined) s.softness = Math.max(0, Math.min(1, o.softness));
    }
    indexLibrary();
    if (!out.length) return `prep returned nothing (${stopReason || "no reply"}), using the library's own tags`;
    writeFileSync(cacheFile, JSON.stringify({ key, library: LIBRARY }, null, 2));
    return `prepared ${out.length} sounds`;
  } catch (e) {
    logClaudeError("prepareLibrary", e);
    return `prep failed (${describeClaudeError(e)}), using the library's own tags`;
  }
}
// BIG PICTURE = THREADS. The talk is a set of story threads, not one script. Each thread remembers where it was
// left (story, state, tension, part of the arc, music, expectations, its own recent lines). The speaker can start
// a new thread, wander, and LOOP BACK: returning to a paused thread restores its state instantly instead of
// starting over. One thread is active at a time.
type Thread = {
  id: string; story: string; state: any; expects: any[]; liveWords: { word: string; sound: string }[];
  arc: string; usedInArc: number; music: string; ambience: string; lines: string[]
};
const threads: Thread[] = [];
let active: Thread = { id: "t1", story: "", state: null, expects: [], liveWords: [], arc: "setup", usedInArc: 0, music: "", ambience: "", lines: [] };
const storyNow = () => active.story || STORY.summary;

// =====================================================================
// 1b. TALK LENGTH — estimate at the start, change anytime with "/time N"
// =====================================================================
const flag = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? Number(process.argv[i + 1]) : undefined; };
const clock = { estMin: flag("minutes") ?? 0, speed: flag("speed") ?? 1, startedAt: 0 };
const elapsedMin = () => ((Date.now() - clock.startedAt) / 60_000) * clock.speed;
const progress = () => elapsedMin() / clock.estMin; // 0 = start, 1 = expected end, >1 = over time
const pct = () => `${Math.round(progress() * 100)}%`;
const clockText = () => `${elapsedMin().toFixed(1)} of ~${clock.estMin} min (${pct()})`;

// Where the story "should" be by time alone — Claude weighs this against what is actually said
function arcByTime(): string {
  const p = progress();
  return p < 0.2 ? "setup" : p < 0.6 ? "rising" : p < 0.85 ? "climax" : p < 1 ? "falling" : "resolution";
}
// Told to Claude on every call, so a changed estimate shows up in the very next prediction
function timeNote(): string {
  const p = progress();
  return `Time: ${clockText()}. By time alone the story would be around "${arcByTime()}".` +
    (p > 1 ? " The speaker is PAST their estimate: favour falling / resolution unless the speech clearly isn't ending." :
      p > 0.85 ? " Close to the end: the climax should be done or happening now." : "") +
    " The content of the speech wins over the clock if they disagree.";
}

// =====================================================================
// 2. (speech-to-text is in stt.ts)
// 3. SLOW LOOP — Claude predicts the next 3 moments (runs in background)
// =====================================================================
type State = {
  scene: string; setting: string; tension: number; arc: string; mood: string; on_topic: number; last_sound: string;
  listen_for: { word: string; sound: string }[]; sound_need: number; focus: string; focus_changed: boolean; continues_story: number;
  current_story: string; adopt_new_story: boolean; scenario: string; thread: string; fits_now?: string[];
  space?: string; fx_blend?: number // SCENE MIX (big picture): the room everything is in, and how effects sit against the music
};
type Slot = { slot: number; beat: string; sounds: { id: string; score: number }[]; missing?: { sound: string; p: number }[] };
// MEANING, NOT KEYWORDS: what Claude reads the sentence that just finished as (in hindsight, from the whole story so far)
type Implied = { sound_id: string; cue_span: string; confidence: number; reason: string };

function threadList(): string {
  return threads.map(t => `${t.id} = "${t.story || STORY.summary}" (${t === active ? "ACTIVE" : `paused at ${t.arc}, tension ${f2(t.state?.tension ?? 0.3)}`})`).join("; ");
}
// Save everything about the active thread so it can be resumed exactly where it was left
function snapshot() {
  // (active.state is saved separately, only from replies that really belong to this thread)
  Object.assign(active, {
    expects: [...expects], liveWords: [...liveWords], arc: mix.arc, usedInArc: mix.usedInArc,
    music: layer.music.now, ambience: layer.ambience.now
  });
}
function forceLayer(name: "music" | "ambience", value: string) {
  const L = layer[name];
  if (!value || value === L.now) return;
  L.now = value; L.vote = ""; L.n = 0;
  const found = LIBRARY.find(s => (name === "music" ? s.mood : s.setting) === value);
  say(C.music, "MUSIC", `SWITCH ${name} → ${value} (${found?.id}) [thread change, no vote needed]`);
  startBed(name, found);
}
// RESUME a paused thread: restore its state, expectations, keywords, arc position and music immediately
function switchTo(t: Thread, why: string) {
  if (t === active) return;
  snapshot();
  active = t;
  state = t.state;
  expects = t.expects.map((e: Expect) => ({ ...e, madeAt: index })); // restored guesses count as fresh
  liveWords = [...t.liveWords];
  mix.arc = (t.arc || "setup") as Arc; mix.usedInArc = t.usedInArc;
  say(C.music, "RESUME", `back to ${t.id} "${t.story}" — ${why}. Picking up at ${t.arc}, tension ${f2(t.state?.tension ?? 0.3)}`);
  forceLayer("music", t.music); forceLayer("ambience", t.ambience);
}
// NEW thread: the old one is paused (not forgotten), the new one starts fresh
function newThread(story: string) {
  snapshot();
  const t: Thread = {
    id: `t${threads.length + 1}`, story, state: null, expects: [], liveWords: [], arc: "setup", usedInArc: 0,
    music: layer.music.now, ambience: layer.ambience.now, lines: []
  };
  threads.push(t);
  const prev = active;
  active = t;
  expects = []; mix.arc = "setup"; mix.usedInArc = 0;
  say(C.music, "NEW STORY", `${t.id} "${story}" (${prev.id} "${prev.story}" is paused and can be resumed)`);
  planWholeSpeech(story).then(() => say(C.music, "PLAN", ARCS.map(a => `${a}: music ${f2(PLAN[a].music)}, ${budget(a)} sounds`).join(" | ")));
}
// FAST return detection (no Claude call): does this sentence clearly belong to a PAUSED thread?
async function pausedThreadMatch(text: string): Promise<{ t: Thread; sim: number } | null> {
  let best: { t: Thread; sim: number } | null = null;
  for (const t of threads) {
    if (t === active || !t.lines.length) continue;
    const sim = await similarity(text, [t.story, ...t.lines.slice(-3)].join(". "));
    if (!best || sim > best.sim) best = { t, sim };
  }
  return best;
}

// REGENERATE when the model's own scores stay low: if 3 on-topic sentences in a row don't match any prediction,
// or 2 sentences in a row deserved a sound Claude never saw coming, the current picture is wrong → rebuild it.
const rethink = { lowStreak: 0, surpriseStreak: 0, pending: false, reason: "" };
function scoreFeedback(kind: "fit" | "outcome", good: boolean, insert = false) {
  if (kind === "fit") { if (insert) return; rethink.lowStreak = good ? 0 : rethink.lowStreak + 1; }
  else rethink.surpriseStreak = good ? 0 : rethink.surpriseStreak + 1;
  const trigger = rethink.lowStreak >= 3 ? `${rethink.lowStreak} sentences in a row matched none of your predictions`
    : rethink.surpriseStreak >= 2 ? `${rethink.surpriseStreak} sounds in a row you didn't anticipate` : "";
  if (trigger && !rethink.pending) {
    rethink.pending = true; rethink.reason = trigger;
    say(C.music, "REGENERATE", `${trigger} → dropping old predictions, rebuilding the picture and the sound plan`);
    expects = [];
    planWholeSpeech(storyNow()).then(() => say(C.music, "PLAN", ARCS.map(a => `${a}: music ${f2(PLAN[a].music)}, ${budget(a)} sounds`).join(" | ")));
  }
}

// STREAMED: the reply is streamed and implied_now comes first, so `onImplied` gets each implied_now item the moment its
// object is complete (about a second after the call starts), long before the state and the 5 slots have arrived.
async function predictNext3(recent: string[], index: number, prev: State | null, onImplied?: (x: Implied, ms: number) => void): Promise<{ state: State; slots: Slot[]; implied: Implied[]; negated: string[]; ms: number; listenFresh: boolean } | null> {
  const started = Date.now();
  // SPEED: everything that changes every sentence (current story, threads, recent speech) goes in the message; the system
  // text below only changes when the library grows, so Claude's prompt cache reuses it and the answer starts sooner
  const system = `You track a live, unscripted talk for a sound designer and predict the next 5 moments.
Follow the SPEAKER, not the plan. The summary below is only a loose guess typed before the talk (it may be a few vague words, a genre label, or simply wrong).
Original summary: "${STORY.summary}"
The speaker may leave a thread and LOOP BACK to it later. Set "thread" to the thread the latest sentence belongs to:
an existing id if it continues or returns to that thread (pick up where it was left, don't restart it), "new" if it starts
a different story, "insert" for a one-off random line.
Keywords: ${STORY.keywords.join(", ")}. Tone: ${STORY.tone}. Density: ${STORY.density}.
Sound effects: ${CUES.map(s => `${s.id}${s.description ? ` = ${s.description}` : ""}`).join("; ")}
Music moods available: ${MOODS.join(", ")}. Ambiences: ${SETTINGS.join(", ") || "(none)"}. Set "setting" to "none" when no available ambience fits the place the speaker is actually in: a wrong bed is worse than none.
Rules: a slot is the next meaningful sentence. For slots +1 … +5 give the likely beat (under 8 words) and score up to 3 sounds 0..1.
The further ahead, the less sure: +4 and +5 are about where the story is HEADING (scene, likely events), which is what lets sounds be fetched in time.
When a likely beat would have a sound-making event that NO library sound covers, list it in that slot's "missing" with how likely it is
(you can't know the future: it's a bet; it is fetched now so it's ready if it comes).
SCENE MIX (the big picture of the soundtrack): set "space" to where the story is acoustically, and "fx_blend" to how effects should sit
against the music in THIS scene: melt in for gentle, tender or reflective moments, punch through for sudden danger or a comic beat that must land.
Keep every text field short.
listen_for words must name the sound-making EVENT (an action or a noise the audience would hear), never just a place, object or person.
If the latest sentence is a random insert that doesn't follow from the story so far, mark continues_story low and do NOT let it redirect
the story state, focus or predictions: keep the trajectory you had.
Most moments deserve no sound: ordinary details < 0.3; only setups, reveals, turns, strong actions score high.
Score sounds for things HAPPENING in the talk, not words mentioned in passing: talking ABOUT a sound is not the sound.
READ FOR MEANING, NOT KEYWORDS. Write "implied_now" FIRST in your answer (it is acted on while the rest is still being written),
then "negated", then the state and the slots. For the sentence that just finished, judge from the story so far, the scene state and
where the arc is (not from its surface words: the same words can be an event in one story and a figure of speech in another):
- "implied_now": up to 3 library sounds the narrative says are HAPPENING in that sentence, even when the sound's name is never said:
  an action that makes the sound (a door pulled hard behind someone → door slam), its source described (a deep rumble rolling across
  the sky → thunder), or its effect (the roof began to drum → rain). cue_span = the exact words of the sentence it belongs to;
  confidence 0..1 = how sure you are the audience should hear it right now (0.8+ only when the event clearly happens in this sentence);
  reason = at most 8 words. A sound named outright and happening belongs here too. Most sentences imply nothing: leave it empty.
- "negated": every library sound the sentence mentions or evokes that is NOT happening: negated ("it was not raining"), a metaphor or
  figure of speech ("a voice like thunder", "my heart sank"), talked about or remembered rather than heard ("I love the sound of rain
  on a tent", "we used to own a dog"), or hypothetical ("if the phone rings"). A sound is never in both lists.
- "fits_now" (in the state) is REQUIRED in every answer: the big-picture list of sounds that would enhance the talk if named in the
  next ~20 s. Give an empty list when nothing fits, never leave it out.
Do not bend unrelated details into the summary's genre or mood.
Treat the summary as a PRIOR and the speech as EVIDENCE: as more of the talk is heard, trust what the speaker actually says over what the summary led you to expect, and keep your beats,
predictions and sounds to what the evidence supports. Do not import plot elements, genre or tone that neither the speech nor the summary's own words support.
Stay consistent with the previous state unless the story clearly changed. Change tension gradually.
Use the time note to judge pacing: in most talks the biggest moment (climax, reveal, punchline, key point) lands 65-85% of the way through.
A single odd sentence is a random insert (low continues_story): ignore it.
But if the speaker has clearly moved to a DIFFERENT story or topic for 2+ sentences, set adopt_new_story and describe it in
current_story: from then on, follow that story. Never keep forcing the original summary onto a talk that has moved on.
Whatever the talk is about, use the available music moods and ambiences to make it more compelling (scenario):
there should always be fitting music; sound effects only where something happens.`;
  const tool = {
    name: "update_story", description: "Story state + next 5 slots",
    input_schema: {
      type: "object", required: ["implied_now", "negated", "state", "slots"],
      properties: {
        implied_now: {
          type: "array", maxItems: 3, description: "sounds the sentence that just finished implies are HAPPENING now, read from the story's meaning, with or without the sound's name. Usually empty.",
          items: {
            type: "object", required: ["sound_id", "cue_span", "confidence", "reason"], properties: {
              sound_id: { type: "string", enum: CUES.map(s => s.id) },
              cue_span: { type: "string", description: "the exact words of that sentence the sound belongs to" },
              confidence: { type: "number", description: "0..1 how sure the audience should hear it right now" },
              reason: { type: "string", description: "at most 8 words" },
            }
          }
        },
        negated: {
          type: "array", maxItems: 6, items: { type: "string", enum: CUES.map(s => s.id) },
          description: "library sounds that sentence mentions or evokes that are NOT happening: negated, metaphor, talked about, remembered or hypothetical",
        },
        state: {
          type: "object", required: ["fits_now", "scene", "setting", "tension", "arc", "mood", "on_topic", "last_sound", "listen_for", "sound_need", "focus", "focus_changed", "continues_story", "current_story", "adopt_new_story", "thread", "space", "fx_blend"], properties: {
            thread: { type: "string", description: "which thread the latest sentence belongs to: an existing thread id, 'new', or 'insert'" },
            current_story: { type: "string", description: "under 12 words: the story or topic the speaker is ACTUALLY on now (may differ from the original summary)" },
            adopt_new_story: { type: "boolean", description: "true when the speaker has clearly switched to a different story/topic for 2+ sentences (not a single random insert)" },
            continues_story: { type: "number", description: "0..1: does the sentence that just finished actually follow from what came before (1) or is it a random insert that only sounds related (0)?" },
            sound_need: { type: "number", description: "0..1: how much the story RIGHT NOW calls for sound effects. 1 = vivid action or reveal the audience should hear; 0.5 = atmosphere; 0 = reflection, explanation, emotional confession or punchline where a sound would distract (let music carry it)." },
            focus: { type: "string", description: "the main thread or message of the story right now, in a few words" },
            focus_changed: { type: "boolean", description: "true if the main thread just switched (new topic, new message, flashback, different scene type), not just a new detail" },
            fits_now: { type: "array", maxItems: 8, items: { type: "string", enum: CUES.map(s => s.id) }, description: "REQUIRED (empty list if nothing fits). BIG-PICTURE GATE: the sounds that would genuinely ENHANCE the speech if the speaker names them in the next ~20 s, given the whole story so far, its tone and where it is going. A sound that is merely related to a passing mention must NOT be here; a reflective, emotional or punchline moment may have an empty list. Named sounds outside this list stay silent." },
            listen_for: {
              type: "array", maxItems: 6, description: "ARMED TRIGGERS: exact words/phrases the speaker will probably say in the next ~20 s that name a sound-making EVENT (e.g. 'doorbell', 'smoke alarm', 'crash'). They are pre-approved: the sound plays INSTANTLY the moment the phrase is heard, with no further check. Only list events, never bare places/objects/people. Replaces the previous list, so drop what the story has moved past.",
              items: { type: "object", required: ["word", "sound"], properties: { word: { type: "string" }, sound: { type: "string", enum: CUES.map(s => s.id) } } }
            },
            last_sound: { type: "string", enum: [...CUES.map(s => s.id), "none"], description: "HINDSIGHT: the one sound effect that would have fit the sentence that just finished, or none. Be strict: most sentences are none." },
            on_topic: { type: "number", description: "0..1: how related the LATEST sentence is to the story the speaker is currently on (current_story), not the original summary. Low = a random insert." },
            scene: { type: "string" }, setting: { type: "string", ...(SETTINGS.length ? { enum: [...SETTINGS, "none"] } : {}) }, tension: { type: "number" },
            arc: { type: "string", enum: ["setup", "rising", "climax", "falling", "resolution"] },
            mood: { type: "string", enum: MOODS },
            space: { type: "string", enum: ["room", "hall", "cave", "outdoors"], description: "SCENE MIX: the acoustic space the story is in right now (sets the echo every effect and the ambience get)" },
            fx_blend: { type: "number", description: "SCENE MIX: 0..1 how sound effects should sit against the music right now, from the big picture: 0 = melt into the music (gentle opening, tender or reflective moment, bedtime-story tone), 0.5 = clearly heard but part of the soundtrack, 1 = punch through (sudden danger, a crash, a comic beat that needs to land)" }
          }
        },
        slots: {
          type: "array", minItems: 5, maxItems: 5, items: {
            type: "object", required: ["offset", "beat", "sounds"], properties: {
              offset: { type: "integer", enum: [1, 2, 3, 4, 5] }, beat: { type: "string" },
              missing: {
                type: "array", maxItems: 2, description: "sound-making events this moment would likely have that NO library sound covers (e.g. 'horse galloping'), with how likely each is. They are fetched now, so they are ready if they come; leave empty when the library covers it",
                items: { type: "object", required: ["sound", "p"], properties: { sound: { type: "string" }, p: { type: "number" } } }
              },
              sounds: {
                type: "array", maxItems: 3, items: {
                  type: "object", required: ["id", "score"], properties: {
                    id: { type: "string", enum: CUES.map(s => s.id) }, score: { type: "number" }
                  }
                }
              }
            }
          }
        },
      },
    },
  };
  const ids = new Set(CUES.map(s => s.id));
  const toImplied = (x: any): Implied | null => x && ids.has(x.sound_id) && typeof x.confidence === "number"
    ? { sound_id: x.sound_id, cue_span: String(x.cue_span ?? ""), confidence: Math.max(0, Math.min(1, x.confidence)), reason: String(x.reason ?? "") } : null;
  let streamedN = 0, impliedDoneMs: number | null = null;
  const onInputDelta = (json: string, ms: number) => {
    if (impliedDoneMs !== null) return;
    const { items, closed } = streamedArrayItems(json, "implied_now");
    for (; streamedN < items.length; streamedN++) { const x = toImplied(items[streamedN]); if (x) onImplied?.(x, ms); }
    if (closed) impliedDoneMs = ms;
  };
  try {
    const { input: out, stopReason, firstDeltaMs, usage, ms: callMs } = await callToolStream<any>({
        model: "claude-haiku-5-5", max_tokens: 2200, // 5 slots: too low a limit cuts the reply off mid-answer
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
        tools: [tool], tool_choice: { type: "tool", name: "update_story" },
        messages: [{
          role: "user", content: `What the speaker is actually talking about now: "${storyNow()}"\nStory threads so far: ${threadList()}\nPrevious state: ${JSON.stringify(prev ?? {})}\n${timeNote()}\nStory so far:\n${recent.join("\n")}\nSentence [${index}] just finished. Judge it in hindsight (implied_now first, then negated, fits_now, last_sound: about sentence [${index}] only), then predict [${index + 1}] … [${index + 5}]. Rethink where the story is going from everything said so far; drop old expectations the speaker has moved past.${rethink.pending ? `
IMPORTANT: your recent predictions kept missing what the speaker actually said (${rethink.reason}). Throw away your old picture and rebuild it from scratch from the speech itself: what is this talk really about, where is it going next, which sounds will fit.` : ""}`
        }],
      }, { label: "predictNext3", timeoutMs: PREDICT_TIMEOUT_MS, onInputDelta });
    console.log(`[CLAUDE] update_story [${index}] streamed: first delta ${firstDeltaMs ?? "-"} ms, implied_now complete ${impliedDoneMs ?? "-"} ms (${streamedN} item(s)), done ${callMs} ms | tokens in ${usage?.input_tokens ?? "-"}, cache read ${usage?.cache_read_input_tokens ?? "-"}, cache write ${usage?.cache_creation_input_tokens ?? "-"}, out ${usage?.output_tokens ?? "-"}`);
    if (stopReason === "max_tokens") console.error("[CLAUDE] reply was cut off (max_tokens) — using what arrived");
    if (!out?.state) { console.error("[CLAUDE] reply had no story state, skipping this update"); return null; }
    // Fill anything missing so one incomplete reply can never crash the loop
    // Anything missing or empty keeps its PREVIOUS value: an incomplete reply must never reset the story
    // (e.g. drop the music from "terror" back to "calm" in the middle of the climax)
    const st = out.state;
    const keep = <T>(v: T | undefined | null | "", fallback: T): T => (v === undefined || v === null || v === "" ? fallback : (v as T));
    const num = (v: any, fallback: number) => (typeof v === "number" && !Number.isNaN(v) ? v : fallback);
    const state: State = {
      scene: keep(st.scene, prev?.scene ?? ""), setting: keep(st.setting, prev?.setting ?? SETTINGS[0]),
      tension: num(st.tension, prev?.tension ?? 0.3), arc: keep(st.arc, prev?.arc ?? "setup"),
      mood: keep(st.mood, prev?.mood ?? MOODS[0]), on_topic: num(st.on_topic, prev?.on_topic ?? 0.5),
      last_sound: keep(st.last_sound, "none"),
      listen_for: Array.isArray(st.listen_for) && st.listen_for.length ? st.listen_for : prev?.listen_for ?? [],
      fits_now: Array.isArray(st.fits_now) ? st.fits_now : undefined, // missing: see fitsMissing (no silent reuse of the old list)
      sound_need: num(st.sound_need, prev?.sound_need ?? 0.5),
      focus: keep(st.focus, prev?.focus ?? ""), focus_changed: !!st.focus_changed, continues_story: num(st.continues_story, 1),
      current_story: keep(st.current_story, prev?.current_story ?? ""), adopt_new_story: !!st.adopt_new_story,
      scenario: keep(st.scenario, prev?.scenario ?? ""), thread: keep(st.thread, ""),
      space: keep(st.space, prev?.space ?? "room"), fx_blend: num(st.fx_blend, prev?.fx_blend ?? 0.5),
    };
    const missing = ["scene", "arc", "mood", "tension", "focus"].filter(k => st[k] === undefined || st[k] === "");
    if (missing.length) console.error(`[CLAUDE] reply left out ${missing.join(", ")} — kept the previous values`);
    fitsStats.replies++;
    if (!Array.isArray(st.fits_now)) { fitsStats.missing++; console.error(`[CLAUDE] reply left out fits_now (${fitsStats.missing} of ${fitsStats.replies} replies) — single words fall back to the cold-start rule`); }
    if (!Array.isArray(out.slots) || !out.slots.length) console.error("[CLAUDE] reply had no predictions — the previous ones stay active");
    const slots: Slot[] = (Array.isArray(out.slots) ? out.slots : [])
      .filter((s: any) => s && typeof s.offset === "number")
      .map((s: any) => ({ slot: index + s.offset, beat: s.beat ?? "", sounds: Array.isArray(s.sounds) ? s.sounds : [],
        missing: Array.isArray(s.missing) ? s.missing.filter((m: any) => m && typeof m.sound === "string" && typeof m.p === "number") : [] }));
    const implied: Implied[] = (Array.isArray(out.implied_now) ? out.implied_now : []).map(toImplied).filter((x: Implied | null): x is Implied => !!x);
    const negated: string[] = (Array.isArray(out.negated) ? out.negated : []).filter((x: any) => typeof x === "string" && ids.has(x));
    return { state, ms: Date.now() - started, slots, implied, negated, listenFresh: Array.isArray(st.listen_for) && st.listen_for.length > 0 };
  } catch (e) {
    logClaudeError("predictNext3", e);
    return null;
  }
}

// ANTICIPATION POOL — what Claude expects to happen soon, NOT pinned to an exact sentence.
// Speakers dawdle or skip ahead: the door Claude expected "in 2 sentences" may come in 4, or in 1.
// So the fast loop checks the CURRENT words against everything still expected, and takes the best match.
type Expect = { id: string; score: number; beat: string; madeAt: number; offset: number };
let expects: Expect[] = [];

function ingestPrediction(madeAt: number, slots: Slot[]) {
  expects = expects.filter(e => madeAt - e.madeAt < 3 && e.madeAt + e.offset >= madeAt); // forget stale and passed guesses
  for (const sl of slots) for (const x of sl.sounds)
    expects.push({ id: x.id, score: x.score, beat: sl.beat, madeAt, offset: sl.slot - madeAt });
}
// Prior per sound: newest guesses count most; nearer slots count a bit more than far ones
function prior(now: number): Map<string, { p: number; beat: string }> {
  const out = new Map<string, { p: number; beat: string }>();
  for (const e of expects) {
    const age = Math.max(0, now - 1 - e.madeAt);                     // 0 = newest prediction
    const p = e.score * [1, 0.8, 0.6][Math.min(age, 2)] * [1, 1, 0.9, 0.8, 0.7, 0.6][Math.min(e.offset, 5)];
    if (p > (out.get(e.id)?.p ?? 0)) out.set(e.id, { p, beat: e.beat });
  }
  return out;
}
// The expected event happened: stop expecting it
// (kept briefly as "fulfilled", so the rest of the same sentence still counts as matching the prediction)
let fulfilled: (Expect & { at: number })[] = [];
const consume = (id: string) => {
  fulfilled = [...fulfilled.filter(f => Date.now() - f.at < 15_000), ...expects.filter(e => e.id === id).map(e => ({ ...e, at: Date.now() }))];
  expects = expects.filter(e => e.id !== id);
};

// =====================================================================
// 4. FAST LOOP — score every sound against the words, pick one or stay silent
// =====================================================================
const BASE_TAU = { ...DEFAULT_TAU }; // min p(play) to fire, per density (weights.json "tau" overrides; see docs/RANKING.md)
let TAU = BASE_TAU[STORY.density]; // silence threshold; set after setup, nudged by /skip and /good
const lastPlayed = new Map<string, number>();
// "dings" → "ding", "roared" → "roar"; short words keep their letters ("ding" must not become "d", "ring" not "r")
// irregular past tenses that name sounds ("the phone rang" must match "phone rings")
const IRREGULAR: Record<string, string> = {
  rang: "ring", rung: "ring", broke: "break", broken: "break", shot: "shoot", fell: "fall", fallen: "fall", blew: "blow", blown: "blow",
  threw: "throw", thrown: "throw", struck: "strike", sang: "sing", sung: "sing", shook: "shake", shaken: "shake", froze: "freeze",
  tore: "tear", torn: "tear", woke: "wake", spoke: "speak", swung: "swing", drove: "drive", rode: "ride", ran: "run", hit: "hit",
  bit: "bite", burst: "burst", flew: "fly", dug: "dig", hung: "hang", stuck: "stick", sank: "sink", sprang: "spring", leapt: "leap", crept: "creep", wept: "weep",
};
const stem = (w: string) => {
  const c = w.toLowerCase().replace(/[^a-z]/g, "");
  let r = IRREGULAR[c] ?? c;
  if (!IRREGULAR[c]) {
    if (/(ing|(?<!e)ed)$/.test(r)) {
      r = r.replace(/(ing|ed)$/, "");
      if (/([bdgmnprt])\1$/.test(r)) r = r.slice(0, -1);        // slammed → slam, stopped → stop, running → run
    } else if (/(ss|x|z|ch|sh)es$/.test(r)) r = r.slice(0, -2); // glasses → glass, crashes → crash
    else if (/[^s]s$/.test(r)) r = r.slice(0, -1);              // barks → bark (but hiss stays hiss)
  }
  if (r.length > 3 && r.endsWith("e")) r = r.slice(0, -1);       // chime / chimed / chimes all → chim
  return r.length >= 3 ? r : c;
};

// A tag matches if its word (or every word of a multi-word tag, in order) is in the sentence
const norm = (t: string) => " " + t.split(/\s+/).map(stem).filter(Boolean).join(" ") + " ";
const tagHit = (said: string, tag: string) => said.includes(norm(tag));

// RANKER (lib/ranker.ts, documented in docs/RANKING.md): p(play) = sigmoid(w · x) over hand-set, documented features
// (semantic window, lexical / paraphrase, Claude implied_now, Claude slot prior, tension fit, big picture, veto, repeat,
// off-topic). weights.json (committed) holds the read-only defaults + the density thresholds + the local layer thresholds.
// ONLINE LEARNING is possible but OFF by default: only with LEARN_PERSIST=1 do Claude's hindsight, the arbiter and
// /good, /skip move the weights during a run, and only then are they saved to weights.learned.json (gitignored) and
// loaded next time, clamped to ±2× each default's magnitude so a few odd runs can't drift the scorer far.
const WEIGHTS_FILE = "weights.json";
const LEARNED_FILE = "weights.learned.json";
const LEARN_PERSIST = process.env.LEARN_PERSIST === "1";
let weightsNote = "built-in defaults";
let RANK = parseWeights(null);
if (existsSync(WEIGHTS_FILE)) try {
  RANK = parseWeights(JSON.parse(readFileSync(WEIGHTS_FILE, "utf8")));
  weightsNote = RANK.ok ? WEIGHTS_FILE : `${WEIGHTS_FILE} has another feature list, using built-in defaults`;
} catch (e) { console.error(`[weights] ${WEIGHTS_FILE} unreadable (${(e as Error).message}), using built-in defaults`); }
let W = [...RANK.W];
const PARAMS = { ...DEFAULT_PARAMS, ...RANK.params };
Object.assign(BASE_TAU, RANK.tau);
TAU = BASE_TAU[STORY.density];
const W_DEFAULT = [...W];
const clampToDefaults = (ws: number[]) => ws.map((w, i) => { const m = 2 * Math.abs(W_DEFAULT[i]); return Math.max(-m, Math.min(m, w)); });
const clampBias = (ws: number[]) => { ws[0] = Math.max(W_DEFAULT[0] - 1, Math.min(W_DEFAULT[0] + 2, ws[0])); return ws; }; // learning can't silence the scorer
let learnedLoaded = false;
if (LEARN_PERSIST && existsSync(LEARNED_FILE)) try {
  const saved = parseWeights(JSON.parse(readFileSync(LEARNED_FILE, "utf8")));
  if (saved.ok) { W = clampBias(clampToDefaults(saved.W)); learnedLoaded = true; }
} catch (e) { console.error(`[weights] ${LEARNED_FILE} unreadable (${(e as Error).message}), using ${WEIGHTS_FILE}`); }
const saveWeights = () => {
  if (!LEARN_PERSIST) return; // default: nothing a run learned carries over to the next one
  writeFileSync(LEARNED_FILE, JSON.stringify({ W: clampToDefaults(W), feats: FEATS, tau: BASE_TAU, params: PARAMS, updated: new Date().toISOString() }, null, 2));
};
const learnStats = { agree: 0, total: 0, updates: 0 };
const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));
const dotW = (x: number[]) => x.reduce((a, v, i) => a + v * W[i], 0);
function learn(x: number[], y: number, weight = 1, lr = 0.15) { // small steps: one odd sentence shouldn't swing the model
  if (!LEARN_PERSIST || x.length !== W.length) return; // online learning is off by default
  const err = y - sigmoid(dotW(x));
  W = clampBias(W.map((w, i) => w + lr * weight * err * x[i]));
  learnStats.updates++;
}

// LIVE KEYWORDS — the important words shift as the story moves. Claude refreshes this list every sentence;
// the user's setup keywords stay as a baseline.
let liveWords: { word: string; sound: string }[] = [];
function setLiveWords(list: { word: string; sound: string }[]) {
  const before = liveWords.map(l => l.word).join(",");
  liveWords = (list ?? []).filter(l => l.word?.trim());
  if (liveWords.map(l => l.word).join(",") !== before)
    say(C.slow, "KEYWORDS", `now listening for: ${liveWords.map(l => `${l.word}→${l.sound}`).join(", ") || "(nothing specific)"}`);
}
const liveFor = (id: string) => liveWords.filter(l => l.sound === id).map(l => l.word);

// WHEN: the word in the sentence the sound should land on (first match), as a position in the phrase
function triggerWord(text: string, s: Sound): { word: string; pos: number } | null {
  const ws = text.split(/\s+/);
  const targets = [...s.tags, ...liveFor(s.id)];
  for (let k = 0; k < ws.length; k++)
    for (const t of targets) {
      const tw = t.split(/\s+/);
      if (tw.every((w, j) => stem(ws[k + j] ?? "") === stem(w))) return { word: ws.slice(k, k + tw.length).join(" "), pos: (k + tw.length) / ws.length };
    }
  return null;
}

// CONTEXT FIT — is this sentence what Claude predicted / does it follow the story, or a random insert?
// Uses a small local embedding model (meaning, not just words); falls back to word overlap if unavailable.
let embedder: any = null;
async function loadEmbedder() {
  try {
    const { pipeline } = await import("@huggingface/transformers");
    embedder = await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2");
  } catch (e) {
    embedder = null;
    console.error(`\n[embedder] FAILED to load the context model (${(e as Error).message}) → meaning-based matching is OFF, falling back to word overlap`);
  }
}
const vecCache = new Map<string, Float32Array>();
async function vec(t: string): Promise<Float32Array | null> {
  if (!embedder) return null;
  if (!vecCache.has(t)) vecCache.set(t, (await embedder(t, { pooling: "mean", normalize: true })).data as Float32Array);
  return vecCache.get(t)!;
}
const STOP = new Set("a an the and or but so to of in on at for with was were is are be been it its this that these those i we you he she they me my our your his her them then there just like really very um uh yeah okay".split(" "));
const content = (t: string) => new Set(t.split(/\s+/).map(stem).filter(w => w.length > 2 && !STOP.has(w)));
async function similarity(a: string, b: string): Promise<number> {
  const [va, vb] = await Promise.all([vec(a), vec(b)]);
  if (va && vb) { let d = 0; for (let k = 0; k < va.length; k++) d += va[k] * vb[k]; return d; }
  const A = content(a), B = content(b);
  if (!A.size || !B.size) return 0;
  return [...A].filter(w => B.has(w)).length / Math.sqrt(A.size * B.size);
}
// Thresholds differ: embeddings score meaning (0..1), word overlap is much sparser
const FIT = () => (embedder ? { high: 0.45, low: 0.25 } : { high: 0.3, low: 0.1 });

// fitPrediction: best match between the sentence and the beats Claude predicted for the next moments
// fitStory: match with where the story is (focus + scene + last sentences)
async function contextFit(text: string, recentLines: string[]) {
  const beats = [...new Set([...expects, ...fulfilled.filter(f => Date.now() - f.at < 15_000)].map(e => e.beat).filter(Boolean))];
  let fitPrediction = 0, bestBeat = "";
  for (const b of beats) { const v = await similarity(text, b); if (v > fitPrediction) { fitPrediction = v; bestBeat = b; } }
  const storyCtx = [state?.focus, state?.scene, ...recentLines.slice(-3).map(l => l.replace(/^\[\d+\] /, ""))].filter(Boolean).join(". ");
  const fitStory = storyCtx ? await similarity(text, storyCtx) : 0.5;
  const f = FIT();
  const insert = !!state && fitPrediction < f.low && fitStory < f.low;
  const confirmed = fitPrediction >= f.high;
  return { fitPrediction, fitStory, bestBeat, insert, confirmed };
}

// ARBITER — when several sounds match one sentence, Claude decides which (up to 2), in what order, on which word.
async function arbitrate(text: string, cands: { id: string; p: number; word: string }[], ctx: { recent: string[]; beats: string[] }): Promise<{ plays: { id: string; word: string }[]; reason: string } | null> {
  try {
    const { input } = await callTool<any>({
        model: "claude-haiku-5-5", max_tokens: 250,
        tools: [{
          name: "choose", description: "Pick the sound(s) for this sentence", input_schema: {
            type: "object", required: ["plays", "reason"], properties: {
              plays: {
                type: "array", maxItems: 2, items: {
                  type: "object", required: ["id", "word"], properties: {
                    id: { type: "string", enum: cands.map(c => c.id) }, word: { type: "string", description: "word in the sentence the sound lands on" }
                  }
                }
              },
              reason: { type: "string" }
            }
          }
        }],
        tool_choice: { type: "tool", name: "choose" },
        messages: [{
          role: "user", content: `Live story sound design. Story now: ${state?.scene ?? "starting"} (tension ${f2(state?.tension ?? 0.3)}, ${mix.arc}).
Story so far (last sentences): ${ctx.recent.slice(-4).join(" / ") || "(start)"}
What you predicted would come next: ${ctx.beats.slice(0, 3).join(" / ") || "(nothing yet)"}
Sentence just spoken: "${text}"
First check: does this sentence actually continue THIS story, or is it a random insert that only shares a word? If it doesn't continue the story, choose nothing.
Candidate sounds: ${cands.map(c => `${c.id} = ${CUES.find(s => s.id === c.id)?.description?.slice(0, 80) || c.id} (on "${c.word}", fast score ${f2(c.p)})`).join("; ")}.
Pick 0, 1 or 2 of them, in the order they should play, each on the word it should land on. Prefer one strong sound over two weak ones.
Pick a sound ONLY if the event it represents is itself happening or has just happened in this sentence. Do NOT pick it because it was predicted, because its noun is the subject of a sentence about something silent, or because it merely relates to the topic. When unsure, choose silence. Empty list = silence.` }],
      }, { label: "arbitrate", timeoutMs: ARBITER_TIMEOUT_MS });
    if (!input || !Array.isArray(input.plays)) return null;
    return { plays: input.plays, reason: String(input.reason ?? "") };
  } catch (e) { logClaudeError("arbitrate", e); return null; }
}

// =====================================================================
// 4b. LISTENING FOR MEANING — the local layers the ranker reads (MiniLM is the primary path; word overlap is the
//     explicit, logged fallback when the model isn't available)
// =====================================================================
// SEMANTIC: each sound is embedded once from label + tags (incl. Claude-prep triggers) + description + instant phrases
// (cached per library hash in .cache/embeddings/); speech is embedded as a rolling window, the current partial / sentence
// plus the previous 1-2 sentences, weighted toward the latest.
const MODEL_ID = "Xenova/all-MiniLM-L6-v2";
const embeds = new EmbedCache(async t => (embedder ? (await embedder(t, { pooling: "mean", normalize: true })).data as Float32Array : null), MODEL_ID);
let fallbackSaid = false;
function semanticFallback(why: string) {
  if (fallbackSaid) return;
  fallbackSaid = true;
  console.error(`[SEMANTIC] FALLBACK: ${why} → semantic feature = word overlap with the sound text, paraphrase layer off (exact words only)`);
}
const cleanWord = (w: string) => w.toLowerCase().replace(/[^a-z']/g, "").replace(/'s$/, "");
const lineText = (l: string) => l.replace(/^\[\d+\] /, "");

// LEXICAL / PARAPHRASE vocabulary per sound (rebuilt when its tags or instant phrases change, e.g. after prep):
//   phrases  multi-word instant phrases and tags ("door slams", "heart pounding")                     → 1.0 when heard
//   event    words that ARE the noise: single-word instant phrases, tags / id words that name a noise → 0.85
//   own      the sound's other single-word tags / id words (often the source object: "dog", "door")  → 0.6
//   nn       any other spoken content word whose MiniLM vector is a near-synonym (cosine ≥ wordNN) of an event or own
//            word ("yapping" ~ "barking"): 0.3 .. 0.7 (≤ 0.45 when the neighbour is only an object word)
type Vocab = { key: string; phrases: string[]; event: Set<string>; own: Set<string>; words: { w: string; event: boolean }[] };
const vocabMemo = new Map<string, Vocab>();
function vocabOf(s: Sound): Vocab {
  const key = JSON.stringify([s.tags, s.instant ?? []]);
  const hit = vocabMemo.get(s.id);
  if (hit && hit.key === key) return hit;
  const single = (xs: string[]) => xs.map(t => t.toLowerCase().trim()).filter(t => t && !t.includes(" "));
  const multi = [...new Set([...(s.instant ?? []), ...s.tags].map(t => t.toLowerCase().trim()).filter(t => t.includes(" ")))];
  const idWords = s.id.split("_").map(t => t.toLowerCase());
  const eventRaw = [...new Set([...single(s.instant ?? []), ...[...single(s.tags), ...idWords].filter(t => EVENT_WORD.test(t))])];
  const ownRaw = [...new Set([...single(s.tags), ...idWords])].filter(t => !eventRaw.includes(t) && !STOP.has(t) && !SMALL.has(t) && t.length > 2);
  const v: Vocab = {
    key, phrases: multi, event: new Set(eventRaw.map(stem)), own: new Set(ownRaw.map(stem)),
    words: [...eventRaw.map(w => ({ w, event: true })), ...ownRaw.map(w => ({ w, event: false }))],
  };
  vocabMemo.set(s.id, v);
  return v;
}
// everything the library needs embedded (primed + cached at startup)
const libraryTexts = () => [...CUES.map(soundText), ...CUES.flatMap(s => vocabOf(s).words.map(x => x.w))];
async function primeSemantic(why: string): Promise<string> {
  if (!embedder) { semanticFallback("MiniLM not loaded"); return "MiniLM unavailable: word-overlap fallback"; }
  const t0 = Date.now();
  const r = await embeds.prime(libraryTexts());
  return `${why}: ${CUES.length} sounds + their words embedded (${r.cached} from cache, ${r.computed} computed, ${Date.now() - t0} ms) → ${r.file}`;
}

// per sound: cosine of the rolling window vs the sound text (or the word-overlap fallback), plus the normalised feature
async function semanticScores(text: string, prevLines: string[]): Promise<Map<string, { cos: number; f: number }>> {
  const m = new Map<string, { cos: number; f: number }>();
  const norm01 = (c: number) => Math.max(0, Math.min(1, (c - PARAMS.semLo) / (PARAMS.semHi - PARAMS.semLo)));
  const win = embedder ? await embeds.windowVec([text, ...prevLines.slice(-2).reverse().map(lineText)]) : null;
  if (!win) {
    semanticFallback(embedder ? "window embedding failed" : "MiniLM not loaded");
    const A = content(text);
    for (const s of CUES) { const B = content(soundText(s)); const c = A.size && B.size ? [...A].filter(w => B.has(w)).length / Math.sqrt(A.size * B.size) : 0; m.set(s.id, { cos: c, f: Math.min(1, c * 2) }); }
    return m;
  }
  for (const s of CUES) { const sv = await embeds.get(soundText(s)); const c = sv ? dot(win, sv) : 0; m.set(s.id, { cos: c, f: norm01(c) }); }
  return m;
}

type Lex = { lex: number; tier: "" | "armed" | "phrase" | "event" | "own" | "nn"; word: string; pos: number; via?: string; negator?: string };
// every (non-small) word of a phrase within a window of its length + 4, any order; returns the word positions
function phraseAt(st: string[], p: string): number[] | null {
  const need = p.split(/\s+/).map(stem).filter(w => w && !SMALL.has(w));
  if (!need.length) return null;
  for (let end = st.length - 1; end >= 0; end--) {
    if (!need.includes(st[end])) continue;
    const from = Math.max(0, end - need.length - 4);
    const idx = need.map(w => { for (let k = end; k >= from; k--) if (st[k] === w) return k; return -1; });
    if (idx.every(k => k >= 0)) return idx;
  }
  return null;
}
// word evidence for one sound in the words heard so far. A hit with no / not / never / without in the 3 words before it
// is a NEGATED hit: it doesn't count as evidence, and if it's the strongest evidence the sound is vetoed.
async function lexicalEvidence(text: string, s: Sound): Promise<{ best: Lex; negated: Lex | null }> {
  const raw = text.split(/\s+/).filter(Boolean);
  const st = raw.map(stem);
  const v = vocabOf(s);
  const hits: (Lex & { at: number[] })[] = [];
  // an ARMED single word must itself be a noise or one of the sound's instant phrases (same rule as the instant path):
  // Claude sometimes arms a bare object ("bus", "boss"), which can be said without the sound
  const armable = (w: string) => w.trim().split(/\s+/).length > 1 || EVENT_WORD.test(w.trim().toLowerCase()) || (s.instant ?? []).includes(w.trim().toLowerCase());
  for (const w of liveFor(s.id)) {
    if (!armable(w) || (fitsNow && !fitsNow.has(s.id))) continue; // armed, but Claude's big picture leaves the sound out
    const at = phraseAt(st, w); if (at) hits.push({ lex: 1, tier: "armed", word: at.map(k => raw[k]).join(" "), pos: Math.min(...at), via: `listen_for "${w}"`, at });
  }
  for (const p of v.phrases) { const at = phraseAt(st, p); if (at) hits.push({ lex: 1, tier: "phrase", word: at.map(k => raw[k]).join(" "), pos: Math.min(...at), via: p, at }); }
  const nnCands: number[] = [];
  st.forEach((w, k) => {
    if (v.event.has(w)) hits.push({ lex: 0.85, tier: "event", word: raw[k], pos: k, at: [k] });
    else if (v.own.has(w)) hits.push({ lex: 0.6, tier: "own", word: raw[k], pos: k, at: [k] });
    else { const c = cleanWord(raw[k]); if (c.length > 2 && !STOP.has(c) && !SMALL.has(c)) nnCands.push(k); }
  });
  // PARAPHRASE: nearest library word by MiniLM (only when the model is up; the fallback is exact words only)
  if (embedder && nnCands.length && v.words.length) {
    for (const k of nnCands) {
      const wv = await embeds.get(cleanWord(raw[k]));
      if (!wv) continue;
      let best = 0, bestW = "", bestEvent = false;
      for (const x of v.words) { const xv = await embeds.get(x.w); if (!xv) continue; const c = dot(wv, xv); if (c > best) { best = c; bestW = x.w; bestEvent = x.event; } }
      if (best >= PARAMS.wordNN) {
        const val = 0.3 + 0.4 * (best - PARAMS.wordNN) / Math.max(0.05, 1 - PARAMS.wordNN);
        hits.push({ lex: bestEvent ? val : Math.min(0.45, val), tier: "nn", word: raw[k], pos: k, via: `~${bestW} ${best.toFixed(2)}`, at: [k] });
      }
    }
  }
  // local negation: the 3 words before the cue (for a phrase: before any of its words); near miss / promise: 5, same clause
  for (const h of hits) for (const k of h.at) { const n = negatedBefore(raw, k) ?? irrealisBefore(raw, k); if (n && !h.at.includes(raw.indexOf(n))) { h.negator = n; break; } }
  // hypothetical / comparative frame ("as if a crowd were cheering", "could break glass"; lib/ranker.ts hypotheticalBefore):
  // such words are no evidence that the sound happens. Dropped without a veto, so the cue is left to Claude's reading
  // (the implied path), the same as on the instant path
  const framed = (h: { at: number[] }) => h.at.some(k => !!hypotheticalBefore(raw, k));
  const order = (a: Lex, b: Lex) => b.lex - a.lex;
  const ok = hits.filter(h => !h.negator && !framed(h)).sort(order), neg = hits.filter(h => h.negator).sort(order);
  return { best: ok[0] ?? { lex: 0, tier: "", word: "", pos: -1 }, negated: neg[0] ?? null };
}

type Ranked = {
  s: Sound; x: number[]; p: number; pri: number; overlap: number; evidence: boolean; weak: boolean; vetoed: boolean; beat: string; live: boolean;
  word: string; lex: Lex; sem: number; notes: string;
};
// THE RANKER for one sentence / partial. `implied` / `negated` come from Claude's reading of this sentence (the implied
// path, after Claude's reply); `priorMap` lets that path use the prior as it was when the sentence was spoken.
async function decide(text: string, now: number, tension: number, fit: number, opt: {
  prevLines?: string[]; implied?: Map<string, Implied>; negated?: Set<string>; priorMap?: Map<string, { p: number; beat: string }>;
} = {}) {
  const pr = opt.priorMap ?? prior(now);
  const onTopic = state?.on_topic ?? 0.7;
  const semMap = await semanticScores(text, opt.prevLines ?? recent);
  const ranked: Ranked[] = [];
  for (const s of CUES) {
    const { best: lx, negated: nlx } = await lexicalEvidence(text, s);
    const pri = pr.get(s.id)?.p ?? 0;
    const imp = opt.implied?.get(s.id);
    const claudeNeg = !!opt.negated?.has(s.id);
    const localNeg = !!nlx && nlx.lex >= lx.lex && !imp; // the strongest word evidence is negated (and Claude didn't read it as happening)
    const sinceMs = Date.now() - (lastPlayed.get(s.id) ?? 0);
    const f: Features = {
      semantic: semMap.get(s.id)?.f ?? 0,
      lexical: lx.lex,
      implied: imp ? imp.confidence : 0,
      prior: pri,
      tensionFit: 1 - Math.abs(tension - s.intensity),
      // Claude's own reading of this very sentence (implied_now) outranks its forward-looking fits_now list
      bigPicture: imp || !fitsNow ? 0 : fitsNow.has(s.id) ? 1 : -1,
      veto: claudeNeg || localNeg ? 1 : 0,
      repeat: sinceMs < 30_000 ? 1 : sinceMs < 90_000 ? 0.5 : 0,
      offTopic: 1 - onTopic,
    };
    const x = toX(f);
    const { p } = rankScore(x, W);
    const live = lx.tier === "armed";
    // EVIDENCE: some word evidence (exact, phrase, armed or paraphrase), Claude reading it as happening, or a sound
    // Claude strongly expects while the speech follows the story. Semantic similarity alone is never evidence.
    const evidence = lx.lex > 0 || !!imp || (pri >= 0.6 && fit >= FIT().low);
    // WEAK = no strong word evidence of its own: left for Claude's reading of the sentence (implied path), not fired here
    // A single event word is weak too once Claude has replied but its big picture doesn't list the sound (left out, or no
    // list given): the instant path's rule for single words ("thunder" in "the thunder in that movie" needs Claude's OK)
    // (not when the latest reply left fits_now out: then a single word is judged as before Claude's first reply)
    const singleUnendorsed = lx.tier === "event" && !!state && !fitsMissing && !fitsNow?.has(s.id);
    const weak = !imp && !(pri >= 0.4 && lx.lex >= 0.3) && (singleUnendorsed || !(lx.tier === "phrase" || lx.tier === "armed" || lx.tier === "event"));
    const cos = semMap.get(s.id)?.cos ?? 0;
    const notes = [lx.tier ? `${lx.tier} "${lx.word}"${lx.via ? ` (${lx.via})` : ""}` : "", nlx ? `negated "${nlx.word}" by "${nlx.negator}"` : "",
      claudeNeg ? "Claude: negated" : "", imp ? `Claude implied "${imp.cue_span}" ${imp.confidence.toFixed(2)}: ${imp.reason}` : "",
      `cos ${cos.toFixed(2)}${embedder ? "" : " (word overlap)"}`].filter(Boolean).join("; ");
    ranked.push({ s, x, p, pri, overlap: lx.lex, evidence, weak, vetoed: f.veto > 0, beat: pr.get(s.id)?.beat ?? "", live, word: lx.word, lex: lx, sem: cos, notes });
  }
  ranked.sort((a, b) => b.p - a.p);
  const best = ranked.find(r => r.evidence && !r.vetoed);
  return { ranked, best: best && best.p > TAU ? best : null as typeof best | null };
}
// one-line feature breakdown for every fire and every near miss (p within 0.1 of the bar)
const NEAR_BAND = 0.1;
function logRank(tag: "RANK" | "NEAR", r: { s: Sound; x: number[]; notes?: string }, tau: number, what: string) {
  say(C.fast, tag, `${r.s.id} ${what}: ${breakdown(r.x, W, tau, r.notes)}`);
}
// near misses of one decision: unfired sounds whose p is within NEAR_BAND of the bar (at most 3, strongest first)
function logNearMisses(ranked: Ranked[], tau: number, fired: Set<string>, where: string) {
  if (!Number.isFinite(tau)) return;
  for (const r of ranked.filter(r => !fired.has(r.s.id) && Math.abs(r.p - tau) <= NEAR_BAND).slice(0, 3))
    logRank("NEAR", r, tau, `${where} not fired${r.vetoed ? " (vetoed)" : r.weak && r.p >= tau ? " (weak: left for Claude's reading)" : !r.evidence ? " (no evidence)" : ""}`);
}

// Which spoken words map to sounds in the library / to the user's keywords
function mapWords(text: string): string {
  const out: string[] = [];
  for (const w of new Set(text.split(/\s+/).map(stem).filter(Boolean))) {
    const sounds = CUES.filter(s => s.tags.some(t => !t.includes(" ") && stem(t) === w)).map(s => s.id);
    const isKey = STORY.keywords.some(k => stem(k) === w);
    if (sounds.length || isKey) out.push(`${w}→${sounds.join("/") || "(keyword, no sound)"}${isKey && sounds.length ? " ★" : ""}`);
  }
  for (const s of CUES) for (const t of s.tags) if (t.includes(" ") && tagHit(norm(text), t)) out.push(`"${t}"→${s.id}`);
  for (const l of liveWords) if (tagHit(norm(text), l.word)) out.push(`"${l.word}"→${l.sound} (live)`);
  return out.length ? out.join("  ") : "no words map to the library";
}

// =====================================================================
// 5. WHOLE-SPEECH PLAN + MIX — keeps sound consistent from start to end
// =====================================================================
// Once at the start, Claude reads the summary and plans the shape of the whole talk:
// how loud the music sits in each part, how many sounds each part may use, and where stingers are allowed.
// After that, every sentence follows this plan, so the speech feels like one designed piece.
type Arc = "setup" | "rising" | "climax" | "falling" | "resolution";
type Section = { music: number; ambience: number; sfxBudget: number; stingers: boolean; gap: number };
const ARCS: Arc[] = ["setup", "rising", "climax", "falling", "resolution"];

// Fallback if the plan call fails (a slow-build story)
let PLAN: Record<Arc, Section> = {
  setup: { music: 0.25, ambience: 0.5, sfxBudget: 1, stingers: false, gap: 3 },
  rising: { music: 0.45, ambience: 0.4, sfxBudget: 2, stingers: false, gap: 2 },
  climax: { music: 0.8, ambience: 0.2, sfxBudget: 2, stingers: true, gap: 1 },
  falling: { music: 0.4, ambience: 0.4, sfxBudget: 1, stingers: false, gap: 2 },
  resolution: { music: 0.2, ambience: 0.3, sfxBudget: 0, stingers: false, gap: 3 },
};

async function planWholeSpeech(shift?: string): Promise<void> {
  const section = {
    type: "object", required: ["music", "ambience", "sfxBudget", "stingers", "gap"], properties: {
      music: { type: "number", description: "background music level 0..1 in this part" },
      ambience: { type: "number", description: "ambience level 0..1" },
      sfxBudget: { type: "integer", description: "max sound effects in this part" },
      stingers: { type: "boolean", description: "allow dramatic stingers (riser, hit) here" },
      gap: { type: "integer", description: "min sentences between two sound effects" }
    }
  };
  try {
    const { input: out } = await callTool<any>({
        model: "claude-haiku-5-5", max_tokens: 1000,
        tools: [{
          name: "plan", description: "Sound plan for each part of the talk",
          input_schema: { type: "object", required: ARCS, properties: Object.fromEntries(ARCS.map(a => [a, section])) }
        }],
        tool_choice: { type: "tool", name: "plan" },
        messages: [{
          role: "user", content: `You are the sound designer for a live talk. Plan the sound for the WHOLE talk so it stays consistent and builds well.
Summary: "${storyNow()}". Tone: ${STORY.tone}. Density: ${STORY.density}.${shift ? `
The talk has shifted: its main thread is now "${shift}" (currently in the ${mix.arc} part). Re-plan for where it is going from here.` : ""}
For each part (setup, rising, climax, falling, resolution) set music level, ambience level, sound budget, whether stingers are allowed, and the min gap.
Music must stay under the voice (never above 0.85). Save the biggest moments for the climax. Fewer sounds is better than too many.` }],
      }, { label: "planWholeSpeech", timeoutMs: PLAN_TIMEOUT_MS });
    // Accept each part only if it came back complete; otherwise keep the previous values for that part
    if (out) for (const a of ARCS) {
      const sec = out[a];
      if (sec && ["music", "ambience", "sfxBudget", "gap"].every(k => typeof sec[k] === "number")) PLAN[a] = { ...sec, stingers: !!sec.stingers };
    }
  } catch (e) { logClaudeError("planWholeSpeech", e); /* keep the previous / fallback plan */ }
}

// Live mix state — smoothed, so levels glide instead of jumping
const mix = { music: 0.5, ambience: 0.4, arc: "setup" as Arc, usedInArc: 0, sentencesSinceSfx: 99 };
const MAX_STEP = 0.16; // max level change per sentence (raise for faster swells, lower for smoother)
const glide = (from: number, to: number) => from + Math.max(-MAX_STEP, Math.min(MAX_STEP, to - from));
type Row = {
  i: number; text: string; arc: Arc; tension: number; music: number; sound: string; at: string;
  label: string; onTopic?: number; claudeMs?: number; hindsight?: string; thread?: string;
  expected: string; outcome: "hit" | "surprise" | "quiet" | "no prediction"
};
const timeline: Row[] = [];
let testLabel = "unlabeled"; // set with /test 80

// Called every sentence: move levels toward the plan for this part of the story
function updateMix(tension: number) {
  const sec = PLAN[mix.arc];
  // tension pushes music up inside the part's range; when effects aren't needed, music carries a bit more
  // music swings with tension (calm = softer, tense = louder) but never disappears; ceiling 0.6 keeps it under the effects
  const swing = 0.5 + 0.5 * Math.pow(Math.max(0, Math.min(1, tension)), 1.2);
  // floor 0.45: the plan's quiet parts (0.25 × calm) used to sit ~28 dB down and vanish under the voice ducking
  const target = Math.min(0.8, 0.45 + 0.45 * (sec.music * swing * 1.2 + 0.06 * (1 - (state?.sound_need ?? 0.5))));
  mix.music = glide(mix.music, target);
  // predict.ts only states the INTENT (plan levels); the mixer (player.ts) keeps the ambience under the music
  mix.ambience = glide(mix.ambience, sec.ambience);
  setLevel("music", mix.music); setLevel("ambience", mix.ambience); // restarts a bed only when it moved noticeably
}

// Arc moves forward only (no jumping back from climax to setup on one odd sentence)
function setArc(arc: string) {
  const next = arc as Arc;
  if (ARCS.indexOf(next) > ARCS.indexOf(mix.arc)) {
    say(C.music, "PLAN", `story moved ${mix.arc} → ${next}: music ~${f2(PLAN[next].music)}, ${budget(next)} sounds, stingers ${PLAN[next].stingers ? "on" : "off"}`);
    mix.arc = next; mix.usedInArc = 0;
  }
}

// Does the plan allow a sound right now? RETURNS a reason if not
// Plan budgets are for a ~5 min talk; a longer talk gets more sounds, a shorter one fewer
// Every part of the talk gets a few sounds even in a short talk (a 1-min talk used to allow just 1 per part)
const minBudget = { subtle: 1, normal: 2, expressive: 3 };
const budget = (arc: Arc) => PLAN[arc].sfxBudget === 0 && STORY.density === "subtle" ? 0
  : Math.max(minBudget[STORY.density], Math.round((PLAN[arc].sfxBudget * clock.estMin) / 5));
// Gap is capped by density, so a cautious plan can't silence a short talk
const gapCap = { subtle: 3, normal: 1, expressive: 0 }; // sentences between sounds (0 = back-to-back allowed)
const gap = (arc: Arc) => Math.min(PLAN[arc].gap, gapCap[STORY.density]);

// DRAMATIC STINGER: what the "stingers saved for later" rule was written for (the demo's riser / hit, the planner's base
// riser / swell). The library has no stinger flag: toSounds() makes EVERY speculative non-loop sfx a "stinger", and the
// planner's "speculative" also covers ordinary fade-out-able sounds (rain_on_roof, wind_gust, crowd_murmur_bar). Layer,
// intensity and tags don't separate them (prep adds trigger words to the tags), so the narrowest signal is the sound's
// own NAME: role "stinger" AND an id / label word that names a musical stinger. Anything else counts as ordinary sfx.
const STINGER_NAME = /^(riser|swell|stinger|sting|braam|whoosh|swoosh|hit)$/;
const isDramaticStinger = (s: Sound) => s.role === "stinger" &&
  [...s.id.split("_"), ...(s.label ?? "").toLowerCase().split(/[^a-z]+/)].some(w => STINGER_NAME.test(w));
function planBlocks(s: Sound): string | null {
  const sec = PLAN[mix.arc];
  // a moment that strongly needs sound (need ≥ 0.8) may go one over the part's budget
  const extra = (state?.sound_need ?? 0) >= 0.8 ? 1 : 0;
  if (!PLAN_LIMITS_OFF && mix.usedInArc >= budget(mix.arc) + extra) return `budget for ${mix.arc} used (${budget(mix.arc)} for a ${clock.estMin} min talk)`;
  if (!PLAN_LIMITS_OFF && mix.sentencesSinceSfx < gap(mix.arc)) return `too soon (gap ${gap(mix.arc)} sentences in ${mix.arc})`;
  // Stingers wait for the climax — unless the story is clearly peaking right now (the speech wins over the plan)
  // Only DRAMATIC stingers (isDramaticStinger: riser / swell / hit ...), never an ordinary sound that toSounds() calls a
  // "stinger" only because the planner marked it speculative (rain, wind, crowd murmur); SYNC_PLAN_LIMITS=off lifts it too
  if (!PLAN_LIMITS_OFF && isDramaticStinger(s) && !sec.stingers && (state?.tension ?? 0) < 0.75) return `stingers saved for later (not in ${mix.arc})`;
  return null;
}

const bar = (x: number) => "█".repeat(Math.round(x * 10)).padEnd(10, "·");

// =====================================================================
// 6. MAIN — wire it together and print
// =====================================================================
const C = { slow: "\x1b[35m", fast: "\x1b[90m", play: "\x1b[32m", music: "\x1b[36m", heard: "\x1b[1m", off: "\x1b[0m" };
// The console shows the useful lines; --verbose adds the scoring internals
const HIDDEN = new Set(["MAP", "FIT", "FAST", "LATENCY", "LEARN", "EVAL", "KEYWORDS", "NEED", "SCENE", "TIME", "MIX", "STREAM", "ASK", "SILENCE", "CLAUDE"]);
const say = (color: string, tag: string, msg: string) => { if (!process.argv.includes("--verbose") && HIDDEN.has(tag)) return; console.log(`${color}[${tag}]${C.off} ${msg}`); };
const f2 = (x: number) => x.toFixed(2);

let index = -1, state: State | null = null, lastTracked = -1;
const recent: string[] = [];
const layer = { music: { now: "", vote: "", n: 0 }, ambience: { now: "", vote: "", n: 0 } };

function vote(name: "music" | "ambience", value: string) {
  const L = layer[name];
  // "none": nothing in the library fits the place the speaker is in → the ambience fades out (2 votes, like any switch)
  if (name === "ambience" && value === "none") {
    if (!L.now) { L.vote = ""; L.n = 0; return; }
    L.n = value === L.vote ? L.n + 1 : 1; L.vote = value;
    if (L.n < 2) return say(C.music, "MUSIC", "ambience leaning none (1/2): nothing in the library fits this place");
    L.now = ""; L.vote = ""; L.n = 0;
    say(C.music, "MUSIC", "ambience → none (no bed in the library fits where the story is)");
    setLoop("ambience", undefined, 0);
    return;
  }
  if (!value || value === L.now) { L.vote = ""; L.n = 0; return; }
  L.n = value === L.vote ? L.n + 1 : 1; L.vote = value;
  // nothing playing yet → start now (never leave the talk without music); later switches need 2 votes
  if (L.n < 2 && L.now) return say(C.music, "MUSIC", `${name} leaning ${value} (1/2)`);
  let found = LIBRARY.find(s => (name === "music" ? s.mood : s.setting) === value);
  // no file for that mood yet: with NO music playing, start any music that has a file (never a talk without music);
  // otherwise keep what's playing instead of "switching" to nothing
  if (!found?.files?.length && name === "music" && !L.now) {
    found = LIBRARY.find(s => s.role === "music" && s.files?.length);
    if (found) value = found.mood ?? value;
  }
  if (!found?.files?.length) { L.vote = ""; L.n = 0; return; }
  const sound = found?.id;
  const verb = L.now ? "SWITCH" : "START";
  L.now = value; L.vote = ""; L.n = 0;
  say(C.music, "MUSIC", `${verb} ${name} → ${value} (${sound}${found?.files?.length ? ", playing" : ""})`);
  startBed(name, found);
}

const FILLER = new Set(["um", "uh", "so", "yeah", "like", "okay", "and", "the", "a", "i"]);
const meaningful = (t: string) => { const w = t.toLowerCase().split(/\s+/).filter(Boolean); return w.length >= 4 && w.filter(x => !FILLER.has(x)).length >= 3; };

// "/time 8" → new estimate; the next Claude call and the sound budgets use it right away
function setEstimate(min: number) {
  if (!(min > 0)) return say(C.music, "TIME", "usage: /time 8   (minutes)");
  const old = clock.estMin;
  clock.estMin = min;
  say(C.music, "TIME", `estimate ${old} → ${min} min. Now ${clockText()}, time suggests "${arcByTime()}". ` +
    `Budgets now: ${ARCS.map(a => `${a} ${budget(a)}`).join(", ")}`);
}

let overtimeWarned = false;
let cfInsert = false;
const pendingLabels = new Map<number, { cands: { id: string; x: number[] }[]; played: string; anticipated: string[] }>();
let lastSoundX: number[] = [];
let lastDisagree = "";
// Current bar for p(play): off-topic raises it, unrelated speech pauses effects, sound need moves it
function currentTau(now = index + 1) {
  const onTopic = state?.on_topic ?? 1;
  // sound_need describes the LAST sentence; if Claude strongly expects an event right now, that need counts too
  const topPrior = Math.max(0, ...[...prior(now).values()].map(v => v.p));
  const need = Math.max(state?.sound_need ?? 0.5, topPrior >= 0.6 ? topPrior : 0);
  // dry spell: after ~20 s with no sound the bar slowly drops, so the system can't settle into silence
  const dry = Math.min(0.2, Math.max(0, Date.now() - lastAnyPlay - 20_000) / 100_000);
  const tauNow = onTopic < 0.3 ? Infinity
    : Math.max(0.3, Math.min(0.95, TAU + (onTopic < 0.5 ? 0.3 * (0.5 - onTopic) * 2 : 0) + 0.4 * (0.5 - need) - dry));
  return { onTopic, need, tauNow };
}

type Cand = { s: Sound; x: number[]; p: number; live: boolean; beat: string };
let lastAnyPlay = Date.now();
// HOW SHOULD THIS SOUND BE TREATED? Two inputs, kept apart:
//   · the SOUND (metadata, written once by the planner): its story weight (`emphasis`) and its own character (`softness`)
//   · the SCENE (live): tension, where we are in the arc, how much sound the moment needs, whether Claude expected it
// Output is a treatment, not just a volume: `liftDb` relative to the music (negative = tucked UNDER it, 0 = merged,
// positive = standing out), a low-pass + room amount that soften it into the scene, and an attack time.
// A pivotal sound in a calm, reflective scene is therefore softened, not shouted; a sharp sound in a tense one is lifted.
const emphasisOf = (s: Sound) => s.emphasis ?? (s.role === "stinger" ? 0.85 : s.id.split("_").some(t => EVENT_WORD.test(t)) ? 0.7 : 0.35);
// The planner's softness is a guess from the sound's NAME; the clip that was actually fetched can differ (a "door" clip may
// be a slam or a creak). So it is blended with softness MEASURED from that clip.
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
// Measured sharpness is about TRANSIENTS, not brightness: a discrete hit (the loudest 10 ms far above the clip's typical 10 ms,
// fast rise) is sharp; a steady texture (flat envelope: rain, crowd, hum, wind) is gentle however hissy it is. Brightness only
// nudges it. This is a property of the audio, so it holds for any genre or sound the scraper returns.
function measuredSoftness(s: Sound): number | undefined {
  const p = soundProfile(s.files?.[0]);
  if (!p || p.seconds < 0.15) return undefined; // too short to measure reliably → rely on the planner's softness
  const n = (v: number, a: number, b: number) => clamp01((v - a) / (b - a));
  const impulse = n(p.impulseDb, 3, 14), rise = 1 - n(p.riseMs, 10, 150), bright = n(p.zcrHz, 1500, 5000);
  return 1 - impulse * (0.55 + 0.3 * rise + 0.15 * bright);
}
const softnessOf = (s: Sound) => {
  const m = measuredSoftness(s);
  return m !== undefined && s.softness !== undefined ? 0.6 * m + 0.4 * s.softness : m ?? s.softness ?? (s.id.split("_").some(t => EVENT_WORD.test(t)) ? 0.3 : 0.5);
};
const ARC_ENERGY: Record<string, number> = { setup: 0.3, rising: 0.6, climax: 1, falling: 0.4, resolution: 0.2 };
function treatment(r: Cand, volScale = 1) {
  const need = state?.sound_need ?? 0.5;
  const sceneEnergy = 0.6 * (state?.tension ?? 0.3) + 0.4 * (ARC_ENERGY[mix.arc] ?? 0.4);
  const expected = r.live || r.beat || fitsNow?.has(r.s.id) ? 1 : 0;
  // presence: how far this sound should come forward right now (0 = sit inside the music, 1 = clearly in front)
  let presence = 0.45 * emphasisOf(r.s) + 0.4 * sceneEnergy + 0.15 * expected + 0.15 * (need - 0.5) + 0.12 * (r.s.intensity - 0.5) - (1 - volScale);
  // BIG PICTURE FIRST: Claude's scene mix (fx_blend) decides how effects sit in this scene; the sound's own metadata
  // (emphasis, intensity) only moves it within that
  if (typeof state?.fx_blend === "number") presence = 0.6 * Math.max(0, Math.min(1, state.fx_blend)) + 0.4 * presence;
  presence = Math.max(0, Math.min(1, presence));
  // softening grows when the sound should sit back or is gentle by nature
  const soften = Math.max(0, Math.min(1, 0.55 * (1 - presence) + 0.45 * softnessOf(r.s)));
  // softening never goes below 4 kHz: at 2.5 kHz a sound under a live voice turned into a dull thud nobody noticed
  const lowpassHz = soften < 0.3 ? undefined : Math.round(Math.exp(Math.log(16000) + (Math.log(4000) - Math.log(16000)) * ((soften - 0.3) / 0.7)));
  return {
    presence, soften, lowpassHz,
    // +1 … +8 dB over the music, from the planner's emphasis + the scene: a passing detail sits just above the music
    // (blends in), a pivotal hit stands out. Was +2 … +12, which with the ducking left effects ~15-20 dB over the music:
    // every sound popped out on its own instead of merging. Never below +1: under the voice it would vanish.
    liftDb: 1 + 7 * presence,
    wet: 0.5 + 0.8 * soften,
    // fades: the planner decided how this sound starts (attack) and ends (tail); the scene's softening is blended in so a
    // sound that has to sit back also eases in and dissolves out, and a hard hit in a tense scene keeps its natural edge
    attackMs: Math.round(r.s.attack !== undefined ? 0.65 * (8 + r.s.attack ** 2 * 600) + 0.35 * (8 + soften * soften * 120) : 8 + soften * soften * 120),
    releaseMs: Math.round(r.s.tail !== undefined ? 0.65 * (120 + r.s.tail ** 2 * 2200) + 0.35 * (120 + soften * soften * 1400) : 120 + soften * soften * 1400),
  };
}
// FIRE HOOK (replay harness, tests): told about every sound that fires, and which path fired it
export type FirePath = "instant" | "early" | "decide" | "arbiter" | "implied" | "monitor" | "late";
export type FireEvent = { soundId: string; word: string; path: FirePath; text: string; at: number };
let fireHook: ((e: FireEvent) => void) | null = null;
// HEARD HOOK (eval latency): told about every partial / final transcript the moment the engine receives it
let heardHook: ((text: string, final: boolean, at: number) => void) | null = null;
const PATH_OF: Record<string, FirePath> = { "PLAY INSTANT": "instant", "PLAY EARLY": "early", "PLAY": "decide", "PLAY IMPLIED": "implied", "PLAY FAST": "monitor", "PLAY LATE": "late" };
function playSound(r: Cand, word: string, text: string, tag = "PLAY", volScale = 1, path: FirePath = PATH_OF[tag] ?? "decide") {
  fireHook?.({ soundId: r.s.id, word, path, text, at: Date.now() });
  noteFire(r.s, word, text); // master library: counted + its trigger text remembered for the end-of-run write-back
  lastSound = r.s.id; lastSoundX = r.x; lastAnyPlay = Date.now();
  lastPlayed.set(r.s.id, Date.now());
  consume(r.s.id);
  mix.usedInArc++; mix.sentencesSinceSfx = 0;
  const tr = treatment(r, volScale);
  const tw = triggerWord(text, r.s);
  const when = word ? `on "${word}"${tw && tag === "PLAY" ? ` (~${Math.round(tw.pos * 100)}% into the phrase)` : ""}` : "at phrase end";
  playOnce(fileOf(r.s), 1, { role: r.s.role, liftDb: tr.liftDb, attackMs: tr.attackMs, releaseMs: tr.releaseMs, maxS: r.s.lengthS ? r.s.lengthS * 1.25 : undefined, lowpassHz: tr.lowpassHz, wet: tr.wet });
  say(C.play, tag, `${r.s.id}${r.s.files?.length ? " ♪" : ""} ${when}, ${tr.liftDb >= 4 ? "in front" : tr.liftDb >= 0 ? "merged" : "tucked under"} ${tr.liftDb >= 0 ? "+" : ""}${tr.liftDb.toFixed(1)} dB vs music, soften ${f2(tr.soften)}${tr.lowpassHz ? ` (low-pass ${tr.lowpassHz} Hz)` : ""}, room ${f2(tr.wet)}, fade in ${tr.attackMs} / out ${tr.releaseMs} ms  (p ${f2(r.p)}${r.live ? ", live keyword" : ""}${r.beat ? `, Claude expected: "${r.beat}"` : ""}, ${mix.usedInArc}/${budget(mix.arc)} in ${mix.arc})`);
}

// INSTANT PATH (pure string matching, ~1 ms, no AI and no embeddings): runs on EVERY partial transcript.
// Fires when the newest words contain
//   · an ARMED phrase (Claude listed it ahead of time as "will happen soon": pre-approved), or
//   · an INSTANT phrase that names the sound itself ("dog barks", "gunshot"; library prep writes these once).
// A bare noun ("my dog", "the door") is never instant. Only the last 6 words are scanned, so a sound is never
// triggered by something said long ago: late is worse than silent.
const instantGate = { last: 0, prevTail: [] as string[], vetoed: new Set<string>() };
const REPEAT_MS = 15_000; // the same effect again within 15 s sounds like a glitch
const usedWord = new Map<string, number>(); // stemmed trigger word → when a sound last fired on it
const SMALL = new Set(["the", "a", "an", "my", "his", "her", "their", "our", "your", "its", "went", "off", "up", "on", "of", "to", "and", "is", "was", "are"]);
// Claude's big-picture list (refreshed every sentence): sounds that genuinely enhance the story right now.
// null until the first update (the library was built for this theme, so everything is allowed until then).
let fitsNow: Set<string> | null = null;
// FITS_NOW MISSING: the latest applied reply had no fits_now (it is required, but a reply can still leave it out). The
// single-word rule then falls back to its pre-Claude behaviour (cold seed or own-word backing) instead of blocking
// literal words on the previous, stale list. Counted: fitsStats.missing of fitsStats.replies (logged with each miss).
let fitsMissing = false;
const fitsStats = { replies: 0, missing: 0 };
// CURRENT LISTEN_FOR: "sound|word" for the listen_for items of the latest applied reply itself (empty when that reply gave
// none and the previous list was kept). An instant hit armed by one of these bypasses the fits_now exclusion.
let listenNow = new Set<string>();
// NEGATED HOLD: sounds in the latest applied reply's `negated` (talked about, metaphor, hypothetical, ...) → the last
// sentence whose instant hits are held (the 2 sentences after the one Claude read). Replaced by every applied reply.
// Not held: an explicit event phrase (heardEvent: a multi-word phrase + an event verb heard with it, lib/ranker.ts
// eventVerbIn) or a phrase armed in the latest reply's listen_for. negHoldFrom = the sentence the hold's reply was
// about: a streamed implied_now item for a NEWER sentence lifts the hold before its reply lands; an applied newer reply
// replaces the list, so one that lists the sound (fits_now / implied_now) without negating it again leaves no hold.
let negHold = new Map<string, number>();
let negHoldFrom = -1;
// COLD-START SEED (built from the prepared library, or its heuristic phrases, before the talk starts): per sound, the
// single-word instant phrases that exactly match the sound's own label / id words or tags. Used only before Claude's first reply (fitsNow and state still null),
// so the first relevant sentence of a cold run can fire before Claude answers. Multi-word instant
// phrases never needed fitsNow.
const coldSeed = new Map<string, Set<string>>();
function seedColdStart(): string {
  coldSeed.clear();
  const parts: string[] = [];
  for (const s of CUES) {
    const own = new Set([...s.id.split("_"), ...s.tags].map(t => t.toLowerCase().trim()).filter(t => t && !t.includes(" ")).map(stem));
    const words = (s.instant ?? []).map(p => p.trim().toLowerCase()).filter(p => p && !p.includes(" ") && own.has(stem(p)));
    const multi = (s.instant ?? []).filter(p => p.trim().includes(" "));
    if (words.length) coldSeed.set(s.id, new Set(words));
    if (words.length || multi.length) parts.push(`${s.id}: ${[...words, ...multi.map(m => `"${m}"`)].slice(0, 6).join(", ")}`);
  }
  return parts.join(" | ") || "(no strong phrases in this library)";
}
// `final`: the finished sentence (its last word is final too, so it needs no second sighting; see the stability check)
function instantScan(text: string, lagMs: number, arrived: number, final = false): boolean {
  const now = Date.now();
  if (now - instantGate.last < 1500) return false; // sounds don't pile up ("a gunshot cracked" = one event, not gunshot + glass crack)
  // LOOSER MATCHING: the last 8 words; a phrase's words may be up to 4 words apart, in any order
  // ("engines roared" ~ "the engines are already roaring", "doorbell rang" ~ "the doorbell finally rang")
  const allWords = text.split(/\s+/).filter(Boolean);
  const off = Math.max(0, allWords.length - 8);
  const tailWords = allWords.slice(off).map(stem);
  const near = (phrase: string) => !!phraseAt(tailWords, phrase);
  // LOCAL NEGATION VETO: "there was no thunder", "her heart wasn't beating": a negator in the 3 words before the cue
  const negationOf = (phrase: string): string | null => {
    const at = phraseAt(tailWords, phrase);
    for (const k of at ?? []) { const n = negatedBefore(allWords, off + k) ?? irrealisBefore(allWords, off + k); if (n) return n; }
    return null;
  };
  const frameOf = (phrase: string): string | null => {
    for (const k of phraseAt(tailWords, phrase) ?? []) { const f = hypotheticalBefore(allWords, off + k); if (f) return f; }
    return null;
  };
  // EXPLICIT EVENT PHRASE (negated hold exemption): a multi-word phrase matched here AND an event verb heard from its
  // first matched word to 3 words after its last ("the alarm goes off" yes; "going like an alarm clock" no)
  const heardEvent = (phrase: string): string | null => {
    if (phrase.trim().split(/\s+/).length < 2) return null;
    const at = phraseAt(tailWords, phrase);
    return at ? eventVerbIn(allWords, off + Math.min(...at), off + Math.max(...at) + 3) : null;
  };
  const hits: { s: Sound; x: number[]; pr: any; armed?: string; hitPhrase: string; hitWords: string[]; rank: number }[] = [];
  for (const s of CUES) {
    if (early.played.some(e => e.id === s.id) || now - (lastPlayed.get(s.id) ?? 0) < REPEAT_MS) continue;
    // a single ARMED word must itself be a noise ("thunder", "bang") or one of the sound's instant phrases; a bare
    // object ("elevator", "door") can be mentioned without the sound ("the elevator at my gym is broken")
    const armable = (w: string) => w.trim().split(/\s+/).length > 1 || EVENT_WORD.test(w.trim().toLowerCase()) || (s.instant ?? []).includes(w.trim().toLowerCase());
    // Claude's lists can disagree (a phrase armed for a sound its big picture leaves out): the big picture wins
    const armed = fitsNow && !fitsNow.has(s.id) ? undefined : liveFor(s.id).find(w => armable(w) && near(w));
    const named = armed ? undefined : (s.instant ?? []).find(p => near(p));
    // Only a SINGLE word needs the big picture's blessing ("thunder" in "the thunder in that movie"); a phrase that
    // names the sound happening ("thunder crashed", "doorbell rang") fires on its own. Clearly unrelated speech
    // (Claude's on-topic < 0.2) gets nothing it didn't arm.
    const single = !!named && named.trim().split(/\s+/).length === 1;
    if (named && (state?.on_topic ?? 1) < 0.2) continue;
    // a single word ("ring") needs Claude's big-picture OK, OR another word of the sound itself right next to it
    // ("the PHONE rang" → phone_ring yes; "the castle bells rang" → phone_ring no)
    if (single) {
      const w0 = stem(named!.trim());
      // (content words only: "in" from "a person screaming in terror" must not back "movies with screaming in them")
      const ownOther = [...s.id.split("_"), ...(s.description ?? "").split(/\s+/)].map(stem).filter(w => w && w !== w0 && !SMALL.has(w) && !STOP.has(w) && w.length > 2);
      const backed = ownOther.some(w => tailWords.includes(w));
      // COLD START: until Claude's first reply (and its big-picture list) arrives, a single word seeded from the library itself
      // (it IS one of the sound's own label words / tags) counts as approved
      // (the seed covers the cold start only: once Claude has replied, a reply without fits_now doesn't keep it on)
      // (and again whenever the latest reply left fits_now out: then only the seed or own-word backing count, as before Claude)
      const seededOk = ((!fitsNow && !state) || fitsMissing) && (coldSeed.get(s.id)?.has(named!.trim().toLowerCase()) ?? false);
      const listed = !fitsMissing && !!fitsNow?.has(s.id);
      if ((!backed && !seededOk && !listed) || (state?.sound_need ?? 0.5) < 0.2) continue;
    }
    if (!armed && !named) continue;
    // NEGATED HOLD: Claude's latest reply put this sound in `negated` → its single-word instant hits wait 2 sentences
    // (implied path decides). An explicit event phrase ("alarm goes off") or a phrase the latest reply armed is not held.
    const heldTo = negHold.get(s.id);
    // (every matching phrase counts: the first match can be the single word "bark" while "dog barks" matches too)
    const holdExempt = (!!armed && listenNow.has(`${s.id}|${armed.trim().toLowerCase()}`)) ||
      [armed, ...(s.instant ?? [])].some(p => !!p && !!heardEvent(p));
    if (heldTo !== undefined && index + 1 <= heldTo && !holdExempt) {
      if (!instantGate.vetoed.has(s.id)) say(C.fast, "RANK", `${s.id} instant HELD: Claude's latest reply negated it, instant hits held through [${heldTo}] (left to Claude's reading)`);
      instantGate.vetoed.add(s.id); continue;
    }
    const negator = negationOf((armed ?? named)!);
    if (negator) {
      if (!instantGate.vetoed.has(s.id)) say(C.fast, "RANK", `${s.id} instant VETOED: "${negator}" negates "${armed ?? named}" (local negation)`);
      instantGate.vetoed.add(s.id); continue; // logged once per sentence
    }
    // HYPOTHETICAL / COMPARATIVE FRAME (lib/ranker.ts hypotheticalBefore): "as if a crowd were cheering", "could break glass"
    const frame = frameOf((armed ?? named)!);
    if (frame) {
      if (!instantGate.vetoed.has(s.id)) say(C.fast, "RANK", `${s.id} instant VETOED: "${frame}" frames "${armed ?? named}" as hypothetical (left to Claude's reading)`);
      instantGate.vetoed.add(s.id); continue;
    }
    // ONE SPOKEN WORD = ONE SOUND: "glass shattered" must not fire both glass_break and plate_crash
    const hitWords = ((armed ?? named)!).split(/\s+/).map(stem).filter(w => w && !SMALL.has(w));
    if (hitWords.some(w => now - (usedWord.get(w) ?? 0) < 4000)) continue;
    if (s.role === "stinger" && planBlocks(s)) continue; // stingers still wait for their moment
    const pr = prior(index + 1).get(s.id);
    const hitPhrase = (armed ?? named)!;
    const sinceMs = now - (lastPlayed.get(s.id) ?? 0);
    const x = toX({
      semantic: 0, lexical: armed || hitPhrase.trim().includes(" ") ? 1 : 0.85, implied: 0, prior: pr?.p ?? 0,
      tensionFit: 1 - Math.abs((state?.tension ?? 0.3) - s.intensity), bigPicture: !fitsNow ? 0 : fitsNow.has(s.id) ? 1 : -1,
      veto: 0, repeat: sinceMs < 30_000 ? 1 : sinceMs < 90_000 ? 0.5 : 0, offTopic: 1 - (state?.on_topic ?? 0.7),
    });
    // FITS_NOW EXCLUSION (lib/ranker.ts fitsExcludes): Claude's big picture lists other sounds and not this one → any
    // instant hit (a phrase, or a single word backed by the sound's own word or the cold seed) must clear the ranker bar
    // with this breakdown instead of bypassing it. A phrase armed in the CURRENT reply's listen_for still bypasses it, and
    // so does the hit itself when it is an explicit event phrase (heardEvent: "that's when the alarm goes off"); a single-word
    // hit stays excluded even if another phrase of the sound is heard ("phone … rings" must not pass "rings"). The
    // negation / irrealis / hypothetical vetoes above already ran.
    const armedNow = !!armed && listenNow.has(`${s.id}|${armed.trim().toLowerCase()}`);
    const others = !armedNow && !heardEvent(hitPhrase) ? fitsExcludes(fitsNow, fitsMissing, s.id) : null;
    if (others) {
      const { tauNow } = currentTau();
      const { p } = rankScore(x, W);
      if (!(p >= tauNow)) {
        if (!instantGate.vetoed.has(s.id)) logRank("NEAR", { s, x, notes: `instant ${single ? "word" : "phrase"} "${hitPhrase}" held (fits_now excludes): fits_now lists ${others.slice(0, 4).join(", ")} but not ${s.id}, so it needs p ≥ τ` }, tauNow, "not fired instant");
        instantGate.vetoed.add(s.id); continue;
      }
    }
    // OWNERSHIP: is the heard word part of what this sound IS (its own id / planner description), not just something Claude
    // armed or a scraped clip's tag? ("creak" belongs to floorboard_creak, not to a door slam whose clip happens to carry that tag)
    const own = new Set([...s.id.split("_"), ...(s.description ?? "").split(/\s+/)].map(stem).filter(Boolean));
    const owns = hitWords.some(w => own.has(w)) ? 1 : 0;
    const rank = (armed ? 3 : 0) + owns * 3.5 + (pr?.p ?? 0) * 2 + (fitsNow?.has(s.id) ? 1 : 0) + Math.min(2, hitPhrase.trim().split(/\s+/).length) * 0.3;
    hits.push({ s, x, pr, armed, hitPhrase, hitWords, rank });
  }
  const lastWord = tailWords[tailWords.length - 1];
  const prevTail = instantGate.prevTail;
  instantGate.prevTail = tailWords;
  // a single word that is the newest word of a PARTIAL must be seen twice (speech-to-text revises the last word);
  // in the final sentence it is settled, so the last word of a sentence can fire too
  const stable = hits.filter(h => final || h.hitWords.length > 1 || h.hitWords[0] !== lastWord || prevTail.includes(h.hitWords[0]));
  if (!stable.length) return false;
  const { s, x, pr, armed, hitPhrase, hitWords } = stable.sort((a, b) => b.rank - a.rank)[0];
  instantGate.last = now;
  for (const w of hitWords) usedWord.set(w, now);
  // prominence follows confidence: armed (Claude expected it) full, name-only a little softer
  playSound({ s, x, p: armed ? 0.95 : 0.85, live: !!armed, beat: pr?.beat ?? "" }, hitPhrase, text, "PLAY INSTANT", armed ? 1 : 0.85);
  logRank("RANK", { s, x, notes: `RULE instant${final ? " (final transcript)" : ""}: ${armed ? `armed "${hitPhrase}" (Claude listen_for)` : `names the sound "${hitPhrase}"`}, sem not computed on this path` }, currentTau().tauNow, "FIRED instant");
  early.played.push({ id: s.id, x });
  const ms = lagMs + (Date.now() - arrived);
  lat.early.push(ms);
  say(C.fast, "LATENCY", `instant: ${s.id} fired ${ms} ms after "${hitPhrase}" was transcribed${armed ? " (armed by Claude)" : " (names the sound)"}${hits.length > 1 ? `; also matched ${hits.length - 1} other sound(s), picked the best fit` : ""}`);
  return true;
}

// EARLY FIRE while you're still talking (streaming only). Only the safe case fires here:
// the words so far CONFIRM one of Claude's predictions and exactly one sound clearly matches.
// Everything else waits for the full sentence (and Claude's context check if needed).
const early = { played: [] as { id: string; x: number[] }[], busy: false, lastWords: 0, t0: 0 };
async function handlePartial(text: string, lagMs = 0) {
  const arrived = Date.now();
  heardHook?.(text, false, arrived);
  duck(); // words are coming in: dip the beds so the voice stays clear
  monitor?.watch(text); // fast lane: named sounds the library doesn't have (background, never waited on)
  if (instantScan(text, lagMs, arrived)) return;
  const n = text.split(/\s+/).length;
  if (!early.t0) early.t0 = Date.now();
  if (early.busy || n === early.lastWords || n < 3 || !state) return;
  early.busy = true; early.lastWords = n;
  try {
    const { tauNow } = currentTau();
    if (tauNow === Infinity) return;
    const cf = await contextFit(text, recent);
    const d = await decide(text, index + 1, state.tension, Math.max(cf.fitPrediction, cf.fitStory));
    const c = d.ranked.filter(r => r.evidence && !r.vetoed && !early.played.some(e => e.id === r.s.id));
    // fire early when the words confirm a prediction, or when one sound is clearly named (phrase / live keyword)
    if (c.length !== 1 || c[0].weak || c[0].p <= tauNow || planBlocks(c[0].s)) return;
    if (!cf.confirmed && !(c[0].overlap >= 0.75 || c[0].live)) return;
    if (Date.now() - (lastPlayed.get(c[0].s.id) ?? 0) < REPEAT_MS) return;
    const word = triggerWord(text, c[0].s)?.word ?? "";
    if (!word) return; // nothing in the words names it: the sentence-level decision handles it
    say(C.fast, "FIT", `"${text}" confirms "${cf.bestBeat}" (${f2(cf.fitPrediction)}) — firing before the sentence ends`);
    playSound(c[0], word, text, "PLAY EARLY");
    logRank("RANK", c[0], tauNow, "FIRED early");
    lat.early.push(lagMs + (Date.now() - arrived));
    say(C.fast, "LATENCY", `early sound fired ${lagMs + (Date.now() - arrived)} ms after you said "${word}" (speech-to-text ${lagMs} ms + decision ${Date.now() - arrived} ms)`);
    early.played.push({ id: c[0].s.id, x: c[0].x });
  } finally { early.busy = false; }
}

// LATENCY: measured per sentence, so you can see the fast and slow loops actually working
const lat = { stt: [] as number[], fast: [] as number[], check: [] as number[], claude: [] as number[], early: [] as number[] };
const avgMs = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : 0);
let sttLag = 0;

// Sentences are handled one at a time, in order (the arbiter may wait on Claude)
let chain = Promise.resolve();
let engineErrors = 0; // sentences / replies that threw (logged; the replay harness fails on any)
const handleQueued = (text: string, lagMs = 0) => {
  const arrived = Date.now();
  if (!text.trim().startsWith("/")) duck();
  chain = chain.then(() => { sttLag = lagMs; return handle(text, arrived); }).catch(e => { engineErrors++; console.error(e); });
};

async function handle(text: string, arrived = Date.now()) {
  text = text.trim();
  if (!text) return;
  if (text.startsWith("/")) return command(text);
  monitor?.watch(text, true);
  if (progress() > 1 && !overtimeWarned) { overtimeWarned = true; say(C.music, "TIME", `past the ${clock.estMin} min estimate. Type /time N to extend, or the sound will wind down.`); }
  say(C.heard, "HEARD", text);
  const slot = index + 1;
  const priorAtStart = prior(slot); // the implied path (after Claude's reply) scores with the prior as it was now
  // LAST-WORD GAP: the instant path runs on the final transcript too (deduped against what the partials already fired)
  instantScan(text, sttLag, arrived, true);
  instantGate.vetoed.clear();
  say(C.fast, "MAP", mapWords(text));
  // What Claude anticipated before this sentence (taken before a play consumes it) — scored against its hindsight later
  const anticipated = [...prior(slot).entries()].filter(([, v]) => v.p >= 0.4).map(([id]) => id);
  // CONTEXT: is this what Claude predicted, does it follow the story, or is it a random insert?
  // FAST LOOP-BACK: if this sentence clearly belongs to a paused thread, resume it right now (before Claude
  // answers), so the music and expectations are already right for this very sentence
  const back = await pausedThreadMatch(text);
  const fitActive = await similarity(text, [storyNow(), ...active.lines.slice(-3)].join(". "));
  if (back && back.sim >= FIT().high && back.sim > fitActive + 0.1)
    switchTo(back.t, `this sentence matches it (${f2(back.sim)} vs ${f2(fitActive)} for the current thread)`);
  const cf = await contextFit(text, recent);
  cfInsert = cf.insert;
  if (expects.length) scoreFeedback("fit", cf.confirmed || cf.fitPrediction >= FIT().low, cf.insert);
  say(C.fast, "FIT", `matches prediction ${f2(cf.fitPrediction)}${cf.bestBeat ? ` ("${cf.bestBeat}")` : ""} | follows story ${f2(cf.fitStory)}` +
    (cf.confirmed ? " → PREDICTION CONFIRMED" : cf.insert ? " → looks like a RANDOM INSERT" : ""));
  // FAST: score every sound against these words + everything Claude still expects
  const fitNow = Math.max(cf.fitPrediction, cf.fitStory);
  const d = await decide(text, slot, state?.tension ?? 0.3, fitNow);
  say(C.fast, "FAST", d.ranked.slice(0, 3).map(r => `${r.s.id} p=${f2(r.p)} (claude ${f2(r.pri)}, words ${f2(r.overlap)}, sem ${f2(r.sem)})`).join(" | "));
  // Clearly unrelated speech (< 0.3) gets no sound effects; somewhat off-topic raises the bar
  const { onTopic, need, tauNow } = currentTau();
  // Sounds already fired while you were talking (streaming) count for this sentence; don't play them twice
  const already = early.played.splice(0);
  if (already.length) say(C.fast, "STREAM", `already played while you were talking: ${already.map(a => a.id).join(", ")}`);
  early.t0 = 0; early.lastWords = 0;

  // Ask Claude when the fast loop can't be sure: several sounds match the same sentence,
  // or the only match is weak (could be a mention, not an event). Clear single matches fire instantly.
  // Every sound whose words appear is offered (top 4), even if the fast loop scores it low:
  // Claude sees the whole sentence and may know better (e.g. "thunder crashed" before "door").
  // A random insert never triggers sound, however well its words match
  // Vetoed sounds (negated / metaphor) are out. WEAK ones (only an object word or a paraphrase, nothing Claude expected) are
  // not fired or arbitrated here: they wait for Claude's reading of this sentence (implied_now, in the update_story reply
  // that is made for every sentence anyway), which fires them if the story means them (see impliedPath).
  const pool = tauNow === Infinity || cf.insert || already.length ? [] : d.ranked.filter(r => r.evidence && !r.vetoed && !already.some(a => a.id === r.s.id));
  const contenders = pool.filter(r => !r.weak).slice(0, 4);
  const deferred = pool.filter(r => r.weak).slice(0, 3);
  if (deferred.length) say(C.fast, "DEFER", `${deferred.map(r => `${r.s.id} (p ${f2(r.p)}, ${r.lex.tier || "prior"} "${r.word}")`).join(", ")} → weak alone, left for Claude's reading of the sentence`);
  let picks: { r: typeof d.ranked[number]; word: string }[] = [];
  let claudeSaid = ""; // Claude's reason when it checked this sentence
  let arbiterChose = false; // the picks came from the arbiter (Claude answered in time)
  // Instant when one sound clearly matches (no Claude round trip, ~1.5 s saved); several matches or a weak one are still checked by Claude.
  const single = contenders.length === 1 && !contenders[0].weak && contenders[0].p > tauNow;
  if (single) {
    picks = [{ r: contenders[0], word: triggerWord(text, contenders[0].s)?.word ?? "" }];
  } else if (contenders.length >= 2 && !contenders[0].weak && contenders[0].p > tauNow && contenders[0].p - contenders[1].p >= 0.2) {
    picks = [{ r: contenders[0], word: triggerWord(text, contenders[0].s)?.word ?? "" }]; // clear leader: no round trip
  } else if (contenders.length >= 2 && contenders[0].p > tauNow * 0.5) {
    const cands = contenders.slice(0, 4).map(r => ({ id: r.s.id, p: r.p, word: triggerWord(text, r.s)?.word ?? "?" }));
    const why = cands.length > 1 ? `${cands.length} sounds match` : contenders[0].weak ? "weak match only" : "words match but the prediction isn't confirmed";
    say(C.slow, "ASK", `${why} (${cands.map(c => `${c.id} on "${c.word}"`).join(", ")}) → asking Claude to check the context`);
    const t0 = Date.now();
    const a = await arbitrate(text, cands, { recent, beats: [...new Set(expects.map(e => e.beat))] });
    if (a) {
      say(C.slow, "ASK", `Claude chose ${a.plays.map(x => `${x.id} on "${x.word}"`).join(" then ") || "silence"} (${Date.now() - t0} ms): ${a.reason}`);
      claudeSaid = a.reason; arbiterChose = true;
      lat.check.push(Date.now() - t0);
      picks = a.plays.map(x => ({ r: contenders.find(c => c.s.id === x.id)!, word: x.word })).filter(x => x.r)
        // the landing word must really be in the sentence; otherwise use the matched word
        .map(x => ({ ...x, word: tagHit(norm(text), x.word) ? x.word : triggerWord(text, x.r.s)?.word ?? "" }));
      for (const c of contenders) learn(c.x, picks.some(x => x.r === c) ? 1 : 0); // Claude's choice is a lesson too
    } else {
      // no answer in time: trust a strong top match, drop a weak one
      const top = contenders.find(c => !c.weak && c.p > tauNow);
      say(C.slow, "ASK", top ? `no answer in time → using the strongest match (${top.s.id})` : "no answer in time → weak match dropped");
      picks = top ? [{ r: top, word: triggerWord(text, top.s)?.word ?? "" }] : [];
    }
  }

  const played: string[] = already.map(a => a.id);
  let lastBlock = "";
  for (const { r, word } of picks) {
    if (played.length >= 2) break; // at most 2 sounds per sentence
    const blocked = planBlocks(r.s);
    if (blocked) { lastBlock = `${r.s.id} fits, but ${blocked}`; continue; }
    played.push(r.s.id);
    playSound(r, word || (r.lex.tier && r.lex.tier !== "nn" ? r.word : ""), text, "PLAY", 1, arbiterChose ? "arbiter" : "decide");
    logRank("RANK", r, tauNow, `FIRED ${arbiterChose ? "arbiter" : "decide"}`);
  }
  logNearMisses(d.ranked, tauNow, new Set(played), "decide");
  sentenceInfo.set(slot, { text, at: Date.now(), prevLines: [...recent], prior: priorAtStart, fired: new Set(played), tension: state?.tension ?? 0.3, fit: fitNow });
  const sound = played.join(" + ");
  const decideMs = Date.now() - arrived;
  if (!claudeSaid) lat.fast.push(decideMs);
  if (sttLag) lat.stt.push(sttLag);
  say(C.fast, "LATENCY", `text arrived ${sttLag} ms after you said it | decision ${decideMs} ms after the text${claudeSaid ? " (included a Claude context check)" : " (fast loop only)"}` +
    ` | Claude's 3-step prediction runs in the background (avg ${avgMs(lat.claude)} ms, never waited on)`);
  if (!played.length) {
    mix.sentencesSinceSfx++;
    say(C.play, "SILENCE", lastBlock || (claudeSaid ? `Claude checked the context: ${claudeSaid}` : cf.insert && d.ranked.some(r => r.evidence) ? `words match ${d.ranked.find(r => r.evidence)!.s.id}, but the sentence doesn't follow the story or any prediction (random insert)` : tauNow === Infinity ? `speech looks unrelated (on-topic ${f2(onTopic)}), sound effects paused` : tauNow > TAU ? (need < 0.4 ? `this part doesn't call for effects (need ${f2(need)}), bar raised to ${f2(tauNow)}, music carries it` : `speech looks off-topic (${f2(onTopic)}), bar raised to ${f2(tauNow)}`) : picks.length === 0 && contenders.length >= 2 ? "Claude chose silence" : `nothing reached p ${f2(TAU)} with matching words`));
  }

  // MIX: every sentence, levels glide toward the plan for this part
  updateMix(state?.tension ?? 0.3);
  say(C.music, "MIX", `music ${bar(mix.music)} ${f2(mix.music)} (${layer.music.now || "—"}, ducks ~40% while you talk) | ambience ${bar(mix.ambience)} ${f2(mix.ambience)} (${layer.ambience.now || "—"})`);
  timeline.push({
    i: slot, text, arc: mix.arc, tension: state?.tension ?? 0.3, music: mix.music, sound,
    at: `${elapsedMin().toFixed(1)}m`, label: testLabel, expected: anticipated.join("/"), outcome: "no prediction", thread: active.id
  });
  // remember the fast loop's candidates so Claude's hindsight can teach the scorer
  pendingLabels.set(slot, { cands: d.ranked.map(r => ({ id: r.s.id, x: r.x })), played: sound, anticipated });

  // SLOW: send meaningful sentences to Claude in the background
  if (!meaningful(text)) return;
  index++;
  recent.push(`[${index}] ${text}`); if (recent.length > 8) recent.shift();
  if (!cfInsert) { active.lines.push(text); if (active.lines.length > 6) active.lines.shift(); heardQueue.push(text); topUp(""); } // what was just said drives the next scrape round, without waiting for Claude's prediction
  const i = index;
  // STREAMED IMPLIED PATH: each implied_now item is scored (same ranker and veto as impliedPath always used) the moment it
  // has streamed in, instead of after the whole reply; the full-reply pass at the end only re-checks what didn't fire
  let streamed: Promise<void> = Promise.resolve();
  const onImplied = (x: Implied) => {
    if (i > negHoldFrom) negHold.delete(x.sound_id); // a newer reply reads the sound as happening now: lift its negated hold
    streamed = streamed.then(() => (i <= lastTracked ? undefined : impliedPath(i, { implied: [x], negated: [] }, true)))
      .catch(e => { engineErrors++; console.error(`[claude] streamed implied_now for [${i}] failed: ${(e as Error)?.stack ?? e}`); });
  };
  const job = predictNext3([...recent], i, state, onImplied).then(async r => {
    await streamed;
    // stale only if a NEWER reply has already been applied (lastTracked moves only when a reply is applied)
    if (!r || i <= lastTracked) return;
    // THREADS (Claude's verdict): resume a paused thread, start a new one, or keep the active one
    const target = threads.find(t => t.id === r.state.thread);
    const before = active;
    if (target && target !== active) switchTo(target, "Claude recognised the return");
    else if (r.state.adopt_new_story && r.state.current_story && (r.state.thread === "new" || !target)) newThread(r.state.current_story);
    else if (target === active && r.state.current_story && r.state.continues_story >= 0.5) active.story = r.state.current_story; // keep the picture fresh
    const threadChanged = active !== before;
    // A reply about an insert or a not-yet-adopted new story must not overwrite the active thread's memory
    // The FIRST reply for a thread always applies: with nothing to protect yet, a "new"/"insert" label on the opening
    // sentence used to drop Claude's first listen_for / fits_now, leaving the talk un-armed until a later reply
    const onThread = threadChanged || !r.state.thread || r.state.thread === active.id || !active.state;
    lastTracked = i; state = r.state;
    negHold = new Map(r.negated.map(id => [id, i + 2] as const)); negHoldFrom = i; // NEGATED HOLD: instant hits wait through [i+1], [i+2]
    if (onThread) active.state = r.state;
    if (r.state.space) setSpace(r.state.space);
    if (rethink.pending) { rethink.pending = false; rethink.lowStreak = 0; rethink.surpriseStreak = 0; say(C.slow, "REGENERATE", "new picture in place"); }
    lat.claude.push(r.ms);
    const row = timeline.find(t => t.i === i);
    if (row) { row.onTopic = r.state.on_topic; row.claudeMs = r.ms; }
    ingestPrediction(i, r.slots);
    // PREFETCH (a bet, not a certainty): sounds Claude expects in the next moments that the library lacks are fetched now,
    // the likeliest first, so they're ready IF they come; the ones that never come cost a fetch, nothing else
    const bets = r.slots.flatMap(s => (s.missing ?? []).map(m => ({ ...m, beat: s.beat }))).filter(m => m.p >= 0.35).sort((a, b) => b.p - a.p).slice(0, 4);
    if (bets.length) say(C.slow, "PREFETCH", bets.map(b => `${b.sound} ${f2(b.p)}`).join(", "));
    topUp(r.slots.map(s => s.beat).filter(Boolean).join("; ") +
      (bets.length ? `\nLikely next sounds the library LACKS (fetch these first): ${bets.map(b => `${b.sound} (p ${f2(b.p)})`).join(", ")}` : ""), bets.length > 0);
    if (onThread) { setLiveWords(r.state.listen_for); listenNow = new Set(r.listenFresh ? r.state.listen_for.map(l => `${l.sound}|${(l.word ?? "").trim().toLowerCase()}`) : []); fitsMissing = !Array.isArray(r.state.fits_now); if (!fitsMissing) fitsNow = new Set(r.state.fits_now); }
    say(C.slow, "NEED", `sound need ${bar(r.state.sound_need ?? 0.5)} ${f2(r.state.sound_need ?? 0.5)} | focus: ${r.state.focus}`);
    if (r.state.scenario) say(C.slow, "SCENE", r.state.scenario);
    // MAIN THREAD SHIFT: old expectations no longer apply; re-plan the rest of the talk around the new focus
    // A random insert must not redirect the plan. A real switch shows up as the NEXT sentences continuing
    // the new thread, so the shift is accepted once a sentence both changes focus and continues the talk.
    const realShift = r.state.focus_changed && r.state.continues_story >= 0.5 && !threadChanged; // thread changes handled above
    if (r.state.focus_changed && !realShift) say(C.slow, "SHIFT", `ignored: [${i}] looks like a random insert (continues story ${f2(r.state.continues_story)}), keeping the plan`);
    if (realShift && i > 0) {
      say(C.music, "SHIFT", `main thread switched to "${r.state.focus}" → dropping old expectations, re-planning the rest of the talk`);
      expects = expects.filter(e => e.madeAt === i);
      mix.usedInArc = Math.min(mix.usedInArc, Math.max(0, budget(mix.arc) - 1)); // leave room for the new thread
      planWholeSpeech(r.state.focus).then(() => say(C.music, "PLAN", ARCS.map(a => `${a}: music ${f2(PLAN[a].music)}, ${budget(a)} sounds`).join(" | ")));
    }
    // LEARN from Claude's hindsight: which sound sentence [i] actually deserved
    const pend = pendingLabels.get(i);
    if (pend) {
      pendingLabels.delete(i);
      const truth = r.state.last_sound === "none" ? "" : r.state.last_sound;
      for (const c of pend.cands) learn(c.x, c.id === truth ? 1 : 0, c.id === truth ? 3 : 1); // rare positives count more
      const ok = truth ? pend.played.split(" + ").includes(truth) : pend.played === "";
      learnStats.total++; if (ok) learnStats.agree++;
      // EVAL: did Claude see it coming?  hit = deserved a sound Claude anticipated | surprise = deserved one it didn't
      //       quiet = deserved no sound (correct to wait)
      const outcome: Row["outcome"] = !truth ? "quiet" : pend.anticipated.includes(truth) ? "hit" : "surprise";
      if (truth) scoreFeedback("outcome", outcome === "hit");
      if (row) { row.hindsight = truth || "none"; row.outcome = outcome; }
      say(C.slow, "EVAL", `[${i}] deserved ${truth || "no sound"}; Claude had anticipated ${pend.anticipated.join("/") || "nothing"} → ${outcome.toUpperCase()}`);
      say(C.slow, "LEARN", `[${i}] hindsight: ${truth || "no sound"} | fast loop ${pend.played ? "played " + pend.played : "stayed silent"} → ${ok ? "CORRECT" : "WRONG"} ` +
        `(${learnStats.agree}/${learnStats.total} so far) | weights ${FEATS.map((f, k) => `${f} ${W[k].toFixed(2)}`).join(", ")}`);
    }
    say(C.slow, "CLAUDE", `after [${i}] (${r.ms} ms, on-topic ${f2(r.state.on_topic)}): ${r.state.scene} | ${r.state.setting} | tension ${f2(r.state.tension)} | ${r.state.arc} | mood ${r.state.mood}`);
    for (const s of r.slots)
      console.log(`         +${s.slot - i} [${s.slot}] ${s.beat} → ${s.sounds.map(x => `${x.id} ${f2(x.score)}`).join(", ") || "(no sound)"}`);
    const disagree = r.state.arc !== arcByTime() ? `${arcByTime()}/${r.state.arc}` : "";
    if (disagree && disagree !== lastDisagree)
      say(C.music, "TIME", `${clockText()}: clock says ${arcByTime()}, story says ${r.state.arc} → following the story`);
    lastDisagree = disagree;
    if (onThread) setArc(r.state.arc);
    if (onThread) vote("music", r.state.mood);
    if (onThread) vote("ambience", r.state.setting);
    await impliedPath(i, r);
    noteSentence(i, r); // master library: hindsight, implied cue spans and missing sounds for the end-of-run write-back
  }).catch(e => { engineErrors++; console.error(`[claude] applying the predictNext3 reply for [${i}] failed: ${(e as Error)?.stack ?? e}`); });
  inFlight.add(job); job.finally(() => inFlight.delete(job));
}
// IMPLIED PATH — "adaptively listening": when Claude's reading of sentence i lands, every sound it says that sentence
// implies (implied_now) is scored by the ranker with that confidence, and fires if the confidence reaches impliedMin,
// neither Claude (negated) nor the local negation check vetoes it, it clears the bar and the reply isn't too late.
// No keyword is needed. What fired is logged with the full feature breakdown; so is each near miss.
const streamedFired = new Set<string>(); // "<sentence>:<sound>" fired by a streamed implied_now item (the full pass stays quiet about them)
const sentenceInfo = new Map<number, { text: string; at: number; prevLines: string[]; prior: Map<string, { p: number; beat: string }>; fired: Set<string>; tension: number; fit: number }>();
async function impliedPath(i: number, r: { implied: Implied[]; negated: string[] }, streamedItem = false) {
  const info = sentenceInfo.get(i);
  for (const k of [...sentenceInfo.keys()]) if (k < i - 3) sentenceInfo.delete(k);
  if (!info) return;
  const negated = new Set(r.negated);
  const regret = [...info.fired].filter(id => negated.has(id));
  if (negated.size) say(C.slow, "RANK", `Claude: [${i}] mentions but does not play ${[...negated].join(", ")}${regret.length ? ` (already FIRED ${regret.join(", ")}: a false fire)` : ""}`);
  const implied = new Map(r.implied.filter(x => !negated.has(x.sound_id)).map(x => [x.sound_id, x] as const)); // never in both lists
  if (!r.implied.length) return;
  say(C.slow, "IMPLIED", `[${i}] Claude reads${streamedItem ? " (streamed)" : ""}: ${r.implied.map(x => `${x.sound_id} "${x.cue_span}" ${f2(x.confidence)} (${x.reason})`).join("; ")}`);
  if (!implied.size) return;
  const lateMs = Date.now() - info.at;
  const tooLate = index - i > 1 || lateMs > PARAMS.impliedMaxLateMs ? `too late (${lateMs} ms after the sentence, ${index - i} sentence(s) on)` : "";
  const d = await decide(info.text, i, state?.tension ?? info.tension, info.fit, { prevLines: info.prevLines, implied, negated, priorMap: info.prior });
  const { tauNow } = currentTau();
  for (const rk of d.ranked) {
    const imp = implied.get(rk.s.id);
    if (!imp) continue;
    if (info.fired.has(rk.s.id)) { if (!streamedItem && !streamedFired.has(`${i}:${rk.s.id}`)) say(C.slow, "RANK", `${rk.s.id} implied by Claude, already fired in [${i}]`); continue; }
    const why = imp.confidence < PARAMS.impliedMin ? `confidence ${f2(imp.confidence)} < ${PARAMS.impliedMin}` : rk.vetoed ? "vetoed"
      : !(rk.p >= tauNow) ? "below the bar" : info.fired.size >= 2 ? "2 sounds already in this sentence" : tooLate || planBlocks(rk.s) || "";
    if (why) { logRank(Math.abs(rk.p - tauNow) <= NEAR_BAND || rk.p >= tauNow ? "NEAR" : "RANK", rk, tauNow, `implied, not fired: ${why}`); continue; }
    info.fired.add(rk.s.id);
    if (streamedItem) streamedFired.add(`${i}:${rk.s.id}`);
    playSound(rk, imp.cue_span, info.text, "PLAY IMPLIED", 1, "implied");
    logRank("RANK", rk, tauNow, `FIRED implied${streamedItem ? " (streamed)" : ""} (${lateMs} ms after the sentence ended)`);
  }
}
// background Claude predictions still running (the replay harness waits for them before its summary)
const inFlight = new Set<Promise<unknown>>();

// Adds freshly scraped records to the running talk: library, Claude's options, mixer, trigger phrases
async function mergeSounds(fresh: any[], dir: string, prep = true): Promise<Sound[]> {
  const added = toSounds(fresh, dir).filter(s => !LIBRARY.some(x => x.id === s.id));
  for (const s of toSounds(fresh, dir)) { const old = LIBRARY.find(x => x.id === s.id); if (old) old.files = [...new Set([...(old.files ?? []), ...(s.files ?? [])])]; }
  if (!added.length) return [];
  LIBRARY.push(...added);
  indexLibrary();
  preload(added.flatMap(s => (s.files ?? []).map(file => ({ file, role: s.role, id: s.id }))));
  if (prep) await prepareLibrary(); // trigger + instant phrases for the new sounds
  // the first music to arrive (batch 1 had none) starts straight away
  const music = added.find(s => s.role === "music" && s.files?.length);
  if (music && !layer.music.now) vote("music", music.mood ?? "");
  return added;
}

// MASTER LIBRARY WRITE-BACK (lib/masterLibrary.ts, docs/LIBRARY.md): what happened to each sound this run goes back to its
// master entry at /end (and Ctrl+C): planned, fired, Claude's hindsight on the sentences it fired in, and the phrases that
// fired it / that Claude read as implying it. Sounds Claude kept expecting that nothing in the library covers go to wanted.json.
const runLearn = {
  fires: new Map<string, number>(),
  fireWords: [] as { id: string; word: string; text: string }[],
  hind: new Map<string, { good: number; bad: number }>(),
  phrases: new Map<string, Set<string>>(),
  missing: new Map<string, number>(),
};
const phraseSet = (id: string) => { let s = runLearn.phrases.get(id); if (!s) runLearn.phrases.set(id, (s = new Set())); return s; };
function noteFire(s: Sound, word: string, text: string) {
  runLearn.fires.set(s.id, (runLearn.fires.get(s.id) ?? 0) + 1);
  if (word) runLearn.fireWords.push({ id: s.id, word: word.toLowerCase().trim(), text });
  if (word && s.learned?.includes(word.toLowerCase().trim())) say(C.play, "LIBRARY", `${s.id} fired on the learned phrase "${word}" (master:${s.masterId})`);
}
function noteSentence(i: number, r: { state: State; slots: Slot[]; implied: Implied[]; negated: string[] }) {
  const info = sentenceInfo.get(i);
  const truth = r.state.last_sound === "none" ? "" : r.state.last_sound;
  for (const id of info?.fired ?? []) {
    const h = runLearn.hind.get(id) ?? { good: 0, bad: 0 };
    if (id === truth) h.good++; else h.bad++;
    runLearn.hind.set(id, h);
    // the trigger text that fired it in this sentence (partials are prefixes of the final sentence)
    for (const f of runLearn.fireWords) if (f.id === id && info && (info.text === f.text || info.text.startsWith(f.text))) phraseSet(id).add(f.word);
  }
  const negated = new Set(r.negated);
  for (const x of r.implied) if (!negated.has(x.sound_id) && x.confidence >= 0.5 && x.cue_span) phraseSet(x.sound_id).add(x.cue_span);
  for (const s of r.slots) for (const m of s.missing ?? []) if (m.p >= 0.35) runLearn.missing.set(m.sound, Math.max(m.p, runLearn.missing.get(m.sound) ?? 0));
}
let librarySaved = false;
function saveLibraryStats() {
  if (librarySaved || !masterEnabled()) return;
  librarySaved = true;
  // a mocked run (CLAUDE_MOCK / CLAUDE_MOCK_PARTIAL: canned hindsight and implied items) teaches the master nothing real
  const mocked = process.env.CLAUDE_MOCK ? "CLAUDE_MOCK" : process.env.CLAUDE_MOCK_PARTIAL ? "CLAUDE_MOCK_PARTIAL" : "";
  if (mocked && process.env.SYNC_MASTER_WRITE !== "1") return console.log(`[library] ${mocked} is set: master write-back skipped (stats, learned phrases, wanted.json); SYNC_MASTER_WRITE=1 writes it anyway`);
  try {
    const updates: RunUpdate[] = LIBRARY.filter(s => s.masterId).map(s => ({
      id: s.masterId!, planned: true, fired: runLearn.fires.get(s.id) ?? 0,
      good: runLearn.hind.get(s.id)?.good ?? 0, bad: runLearn.hind.get(s.id)?.bad ?? 0, phrases: [...(runLearn.phrases.get(s.id) ?? [])],
    }));
    const res = recordRun(updates);
    // missing = named by Claude, and no library sound's id / label carries all of its words
    const words = (t: string) => t.toLowerCase().split(/[^a-z]+/).filter(w => w.length > 2);
    const covered = (name: string) => LIBRARY.some(s => { const have = `${s.id} ${s.label ?? ""}`.toLowerCase(); return words(name).every(w => have.includes(w)); });
    const want = [...runLearn.missing].filter(([n]) => !covered(n)).map(([label, p]) => ({ label, p, theme: STORY.summary.slice(0, 60) }));
    const fresh = addWanted(want);
    console.log(`[library] run saved to the master: ${res.planned} sounds planned, ${res.fired} fires, hindsight +${res.good} good / ${res.bad} bad, ` +
      `${res.phrasesAdded.length} learned phrases added${res.phrasesHeld.length ? ` (${res.phrasesHeld.length} held back: the sound was judged wrong)` : ""}; wanted.json +${fresh} new (${want.map(w => w.label).join(", ") || "none"})`);
    for (const p of res.phrasesAdded) console.log(`[library]   learned: ${p.id} ← "${p.phrase}"`);
  } catch (e) { console.error(`[library] writing the run back to the master failed: ${(e as Error).message}`); }
}
// MASTER FIRST, NO NETWORK: sounds whose master trigger / learned phrases appear in the words join the session at once
// (a hit the session library already covers is skipped: same stem or master match score, lib/masterLibrary.ts sessionCovers)
const masterSkipLogged = new Set<string>();
const liveSounds = () => LIBRARY.filter(s => s.role !== "music").map(s => ({ id: s.id, label: s.label, tags: s.tags, instant: s.instant, description: s.description }));
async function masterQuick(text: string, dir: string): Promise<any[]> {
  if (!masterEnabled()) return [];
  const haveM = new Set(LIBRARY.map(s => s.masterId).filter(Boolean));
  const haveIds = new Set(LIBRARY.map(s => s.id));
  const recs: any[] = [];
  for (const h of scanText(text, e => haveM.has(e.id) || haveIds.has(slugify(e.label)), 30)) {
    if (recs.length >= 3) break;
    const slot = slugify(h.entry.label);
    if (recs.some(r => r.slotId === slot)) continue;
    const covered = await sessionCovers(h, liveSounds());
    if (covered) {
      if (!masterSkipLogged.has(h.entry.id)) { masterSkipLogged.add(h.entry.id); say(C.slow, "SCRAPE", `skip master:${h.entry.id}, library already has ${covered.id} (${covered.why}, cue "${h.phrase}")`); }
      continue;
    }
    recs.push(copyToSession(h.entry, dir, slot));
  }
  if (recs.length) void appendToLibrary(dir, recs);
  return recs;
}

// BATCH 2: cli.ts fetched only the opening music + the likeliest effects before the talk; the rest of the plan
// (pending.json) is fetched here in the background, and each part joins the talk as soon as it's in
// MONITOR (monitor.ts): a sound that was named but missing has just been fetched. In time → it plays now; too late for a
// sharp hit → kept for the next mention (its instant phrases came with it); soft lasting sounds may still fade in late.
let monitor: ReturnType<typeof createMonitor> | null = null;
const FAST_DEADLINE_MS = 1500;
async function onFound(f: Found) {
  const added = await mergeSounds([f.rec], liveDir(), false);
  const s = added[0] ?? LIBRARY.find(x => x.id === f.rec.slotId);
  if (!s?.files?.length) return;
  const late = Date.now() - f.heardAt;
  const lasting = (s.softness ?? 0.5) >= 0.55 && ((s.lengthS ?? 1) >= 1.5 || (s.attack ?? 0) >= 0.4);
  const fresh = Date.now() - (lastPlayed.get(s.id) ?? 0) >= REPEAT_MS;
  const what = fresh && late <= FAST_DEADLINE_MS ? "played in time" : fresh && lasting && late <= 9000 ? "faded in late" : "kept for the next mention";
  say(C.slow, "MONITOR", `${s.id} ready ${late} ms after "${f.word}" (Claude ${f.askedMs} ms) → ${what}`);
  if (what === "played in time") playSound({ s, x: [], p: 0.8, live: false, beat: "" }, f.word, f.word, "PLAY FAST");
  else if (what === "faded in late") playSound({ s, x: [], p: 0.6, live: false, beat: "" }, f.word, f.word, "PLAY LATE", 0.85);
}

async function loadBatch2() {
  const dir = dirname(LIBRARY_FILE);
  // the full plan is still being made in the background (cli.ts keeps `pending.waiting` until pending.json is written)
  for (let i = 0; i < 120 && !existsSync(join(dir, "pending.json")) && existsSync(join(dir, "pending.waiting")); i++) await new Promise(r => setTimeout(r, 1000));
  if (!existsSync(join(dir, "pending.json"))) return;
  // NOT holding the live-fetch lock any more: library.json writes take turns inside buildLibrary, so the live rounds
  // ("fetch what was just said") keep working while batch 2 runs (they used to wait up to 2 minutes behind it)
  const t0 = Date.now();
  say(C.slow, "SCRAPE", "batch 2: fetching the rest of the library in the background…");
  try {
    // each sound joins the talk the moment it's downloaded, not when the whole batch is done
    const added: Sound[] = [];
    let first = true;
    await finishLibrary(dir, undefined, async rec => {
      const a = await mergeSounds([rec], dir, false);
      added.push(...a);
      if (a.length && first) { first = false; say(C.slow, "SCRAPE", `batch 2: first new sound in after ${((Date.now() - t0) / 1000).toFixed(0)} s (${a[0].id}); more arriving…`); }
    });
    await prepareLibrary(); // phrases for any new sound that came without planner metadata
    const moods = added.filter(s => s.role === "music").map(s => s.mood);
    say(C.slow, "SCRAPE", `batch 2 in (${((Date.now() - t0) / 1000).toFixed(0)} s): +${added.length} sounds` +
      `${moods.length ? ` (music moods: ${moods.join(", ")})` : ""}: ${added.filter(s => s.role !== "music").map(s => s.id).join(", ")}`);
  } catch (e) {
    say(C.slow, "SCRAPE", `batch 2 failed (${(e as Error).message}); continuing with batch 1`);
  } finally { }
}

// LIVE SCRAPING FROM WHAT IS ACTUALLY SAID. Every meaningful sentence goes into `heardQueue`; whenever no fetch is running
// (and at least TOPUP_GAP_MS since the last one) everything heard since the last round is sent to the planner, which plans the
// concrete sounds those words name or imply, plus ordinary sounds likely next in THAT story. The pre-talk summary is only a loose
// hint and Claude's predicted beats are low-priority guesses: a library built from a vague theme must be corrected by the speech.
// A round takes one planner call + the downloads, so a sound named now lands several seconds later: it serves the next
// mention and the following sentences, and ambience beds can start straight away.
// FRONT-END NOTE: the same loop works unchanged on streamed transcripts from press-and-hold voice messages (one message = one chunk).
const heardQueue: string[] = [];
const MAX_TOPUPS = 20, TOPUP_GAP_MS = 4_000; // faster rounds: a sound must be in the library before it's named
let topUps = 0, lastTopUp = 0, topUpBusy = false, stuckSaid = false;
let pendingBets = "";
async function topUp(upcoming: string, urgent = false) {
  if (urgent) pendingBets = upcoming; // kept until a round runs, even if one is busy now
  if (NO_SCRAPE || topUpBusy || topUps >= MAX_TOPUPS || LIBRARY === DEMO_LIBRARY || !existsSync(LIBRARY_FILE)) return;
  if (!upcoming && pendingBets) { upcoming = pendingBets; urgent = true; }
  if (!heardQueue.length && !upcoming) return;
  if (!urgent && topUps > 0 && Date.now() - lastTopUp < TOPUP_GAP_MS) return; // what was heard stays queued for the next round
  if (urgent) pendingBets = "";
  if (providerStatus().stuck) { heardQueue.length = 0; if (!stuckSaid) { stuckSaid = true; say(C.slow, "SCRAPE", "Freesound is rate-limited and ElevenLabs is out of credits: live scraping is paused (no sounds can be fetched right now)"); } return; }
  topUpBusy = true; lastTopUp = Date.now(); topUps++;
  const heard = heardQueue.splice(0).slice(-6).join(" ") || recent.slice(-2).join(" ");
  const heardAt = Date.now();
  const dir = liveDir(); // never the source library's folder unless it is a session (see liveDir)
  try {
    say(C.slow, "SCRAPE", `round ${topUps + 1}: asking the live director about "${heard.slice(0, 80)}${heard.length > 80 ? "…" : ""}"`);
    // the master library first (no network): what was just named and is already kept there joins the talk now
    const tq = Date.now();
    const quick = await mergeSounds(await masterQuick(heard, dir), dir, false);
    if (quick.length) say(C.slow, "SCRAPE", `master library: +${quick.map(s => `${s.id} (master:${s.masterId})`).join(", ")} in ${Date.now() - tq} ms, no network`);
    const have = new Set(LIBRARY.map(s => s.id));
    // EVIDENCE for the live director (planner.ts LIVE_DIRECTOR): it decides what, if anything, to add. No topic or genre is
    // assumed here; the pre-talk summary is passed as a prior and the speech as the evidence that overrides it.
    const inventory = LIBRARY.filter(s => s.role !== "music").map(s => `${s.id}${s.description ? ` (${s.description.slice(0, 40)})` : ""}${lastPlayed.has(s.id) ? " [played]" : ""}`).join("; ");
    const prompt = `EVIDENCE FOR THIS ROUND\n` +
      `Just said (most recent last): "${heard}"\n` +
      `Pre-talk plan (only a prior): "${STORY.summary}"; tone ${STORY.tone}\n` +
      `Playing now: music "${layer.music.now || "none"}", ambience "${layer.ambience.now || "none"}"; tension ${f2(state?.tension ?? 0.3)}; part of the talk: ${mix.arc}\n` +
      `Library (id (what it is) [played if already used]): ${inventory}\n` +
      (upcoming ? `Predicted next moments (low confidence, may be wrong): ${upcoming}\n` : "") +
      `Decide the best action.`;
    const fresh = await expandLibrary(prompt, have, dir, undefined, [], p => {
      if (p.read) say(C.slow, "SCRAPE", `director: ${p.read}`);
      if (!p.sfx.filter(s => !have.has(s.id)).length) say(C.slow, "SCRAPE", "director: the library already covers this, nothing to fetch");
    });
    const added = await mergeSounds(fresh, dir);
    if (!added.length) return;
    // LATE ENTRY: a sound named in what was just said arrived too late for the word. Soft, lasting sounds (birdsong, wind,
    // a crowd, rain) still work faded in a few seconds late; sharp one-offs (a crash, a knock) would sound wrong late → skipped.
    // Decided from the sound's own metadata, not from its name.
    for (const s of added) {
      if (s.role !== "sfx" || Date.now() - heardAt > 9000 || Date.now() - (lastPlayed.get(s.id) ?? 0) < REPEAT_MS) continue;
      const lasting = (s.softness ?? 0.5) >= 0.55 && ((s.lengthS ?? 1) >= 1.5 || (s.attack ?? 0) >= 0.4);
      const tw = triggerWord(heard, s);
      if (!lasting || !tw) continue;
      playSound({ s, x: [], p: 0.6, live: false, beat: "" } as any, tw.word, heard, "PLAY LATE", 0.85);
      break; // one late entry per round at most
    }
    say(C.slow, "SCRAPE", `added ${added.length} sounds in ${((Date.now() - lastTopUp) / 1000).toFixed(0)} s: ${added.map(s => s.id).join(", ")}`);
  } catch (e) {
    say(C.slow, "SCRAPE", `follow-up scrape failed (${(e as Error).message}); continuing with the current library`);
  } finally { topUpBusy = false; if (pendingBets) topUp(""); else if (heardQueue.length) setTimeout(() => topUp(""), TOPUP_GAP_MS); } // bets first, then speech that arrived meanwhile
}

// STARTUP PREFLIGHT: one cheap Claude call + the ElevenLabs credit check (no credits spent). Anything broken gets a
// banner that says what is degraded, instead of the talk silently "not latching".
async function preflight(): Promise<{ claudeOk: boolean; elevenCredits: number | null }> {
  if (process.env.SYNC_PREFLIGHT === "off") return { claudeOk: true, elevenCredits: null };
  const elKey = process.env.ELEVENLABS_API_KEY;
  const [claudeErr, el] = await Promise.all([
    callClaude({ model: "claude-haiku-5-5", max_tokens: 1, messages: [{ role: "user", content: "ping" }] }, { label: "preflight", timeoutMs: 8000, maxRetries: 1 })
      .then(() => null, (e: unknown) => e),
    elKey ? getSubscription(elKey).then(s => s, (e: unknown) => e as Error) : Promise.resolve(undefined),
  ]);
  const problems: string[] = [];
  if (claudeErr) {
    const auth = claudeErr instanceof ClaudeError && (claudeErr.kind === "auth" || claudeErr.kind === "permission");
    problems.push(`Claude ${auth ? "AUTH FAILED" : "UNREACHABLE"} (${describeClaudeError(claudeErr)}).`,
      `  Degraded: no story tracking (listen_for / fits_now), no arbiter checks, no library prep, no talk plan.`,
      `  Still works: the library's own instant phrases (cold-start seed) and the fast scorer.${auth ? " Fix ANTHROPIC_API_KEY in .env (npm run keys)." : ""}`);
  }
  let elevenCredits: number | null = null;
  if (!elKey) problems.push("ElevenLabs: no ELEVENLABS_API_KEY → no generated sounds; missing sounds can only come from Freesound.");
  else if (el instanceof Error) {
    const kind = (el as any).kind;
    if (kind === "auth" || kind === "out_of_credits") problems.push(`ElevenLabs key REJECTED (${el.message}) → generated sounds OFF; missing sounds can only come from Freesound.`);
    else problems.push(`ElevenLabs credit check failed (${el.message}); generation stays on and will be retried per sound.`);
  } else if (el) {
    elevenCredits = el.credits;
    if (el.credits <= 0) problems.push(`ElevenLabs OUT OF CREDITS (${el.used} of ${el.limit} used, ${el.tier} plan) → generated sounds OFF for this run; missing sounds can only come from Freesound.`);
  }
  const ok = `Preflight: Claude ${claudeErr ? "FAILED" : isClaudeMocked() ? "ok (CLAUDE_MOCK)" : "ok"} | ElevenLabs ${!elKey ? "no key" : el instanceof Error ? "check failed" : `${elevenCredits} credits`}`;
  if (!problems.length) console.log(ok);
  else {
    const bar = "!".repeat(78);
    console.log(`\n${bar}\n!! DEGRADED START\n${problems.map(p => `!! ${p}`).join("\n")}\n${bar}\n`);
  }
  return { claudeOk: !claudeErr, elevenCredits };
}

const withDeadline = <T>(p: Promise<T>, ms: number, onTimeout: () => T): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<T>(r => { timer = setTimeout(() => r(onTimeout()), ms); })]).finally(() => clearTimeout(timer));
};
const EMBEDDER_TIMEOUT_MS = 60_000; // first run downloads ~25 MB

// Everything the talk needs before it starts. Awaited (not in the background), so the first sentence of a cold run already
// has the prepared library, the context model and the cold-start phrases. Failures are logged loudly; the talk still starts.
async function startup() {
  await preflight();
  console.log("\nPlanning the sound for the whole talk, preparing the library and loading the context model (first run downloads ~25 MB)…");
  const sfxLib = LIBRARY.filter(s => s.role === "sfx" || s.role === "stinger");
  const withMeta = sfxLib.filter(s => s.emphasis !== undefined && s.softness !== undefined && s.lengthS !== undefined && s.attack !== undefined && s.tail !== undefined).length;
  let prepLate = false;
  const [prep] = await Promise.all([
    withDeadline(prepareLibrary().catch(e => `prep crashed (${(e as Error).message}), using the library's own tags`).then(r => {
      if (prepLate) {
        console.log(`[prep] arrived late (${r}); cold-start phrases now: ${seedColdStart()}`);
        primeSemantic("[SEMANTIC] re-indexed after the late prep").then(m => console.log(m), e => console.error(`[SEMANTIC] re-index failed: ${(e as Error).message}`));
      }
      return r;
    }), PREP_TIMEOUT_MS + 1500, () => { prepLate = true; return "prep TIMED OUT, using the library's own tags (it may still land during the talk)"; }),
    withDeadline(loadEmbedder().then(() => true), EMBEDDER_TIMEOUT_MS, () => false).then(done =>
      console.log(embedder ? "Context model: ready"
        : `[embedder] context model NOT AVAILABLE${done ? "" : ` (still loading after ${EMBEDDER_TIMEOUT_MS / 1000} s)`} → word overlap only (run: npm install @huggingface/transformers)`)),
    planWholeSpeech(),
  ]);
  if (embedder) setMasterEmbedder(t => embeds.get(t)); // live master matching reuses this MiniLM instead of loading a second one
  const fromMaster = LIBRARY.filter(s => s.masterId), learned = CUES.filter(s => s.learned?.length);
  if (fromMaster.length) console.log(`[library] ${fromMaster.length} sounds are master-library entries; learned phrases loaded: ${learned.reduce((n, s) => n + s.learned!.length, 0)} on ${learned.length} sounds` +
    (learned.length ? ` (${learned.slice(0, 6).map(s => `${s.id}: ${s.learned!.slice(0, 3).map(p => `"${p}"`).join(", ")}`).join("; ")})` : ""));
  const prepFailed = /fail|TIMED OUT|nothing|crashed/.test(prep);
  console.log(`${prepFailed ? "[prep] " : ""}Sound library: ${LIBRARY.length} sounds from ${existsSync(LIBRARY_FILE) ? LIBRARY_FILE : "the built-in demo"} → ${prep}\n  planner metadata (length / softness / attack / tail / emphasis) on ${withMeta}/${sfxLib.length} effects${withMeta < sfxLib.length ? " (the rest use the measured clip + defaults)" : ""}`);
  console.log(`Cold-start phrases (fire before Claude's first reply): ${seedColdStart()}`);
  console.log(await primeSemantic("[SEMANTIC] MiniLM is the primary path").catch(e => `[SEMANTIC] index FAILED (${(e as Error).message}), embedding on demand`));
  console.log(`Sound plan for a ${clock.estMin} min talk${clock.speed !== 1 ? ` (test clock ${clock.speed}x)` : ""}:`);
  console.table(Object.fromEntries(ARCS.map(a => [a, { ...PLAN[a], sounds: budget(a) }])));
  console.log(learnedLoaded ? `Weights: ${weightsNote} defaults + learned ${LEARNED_FILE} (LEARN_PERSIST=1, online learning on, clamped to ±2× defaults)`
    : `Weights: ${weightsNote} (read-only)${LEARN_PERSIST ? `; online learning ON, saved to ${LEARNED_FILE}` : "; online learning OFF (LEARN_PERSIST=1 turns it on)"}`);
  console.log(`Ranker: ${FEATS.map((f, k) => `${f} ${W[k]}`).join(", ")} | τ ${STORY.density} ${f2(TAU)} | semantic ${PARAMS.semLo}..${PARAMS.semHi}, word NN ≥ ${PARAMS.wordNN}, implied ≥ ${PARAMS.impliedMin} within ${PARAMS.impliedMaxLateMs} ms`);
}

function applyPreset(preset: any) {
  const kws: string[] = (Array.isArray(preset.keywords) && preset.keywords.length ? preset.keywords
    : CUES.flatMap(s => s.tags.slice(0, 2))).map((k: string) => String(k).toLowerCase().trim()).filter(Boolean);
  Object.assign(STORY, {
    summary: preset.theme && !String(preset.summary).toLowerCase().includes(String(preset.theme).toLowerCase()) ? `${preset.theme}: ${preset.summary}` : preset.summary,
    keywords: [...new Set(kws)], tone: preset.tone, density: preset.density
  });
  TAU = BASE_TAU[STORY.density];
  if (!clock.estMin) clock.estMin = Number(preset.minutes) || 5;
  console.log(`Setup loaded: "${STORY.summary}" | ${STORY.density} | ~${clock.estMin} min`);
}

// --type --stream: one typed line is replayed word by word (partials), then handled as the final sentence
function streamLine(line: string, wordMs = 250) {
  if (line.trim().startsWith("/")) return handleQueued(line);
  const ws = line.trim().split(/\s+/);
  chain = chain.then(async () => {
    for (let k = 1; k <= ws.length; k++) { await handlePartial(ws.slice(0, k).join(" ")); await new Promise(r => setTimeout(r, wordMs)); }
  });
  handleQueued(line);
}

async function main() {
  if (!process.env.ANTHROPIC_API_KEY && !process.env.CLAUDE_MOCK) return console.error("Set ANTHROPIC_API_KEY first.");
  // One queue for all keyboard input, so nothing typed (or pasted) early gets lost
  const rl = readline.createInterface({ input: process.stdin });
  const queued: string[] = [];
  let waiting: ((l: string) => void) | null = null;
  let onLine: ((l: string) => void) | null = null;
  rl.on("line", l => { if (waiting) { const w = waiting; waiting = null; w(l); } else if (onLine) onLine(l); else queued.push(l); });
  const nextLine = () => new Promise<string>(r => (queued.length ? r(queued.shift()!) : (waiting = r)));
  const ask = async (q: string, def: string) => {
    process.stdout.write(`${q} [${def}]: `);
    const a = (await nextLine()).trim();
    if (!process.stdin.isTTY) console.log(a); // echo when input is piped (tests)
    return a || def;
  };

  // ---- setup, in place of the setup screen (Enter keeps the default) ----
  // cli.ts passes its answers in a file (--setup <json>), so nothing is asked twice
  const setupArg = process.argv.indexOf("--setup");
  const preset = setupArg >= 0 && existsSync(process.argv[setupArg + 1]) ? JSON.parse(readFileSync(process.argv[setupArg + 1], "utf8")) : null;
  if (preset) applyPreset(preset);
  else {
    console.log("Setup — press Enter to keep the value in brackets.\n");
    STORY.summary = await ask("What is your talk about (story, vibe, goal)?", STORY.summary);
    STORY.keywords = (await ask("Keywords, comma separated", STORY.keywords.join(", "))).split(",").map(k => k.trim().toLowerCase()).filter(Boolean);
    STORY.tone = await ask("Tone", STORY.tone);
    const dens = await ask("How much sound: subtle / normal / expressive", STORY.density);
    STORY.density = (["subtle", "normal", "expressive"].includes(dens) ? dens : "normal") as typeof STORY.density;
    TAU = BASE_TAU[STORY.density];
    if (!clock.estMin) clock.estMin = Number(await ask("How many minutes will you talk?", "5")) || 5;
  }
  // preflight, then the talk plan, library prep and context model, all awaited (see startup())
  await startup();
  process.on("SIGINT", endTalk);
  // --web: sound goes to the browser mixer (crossfades, ducking, smooth levels); otherwise afplay plays from the terminal
  if (process.argv.includes("--web")) {
    try {
      const url = await startMixer();
      console.log(`\nBrowser mixer: ${url}  (opening it — click "Start" there to enable audio)`);
      await waitForBrowser();
      console.log("Browser connected — starting the talk.\n");
    } catch (e) { console.log(`Browser mixer unavailable (${(e as Error).message}); using ${playerName()} instead.`); }
  }
  setMixLogger(m => say(C.music, "MIXCHECK", m));
  const analysed = preload(LIBRARY.flatMap(s => (s.files ?? []).map(file => ({ file, role: s.role, id: s.id }))));
  if (analysed.length) console.log("Music & stingers (tempo, key):\n  " + analysed.join("\n  "));
  clock.startedAt = Date.now();
  if (!NO_SCRAPE) loadBatch2(); // background: the rest of the library arrives while you talk
  if (!NO_SCRAPE && LIBRARY !== DEMO_LIBRARY && existsSync(LIBRARY_FILE)) monitor = createMonitor({
    dir: liveDir, // never the source library's folder unless it is a session (see liveDir)
    library: () => LIBRARY.filter(s => s.role !== "music").map(s => `${s.id}${s.description ? ` (${s.description.slice(0, 30)})` : ""}`),
    onFound, log: m => say(C.slow, "MONITOR", m),
    masterIds: () => new Set(LIBRARY.map(s => s.masterId).filter((x): x is string => !!x)), // master checked first, no network
    sounds: liveSounds, // a master hit the session already covers is skipped
  });
  active.story = STORY.summary; threads.push(active);
  // Music from the first second (the library's first mood); the ambience starts as soon as Claude
  // has heard enough to know where the talk is set
  vote("music", MOODS[0]);

  console.log(`\n${HELP}\n`);
  if (process.argv.includes("--type")) {
    console.log("Type the story one sentence at a time.\n");
    // --stream: replay each typed line word by word, like live streaming, to test early firing without a mic
    onLine = process.argv.includes("--stream") ? (line: string) => streamLine(line) : handleQueued;
    queued.splice(0).forEach(onLine); // anything typed while the plan was loading
    rl.on("close", () => { chain.then(() => setTimeout(printTimeline, 1500)); });
    return;
  }

  // mic mode: the keyboard still works for commands
  onLine = line => { if (line.trim().startsWith("/")) command(line); };
  queued.splice(0).forEach(onLine);
  console.log("Listening… speak in sentences. Type commands + Enter anytime.\n");
  setKeyterms([...CUES.flatMap(s => [...(s.instant ?? []), ...s.tags]), ...STORY.keywords].filter(t => t.split(/\s+/).length <= 3)); // the speech model hears these words right
  await listen(handleQueued, msg => say(C.fast, "MIC", msg), (text, lag) => { handlePartial(text, lag).catch(e => rateLimitedLog("partial", `[partial] handling a partial transcript failed: ${(e as Error)?.message ?? e}`)); });
}

// =====================================================================
// 7. CONSOLE COMMANDS — replace the remote and the settings screen
// =====================================================================
let lastSound = "";
const HELP = `Commands:
  /time 8    change how long you expect to talk (minutes)
  /skip      the last sound was wrong → be pickier
  /good      the last sound worked → allow a bit more
  /status    where the talk is now: time, part, music, budgets
  /plan      show the sound plan
  /test 80   label what you say next (how related to the summary, e.g. 100 / 80 / 50 / 20)
  /end       finish: timeline + accuracy per label (and save what the scorer learned)`;

function command(line: string) {
  const [cmd, arg] = line.trim().split(/\s+/);
  const base = BASE_TAU[STORY.density];
  switch (cmd) {
    case "/time": return setEstimate(Number(arg));
    case "/skip": {
      if (!lastSound) return say(C.music, "CMD", "no sound to skip yet");
      // (a one-shot already playing can't be cut; the scorer still learns it was wrong)
      TAU = Math.min(base + 0.25, TAU + 0.05);
      if (lastSoundX.length) learn(lastSoundX, 0, 3); // strong "wrong" label for the scorer
      const t = [...timeline].reverse().find(x => x.sound === lastSound);
      if (t) t.sound += " (skipped)";
      return say(C.music, "CMD", `faded out ${lastSound}. Threshold ${f2(TAU)} (pickier)`);
    }
    case "/good":
      TAU = Math.max(base - 0.15, TAU - 0.02);
      if (lastSoundX.length) learn(lastSoundX, 1, 2); // "right" label for the scorer
      return say(C.music, "CMD", `noted. Threshold ${f2(TAU)}`);
    case "/status":
      say(C.music, "STATUS", `${clockText()} | part ${mix.arc} | tension ${f2(state?.tension ?? 0.3)} | ` +
        `music ${layer.music.now || "—"} ${f2(mix.music)} | ambience ${layer.ambience.now || "—"} ${f2(mix.ambience)} | ` +
        `sounds ${mix.usedInArc}/${budget(mix.arc)} in ${mix.arc} | threshold ${f2(TAU)} | label ${testLabel}`);
      say(C.music, "THREADS", threadList());
      return say(C.music, "LATENCY", latencySummary());
    case "/test":
      testLabel = !arg ? "unlabeled" : /^\d+%?$/.test(arg) ? `${arg.replace("%", "")}%` : arg; // /test 80 or /test insert
      return say(C.music, "TEST", `now labeling sentences as "${testLabel}" related to the summary`);
    case "/plan":
      return console.table(Object.fromEntries(ARCS.map(a => [a, { ...PLAN[a], sounds: budget(a) }])));
    case "/end":
      return endTalk();
    default:
      console.log(HELP);
  }
}

function latencySummary() {
  return `avg: speech-to-text ${avgMs(lat.stt)} ms | fast decision ${avgMs(lat.fast)} ms | Claude context check ${avgMs(lat.check)} ms (${lat.check.length}x)` +
    ` | early sounds ${avgMs(lat.early)} ms after the word (${lat.early.length}x) | Claude 3-step prediction ${avgMs(lat.claude)} ms (background)`;
}

// /end or Ctrl+C: the whole speech at a glance + accuracy per /test label
function printTimeline() {
  stopAll();
  console.log("\n──── whole speech ────");
  for (const t of timeline)
    console.log(`${String(t.i).padStart(3)} ${t.at.padStart(5)} ${(t.thread ?? "").padStart(3)} ${t.label.padStart(5)} ${t.arc.padEnd(10)} on-topic ${t.onTopic === undefined ? "  — " : f2(t.onTopic)}  ` +
      `${t.outcome.padEnd(8)} ${(t.sound ? "♪ " + t.sound : "·").padEnd(18)} hindsight ${(t.hindsight ?? "?").padEnd(14)} ${t.text.slice(0, 40)}`);
  const n = timeline.filter(t => t.sound).length;
  console.log(`${timeline.length} sentences, ${n} sounds (${Math.round((100 * n) / Math.max(1, timeline.length))}% of sentences)`);

  console.log(`\n──── latency ────\n${latencySummary()}`);
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
  const labels = [...new Set(timeline.map(t => t.label))];
  console.log("\n──── accuracy by label ────");
  console.table(Object.fromEntries(labels.map(l => {
    const rows = timeline.filter(t => t.label === l);
    const judged = rows.filter(t => t.outcome !== "no prediction");
    const count = (o: Row["outcome"]) => judged.filter(t => t.outcome === o).length;
    const onTopic = avg(rows.filter(t => t.onTopic !== undefined).map(t => t.onTopic!));
    return [l, {
      sentences: rows.length,
      "Claude on-topic": Number.isNaN(onTopic) ? "—" : f2(onTopic),
      "saw it coming": count("hit") + count("surprise") ? `${Math.round((100 * count("hit")) / (count("hit") + count("surprise")))}%` : "—",
      hit: count("hit"), surprise: count("surprise"), quiet: count("quiet"),
      "sounds played": rows.filter(t => t.sound).length,
      "sounds on off-topic speech": rows.filter(t => t.sound && (t.onTopic ?? 1) < 0.3).length,
      "fast loop vs hindsight": (() => {
        const h = rows.filter(t => t.hindsight !== undefined);
        return h.length ? `${Math.round((100 * h.filter(t => t.hindsight === "none" ? !t.sound : t.sound.split(" + ").some(x => x.replace(" (skipped)", "") === t.hindsight)).length) / h.length)}%` : "—";
      })(),
      "Claude ms": Math.round(avg(rows.filter(t => t.claudeMs).map(t => t.claudeMs!))) || "—",
    }];
  })));
  console.log(`learned weights: ${FEATS.map((f, k) => `${f} ${W[k].toFixed(2)}`).join(", ")} (${learnStats.updates} updates, ${LEARN_PERSIST ? `saved to ${LEARNED_FILE}` : `not saved; ${WEIGHTS_FILE} is read-only, LEARN_PERSIST=1 keeps them`})`);
  console.log("saw it coming = of the sentences that deserved a sound (Claude's hindsight), how many Claude had anticipated.\n" +
    "fast loop vs hindsight = how often the instant decision matched what Claude judged right afterwards.\n" +
    "On unrelated speech a good model stays accurate by predicting silence (quiet) and plays ~0 sounds on off-topic speech.");
}

// ENGINE API for the replay harness (scripts/replay.ts) and tests: the same code path typed / streamed input uses.
// Importing predict.ts does not start a talk; only running it directly (npm run mic / type, cli.ts, server.ts) does.
export const engine = {
  applyPreset,
  startup,
  /** like a typed line with --stream: partial transcripts word by word, then the final sentence */
  streamLine,
  /** resolves when every queued sentence is handled and every background Claude prediction has landed */
  async drain() { for (let k = 0; k < 50; k++) { await chain; if (!inFlight.size) { await chain; if (!inFlight.size) return; } await Promise.allSettled([...inFlight]); } },
  onFire(fn: ((e: FireEvent) => void) | null) { fireHook = fn; },
  onHeard(fn: ((text: string, final: boolean, at: number) => void) | null) { heardHook = fn; },
  errors: () => engineErrors,
  start() { clock.startedAt = Date.now(); active.story = STORY.summary; if (!threads.includes(active)) threads.push(active); vote("music", MOODS[0]); },
  printTimeline,
  /** what /end does with the weights: writes weights.learned.json only when LEARN_PERSIST=1 */
  saveWeights,
  /** what /end does for the master library: stats, hindsight and learned phrases back into library-master/index.json */
  saveLibraryStats,
  library: () => ({ file: existsSync(LIBRARY_FILE) ? LIBRARY_FILE : "built-in demo", sounds: LIBRARY.length, cues: CUES.map(s => s.id) }),
  /** threshold tuning (scripts/tuneSemantic.ts): per sound, the rolling-window cosine, the exact lexical tier, and the best
   *  near-synonym cosine of any spoken word that is NOT an exact library word (whatever the current wordNN threshold) */
  async probe(text: string, prevLines: string[] = []) {
    const sem = await semanticScores(text, prevLines);
    const raw = text.split(/\s+/).filter(Boolean);
    const out: { id: string; cos: number; lexTier: string; nn: { word: string; via: string; cos: number } }[] = [];
    for (const s of CUES) {
      const v = vocabOf(s);
      let nn = { word: "", via: "", cos: 0 };
      for (const w of raw) {
        const c = cleanWord(w);
        if (v.event.has(stem(w)) || v.own.has(stem(w)) || c.length <= 2 || STOP.has(c) || SMALL.has(c)) continue;
        const wv = await embeds.get(c);
        if (wv) for (const x of v.words) { const xv = await embeds.get(x.w); if (xv) { const d = dot(wv, xv); if (d > nn.cos) nn = { word: c, via: x.w, cos: d }; } }
      }
      const exact = (await lexicalEvidence(text, s)).best;
      out.push({ id: s.id, cos: sem.get(s.id)?.cos ?? 0, lexTier: exact.tier === "nn" ? "" : exact.tier, nn });
    }
    return out;
  },
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
