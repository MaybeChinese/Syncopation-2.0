// lib/semantic.ts — MiniLM vectors for the sound library, cached on disk per library hash.
//
//   · soundText(): what a sound "means" = label + tags (incl. Claude-prep trigger phrases) + description + instant phrases
//   · EmbedCache.prime(): embeds the library's sound texts and vocabulary words once; the vectors are stored in
//     .cache/embeddings/<hash>.json, the hash covering the model and every text, so a changed library is re-embedded
//   · windowVec(): the rolling context window, the current partial / sentence plus the previous 1-2 sentences,
//     weighted toward the latest (0.6 / 0.25 / 0.15)
// The embedding function itself is passed in (predict.ts owns the model), so this file never loads onnxruntime.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Embed = (t: string) => Promise<Float32Array | null>;
export type SoundLike = { id: string; label?: string; tags: string[]; description?: string; instant?: string[] };

export const soundText = (s: SoundLike) =>
  [s.label || s.id.replace(/_/g, " "), s.tags.join(", "), s.description ?? "", (s.instant ?? []).join(", ")].filter(Boolean).join(". ");

export const dot = (a: Float32Array, b: Float32Array) => { let d = 0; for (let k = 0; k < a.length; k++) d += a[k] * b[k]; return d; };

export const WINDOW_WEIGHTS = [0.6, 0.25, 0.15];

export class EmbedCache {
  private memo = new Map<string, Float32Array>();
  file = "";
  constructor(private embed: Embed, private model: string, private dir = ".cache/embeddings") { }

  /** embeds every text that isn't cached yet; returns how many came from the disk cache / were computed */
  async prime(texts: string[]): Promise<{ file: string; cached: number; computed: number }> {
    const uniq = [...new Set(texts.filter(Boolean))].sort();
    const hash = createHash("sha1").update(this.model + "\n" + uniq.join("\n")).digest("hex").slice(0, 16);
    this.file = join(this.dir, `${hash}.json`);
    let cached = 0, computed = 0;
    if (existsSync(this.file)) try {
      const c = JSON.parse(readFileSync(this.file, "utf8"));
      for (const [t, v] of Object.entries(c.vectors ?? {})) if (!this.memo.has(t)) { this.memo.set(t, Float32Array.from(v as number[])); cached++; }
    } catch { /* unreadable cache: embed again */ }
    for (const t of uniq) if (!this.memo.has(t)) { const v = await this.embed(t); if (!v) return { file: this.file, cached, computed }; this.memo.set(t, v); computed++; }
    if (computed) try {
      mkdirSync(this.dir, { recursive: true });
      const vectors = Object.fromEntries(uniq.map(t => [t, Array.from(this.memo.get(t)!, x => Math.round(x * 1e5) / 1e5)]));
      writeFileSync(this.file, JSON.stringify({ model: this.model, made: new Date().toISOString(), vectors }));
    } catch { /* cache is best-effort */ }
    return { file: this.file, cached, computed };
  }

  /** vector for any text (library or speech), memoised in memory */
  async get(t: string): Promise<Float32Array | null> {
    const hit = this.memo.get(t);
    if (hit) return hit;
    const v = await this.embed(t);
    if (v) this.memo.set(t, v);
    return v;
  }

  /** current text first, then the previous sentences (newest first); weighted toward the latest, re-normalised */
  async windowVec(parts: string[]): Promise<Float32Array | null> {
    const ps = parts.filter(p => p && p.trim()).slice(0, WINDOW_WEIGHTS.length);
    if (!ps.length) return null;
    const vs = await Promise.all(ps.map(p => this.get(p)));
    if (vs.some(v => !v)) return null;
    const out = new Float32Array(vs[0]!.length);
    ps.forEach((_, i) => { const w = WINDOW_WEIGHTS[i]; const v = vs[i]!; for (let k = 0; k < out.length; k++) out[k] += w * v[k]; });
    const n = Math.sqrt(dot(out, out)) || 1;
    for (let k = 0; k < out.length; k++) out[k] /= n;
    return out;
  }
}
