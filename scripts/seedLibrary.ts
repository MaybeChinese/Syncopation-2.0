// scripts/seedLibrary.ts — grows the master library from a curated concept list (library-seed/concepts.json).
//
//   npm run seed                        every concept not in the master yet: one CC0 / CC-BY Freesound file each,
//                                       trigger phrases written by Claude (~20 concepts per call), manifest + credits
//   npm run seed -- --from-manifest     rebuild the same seed from library-seed/manifest.json: no search, no Claude
//                                       (downloads the recorded preview files; phrases come from the manifest)
//   npm run seed -- --wanted            only wanted.json (sounds Claude named in talks that no run could resolve)
//   flags: --limit N (concepts this run)  --only id,id  --no-claude (skip the phrase calls)
//
// Resumable: a concept whose manifest file is already in the master is skipped, so an interrupted run just continues.
// Freesound goes through the same paced, cached and counted provider as buildLibrary (token bucket, 429 back-off,
// .cache/freesound, .cache/usage.json); a concept that fails is reported and skipped. Audio is never committed:
// only concepts.json (what to fetch) and manifest.json (which file was chosen) are.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { providersFromEnv } from "../convex/lib/providersFromEnv";
import { freesoundRequests } from "../convex/lib/providers/freesound";
import { callTool, claudeStats, describeClaudeError } from "../lib/claude";
import { ingestOne, loadIndex, masterDir, masterEnabled, mutateIndex, writeAtomic, writeAttribution } from "../lib/masterLibrary";
import { fetchWanted, keepConcept, labelOf, searchConcept, type Concept, type SeedDeps } from "../lib/masterSeed";
import type { Candidate } from "../convex/lib/types";
import { usageToday, withQuotaAndClaude } from "./buildLibrary";

const args = process.argv.slice(2);
const has = (n: string) => args.includes(`--${n}`);
const opt = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const SEED_DIR = resolve("library-seed");
const CONCEPTS = join(SEED_DIR, "concepts.json");
const MANIFEST = join(SEED_DIR, "manifest.json");

interface ManifestItem { freesoundId: string; name: string; url: string; preview: string; license: string; attribution?: string; durationS: number; phrases: string[] }
interface Manifest { _comment: string; version: 1; updatedAt: string; concepts: Record<string, ManifestItem> }

const loadManifest = (): Manifest => {
  try { return JSON.parse(readFileSync(MANIFEST, "utf8")); } catch {
    return { _comment: "Which Freesound file the seed chose per concept (rebuild with: npm run seed -- --from-manifest). No audio is committed.", version: 1, updatedAt: "", concepts: {} };
  }
};
const saveManifest = (m: Manifest) => {
  m.updatedAt = new Date().toISOString();
  const sorted = Object.fromEntries(Object.entries(m.concepts).sort(([a], [b]) => a.localeCompare(b)));
  writeAtomic(MANIFEST, JSON.stringify({ ...m, concepts: sorted }, null, 1) + "\n");
};

function deps(): SeedDeps {
  const env = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined).map(([k, v]) => [k, v!.trim()])) as Record<string, string>;
  const base = providersFromEnv({ FREESOUND_API_KEY: env.FREESOUND_API_KEY }); // search + download only: never generation
  const { providers } = withQuotaAndClaude(base, masterDir(), "seed", false);
  if (!providers.freesound) throw new Error("FREESOUND_API_KEY is not set");
  return { search: providers.freesound, download: providers.download };
}

// ------------------------------------------------------------------ Claude: pick the file + write trigger phrases, ~20 concepts per call
const PICK_TOOL = {
  name: "seed_picks", description: "Per sound concept: the search result that IS the sound, and its trigger phrases",
  input_schema: { type: "object", required: ["concepts"], properties: { concepts: { type: "array", items: {
    type: "object", required: ["id", "pick", "phrases"], properties: {
      id: { type: "string" },
      pick: { type: "integer", description: "index of the file that IS this sound (a clean recording of that event; for music, an instrumental bed in that mood), or -1 if none is" },
      phrases: { type: "array", maxItems: 6, items: { type: "string" }, description: "3-6 short ways a speaker SAYS this sound is happening: present and past verb forms and the sound word ('thunder cracked', 'the thunder rumbled', 'thunderclap'). Never a bare object or place ('the sky', 'the house'). Empty for music." },
    } } } } },
};
type Searched = { c: Concept; cands: Candidate[] };
async function pickAndPhrase(items: Searched[]): Promise<Map<string, { pick: number; phrases: string[] }>> {
  const out = new Map<string, { pick: number; phrases: string[] }>();
  for (let k = 0; k < items.length; k += 20) {
    const batch = items.slice(k, k + 20);
    try {
      const { input } = await callTool<any>({
        model: process.env.CLAUDE_MODEL || "claude-haiku-5-5", max_tokens: 4000,
        system: "You curate a sound library that plays under live, unscripted speech. For each concept pick the Freesound file that IS that sound, judged by name, tags and length: a single clean event for an effect (not a game/chiptune/synth imitation, not a long field recording with other events, no speech or music in it), steady texture with no sudden events for an ambience bed, instrumental music in that mood for music. -1 when none fits. Then write its trigger phrases.",
        tools: [PICK_TOOL], tool_choice: { type: "tool", name: "seed_picks" },
        messages: [{ role: "user", content: batch.map(({ c, cands }) => `id ${c.id} (${c.layer}): ${c.description}\n` +
          cands.slice(0, 6).map((x, i) => `  ${i}. "${x.name}" [${x.tags.slice(0, 6).join(", ")}] ${x.durationS.toFixed(1)} s`).join("\n")).join("\n\n") }],
      }, { label: "seedPicks", timeoutMs: 60_000 });
      for (const x of input?.concepts ?? []) if (x?.id) out.set(String(x.id), {
        pick: Number.isInteger(x.pick) ? x.pick : 0,
        phrases: Array.isArray(x.phrases) ? x.phrases.map((p: any) => String(p).toLowerCase().trim()).filter(Boolean).slice(0, 6) : [],
      });
      console.log(`[seed] Claude batch ${k / 20 + 1}: ${batch.filter(({ c }) => out.has(c.id)).length}/${batch.length} concepts answered, ${batch.filter(({ c }) => out.get(c.id)?.pick === -1).length} rejected every file`);
    } catch (e) { console.warn(`[seed] Claude batch ${k / 20 + 1} failed (${describeClaudeError(e)}); those concepts take the top-ranked file and no phrases`); }
  }
  return out;
}

function setPhrases(byFreesoundId: Map<string, string[]>) {
  if (!byFreesoundId.size) return;
  mutateIndex((index) => {
    for (const e of index.entries) {
      const ps = e.source === "freesound" ? byFreesoundId.get(e.sourceId) : undefined;
      if (ps) e.triggerPhrases = [...new Set([...e.triggerPhrases, ...ps])].slice(0, 20);
    }
  });
}

async function main() {
  if (!masterEnabled()) throw new Error("SYNC_MASTER=off");
  const t0 = Date.now();
  const before = loadIndex().entries.length;
  const fsBefore = usageToday().freesound;
  if (has("wanted")) {
    const r = await fetchWanted(deps(), Number(opt("limit") ?? 20));
    console.log(`[seed] wanted: ${r.fetched} fetched, ${r.covered} already covered, ${r.failed} not found, ${r.remaining} still wanted | Freesound API requests ${freesoundRequests.count}`);
    return;
  }
  const all: Concept[] = JSON.parse(readFileSync(CONCEPTS, "utf8")).concepts;
  const only = opt("only")?.split(",").map((s) => s.trim());
  const limit = Number(opt("limit") ?? Infinity);
  const manifest = loadManifest();
  const present = new Set(loadIndex().entries.map((e) => `${e.source}:${e.sourceId}`));
  const done = all.filter((c) => manifest.concepts[c.id] && present.has(`freesound:${manifest.concepts[c.id].freesoundId}`));
  const todo = all.filter((c) => (!only || only.includes(c.id)) && !done.includes(c)).slice(0, limit);
  console.log(`[seed] ${all.length} concepts, ${done.length} already in the master, ${todo.length} to do${has("from-manifest") ? " (from the manifest: no search, no Claude)" : ""}`);
  const d = deps();
  const tally = { added: 0, merged: 0, failed: 0, searches: 0, fromManifest: 0, claudeRejected: 0 };
  const failures: string[] = [];
  const record = (c: Concept, x: Candidate, r: { status: string; id?: string }, phrases: string[], how: string) => {
    if (r.status === "added") tally.added++; else tally.merged++;
    manifest.concepts[c.id] = { freesoundId: x.sourceId, name: x.name, url: x.pageUrl ?? "", preview: x.audioUrl, license: x.license, attribution: x.attribution, durationS: x.durationS, phrases };
    saveManifest(manifest); // after every concept: an interrupted run resumes here
    console.log(`[seed] ${c.id} ← freesound:${x.sourceId} "${x.name}" ${x.durationS.toFixed(1)} s ${x.license} (${how}; ${r.status} master:${r.id})`);
  };

  // 1) concepts the manifest already decided: download exactly that file (no search, no Claude)
  const searchNow: Concept[] = [];
  for (const c of todo) {
    const m = manifest.concepts[c.id];
    if (!m) { if (has("from-manifest")) { failures.push(`${c.id} (not in the manifest)`); tally.failed++; } else searchNow.push(c); continue; }
    try {
      const { bytes, contentType } = await d.download(m.preview);
      const r = ingestOne({ bytes: new Uint8Array(bytes), ext: contentType.includes("ogg") ? "ogg" : "mp3", label: labelOf(c), tags: c.tags, description: c.description,
        triggerPhrases: m.phrases, layer: c.layer, durationMs: Math.round(m.durationS * 1000), source: "freesound", sourceId: m.freesoundId, url: m.url,
        license: m.license, attribution: m.attribution, themes: ["seed", c.category] });
      tally.fromManifest++;
      if (r.status === "added") tally.added++; else tally.merged++;
      console.log(`[seed] ${c.id} ← manifest freesound:${m.freesoundId} (${r.status})`);
    } catch (e) { tally.failed++; failures.push(`${c.id} (manifest download: ${(e as Error).message})`); }
  }

  // 2) search the rest (one search per concept, the alt query only when the first finds nothing)
  const searched: Searched[] = [];
  for (const c of searchNow) {
    const s = await searchConcept(c, d);
    tally.searches += s.searches;
    if (s.cands.length) searched.push({ c, cands: s.cands });
    else { tally.failed++; failures.push(`${c.id} (${s.why})`); console.log(`[seed] ${c.id}: nothing usable (${s.why})`); }
  }

  // 3) Claude picks the file and writes the trigger phrases, ~20 concepts per call (--no-claude: top-ranked file, no phrases)
  const useClaude = !has("no-claude") && !!process.env.ANTHROPIC_API_KEY;
  const picks = useClaude && searched.length ? await pickAndPhrase(searched) : new Map<string, { pick: number; phrases: string[] }>();
  for (const { c, cands } of searched) {
    const p = picks.get(c.id);
    if (p?.pick === -1) { tally.claudeRejected++; tally.failed++; failures.push(`${c.id} (Claude: none of ${Math.min(6, cands.length)} files fits)`); continue; }
    const first = p && cands[p.pick] ? cands[p.pick] : cands[0];
    const k = await keepConcept(c, [first, ...cands.filter((x) => x !== first)], d, ["seed", c.category], p?.phrases ?? []);
    if (!k.result?.id || !k.cand) { tally.failed++; failures.push(`${c.id} (${k.why})`); continue; }
    record(c, k.cand, k.result, p?.phrases ?? [], p ? `Claude pick ${p.pick}` : "top ranked");
  }

  // the manifest's phrases into the master (also covers --from-manifest)
  setPhrases(new Map(Object.values(manifest.concepts).filter((m) => m.phrases.length).map((m) => [m.freesoundId, m.phrases])));
  writeAttribution();

  const after = loadIndex().entries.length;
  console.log(`\n[seed] done in ${((Date.now() - t0) / 1000).toFixed(0)} s: ${tally.added} new entries, ${tally.merged} merged into existing ones, ${tally.failed} failed (${tally.claudeRejected} rejected by Claude)${tally.fromManifest ? `, ${tally.fromManifest} from the manifest` : ""}`);
  if (failures.length) console.log(`[seed] failed: ${failures.join("; ")}`);
  console.log(`[seed] master index ${before} → ${after} entries | Freesound API requests this run: ${freesoundRequests.count} (searches tried ${tally.searches}; daily counter ${fsBefore} → ${usageToday().freesound}) | Claude calls: ${claudeStats.calls}`);
  console.log(`[seed] manifest: ${Object.keys(manifest.concepts).length} concepts → ${MANIFEST} | credits → ${join(masterDir(), "ATTRIBUTION.md")}`);
}

if (process.argv[1]?.endsWith("seedLibrary.ts")) main().catch((e) => { console.error(e); process.exit(1); });
