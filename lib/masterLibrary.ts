// lib/masterLibrary.ts — THE PERSISTENT MASTER SOUND LIBRARY (see docs/LIBRARY.md).
//
// Every sound any session fetches, generates or reuses is copied here once (content-addressed by sha1) and indexed with
// its tags, description and trigger phrases. Later builds match a slot against this store BEFORE any network search,
// and each engine run writes back what happened (planned / fired / Claude's hindsight / the phrases that fired it), so
// the store grows and gets better at every run.
//
//   <SYNC_LIBRARY_DIR or <repo>/library-master>/
//     index.json        { version, updatedAt, entries: MasterEntry[] }   (atomic writes: temp file + rename)
//     index.lock        lockfile held while index.json is read-modified-written (safe with several processes)
//     sounds/<id>.mp3   the audio, one file per distinct sha1
//     wanted.json       sounds Claude named as missing that no run could resolve (fetched first next time)
//     vectors.json      MiniLM vectors of the entry texts (a cache: delete it any time)
//     ATTRIBUTION.md    credit lines for every CC-BY entry (regenerated on every ingest)
//
// SYNC_MASTER=off turns the whole thing off (no reads, no writes; the eval harness sets it so scores stay comparable).
// Nothing here talks to the network. The embedding model is injected (predict.ts) or loaded lazily (build scripts).

import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dot } from "./semantic";
import type { MusicSlot, ResolvedSound, SfxSlot } from "../convex/lib/types";
import { isBedSlot } from "../convex/lib/pipeline";

export type MasterLayer = "sfx" | "ambience" | "music";
export interface MasterStats { timesPlanned: number; timesFired: number; goodHindsight: number; badHindsight: number; lastUsed: string | null }
/** mixing metadata the planner wrote when the sound was first fetched (optional; reused when the sound is copied live) */
export interface MasterMeta { intensity?: number; emphasis?: number; softness?: number; lengthS?: number; attack?: number; tail?: number; safety?: "speculative" | "committed"; mood?: string }
export interface MasterEntry {
  id: string; label: string; tags: string[]; description: string;
  triggerPhrases: string[]; learnedPhrases: string[];
  layer: MasterLayer; durationMs: number;
  source: string; sourceId: string; url: string; license: string; attribution: string;
  file: string; sha1: string; themes: string[]; addedAt: string;
  stats: MasterStats;
  meta?: MasterMeta;
}
export interface MasterIndex { version: 1; updatedAt: string; entries: MasterEntry[] }

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const masterEnabled = () => process.env.SYNC_MASTER !== "off";
export const masterDir = () => resolve(process.env.SYNC_LIBRARY_DIR || join(REPO, "library-master"));
const P = {
  index: () => join(masterDir(), "index.json"),
  lock: () => join(masterDir(), "index.lock"),
  wanted: () => join(masterDir(), "wanted.json"),
  wantedLock: () => join(masterDir(), "wanted.lock"),
  vectors: () => join(masterDir(), "vectors.json"),
  attribution: () => join(masterDir(), "ATTRIBUTION.md"),
};
export const entryPath = (e: MasterEntry) => join(masterDir(), e.file);

/** score a slot needs to reuse a master sound (see docs/LIBRARY.md "Threshold" for how it was tuned) */
export const MASTER_THRESHOLD = () => Number(process.env.SYNC_MASTER_THRESHOLD) || 0.77;
const MAX_LEARNED = 20, MAX_TRIGGERS = 20, MAX_TAGS = 24;

// ------------------------------------------------------------------ atomic files + lock

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** write a file so a reader never sees half of it: temp file in the same folder, then rename over the target */
export function writeAtomic(file: string, data: string | Uint8Array) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, data);
  for (let i = 0; ; i++) {
    try { renameSync(tmp, file); return; } catch (e) {
      // Windows: the target can be briefly open in another process (a reader) → EPERM/EBUSY; wait and retry
      if (i >= 40) { try { unlinkSync(tmp); } catch { } throw e; }
      sleepSync(25);
    }
  }
}

/** run fn while holding <file>.lock (exclusive create). A lock older than 30 s is a crashed process and is taken over. */
function withLockSync<T>(lockFile: string, fn: () => T): T {
  mkdirSync(dirname(lockFile), { recursive: true });
  const t0 = Date.now();
  for (;;) {
    try {
      const fd = openSync(lockFile, "wx");
      writeSync(fd, `${process.pid} ${new Date().toISOString()}`);
      closeSync(fd);
      break;
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
      try { if (Date.now() - statSync(lockFile).mtimeMs > 30_000) { unlinkSync(lockFile); continue; } } catch { continue; }
      if (Date.now() - t0 > 15_000) throw new Error(`master library is locked (${lockFile}); delete it if no other run is active`);
      sleepSync(20);
    }
  }
  try { return fn(); } finally { try { unlinkSync(lockFile); } catch { } }
}

// ------------------------------------------------------------------ index

let cache: { mtimeMs: number; size: number; index: MasterIndex } | null = null;
const empty = (): MasterIndex => ({ version: 1, updatedAt: new Date().toISOString(), entries: [] });

function readIndexFile(strict: boolean): MasterIndex {
  const f = P.index();
  if (!existsSync(f)) return empty();
  try {
    const raw = JSON.parse(readFileSync(f, "utf8"));
    return { version: 1, updatedAt: raw.updatedAt ?? "", entries: Array.isArray(raw.entries) ? raw.entries.map(normalise) : [] };
  } catch (e) {
    // never overwrite an index we could not read: that would wipe the library
    if (strict) throw new Error(`master index unreadable (${(e as Error).message}): ${f}`);
    return empty();
  }
}
function normalise(e: any): MasterEntry {
  return {
    ...e, tags: e.tags ?? [], triggerPhrases: e.triggerPhrases ?? [], learnedPhrases: e.learnedPhrases ?? [], themes: e.themes ?? [],
    description: e.description ?? "", attribution: e.attribution ?? "", url: e.url ?? "", license: e.license ?? "unknown",
    stats: { timesPlanned: 0, timesFired: 0, goodHindsight: 0, badHindsight: 0, lastUsed: null, ...(e.stats ?? {}) },
  };
}

/** the index as it is on disk now (cached until the file changes) */
export function loadIndex(): MasterIndex {
  if (!masterEnabled()) return empty();
  const f = P.index();
  if (!existsSync(f)) return empty();
  const st = statSync(f);
  if (cache && cache.mtimeMs === st.mtimeMs && cache.size === st.size) return cache.index;
  const index = readIndexFile(false);
  cache = { mtimeMs: st.mtimeMs, size: st.size, index };
  return index;
}

/** read-modify-write under the lock; the callback sees the freshest index */
export function mutateIndex<T>(fn: (index: MasterIndex) => T): T {
  return withLockSync(P.lock(), () => {
    const index = readIndexFile(true);
    const out = fn(index);
    index.updatedAt = new Date().toISOString();
    writeAtomic(P.index(), JSON.stringify(index, null, 1));
    cache = null;
    return out;
  });
}

// ------------------------------------------------------------------ text helpers

export const slugify = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "sound";
const clean = (s: string) => String(s ?? "").toLowerCase().replace(/[‘’]/g, "'").replace(/[^a-z0-9' ]+/g, " ").replace(/\s+/g, " ").trim();
const STOP = new Set("a an the and or but so to of in on at for with was were is are be been it its this that these those i we you he she they me my our your his her them then there just like really very um uh yeah okay sound sounds effect sfx loop".split(" "));
export const stemWord = (w: string) => w.length > 5 && w.endsWith("ing") ? w.slice(0, -3) : w.length > 4 && w.endsWith("ed") ? w.slice(0, -2) : w.length > 4 && w.endsWith("es") ? w.slice(0, -2) : w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w.length > 4 && w.endsWith("e") ? w.slice(0, -1) : w;
export const tokens = (s: string) => clean(s).split(" ").filter(w => w.length > 2 && !STOP.has(w)).map(stemWord);
const uniq = <T,>(xs: T[]) => [...new Set(xs)];
const cleanList = (xs: unknown[] | undefined, cap: number) => uniq((xs ?? []).map(x => clean(String(x))).filter(Boolean)).slice(0, cap);

/** layer of a session record (music / looped bed / one-shot); voice lines are not kept */
export function layerOfRecord(r: { layer?: string; loop?: boolean; slotId?: string; id?: string; label?: string; role?: string }): MasterLayer | null {
  if (r.layer === "voice") return null;
  if (r.layer === "music" || r.role === "music") return "music";
  if (r.loop || r.role === "ambience" || /ambien|atmos|drone|room_?tone|background/i.test(`${r.slotId ?? r.id ?? ""} ${r.label ?? ""}`)) return "ambience";
  return "sfx";
}

/** what an entry "means", for MiniLM: label + tags + description + phrases */
export const entryText = (e: MasterEntry) =>
  [e.label, e.tags.slice(0, 10).join(", "), e.description, uniq([...e.triggerPhrases, ...e.learnedPhrases]).slice(0, 8).join(", ")].filter(Boolean).join(". ");

// ------------------------------------------------------------------ ingest

export interface IngestInput {
  bytes?: Uint8Array; file?: string; ext?: string;
  label: string; tags?: string[]; description?: string; triggerPhrases?: string[];
  layer: MasterLayer; durationMs?: number;
  source: string; sourceId: string; url?: string; license?: string; attribution?: string;
  themes?: string[]; meta?: MasterMeta;
}
export type IngestStatus = "added" | "dup-source" | "dup-sha1" | "skipped";
export interface IngestResult { status: IngestStatus; id?: string; why?: string }

const SHA_ONLY = new Set(["elevenlabs", "cartesia", "local", "master"]);
const sha1 = (b: Uint8Array) => createHash("sha1").update(b).digest("hex");
const extOf = (i: IngestInput) => (i.ext || (i.file && /\.(mp3|ogg|wav)$/i.exec(i.file)?.[1]) || "mp3").toLowerCase().replace(/^\./, "");

function mergeInto(e: MasterEntry, i: IngestInput) {
  e.tags = cleanList([...e.tags, ...(i.tags ?? [])], MAX_TAGS);
  e.triggerPhrases = cleanList([...e.triggerPhrases, ...(i.triggerPhrases ?? [])], MAX_TRIGGERS);
  e.themes = cleanList([...e.themes, ...(i.themes ?? [])], 30);
  if (!e.description && i.description) e.description = i.description;
  if (!e.durationMs && i.durationMs) e.durationMs = Math.round(i.durationMs);
  if (!e.attribution && i.attribution) e.attribution = i.attribution;
  if (!e.url && i.url) e.url = i.url;
  if (i.meta) e.meta = { ...i.meta, ...(e.meta ?? {}) };
}

/** copies each sound into the store and indexes it; duplicates (same source+sourceId, then same sha1) are merged */
export function ingestMany(items: IngestInput[]): IngestResult[] {
  if (!masterEnabled() || !items.length) return items.map(() => ({ status: "skipped" as const, why: "master off" }));
  mkdirSync(join(masterDir(), "sounds"), { recursive: true });
  // hash + read outside the lock (the slow part); the lock only covers the index update
  const prepared = items.map(i => {
    try {
      const bytes = i.bytes ?? readFileSync(i.file!);
      if (bytes.byteLength < 1000) return { i, err: "file too small" };
      return { i, bytes, sha: sha1(bytes) };
    } catch (e) { return { i, err: (e as Error).message }; }
  });
  let added = 0;
  const out = mutateIndex(index => {
    const bySource = new Map(index.entries.map(e => [`${e.source}:${e.sourceId}`, e]));
    const bySha = new Map(index.entries.map(e => [e.sha1, e]));
    return prepared.map((p): IngestResult => {
      if (!("sha" in p) || !p.bytes || !p.sha) return { status: "skipped", why: (p as any).err };
      const i = p.i;
      // generated / local ids ("gen:door_creak", a file path) say nothing about the audio: those dedupe by sha1 only
      const src = SHA_ONLY.has(i.source) ? undefined : bySource.get(`${i.source}:${i.sourceId}`);
      if (src) { mergeInto(src, i); return { status: "dup-source", id: src.id }; }
      const same = bySha.get(p.sha);
      if (same) { mergeInto(same, i); return { status: "dup-sha1", id: same.id }; }
      const id = `${slugify(i.label)}-${p.sha.slice(0, 8)}`;
      const file = `sounds/${id}.${extOf(i)}`;
      const abs = join(masterDir(), file);
      if (!existsSync(abs)) writeAtomic(abs, p.bytes);
      const e: MasterEntry = {
        id, label: String(i.label).trim() || id, tags: [], description: i.description ?? "", triggerPhrases: [], learnedPhrases: [],
        layer: i.layer, durationMs: Math.round(i.durationMs ?? 0), source: i.source, sourceId: String(i.sourceId), url: i.url ?? "",
        license: i.license ?? "unknown", attribution: i.attribution ?? "", file, sha1: p.sha, themes: [], addedAt: new Date().toISOString(),
        stats: { timesPlanned: 0, timesFired: 0, goodHindsight: 0, badHindsight: 0, lastUsed: null },
      };
      mergeInto(e, i);
      index.entries.push(e); bySource.set(`${e.source}:${e.sourceId}`, e); bySha.set(e.sha1, e);
      added++;
      return { status: "added", id };
    });
  });
  if (added) writeAttribution();
  return out;
}
export const ingestOne = (i: IngestInput) => ingestMany([i])[0];

/** ATTRIBUTION.md: every entry whose license requires credit */
export function writeAttribution() {
  const credit = loadIndex().entries.filter(e => /CC-BY|Attribution/i.test(e.license) || (e.attribution && e.license !== "CC0"));
  const lines = credit.sort((a, b) => a.id.localeCompare(b.id)).map(e => `- ${e.attribution || `"${e.label}" (${e.license})`}${e.url ? ` <${e.url}>` : ""} — used as \`${e.id}\``);
  writeAtomic(P.attribution(), `# Sound credits (master library)\n\nGenerated from index.json. These sounds are licensed CC-BY and must be credited wherever they are played or published.\n\n${lines.join("\n")}\n`);
}

// ------------------------------------------------------------------ matching

export type EmbedFn = (t: string) => Promise<Float32Array | null>;
let embedFn: EmbedFn | null = null;
let embedLoad: Promise<EmbedFn | null> | null = null;
/** predict.ts hands its own MiniLM in, so the engine never loads a second copy */
export function setMasterEmbedder(fn: EmbedFn | null) { embedFn = fn; }
async function getEmbed(): Promise<EmbedFn | null> {
  if (embedFn) return embedFn;
  if (process.env.SYNC_MASTER_EMBED === "off") return null;
  embedLoad ??= (async () => {
    try {
      const { pipeline } = await import("@huggingface/transformers");
      const model: any = await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2");
      return async (t: string) => (await model(t, { pooling: "mean", normalize: true })).data as Float32Array;
    } catch (e) {
      console.error(`[library] MiniLM unavailable (${(e as Error).message}): master matching uses tag overlap only`);
      return null;
    }
  })();
  return (embedFn = await embedLoad);
}

// entry vectors persist across runs in vectors.json, keyed by the sha1 of the text (an edited entry is re-embedded)
const VEC_MODEL = "Xenova/all-MiniLM-L6-v2";
let vecs: Map<string, Float32Array> | null = null;
let vecsDirty = false;
function loadVecs() {
  if (vecs) return vecs;
  vecs = new Map();
  try {
    const raw = JSON.parse(readFileSync(P.vectors(), "utf8"));
    if (raw.model === VEC_MODEL) for (const [k, v] of Object.entries(raw.vectors ?? {})) vecs.set(k, Float32Array.from(v as number[]));
  } catch { /* none yet */ }
  return vecs;
}
function saveVecs() {
  if (!vecsDirty || !vecs) return;
  vecsDirty = false;
  try {
    const vectors = Object.fromEntries([...vecs].map(([k, v]) => [k, Array.from(v, x => Math.round(x * 1e5) / 1e5)]));
    writeAtomic(P.vectors(), JSON.stringify({ model: VEC_MODEL, vectors }));
  } catch { /* a cache */ }
}
const textKey = (t: string) => createHash("sha1").update(t).digest("hex").slice(0, 16);
async function vecOf(t: string, embed: EmbedFn): Promise<Float32Array | null> {
  const m = loadVecs(), k = textKey(t);
  const hit = m.get(k);
  if (hit) return hit;
  const v = await embed(t);
  if (v) { m.set(k, v); vecsDirty = true; }
  return v;
}

/** what a slot asks for, in the store's terms */
export interface MasterQuery {
  id: string; label: string; queries: string[]; tags: string[]; description?: string;
  layer: MasterLayer; maxDurationS?: number;
}
export interface MasterMatch { entry: MasterEntry; score: number; sim: number; overlap: number; prior: number }

export const queryText = (q: MasterQuery) => [q.label, q.queries[0] ?? "", q.tags.slice(0, 8).join(", "), q.description ?? ""].filter(Boolean).join(". ");

/** shape gate: right layer, and a length that can work (a 40 s field recording is not a door knock) */
function shapeOk(q: MasterQuery, e: MasterEntry): boolean {
  if (e.layer !== q.layer) return false;
  const d = e.durationMs;
  if (!d) return true;
  // a one-shot is trimmed to its planned length at playback (predict.ts: maxS = lengthS × 1.25), so a somewhat longer file
  // still works; a long field recording does not
  if (q.layer === "sfx") return d <= Math.max(10_000, (q.maxDurationS ?? 1.5) * 4000) && d >= 50;
  if (q.layer === "ambience") return d >= 4000;
  return d >= 8000;
}

/** HINDSIGHT PRIOR: a small nudge, at most ±0.04, toward entries Claude judged right in earlier runs (Laplace-smoothed) */
export const hindsightPrior = (s: MasterStats) => 0.04 * (s.goodHindsight - s.badHindsight) / (s.goodHindsight + s.badHindsight + 2);

const LAYER_WORDS = new Set(["ambienc", "ambient", "music", "background", "bed", "atmospher", "atmo", "amb"]);
/** word overlap of rankMaster's score: the better of the slot's core words found in the entry, or the entry's label words found in the slot */
function overlapOf(q: MasterQuery, e: MasterEntry): number {
  // the words that say what the slot IS; layer words ("ambience", "music") are already enforced by the shape gate
  const core = uniq(tokens(`${q.label} ${q.id.replace(/_/g, " ")}`)).filter(t => !LAYER_WORDS.has(t));
  const slotWords = new Set(tokens([q.label, q.id.replace(/_/g, " "), ...q.queries, ...q.tags].join(" ")));
  const have = new Set(tokens([e.label, ...e.tags, e.description, ...e.triggerPhrases, ...e.learnedPhrases].join(" ")));
  const own = uniq(tokens(e.label)).filter(t => !LAYER_WORDS.has(t));
  return Math.max(core.length ? core.filter(t => have.has(t)).length / core.length : 0, own.length ? own.filter(t => slotWords.has(t)).length / own.length : 0);
}
/** every eligible entry, best first. score = 0.8 × MiniLM cosine + 0.2 × word overlap + hindsight prior, where word overlap is the
 *  better of: the slot's core words found in the entry, or the entry's label words found in the slot (so "horn_blast_oncoming"
 *  still fully covers "car horn", while "lightning strike" only half-covers a thunder slot) */
export async function rankMaster(q: MasterQuery, taken: (e: MasterEntry) => boolean = () => false): Promise<MasterMatch[]> {
  const entries = loadIndex().entries.filter(e => shapeOk(q, e) && !taken(e) && existsSync(entryPath(e)));
  if (!entries.length) return [];
  const embed = await getEmbed();
  const qv = embed ? await vecOf(queryText(q), embed) : null;
  const out: MasterMatch[] = [];
  for (const e of entries) {
    const overlap = overlapOf(q, e);
    let sim = 0;
    if (qv && embed) { const ev = await vecOf(entryText(e), embed); sim = ev ? dot(qv, ev) : 0; }
    const prior = hindsightPrior(e.stats);
    const score = (qv ? 0.8 * sim + 0.2 * overlap : overlap) + prior;
    out.push({ entry: e, score, sim, overlap, prior });
  }
  saveVecs();
  return out.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));
}

// ------------------------------------------------------------------ learning write-back

export interface RunUpdate { id: string; planned?: boolean; fired?: number; good?: number; bad?: number; phrases?: string[] }
export interface RunResult { touched: number; planned: number; fired: number; good: number; bad: number; phrasesAdded: { id: string; phrase: string }[]; phrasesHeld: { id: string; phrase: string }[] }

/** a phrase worth learning: 1-6 words, not filler */
export function learnablePhrase(p: string): string | null {
  const c = clean(p).replace(/^(and|but|so|then|the|a|an) /, "");
  const n = c.split(" ").filter(Boolean).length;
  if (!c || n > 6 || c.length < 3) return null;
  if (n === 1 && (STOP.has(c) || c.length < 4)) return null;
  return c;
}

/** end of an engine run: counts, Claude's hindsight and the phrases that fired each sound go back into the index */
export function recordRun(updates: RunUpdate[]): RunResult {
  const res: RunResult = { touched: 0, planned: 0, fired: 0, good: 0, bad: 0, phrasesAdded: [], phrasesHeld: [] };
  if (!masterEnabled() || !updates.length || !existsSync(P.index())) return res;
  const now = new Date().toISOString();
  mutateIndex(index => {
    const byId = new Map(index.entries.map(e => [e.id, e]));
    for (const u of updates) {
      const e = byId.get(u.id);
      if (!e) continue;
      res.touched++;
      if (u.planned) { e.stats.timesPlanned++; res.planned++; }
      if (u.fired) { e.stats.timesFired += u.fired; res.fired += u.fired; e.stats.lastUsed = now; }
      if (u.good) { e.stats.goodHindsight += u.good; res.good += u.good; }
      if (u.bad) { e.stats.badHindsight += u.bad; res.bad += u.bad; }
      // learn only from sounds that have not been judged wrong more often than never: ≥1 good, or no bad at all
      const trusted = e.stats.goodHindsight >= 1 || e.stats.badHindsight === 0;
      const known = new Set([...e.triggerPhrases, ...e.learnedPhrases]);
      for (const raw of u.phrases ?? []) {
        const p = learnablePhrase(raw);
        if (!p || known.has(p)) continue;
        if (!trusted) { res.phrasesHeld.push({ id: e.id, phrase: p }); continue; }
        known.add(p);
        e.learnedPhrases.push(p);
        res.phrasesAdded.push({ id: e.id, phrase: p });
      }
      if (e.learnedPhrases.length > MAX_LEARNED) e.learnedPhrases = e.learnedPhrases.slice(-MAX_LEARNED); // newest kept
    }
  });
  return res;
}

// ------------------------------------------------------------------ wanted (named live, never resolved)

export interface WantedItem { key: string; label: string; query: string; tags: string[]; layer: MasterLayer; count: number; maxP: number; firstSeen: string; lastSeen: string; themes: string[] }
export function loadWanted(): WantedItem[] {
  if (!masterEnabled()) return [];
  try { const w = JSON.parse(readFileSync(P.wanted(), "utf8")); return Array.isArray(w.items) ? w.items : []; } catch { return []; }
}
export function addWanted(items: { label: string; p?: number; tags?: string[]; layer?: MasterLayer; theme?: string }[]): number {
  if (!masterEnabled() || !items.length) return 0;
  let fresh = 0;
  withLockSync(P.wantedLock(), () => {
    const list = loadWanted();
    const now = new Date().toISOString();
    for (const it of items) {
      const label = clean(it.label.replace(/_/g, " "));
      if (!label) continue;
      const key = slugify(label);
      const have = list.find(w => w.key === key);
      if (have) { have.count++; have.lastSeen = now; have.maxP = Math.max(have.maxP, it.p ?? 0); if (it.theme && !have.themes.includes(it.theme)) have.themes.push(it.theme); continue; }
      list.push({ key, label, query: label, tags: cleanList(it.tags ?? label.split(" "), 8), layer: it.layer ?? "sfx", count: 1, maxP: it.p ?? 0, firstSeen: now, lastSeen: now, themes: it.theme ? [it.theme] : [] });
      fresh++;
    }
    writeAtomic(P.wanted(), JSON.stringify({ updatedAt: now, items: list }, null, 1));
  });
  return fresh;
}
export function removeWanted(keys: string[]) {
  if (!keys.length || !existsSync(P.wanted())) return;
  withLockSync(P.wantedLock(), () => {
    const list = loadWanted().filter(w => !keys.includes(w.key));
    writeAtomic(P.wanted(), JSON.stringify({ updatedAt: new Date().toISOString(), items: list }, null, 1));
  });
}

// ------------------------------------------------------------------ live: words → master sound (no network)

const SOUND_WORD = /^(\w*bell|bark|ring|rang|slam|crash|shot|scream|bang|smash|ding|clang|creak|thud|pop|splat|honk|boom|clap|knock|shatter|explod|gunshot|siren|alarm|thunder|whoosh|sneez|cough|laugh|gasp|buzz|beep|click|clink|squeak|snap|howl|growl|roar|splash|drip|crack|cheer|applaus|zap|blast|cackl|meow|moo|neigh|chirp|tweet|hiss|rumbl|whistl|sizzl|purr|oink|quack|caw|hoot|ribbit)/;
const NEGATORS = new Set(["no", "not", "never", "without", "didn't", "don't", "doesn't", "wasn't", "isn't", "won't", "nobody", "nothing"]);
/** a phrase may fire on its own only when it is several words, or a single word that IS a noise */
export const firePhraseOk = (p: string) => p.includes(" ") || SOUND_WORD.test(p);

/** the entry's head noise words: the words of its label that are themselves a noise (rope_creak → "creak") */
const headNoise = (e: MasterEntry) => new Set(tokens(e.label).filter(t => SOUND_WORD.test(t)));

/** entries whose trigger / learned phrases appear in the newest words (stemmed, whole words, not negated). ~1 ms.
 *  A phrase with one content word ("creaked", "a howl") counts only when that word is the entry's head noise word, so a
 *  stray shared stem can't pull in an entry that is about something else; several content words always count. */
export function scanText(text: string, skip: (e: MasterEntry) => boolean, lastWords = 12): { entry: MasterEntry; phrase: string }[] {
  if (!masterEnabled()) return [];
  const ws = clean(text).split(" ").filter(Boolean);
  const st = ws.map(stemWord);
  const tail = st.slice(-lastWords), off = st.length - tail.length;
  const out: { entry: MasterEntry; phrase: string }[] = [];
  for (const e of loadIndex().entries) {
    if (e.layer === "music" || skip(e)) continue;
    let best = "";
    const head = headNoise(e);
    for (const p of uniq([...e.triggerPhrases, ...e.learnedPhrases])) {
      if (!firePhraseOk(p) || p.length <= best.length) continue;
      const content = tokens(p);
      if (content.length <= 1 && !head.has(content[0] ?? "")) continue;
      const ps = p.split(" ").map(stemWord);
      for (let k = 0; k + ps.length <= tail.length; k++) {
        if (!ps.every((w, j) => tail[k + j] === w)) continue;
        const at = off + k;
        if (ws.slice(Math.max(0, at - 3), at).some(w => NEGATORS.has(w))) continue;
        best = p; break;
      }
    }
    if (best && existsSync(entryPath(e))) out.push({ entry: e, phrase: best });
  }
  return out.sort((a, b) => b.phrase.length - a.phrase.length);
}

/** a sound already in the session, as the live dedupe sees it */
export interface LiveSound { id: string; label?: string; tags?: string[]; instant?: string[]; description?: string }

/** LIVE DEDUPE: before a master hit joins the talk, the session sound that already covers its cue (or null).
 *  Covered when a session sound carries the cue's stems in its label, id, tags or instant phrases (every noise word of
 *  the cue, plus one of its other words if it has any: "creaked" → door_creak, but "the wolf howled" ↛ a wind howl), or
 *  when the build-time match score (rankMaster: 0.8 × MiniLM cosine + 0.2 × word overlap + hindsight prior) of that
 *  session sound against the entry reaches MASTER_THRESHOLD. Uses the injected embedder only (no model load, and no
 *  vectors.json write); without one the score is the word overlap, as in rankMaster. */
export async function sessionCovers(hit: { entry: MasterEntry; phrase: string }, sounds: LiveSound[]): Promise<{ id: string; why: string } | null> {
  const cue = uniq(tokens(hit.phrase));
  const noise = cue.filter(t => SOUND_WORD.test(t)), rest = cue.filter(t => !SOUND_WORD.test(t));
  const texts = sounds.map(s => ({ s, have: new Set(tokens([s.label ?? "", s.id.replace(/[_#]/g, " "), ...(s.tags ?? []), ...(s.instant ?? [])].join(" "))) }));
  for (const { s, have } of texts) {
    const ok = noise.length ? noise.every(t => have.has(t)) && (!rest.length || rest.some(t => have.has(t))) : rest.some(t => have.has(t));
    if (ok) return { id: s.id, why: `same stem "${[...noise, ...rest].filter(t => have.has(t)).join(" ")}"` };
  }
  const e = hit.entry;
  const ev = embedFn ? (loadVecs().get(textKey(entryText(e))) ?? await embedFn(entryText(e))) : null;
  const bar = MASTER_THRESHOLD();
  for (const s of sounds) {
    const q: MasterQuery = { id: s.id, label: s.label ?? s.id.replace(/_/g, " "), queries: [], tags: s.tags ?? [], description: s.description, layer: e.layer };
    const overlap = overlapOf(q, e);
    let sim = 0;
    if (ev && embedFn) { const qv = await embedFn(queryText(q)); sim = qv ? dot(qv, ev) : 0; }
    const score = (ev ? 0.8 * sim + 0.2 * overlap : overlap) + hindsightPrior(e.stats);
    if (score >= bar) return { id: s.id, why: `match score ${score.toFixed(2)} ≥ ${bar}` };
  }
  return null;
}

/** a session record (scripts/buildLibrary.ts format) for a master entry, with its file copied into the session */
export function copyToSession(e: MasterEntry, dir: string, slotId = slugify(e.label)) {
  const ext = e.file.split(".").pop() || "mp3";
  const file = `sounds/${slotId}_m.${ext}`;
  mkdirSync(join(dir, "sounds"), { recursive: true });
  copyFileSync(entryPath(e), join(dir, file));
  const m = e.meta ?? {};
  return {
    id: `${slotId}#0`, slotId, variant: 0,
    layer: (e.layer === "music" ? "music" : "sfx") as "music" | "sfx",
    label: e.label, tags: e.tags.slice(0, 12), intensity: m.intensity ?? 0.5, mood: m.mood,
    safety: (m.safety ?? (e.layer === "sfx" ? "committed" : "speculative")) as "committed" | "speculative",
    instant: uniq([...e.triggerPhrases, ...e.learnedPhrases]).slice(0, 10),
    emphasis: m.emphasis, softness: m.softness, attack: m.attack, tail: m.tail, lengthS: m.lengthS,
    description: e.description || undefined, durationMs: e.durationMs, loop: e.layer !== "sfx",
    source: "master" as const, sourceId: e.id, masterId: e.id, license: e.license, attribution: e.attribution || undefined, pageUrl: e.url || undefined,
    url: `/${file}`,
  };
}

// ------------------------------------------------------------------ pipeline providers (scripts/buildLibrary.ts injects these)


export const slotLayer = (slot: SfxSlot | MusicSlot): MasterLayer => (slot.kind === "music" ? "music" : isBedSlot(slot) ? "ambience" : "sfx");
export const slotQuery = (slot: SfxSlot | MusicSlot): MasterQuery => ({
  id: slot.id, label: slot.kind === "music" ? `${slot.mood} music` : slot.label, queries: slot.queries, tags: slot.tags,
  description: slot.kind === "sfx" ? slot.event : undefined, layer: slotLayer(slot), maxDurationS: slot.kind === "sfx" ? slot.maxDurationS : undefined,
});
const contentTypeOf = (file: string) => (file.endsWith(".ogg") ? "audio/ogg" : file.endsWith(".wav") ? "audio/wav" : "audio/mpeg");

/** per-run tally of where each slot's sound came from (printed by buildLibrary) */
export const masterTally = { hits: 0, misses: 0, kept: 0, keptDup: 0, log: [] as { slot: string; q: MasterQuery; query: string; via: string; id?: string; label?: string; tags?: string[]; score?: number; sim?: number }[] };

export function masterProviders(theme: string, log: (m: string) => void = (m) => console.log(m)) {
  if (!masterEnabled()) return {};
  const threshold = MASTER_THRESHOLD();
  const master = async (slot: SfxSlot | MusicSlot, want: number, taken: (key: string) => boolean): Promise<ResolvedSound[]> => {
    const q = slotQuery(slot);
    const ranked = await rankMaster(q, (e) => taken(`master:${e.id}`));
    const ok = ranked.filter((m) => m.score >= threshold).slice(0, want);
    const best = ranked[0];
    if (!ok.length) {
      masterTally.misses++;
      masterTally.log.push({ slot: slot.id, q, query: queryText(q), via: "network", id: best?.entry.id, label: best?.entry.label, score: best?.score, sim: best?.sim });
      log(`[library] slot ${slot.id}: no master match${best ? ` (best master:${best.entry.id} score ${best.score.toFixed(2)}, sim ${best.sim.toFixed(2)} < ${threshold})` : " (no entry of this kind)"} → network`);
      return [];
    }
    masterTally.hits++;
    return ok.map((m, variant) => {
      const e = m.entry;
      masterTally.log.push({ slot: slot.id, q, query: queryText(q), via: "master", id: e.id, label: e.label, tags: e.tags.slice(0, 6), score: m.score, sim: m.sim });
      log(`[library] slot ${slot.id} ← master:${e.id} (sim ${m.sim.toFixed(2)}, score ${m.score.toFixed(2)}${m.prior ? `, hindsight ${m.prior >= 0 ? "+" : ""}${m.prior.toFixed(3)}` : ""})`);
      const b = readFileSync(entryPath(e));
      return {
        slot, variant, masterId: e.id, contentType: contentTypeOf(e.file),
        bytes: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer,
        candidate: { source: "master", sourceId: e.id, name: e.label, tags: e.tags, durationS: e.durationMs / 1000, audioUrl: "", license: e.license, attribution: e.attribution || undefined, pageUrl: e.url || undefined },
      };
    });
  };
  const keep = async (r: ResolvedSound): Promise<string | undefined> => {
    if (r.slot.kind === "voice") return undefined; // voice lines are talk-specific
    const s = r.slot, c = r.candidate;
    const res = ingestOne({
      bytes: new Uint8Array(r.bytes), ext: r.contentType.includes("ogg") ? "ogg" : r.contentType.includes("wav") ? "wav" : "mp3",
      label: s.kind === "music" ? `${s.mood} music` : s.label,
      tags: [...s.tags, ...c.tags.slice(0, 10)],
      description: s.kind === "sfx" ? s.event ?? c.name : `${s.mood} instrumental music: ${c.name}`,
      triggerPhrases: s.kind === "sfx" ? s.instant ?? [] : [],
      layer: slotLayer(s), durationMs: Math.round(c.durationS * 1000),
      source: c.source, sourceId: c.sourceId, url: c.pageUrl, license: c.license, attribution: c.attribution, themes: theme ? [theme] : [],
      meta: s.kind === "sfx"
        ? { intensity: s.intensity, emphasis: s.emphasis, softness: s.softness, lengthS: s.lengthS, attack: s.attack, tail: s.tail, safety: s.safety }
        : { intensity: s.intensity, mood: s.mood, safety: "speculative" },
    });
    if (res.status === "added") { masterTally.kept++; log(`[library] kept slot ${s.id} (${c.source}:${c.sourceId}) → master:${res.id}`); }
    else if (res.id) masterTally.keptDup++;
    return res.id;
  };
  return { master, keep };
}
