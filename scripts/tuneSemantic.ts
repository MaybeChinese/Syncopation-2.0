// scripts/tuneSemantic.ts — picks the local semantic thresholds (weights.json "params") from feature distributions on the
// TUNING stories, then reports how the same thresholds separate the HELD-OUT story. No Claude calls (CLAUDE_MOCK), no audio.
//
//   npx tsx scripts/tuneSemantic.ts                         tune on a_cabin + b_commute, check on c_cupfinal
//   npx tsx scripts/tuneSemantic.ts --train a,b --test c
//
// What it measures (the same functions the engine uses, via engine.probe):
//   wordNN   the paraphrase layer: for each P cue, the best MiniLM cosine between a spoken word and its sound's library words
//            (positives) vs the same for every (sentence, sound) pair that expects no such sound (negatives). The threshold
//            with the best F1 on the tuning stories is chosen.
//   semLo/Hi the rolling-window cosine of expected (sentence, sound) pairs vs all other pairs: semLo = the 90th percentile of
//            the negatives (so ~90% of unrelated pairs get 0 semantic evidence), semHi = the median of the positives but at
//            least semLo + 0.15 (a narrower band would make the feature an on/off switch).

import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

const args = process.argv.slice(2);
const opt = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const dir = "tests/fixtures/semantic";
const train = (opt("train") ?? "a_cabin,b_commute").split(",");
const test = (opt("test") ?? "c_cupfinal").split(",");

process.env.SYNC_AUDIO = "off"; process.env.SYNC_NO_SCRAPE = "1"; process.env.SYNC_PREFLIGHT = "off";
process.env.CLAUDE_MOCK ??= "tests/fixtures/claude-mock-eval.json";
process.env.SYNC_PREP_CACHE ??= "tests/fixtures/eval-library.prepared.json";
process.argv = [process.argv[0], process.argv[1], "--library", "tests/fixtures/eval-library.json"];

type Cue = { kind: string; ids: string[] };
function parse(file: string) {
  return readFileSync(file, "utf8").split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith("#")).map(l => {
    const m = l.match(/^\[[\d:.]+\]\s*(?:\{([^}]*)\}\s*)?(.+)$/)!;
    const cues: Cue[] = (m[1] ?? "").split(",").map(s => s.trim()).filter(Boolean).map(s => { const c = s.match(/^([LPT]):([\w|]+)@/)!; return { kind: c[1], ids: c[2].split("|") }; });
    return { text: m[2], cues };
  });
}
const pct = (xs: number[], q: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * (s.length - 1) + 0.5))] : NaN; };

async function main() {
  const quiet = (..._a: any[]) => { };
  const log = console.log;
  console.log = quiet; console.info = quiet; console.warn = quiet; console.table = quiet;
  const { engine } = await import("../predict");
  await engine.startup();
  console.log = log;
  const stories = readdirSync(dir).filter(f => f.endsWith(".txt")).map(f => basename(f, ".txt"));
  const data: Record<string, { semPos: number[]; semNeg: number[]; nnPos: { v: number; s: string }[]; nnNeg: { v: number; s: string }[] }> = {};
  for (const name of stories) {
    const d = (data[name] = { semPos: [], semNeg: [], nnPos: [], nnNeg: [] } as any);
    const lines = parse(join(dir, `${name}.txt`));
    for (let i = 0; i < lines.length; i++) {
      const { text, cues } = lines[i];
      const prev = lines.slice(Math.max(0, i - 2), i).map(l => l.text);
      const pr = await engine.probe(text, prev);
      for (const r of pr) {
        const cue = cues.find(c => c.ids.includes(r.id));
        if (cue && cue.kind !== "T") d.semPos.push(r.cos); else if (!cue) d.semNeg.push(r.cos);
        if (cue?.kind === "P") d.nnPos.push({ v: r.nn.cos, s: `[${i}] ${r.id}: "${r.nn.word}"~"${r.nn.via}" ${r.nn.cos.toFixed(2)}` });
        else if (!cue) d.nnNeg.push({ v: r.nn.cos, s: `[${i}] ${r.id}: "${r.nn.word}"~"${r.nn.via}" ${r.nn.cos.toFixed(2)}` });
      }
    }
  }
  const pool = (names: string[]) => names.reduce((a, n) => ({ semPos: [...a.semPos, ...data[n].semPos], semNeg: [...a.semNeg, ...data[n].semNeg], nnPos: [...a.nnPos, ...data[n].nnPos], nnNeg: [...a.nnNeg, ...data[n].nnNeg] }), { semPos: [], semNeg: [], nnPos: [], nnNeg: [] } as typeof data[string]);
  const tr = pool(train), te = pool(test);

  console.log(`\n== paraphrase layer (word NN) — tuning ${train.join("+")} | held-out ${test.join("+")} ==`);
  console.log("θ      train TP/P  FP/neg  prec   F1    | held-out TP/P  FP/neg  prec");
  let best = { th: 0, f1: -1 };
  for (let th = 0.4; th <= 0.851; th += 0.05) {
    const row = (d: typeof tr) => { const tp = d.nnPos.filter(x => x.v >= th).length, fp = d.nnNeg.filter(x => x.v >= th).length; const p = tp + fp ? tp / (tp + fp) : 0, r = d.nnPos.length ? tp / d.nnPos.length : 0; return { tp, fp, p, f1: p + r ? (2 * p * r) / (p + r) : 0, P: d.nnPos.length, N: d.nnNeg.length }; };
    const a = row(tr), b = row(te);
    if (a.f1 > best.f1 + 1e-9) best = { th: Math.round(th * 100) / 100, f1: a.f1 };
    console.log(`${th.toFixed(2)}   ${String(a.tp).padStart(3)}/${a.P}   ${String(a.fp).padStart(4)}/${a.N}  ${a.p.toFixed(2)}  ${a.f1.toFixed(2)}  |   ${String(b.tp).padStart(3)}/${b.P}   ${String(b.fp).padStart(4)}/${b.N}  ${b.p.toFixed(2)}`);
  }
  console.log(`→ wordNN = ${best.th} (best F1 on the tuning stories)`);
  console.log("P cues on the tuning stories (best near-synonym of their sound):");
  for (const x of tr.nnPos) console.log(`   ${x.s}`);
  console.log(`strongest negatives on the tuning stories:`);
  for (const x of [...tr.nnNeg].sort((a, b) => b.v - a.v).slice(0, 8)) console.log(`   ${x.s}`);

  console.log(`\n== rolling-window semantic similarity ==`);
  const semLo = Math.round(pct(tr.semNeg, 0.9) * 100) / 100, semHi = Math.max(Math.round(pct(tr.semPos, 0.5) * 100) / 100, Math.round((semLo + 0.15) * 100) / 100);
  const share = (xs: number[], t: number) => (xs.filter(x => x > t).length / Math.max(1, xs.length)).toFixed(2);
  for (const [n, d] of [["tuning", tr], ["held-out", te]] as const)
    console.log(`${n.padEnd(8)}: positives ${d.semPos.length} (median ${pct(d.semPos, 0.5).toFixed(2)}, p25 ${pct(d.semPos, 0.25).toFixed(2)}) | negatives ${d.semNeg.length} (median ${pct(d.semNeg, 0.5).toFixed(2)}, p90 ${pct(d.semNeg, 0.9).toFixed(2)}) | share above semLo ${semLo}: positives ${share(d.semPos, semLo)}, negatives ${share(d.semNeg, semLo)}`);
  console.log(`→ semLo = ${semLo} (p90 of tuning negatives), semHi = ${semHi} (median of tuning positives, at least semLo + 0.15 so the feature stays graded)`);
  process.exit(0);
}
main().catch(e => { console.error(e); process.exit(1); });
