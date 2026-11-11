// scripts/importSessions.ts — one-off: keeps every sound of existing session folders in the master library.
//
//   npm run import-sessions                                   ./sessions/*/library.json
//   npm run import-sessions -- --from "../Syncopation/sessions" [--from another/dir]   other folders (read-only)
//   npm run import-sessions -- --dry                           count only, write nothing
//
// The source folders are only read. Each sound file is copied into library-master/sounds/ (content-addressed) and indexed
// with the slot's label, tags, description, instant phrases and provenance; duplicates (same source+sourceId, then the
// same audio bytes) are merged into the existing entry instead of being stored twice. Voice lines are skipped.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ingestMany, layerOfRecord, loadIndex, masterDir, masterEnabled, type IngestInput } from "../lib/masterLibrary";

const args = process.argv.slice(2);
const froms: string[] = [];
args.forEach((a, i) => { if (a === "--from" && args[i + 1]) froms.push(args[i + 1]); });
const dry = args.includes("--dry");
const roots = froms.length ? froms : ["sessions"];
// "music: tense" (the pipeline's music label) → "tense music", the same label the build path keeps
const musicLabel = (label: string, layer: string) => {
  const base = label.replace(/^music:\s*/i, "");
  return layer === "music" && !/music/i.test(base) ? `${base} music` : base;
};

if (!masterEnabled()) { console.error("SYNC_MASTER=off: nothing to do"); process.exit(1); }
const before = loadIndex().entries.length;
const tally = { sessions: 0, records: 0, voice: 0, noFile: 0, added: 0, dupSource: 0, dupSha: 0, skipped: 0 };

for (const root of roots) {
  const abs = resolve(root);
  if (!existsSync(abs)) { console.warn(`[import] ${abs} does not exist, skipped`); continue; }
  for (const d of readdirSync(abs, { withFileTypes: true }).filter((x) => x.isDirectory())) {
    const dir = join(abs, d.name);
    let lib: any;
    try { lib = JSON.parse(readFileSync(join(dir, "library.json"), "utf8")); } catch { continue; }
    tally.sessions++;
    const theme = String(lib.theme ?? d.name);
    const items: IngestInput[] = [];
    for (const r of lib.sounds ?? []) {
      tally.records++;
      const layer = layerOfRecord(r);
      if (!layer) { tally.voice++; continue; }
      const file = r.url ? join(dir, String(r.url).replace(/^\//, "")) : "";
      if (!file || !existsSync(file)) { tally.noFile++; continue; }
      items.push({
        file, label: musicLabel(String(r.label ?? r.slotId ?? "sound"), layer),
        tags: r.tags ?? [], description: r.description ?? (r.layer === "music" ? `${r.mood ?? ""} instrumental music` : ""),
        triggerPhrases: r.instant ?? [], layer, durationMs: Number(r.durationMs ?? 0),
        source: String(r.source ?? "local"), sourceId: String(r.sourceId ?? `${d.name}/${r.id}`), url: r.pageUrl, license: r.license, attribution: r.attribution,
        themes: [theme],
        meta: { intensity: r.intensity, emphasis: r.emphasis, softness: r.softness, lengthS: r.lengthS, attack: r.attack, tail: r.tail, safety: r.safety, mood: r.mood },
      });
    }
    if (dry) { console.log(`[import] ${d.name}: ${items.length} sounds (dry run)`); continue; }
    const res = ingestMany(items);
    const n = (s: string) => res.filter((x) => x.status === s).length;
    tally.added += n("added"); tally.dupSource += n("dup-source"); tally.dupSha += n("dup-sha1"); tally.skipped += n("skipped");
    console.log(`[import] ${d.name} (${theme}): ${items.length} sounds → ${n("added")} new, ${n("dup-source")} same source id, ${n("dup-sha1")} same audio, ${n("skipped")} skipped`);
  }
}
const after = loadIndex().entries.length;
console.log(`\n[import] ${tally.sessions} sessions, ${tally.records} records (${tally.voice} voice lines skipped, ${tally.noFile} without a file)`);
console.log(`[import] ingested ${tally.added} new entries; deduped ${tally.dupSource} by source+sourceId and ${tally.dupSha} by sha1; ${tally.skipped} unreadable/too small`);
console.log(`[import] master index: ${before} → ${after} entries (${masterDir()})`);
