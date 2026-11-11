// lib/masterSeed.ts — fetch ONE good CC0 / CC-BY Freesound file for a described concept and keep it in the master library.
// Shared by scripts/seedLibrary.ts (the curated concept list, wanted.json) and scripts/buildLibrary.ts (wanted.json first).
// The search function is injected: callers pass the paced + cached + counted Freesound provider from buildLibrary.ts.

import { rankCandidates } from "../convex/lib/pipeline";
import type { Candidate, MusicSlot, SfxSlot } from "../convex/lib/types";
import { ingestOne, loadIndex, loadWanted, MASTER_THRESHOLD, rankMaster, removeWanted, type IngestResult, type MasterLayer } from "./masterLibrary";

export interface Concept {
  id: string; category: string; label?: string; query: string; alt?: string;
  tags: string[]; description: string; layer: MasterLayer; durationS: [number, number];
}
export interface SeedDeps {
  search: (q: string, o: { minDurationS: number; maxDurationS: number; loop?: boolean }) => Promise<Candidate[]>;
  download: (url: string) => Promise<{ bytes: ArrayBuffer; contentType: string }>;
}
export interface FetchOutcome { result: IngestResult | null; cand?: Candidate; searches: number; why?: string }

const OK_LICENSE = /^(CC0|CC-BY)$/;
export const labelOf = (c: Concept) => c.label ?? c.id.replace(/_/g, " ");

function fakeSlot(c: Concept): SfxSlot | MusicSlot {
  if (c.layer === "music") return { kind: "music", id: `music_${c.id}`, mood: labelOf(c), queries: [c.query], genPrompt: c.description, intensity: 0.5, tags: c.tags };
  const [lo, hi] = c.durationS;
  return {
    kind: "sfx", id: c.layer === "ambience" ? `${c.id}_ambience` : c.id, label: labelOf(c), queries: [c.query], genPrompt: c.description,
    safety: c.layer === "ambience" ? "speculative" : "committed", intensity: 0.5, maxDurationS: hi, tags: c.tags,
    lengthS: c.layer === "sfx" ? Math.min(4, Math.max(0.3, (lo + hi) / 2)) : undefined,
  };
}

// file names that are something else than a field recording of the event (a chiptune "lightning", a synth "thunder" loop)
const NOT_THE_EVENT = /^(8bit|8-bit|chiptune|chip|retro|game|videogame|arcade|synth|synthesizer|vocal|voice|speech|song|remix|bitcrush)/;

/** search (query, then alt) → CC0 / CC-BY results not in the master yet, best first by the pipeline's tag ranking */
export async function searchConcept(c: Concept, deps: SeedDeps): Promise<{ cands: Candidate[]; searches: number; why?: string }> {
  const have = new Set(loadIndex().entries.map((e) => `${e.source}:${e.sourceId}`));
  const [minDurationS, maxDurationS] = c.durationS;
  let searches = 0;
  for (const q of [c.query, c.alt].filter(Boolean) as string[]) {
    let cands: Candidate[] = [];
    try { searches++; cands = await deps.search(q, { minDurationS, maxDurationS, loop: c.layer === "music" ? true : undefined }); }
    catch (e) { return { cands: [], searches, why: `search "${q}": ${(e as Error).message}` }; }
    const usable = cands.filter((x) => OK_LICENSE.test(x.license) && !have.has(`${x.source}:${x.sourceId}`));
    const clean = c.layer === "music" ? usable : usable.filter((x) => ![...x.tags, ...x.name.toLowerCase().split(/[^a-z0-9-]+/)].some((t) => NOT_THE_EVENT.test(t)));
    const ranked = rankCandidates(fakeSlot(c), clean.length ? clean : usable);
    if (ranked.length) return { cands: ranked, searches };
  }
  return { cands: [], searches, why: "no CC0 / CC-BY result" };
}

/** download the chosen file (or the next ones if it fails) and keep it in the master */
export async function keepConcept(c: Concept, picks: Candidate[], deps: SeedDeps, themes: string[] = ["seed", c.category], triggerPhrases: string[] = []): Promise<{ result: IngestResult | null; cand?: Candidate; why?: string }> {
  for (const cand of picks.slice(0, 3)) {
    try {
      const { bytes, contentType } = await deps.download(cand.audioUrl);
      if (bytes.byteLength < 1000) continue;
      const result = ingestOne({
        bytes: new Uint8Array(bytes), ext: contentType.includes("ogg") ? "ogg" : contentType.includes("wav") ? "wav" : "mp3",
        label: labelOf(c), tags: [...c.tags, ...cand.tags.slice(0, 8)], description: c.description, triggerPhrases,
        layer: c.layer, durationMs: Math.round(cand.durationS * 1000), source: cand.source, sourceId: cand.sourceId,
        url: cand.pageUrl, license: cand.license, attribution: cand.attribution, themes,
      });
      return { result, cand };
    } catch { /* next candidate */ }
  }
  return { result: null, why: "no result downloaded" };
}

/** search + keep the top-ranked file (no Claude) */
export async function fetchConcept(c: Concept, deps: SeedDeps, themes?: string[], triggerPhrases: string[] = []): Promise<FetchOutcome> {
  const s = await searchConcept(c, deps);
  if (!s.cands.length) return { result: null, searches: s.searches, why: s.why };
  const k = await keepConcept(c, s.cands, deps, themes, triggerPhrases);
  return { ...k, searches: s.searches };
}

const DEFAULT_DUR: Record<MasterLayer, [number, number]> = { sfx: [0.2, 6], ambience: [8, 90], music: [20, 240] };

/** wanted.json first: sounds Claude named in a talk that no run could resolve. Skips the ones the master now covers. */
export async function fetchWanted(deps: SeedDeps, limit = 3, log: (m: string) => void = console.log) {
  const items = loadWanted().sort((a, b) => b.count * (0.5 + b.maxP) - a.count * (0.5 + a.maxP));
  let fetched = 0, covered = 0, failed = 0, searches = 0;
  const done: string[] = [];
  for (const w of items) {
    if (fetched + failed >= limit) break;
    const best = (await rankMaster({ id: w.key, label: w.label, queries: [w.query], tags: w.tags, layer: w.layer }))[0];
    if (best && best.score >= MASTER_THRESHOLD()) { covered++; done.push(w.key); log(`[library] wanted "${w.label}" is covered by master:${best.entry.id} (score ${best.score.toFixed(2)})`); continue; }
    const out = await fetchConcept({ id: w.key, category: "wanted", label: w.label, query: w.query, alt: w.tags.slice(0, 2).join(" "), tags: w.tags, description: `${w.label} (named in a talk)`, layer: w.layer, durationS: DEFAULT_DUR[w.layer] }, deps, ["wanted", ...w.themes]);
    searches += out.searches;
    if (out.result?.id) { fetched++; done.push(w.key); log(`[library] wanted "${w.label}" fetched → master:${out.result.id}`); }
    else { failed++; log(`[library] wanted "${w.label}" not found (${out.why ?? out.result?.status}); kept in wanted.json`); }
  }
  removeWanted(done);
  return { fetched, covered, failed, searches, remaining: items.length - done.length };
}
