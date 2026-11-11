// ElevenLabs: generation fallback when search finds nothing usable.
//  - SFX:   POST /v1/sound-generation  (text → short sound, optional loop)
//  - Music: POST /v1/music             (prompt → instrumental bed)
// Both return MP3 bytes directly.
//
// Reliability: 30 s timeout per request, retries (max 2, jittered back-off, honours retry-after) on 429 / 5xx / network
// errors, and every failure is an ElevenLabsError with a kind, so the pipeline can tell "out of credits" or "bad key"
// (switch generation off for the run) from a rate limit or a transient error (try again next sound).
// ELEVENLABS_BASE_URL overrides the API host (local stub servers in tests).

const BASE = () => (process.env.ELEVENLABS_BASE_URL || "https://api.elevenlabs.io").replace(/\/+$/, "") + "/v1";
const TIMEOUT_MS = 30_000;
const MAX_RETRIES = 2;

export interface GeneratedAudio {
  bytes: ArrayBuffer;
  contentType: string;
  durationS: number;
}

export type ElevenLabsErrorKind = "out_of_credits" | "auth" | "rate_limit" | "transient" | "bad_request";

export class ElevenLabsError extends Error {
  constructor(public kind: ElevenLabsErrorKind, message: string, public status?: number) {
    super(message);
    this.name = "ElevenLabsError";
  }
  /** out of credits / bad key fail every request: generation should be switched off for the run */
  get disablesGeneration() {
    return this.kind === "out_of_credits" || this.kind === "auth";
  }
}

export function classifyElevenLabs(status: number, body: string): ElevenLabsErrorKind {
  // ElevenLabs reports an empty account as 401 {"detail":{"status":"quota_exceeded"}}, so the body is checked first
  if (/quota_exceeded|credits remaining|out of credits|insufficient[_ ]credits|payment_required/i.test(body) || status === 402) return "out_of_credits";
  if (status === 401 || status === 403 || /missing_permissions|invalid_api_key|unauthorized/i.test(body)) return "auth";
  if (status === 429) return "rate_limit";
  if (status >= 500) return "transient";
  return "bad_request";
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const backoff = (attempt: number) => Math.round(500 * 2 ** attempt * (0.5 + Math.random()));
function retryAfterMs(res: Response): number {
  const h = res.headers.get("retry-after");
  if (!h) return 0;
  const n = Number(h);
  if (!Number.isNaN(n)) return Math.min(30_000, Math.max(0, n * 1000));
  const t = Date.parse(h);
  return Number.isNaN(t) ? 0 : Math.min(30_000, Math.max(0, t - Date.now()));
}

/** fetch with timeout + retries; resolves with an OK response or throws ElevenLabsError */
async function elevenFetch(what: string, path: string, init: RequestInit): Promise<Response> {
  let last: ElevenLabsError | null = null;
  let wait = 0; // retry-after from the last answer
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt) await sleep(Math.max(backoff(attempt - 1), wait));
    let res: Response;
    try {
      res = await fetch(`${BASE()}${path}`, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      const timedOut = (e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError";
      last = new ElevenLabsError("transient", `ElevenLabs ${what} ${timedOut ? `timed out after ${TIMEOUT_MS / 1000} s` : `network error: ${(e as any)?.cause?.code ?? (e as Error).message}`}`);
      continue;
    }
    if (res.ok) return res;
    const body = await safeText(res);
    const kind = classifyElevenLabs(res.status, body);
    last = new ElevenLabsError(kind, `ElevenLabs ${what} HTTP ${res.status}: ${body}`, res.status);
    wait = retryAfterMs(res);
    if (kind !== "rate_limit" && kind !== "transient") throw last; // credits / auth / bad request: retrying can't help
  }
  if (last) last.message += ` (after ${MAX_RETRIES + 1} tries)`;
  throw last!;
}

export async function generateSfx(
  prompt: string,
  opts: { durationS?: number; loop?: boolean; promptInfluence?: number },
  apiKey: string,
): Promise<GeneratedAudio> {
  // duration must be 0.5–22 s; omit it to let the model choose (cheaper per call).
  const duration = opts.durationS ? Math.min(22, Math.max(0.5, opts.durationS)) : undefined;
  const res = await elevenFetch("SFX", `/sound-generation?output_format=mp3_44100_128`, {
    method: "POST",
    headers: { "xi-api-key": apiKey, "content-type": "application/json" },
    body: JSON.stringify({
      text: prompt,
      model_id: "eleven_text_to_sound_v2",
      duration_seconds: duration,
      prompt_influence: opts.promptInfluence ?? 0.6,
      loop: opts.loop ?? false,
    }),
  });
  return { bytes: await res.arrayBuffer(), contentType: "audio/mpeg", durationS: duration ?? 0 };
}

export async function generateMusic(prompt: string, lengthS: number, apiKey: string): Promise<GeneratedAudio> {
  const ms = Math.round(Math.min(600, Math.max(3, lengthS)) * 1000); // API range 3 s – 10 min
  const res = await elevenFetch("music", `/music?output_format=mp3_44100_128`, {
    method: "POST",
    headers: { "xi-api-key": apiKey, "content-type": "application/json" },
    body: JSON.stringify({ prompt, music_length_ms: ms, force_instrumental: true }),
  });
  return { bytes: await res.arrayBuffer(), contentType: "audio/mpeg", durationS: ms / 1000 };
}

/** Credit check (GET /v1/user/subscription): costs no credits. */
export async function getSubscription(apiKey: string): Promise<{ credits: number; used: number; limit: number; tier: string }> {
  const res = await elevenFetch("subscription", "/user/subscription", { headers: { "xi-api-key": apiKey } });
  const s: any = await res.json();
  const limit = Number(s.character_limit ?? 0), used = Number(s.character_count ?? 0);
  return { credits: limit - used, used, limit, tier: String(s.tier ?? "unknown") };
}

async function safeText(res: Response) {
  try {
    return (await res.text()).slice(0, 300);
  } catch {
    return "";
  }
}
