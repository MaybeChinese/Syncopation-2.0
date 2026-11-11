// scripts/eval.ts — scores the engine's sound ranking on annotated stories (tests/fixtures/semantic/*.txt).
//
//   npm run eval -- --label after-live                       every story, live Claude
//   npm run eval -- --label after-local --local              local layers only (CLAUDE_MOCK=tests/fixtures/claude-mock-eval.json)
//   npm run eval -- --label x --local --mock tests/fixtures/claude-mock-down.json      local layers only, Claude down (every call fails)
//   npm run eval -- --label x --only a_cabin,b_commute       a subset (e.g. the tuning set)
//   npm run eval -- --label x --record                       also record Claude's live replies (tests/results/<label>.<story>.claude.jsonl)
//   npm run eval -- --label x --replay-claude <label>        offline: answer with the replies recorded by an earlier --record run
//   npm run eval -- --label x --rescore                      re-score tests/results/<label>.json without running anything
//
// Each story runs in its own process through scripts/replay.ts (the same streaming path as `npm run replay`), with
// SYNC_AUDIO=off, SYNC_NO_SCRAPE=1 (set by replay), SYNC_PREFLIGHT=off, SYNC_PLAN_LIMITS=off (the planner's budget / gap
// can't hide ranking behaviour) and the frozen library prep tests/fixtures/eval-library.prepared.json.
//
// Scoring is per sentence (see tests/fixtures/semantic/README.md for the annotation format):
//   precision      fires that match an expected L/P cue of their sentence / all fires (one fire per sentence+sound)
//   literal recall L cues whose sound fired in that sentence / L cues;  paraphrase recall the same for P cues
//   trap FF        T cues whose sound fired in that sentence / T cues (lower is better)
//   none FF        fires in sentences that expect no sound
//   latency        ms from the moment the cue's last word reached the engine (replay --trace) to the fire, median over hits
// Prints a table and writes tests/results/<label>.json.

import { spawn, execSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";

const args = process.argv.slice(2);
const opt = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const has = (name: string) => args.includes(`--${name}`);
const label = opt("label") ?? `run-${new Date().toISOString().replace(/[:.]/g, "-")}`;
const dir = opt("dir") ?? "tests/fixtures/semantic";
const library = opt("library") ?? "tests/fixtures/eval-library.json";
const prepCache = opt("prep") ?? "tests/fixtures/eval-library.prepared.json";
const only = opt("only")?.split(",").map(s => s.trim()).filter(Boolean);
const rate = opt("rate") ?? "1";
const local = has("local");
const localMock = opt("mock") ?? "tests/fixtures/claude-mock-eval.json";
const replayClaude = opt("replay-claude");
const RESULTS = "tests/results";

type Cue = { kind: "L" | "P" | "T"; ids: string[]; cue: string };
type Sentence = { idx: number; text: string; cues: Cue[] };
type Fire = { sentenceIdx: number; word: string; soundId: string; path: string; msSinceStart: number };
type Heard = { heard: string; sentenceIdx: number; msSinceStart: number };

function parseStory(file: string): Sentence[] {
  const out: Sentence[] = [];
  for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || l.startsWith("#")) continue;
    const m = l.match(/^\[(\d+):(\d+(?:\.\d+)?)\]\s*(?:\{([^}]*)\}\s*)?(.+)$/);
    if (!m) throw new Error(`bad story line in ${file}: ${l}`);
    const cues: Cue[] = (m[3] ?? "").split(",").map(s => s.trim()).filter(Boolean).map(item => {
      const c = item.match(/^([LPT]):([\w|]+)@(.+)$/);
      if (!c) throw new Error(`bad annotation "${item}" in ${file}`);
      return { kind: c[1] as Cue["kind"], ids: c[2].split("|"), cue: c[3].trim() };
    });
    out.push({ idx: out.length, text: m[4].trim(), cues });
  }
  return out;
}

const words = (t: string) => t.toLowerCase().split(/\s+/).map(w => w.replace(/[^a-z']/g, "")).filter(Boolean);
// index (1-based word count) at which the cue's LAST word has been heard
function cueEnd(text: string, cue: string): number {
  const ws = words(text), cw = words(cue);
  for (let k = 0; k + cw.length <= ws.length; k++) if (cw.every((w, j) => ws[k + j] === w)) return k + cw.length;
  for (let k = 0; k < ws.length; k++) if (ws[k].startsWith(cw[cw.length - 1])) return k + 1; // loose fallback
  return ws.length;
}
const median = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };
const ratio = (a: number, b: number) => (b ? a / b : null);
const fmt = (x: number | null, pct = true) => (x === null ? "  -  " : pct ? x.toFixed(2) : String(x));

// recorded live replies (CLAUDE_RECORD jsonl) → a CLAUDE_MOCK fixture: one answer per call, in order, with the real latency
function mockFromRecording(jsonl: string, file: string) {
  const fx: Record<string, any[]> = {};
  for (const line of readFileSync(jsonl, "utf8").split(/\r?\n/).filter(Boolean)) {
    const r = JSON.parse(line);
    (fx[r.tool] ??= []).push(r.error ? { _error: r.status ?? 529, _message: `recorded failure (${r.error})`, _delayMs: r.ms ?? 0 } : { ...r.input, _delayMs: r.ms });
  }
  // the arbiter is asked at different moments by a different engine: unmatched extra calls get the last answer
  writeFileSync(file, JSON.stringify({ _comment: `generated by scripts/eval.ts from ${jsonl}`, _preflight: { _text: "ok" }, ...fx }, null, 1));
}

function runStory(story: string, setup: string | undefined, name: string): Promise<{ stdout: string[]; stderr: string[]; code: number }> {
  // SYNC_MASTER=off: the master library (docs/LIBRARY.md) neither injects learned phrases nor records eval runs, so scores stay comparable
  const env: Record<string, string | undefined> = { ...process.env, SYNC_PREFLIGHT: "off", SYNC_PLAN_LIMITS: "off", SYNC_PREP_CACHE: prepCache, SYNC_MASTER: "off" };
  if (local) env.CLAUDE_MOCK = localMock;
  if (replayClaude) {
    const rec = join(RESULTS, `${replayClaude}.${name}.claude.jsonl`);
    if (!existsSync(rec)) throw new Error(`no recording ${rec}`);
    const mock = join(RESULTS, `${label}.${name}.mock.json`);
    mockFromRecording(rec, mock);
    env.CLAUDE_MOCK = mock;
  }
  if (has("record") && !env.CLAUDE_MOCK) {
    const rec = join(RESULTS, `${label}.${name}.claude.jsonl`);
    if (existsSync(rec)) unlinkSync(rec);
    env.CLAUDE_RECORD = rec;
  }
  const tsxCli = join("node_modules", "tsx", "dist", "cli.mjs");
  const a = [tsxCli, "scripts/replay.ts", "--story", story, "--library", library, "--json", "--trace", "--rate", rate, ...(setup ? ["--setup", setup] : [])];
  return new Promise(resolve => {
    const p = spawn(process.execPath, a, { env, stdio: ["ignore", "pipe", "pipe"] });
    let so = "", se = "";
    p.stdout.on("data", d => (so += d));
    p.stderr.on("data", d => (se += d));
    p.on("close", code => resolve({ stdout: so.split(/\r?\n/), stderr: se.split(/\r?\n/), code: code ?? 1 }));
  });
}

// crude stems, only to warn when a P cue became literal because the library prep added that word to the sound's phrases
const crude = (w: string) => w.toLowerCase().replace(/[^a-z]/g, "").replace(/(ing|ed|es|s)$/, "");
function prepWords(): Map<string, Set<string>> {
  const m = new Map<string, Set<string>>();
  if (!existsSync(prepCache)) return m;
  try {
    const c = JSON.parse(readFileSync(prepCache, "utf8"));
    for (const s of c.library ?? []) m.set(s.id, new Set([...(s.tags ?? []), ...(s.instant ?? [])].flatMap((t: string) => t.split(/\s+/)).map(crude).filter(w => w.length > 2)));
  } catch { }
  return m;
}

function score(sentences: Sentence[], fires: Fire[], heard: Heard[]) {
  // one fire per (sentence, sound): the first
  const seen = new Set<string>(); const uniq: Fire[] = [];
  for (const f of fires) { const k = `${f.sentenceIdx}:${f.soundId}`; if (!seen.has(k)) { seen.add(k); uniq.push(f); } }
  // when each sentence's first k words reached the engine
  const heardAt = (s: Sentence, k: number) => {
    const h = heard.find(h => s.text.startsWith(h.heard) && words(h.heard).length >= k && h.sentenceIdx >= s.idx);
    return h?.msSinceStart ?? null;
  };
  const rows = sentences.map(s => {
    const fs = uniq.filter(f => f.sentenceIdx === s.idx);
    const cues = s.cues.map(c => {
      const f = fs.find(f => c.ids.includes(f.soundId));
      const t = heardAt(s, cueEnd(s.text, c.cue));
      return { ...c, fired: !!f, by: f ? `${f.soundId}/${f.path}` : "", latencyMs: f && t !== null ? f.msSinceStart - t : null };
    });
    const correct = fs.filter(f => s.cues.some(c => c.kind !== "T" && c.ids.includes(f.soundId)));
    return { idx: s.idx, text: s.text, cues, fires: fs.map(f => ({ soundId: f.soundId, path: f.path, word: f.word, ok: correct.includes(f) })), correct: correct.length };
  });
  const all = rows.flatMap(r => r.cues);
  const L = all.filter(c => c.kind === "L"), P = all.filter(c => c.kind === "P"), T = all.filter(c => c.kind === "T");
  const lats = all.filter(c => c.kind !== "T" && c.latencyMs !== null).map(c => c.latencyMs!);
  return {
    rows,
    counts: { fires: uniq.length, correct: rows.reduce((a, r) => a + r.correct, 0), L: L.length, Lhit: L.filter(c => c.fired).length, P: P.length, Phit: P.filter(c => c.fired).length, T: T.length, Tfired: T.filter(c => c.fired).length, noneSentences: rows.filter(r => !r.cues.length).length, noneFires: rows.filter(r => !r.cues.length).reduce((a, r) => a + r.fires.length, 0) },
    latencies: lats,
  };
}
type Scored = ReturnType<typeof score>;
const metrics = (c: Scored["counts"], lats: number[]) => ({
  precision: ratio(c.correct, c.fires), literalRecall: ratio(c.Lhit, c.L), paraphraseRecall: ratio(c.Phit, c.P),
  trapFalseFireRate: ratio(c.Tfired, c.T), noneFires: c.noneFires, medianLatencyMs: median(lats),
});

function printTable(results: any) {
  const head = ["story", "fires", "prec", "lit R", "para R", "trap FF", "none FF", "med lat ms", "claude calls"];
  const line = (cells: string[]) => cells.map((c, i) => (i === 0 ? c.padEnd(12) : c.padStart(i === 7 ? 10 : 7))).join(" ");
  console.log(`\n=== eval ${results.label} (${results.mode}) ===`);
  console.log(line(head));
  for (const s of [...results.stories, { name: "ALL", ...results.total }]) {
    const m = s.metrics, c = s.counts;
    console.log(line([s.name, String(c.fires), fmt(m.precision), fmt(m.literalRecall), `${fmt(m.paraphraseRecall)}`, `${fmt(m.trapFalseFireRate)}`, String(c.noneFires), fmt(m.medianLatencyMs, false), String(s.claudeCalls ?? "-")]));
  }
  const t = results.total.counts;
  console.log(`counts: literal ${t.Lhit}/${t.L}, paraphrase ${t.Phit}/${t.P}, traps fired ${t.Tfired}/${t.T}, correct fires ${t.correct}/${t.fires}, fires in no-sound sentences ${t.noneFires} (${t.noneSentences} such sentences)`);
  for (const s of results.stories) {
    console.log(`\n-- ${s.name} --`);
    for (const r of s.rows) {
      const exp = r.cues.map((c: any) => `${c.kind}:${c.ids.join("|")}${c.fired ? (c.kind === "T" ? " FIRED" : " ok") : c.kind === "T" ? " quiet" : " MISS"}${c.latencyMs !== null && c.kind !== "T" ? ` ${c.latencyMs}ms` : ""}`).join(", ") || "(none)";
      const extra = r.fires.filter((f: any) => !f.ok && !r.cues.some((c: any) => c.kind === "T" && c.ids.includes(f.soundId))).map((f: any) => `${f.soundId}/${f.path}`);
      console.log(`  [${String(r.idx).padStart(2)}] ${exp.padEnd(46)} ${extra.length ? `false: ${extra.join(", ")}` : ""}`.trimEnd());
    }
    if (s.becameLiteral?.length) console.log(`  note: P cues whose word is in the prepared phrases of their sound: ${s.becameLiteral.join(", ")}`);
  }
}

async function main() {
  mkdirSync(RESULTS, { recursive: true });
  const outFile = join(RESULTS, `${label}.json`);
  let results: any;
  if (has("rescore")) {
    results = JSON.parse(readFileSync(outFile, "utf8"));
  } else {
    const files = readdirSync(dir).filter(f => f.endsWith(".txt")).sort().filter(f => !only || only.includes(basename(f, ".txt")));
    if (!files.length) throw new Error(`no stories in ${dir}`);
    const usageFile = ".cache/usage.json";
    const usageBefore = existsSync(usageFile) ? readFileSync(usageFile) : null;
    const pw = prepWords();
    const stories: any[] = [];
    for (const f of files) {
      const name = basename(f, ".txt");
      const setup = join(dir, `${name}.setup.json`);
      process.stderr.write(`[eval] ${name} …\n`);
      const r = await runStory(join(dir, f), existsSync(setup) ? setup : undefined, name);
      const parsed = r.stdout.filter(l => l.startsWith("{")).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      const fires: Fire[] = parsed.filter((x: any) => x.soundId);
      const heard: Heard[] = parsed.filter((x: any) => typeof x.heard === "string");
      const summary = parsed.find((x: any) => x.summary)?.summary;
      if (r.code !== 0 || !summary) process.stderr.write(`[eval] ${name}: replay exited ${r.code}${summary ? "" : " without a summary"}\n${r.stderr.slice(-15).join("\n")}\n`);
      const sentences = parseStory(join(dir, f));
      const sc = score(sentences, fires, heard);
      const becameLiteral = sentences.flatMap(s => s.cues.filter(c => c.kind === "P" && c.ids.some(id => words(s.text).map(crude).some(w => pw.get(id)?.has(w)))).map(c => `[${s.idx}] ${c.ids.join("|")}`));
      stories.push({
        name, counts: sc.counts, metrics: metrics(sc.counts, sc.latencies), latencies: sc.latencies, rows: sc.rows, becameLiteral,
        claudeCalls: summary?.claude?.calls ?? null, claudeByLabel: summary?.claude?.byLabel ?? null, claudeFailures: summary?.claude?.failures ?? null,
        engineErrors: summary?.engineErrors ?? null, exitCode: r.code,
        fires, rankLog: r.stderr.filter(l => /\[(RANK|NEAR|PLAY[^\]]*|ASK|SEMANTIC|DEFER|IMPLIED|claude|CLAUDE)\]/.test(l)).map(l => l.replace(/\x1b\[[0-9;]*m/g, "")),
      });
    }
    // the eval never scrapes, but restore the Freesound usage counter if anything touched it
    if (usageBefore && !readFileSync(usageFile).equals(usageBefore)) { writeFileSync(usageFile, usageBefore); process.stderr.write("[eval] restored .cache/usage.json\n"); }
    let rev = ""; try { rev = execSync("git rev-parse --short HEAD").toString().trim() + (execSync("git status --porcelain -- predict.ts lib").toString().trim() ? "+dirty" : ""); } catch { }
    results = { label, mode: local ? `local-only (CLAUDE_MOCK=${localMock})` : replayClaude ? `recorded Claude replies of ${replayClaude}` : process.env.CLAUDE_MOCK ? `mock ${process.env.CLAUDE_MOCK}` : "live", rev, date: new Date().toISOString(), library, prepCache, stories };
  }
  const tot = results.stories.reduce((a: any, s: any) => { for (const k of Object.keys(s.counts)) a[k] = (a[k] ?? 0) + s.counts[k]; return a; }, {});
  const lats = results.stories.flatMap((s: any) => s.latencies);
  results.total = { counts: tot, metrics: metrics(tot, lats), claudeCalls: results.stories.reduce((a: number, s: any) => a + (s.claudeCalls ?? 0), 0) };
  writeFileSync(outFile, JSON.stringify(results, null, 2));
  printTable(results);
  console.log(`\nwrote ${outFile}`);
}
main().catch(e => { console.error(`[eval] ${e?.stack ?? e}`); process.exit(1); });
