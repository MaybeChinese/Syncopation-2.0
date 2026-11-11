// lib/claude.ts — the one way this project talks to Claude (POST /v1/messages).
//
//   · per-call deadline (AbortController); retries only happen inside it, so a 3 s arbiter call stays a 3 s call
//   · retries with jittered back-off on network errors, 429, 500-599 and 529 (max 2 retries, honours retry-after)
//   · never retries 400 / 401 / 403
//   · returns a typed result or throws a typed ClaudeError; logClaudeError() prints one clear, rate-limited line
//   · request bodies are sent as given, so prompt caching (cache_control) works exactly as before
//   · CLAUDE_MOCK=<fixture.json> answers offline with canned tool outputs keyed by tool name (see tests/fixtures/claude-mock.json)
//   · CLAUDE_RECORD=<file.jsonl> appends every live forced-tool reply ({tool, input, ms}) so a run can be replayed offline
//     (scripts/eval.ts turns a recording into a CLAUDE_MOCK fixture)
//
// Uses only fetch (no node: imports at load time) so convex/lib/planner.ts can share it.

export const CLAUDE_URL = "https://api.anthropic.com/v1/messages";

export type ClaudeErrorKind =
  | "auth"          // 401: missing or invalid key
  | "permission"    // 403
  | "bad_request"   // 400 / other 4xx: the request itself is wrong
  | "rate_limit"    // 429
  | "overloaded"    // 529
  | "server"        // 500-599
  | "timeout"       // the call's deadline passed
  | "network"       // fetch itself failed (DNS, reset, offline)
  | "no_tool"       // reply arrived but had no tool_use block
  | "mock";         // CLAUDE_MOCK fixture problem

export class ClaudeError extends Error {
  constructor(
    public kind: ClaudeErrorKind,
    public label: string,
    message: string,
    public status?: number,
    public attempts = 1,
  ) {
    super(message);
    this.name = "ClaudeError";
  }
  /** Short human text: "401 invalid key", "timeout after 8000 ms", "529 overloaded" */
  get short(): string {
    return describeClaudeError(this);
  }
}

export interface ClaudeCallOpts {
  label: string;          // which call site, used in logs ("predictNext3", "arbitrate", …)
  timeoutMs?: number;     // whole-call deadline including retries (default 8000)
  maxRetries?: number;    // default 2
  apiKey?: string;        // default process.env.ANTHROPIC_API_KEY (read at call time)
}

export interface ClaudeResult {
  data: any;              // the raw Messages API reply
  stopReason: string;
  ms: number;
  attempts: number;
  mocked: boolean;
}

export interface ClaudeToolResult<T = any> extends ClaudeResult {
  input: T;               // the forced tool call's input
}

const RETRY_STATUS = (s: number) => s === 429 || s === 529 || (s >= 500 && s <= 599);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function kindOf(status: number): ClaudeErrorKind {
  if (status === 401) return "auth";
  if (status === 403) return "permission";
  if (status === 429) return "rate_limit";
  if (status === 529) return "overloaded";
  if (status >= 500) return "server";
  return "bad_request";
}

export function describeClaudeError(e: unknown): string {
  if (!(e instanceof ClaudeError)) return e instanceof Error ? e.message : String(e);
  const s = e.status ? `${e.status} ` : "";
  switch (e.kind) {
    case "auth": return `${s}invalid key`.trim() + (e.status ? "" : ` (${e.message})`);
    case "permission": return `${s}permission denied: ${e.message}`;
    case "rate_limit": return `${s}rate limited${e.attempts > 1 ? ` (after ${e.attempts} tries)` : ""}`;
    case "overloaded": return `${s}overloaded${e.attempts > 1 ? ` (after ${e.attempts} tries)` : ""}`;
    case "server": return `${s}server error${e.attempts > 1 ? ` (after ${e.attempts} tries)` : ""}: ${e.message}`;
    default: return `${s}${e.message}`;
  }
}

// retry-after: seconds or an HTTP date
function retryAfterMs(res: Response): number {
  const h = res.headers.get("retry-after");
  if (!h) return 0;
  const n = Number(h);
  if (!Number.isNaN(n)) return Math.max(0, n * 1000);
  const t = Date.parse(h);
  return Number.isNaN(t) ? 0 : Math.max(0, t - Date.now());
}
const backoffMs = (attempt: number) => Math.round(400 * 2 ** attempt * (0.5 + Math.random()));

// ---------- mock ----------
let mockCache: { file: string; data: Record<string, any> } | null = null;
const mockCalls = new Map<string, number>();
async function loadMock(file: string): Promise<Record<string, any>> {
  if (mockCache?.file === file) return mockCache.data;
  const fsName = "node:fs"; // variable on purpose: keeps node:fs out of bundles that never mock (Convex)
  const fs: any = await import(fsName);
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  mockCache = { file, data };
  return data;
}
async function mockCall(body: any, opts: ClaudeCallOpts, started: number): Promise<ClaudeResult> {
  const file = process.env.CLAUDE_MOCK!;
  let fx: Record<string, any>;
  try { fx = await loadMock(file); } catch (e) { throw new ClaudeError("mock", opts.label, `CLAUDE_MOCK fixture unreadable (${(e as Error).message})`); }
  const tool: string | undefined = body?.tool_choice?.name;
  const key = tool ?? `_${opts.label}`; // tool-less calls (preflight) are keyed "_<label>"
  const n = mockCalls.get(key) ?? 0;
  mockCalls.set(key, n + 1);
  let entry = fx[key];
  if (entry === undefined && !tool) entry = { _text: "ok" };
  if (entry === undefined) throw new ClaudeError("mock", opts.label, `CLAUDE_MOCK has no entry for tool "${key}"`);
  if (Array.isArray(entry)) entry = entry[Math.min(n, entry.length - 1)]; // a list = one answer per call, last one repeats
  const base = fx[`${key}._base`]; // shared fields for every answer of this tool (entries override them)
  if (base && typeof base === "object" && entry && typeof entry === "object") entry = { ...base, ...entry };
  const delay = Number(entry?._delayMs ?? fx._delayMs ?? 0);
  if (delay) await sleep(delay);
  if (entry && typeof entry._error === "number") {
    const st = entry._error as number;
    throw new ClaudeError(kindOf(st), opts.label, entry._message ?? `mocked HTTP ${st}`, st);
  }
  const content = tool
    ? [{ type: "tool_use", id: `mock_${n}`, name: tool, input: stripMeta(entry) }]
    : [{ type: "text", text: String(entry?._text ?? "ok") }];
  return { data: { content, stop_reason: tool ? "tool_use" : "end_turn" }, stopReason: tool ? "tool_use" : "end_turn", ms: Date.now() - started, attempts: 1, mocked: true };
}
const stripMeta = (o: any) => {
  if (!o || typeof o !== "object" || Array.isArray(o)) return o;
  const { _delayMs, _error, _message, _text, ...rest } = o;
  return rest;
};
export const isClaudeMocked = () => !!process.env.CLAUDE_MOCK;

// ---------- the call ----------
/** counters for the whole process: calls made, HTTP attempts sent (retries included), calls that failed */
export const claudeStats = { calls: 0, attempts: 0, failures: 0, byLabel: {} as Record<string, number> };
export async function callClaude(body: object, opts: ClaudeCallOpts): Promise<ClaudeResult> {
  claudeStats.calls++;
  claudeStats.byLabel[opts.label] = (claudeStats.byLabel[opts.label] ?? 0) + 1;
  try {
    const r = await callOnce(body, opts);
    claudeStats.attempts += r.attempts;
    return r;
  } catch (e) {
    claudeStats.failures++;
    claudeStats.attempts += e instanceof ClaudeError ? Math.max(1, e.attempts) : 1;
    throw e;
  }
}
async function callOnce(body: object, opts: ClaudeCallOpts): Promise<ClaudeResult> {
  const started = Date.now();
  if (process.env.CLAUDE_MOCK) return mockCall(body, opts, started);
  const key = opts.apiKey ?? process.env.ANTHROPIC_API_KEY;
  if (!key) throw new ClaudeError("auth", opts.label, "ANTHROPIC_API_KEY is not set");
  const timeoutMs = opts.timeoutMs ?? 8000;
  const maxRetries = opts.maxRetries ?? 2;
  const deadline = started + timeoutMs;
  let attempt = 0;
  for (; ;) {
    attempt++;
    const left = deadline - Date.now();
    if (left <= 0) throw new ClaudeError("timeout", opts.label, `timeout after ${timeoutMs} ms`, undefined, attempt - 1);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), left);
    let res: Response;
    try {
      res = await fetch(CLAUDE_URL, {
        method: "POST", signal: ctrl.signal,
        headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
        body: JSON.stringify(body),
      });
    } catch (e) {
      clearTimeout(timer);
      if (ctrl.signal.aborted) throw new ClaudeError("timeout", opts.label, `timeout after ${timeoutMs} ms`, undefined, attempt);
      const wait = backoffMs(attempt - 1);
      if (attempt <= maxRetries && Date.now() + wait < deadline) { await sleep(wait); continue; }
      const cause = (e as any)?.cause?.code ?? (e as Error).message;
      throw new ClaudeError("network", opts.label, `network error: ${cause}`, undefined, attempt);
    }
    if (!res.ok) {
      let msg = "";
      try { const j: any = await res.json(); msg = j?.error?.message ?? JSON.stringify(j).slice(0, 200); } catch { msg = res.statusText; }
      clearTimeout(timer);
      if (RETRY_STATUS(res.status) && attempt <= maxRetries) {
        const wait = Math.max(backoffMs(attempt - 1), retryAfterMs(res));
        if (Date.now() + wait < deadline) { await sleep(wait); continue; }
      }
      throw new ClaudeError(kindOf(res.status), opts.label, msg || `HTTP ${res.status}`, res.status, attempt);
    }
    try {
      const data: any = await res.json();
      return { data, stopReason: String(data?.stop_reason ?? ""), ms: Date.now() - started, attempts: attempt, mocked: false };
    } catch (e) {
      if (ctrl.signal.aborted) throw new ClaudeError("timeout", opts.label, `timeout after ${timeoutMs} ms (while reading the reply)`, undefined, attempt);
      throw new ClaudeError("network", opts.label, `reply unreadable: ${(e as Error).message}`, undefined, attempt);
    } finally { clearTimeout(timer); }
  }
}

/** Forced tool call: returns the tool's input, or throws ClaudeError("no_tool"). */
export async function callTool<T = any>(body: object, opts: ClaudeCallOpts): Promise<ClaudeToolResult<T>> {
  let r: ClaudeResult;
  try { r = await callClaude(body, opts); } catch (e) {
    // failures are recorded too, so a replayed recording stays aligned call for call
    if (process.env.CLAUDE_RECORD && !process.env.CLAUDE_MOCK)
      await record({ tool: (body as any)?.tool_choice?.name ?? `_${opts.label}`, error: e instanceof ClaudeError ? e.kind : "other", status: e instanceof ClaudeError ? e.status : undefined });
    throw e;
  }
  const input = r.data?.content?.find((b: any) => b.type === "tool_use")?.input;
  if (input === undefined || input === null)
    throw new ClaudeError("no_tool", opts.label, `reply had no tool call (stop_reason ${r.stopReason || "?"})`, undefined, r.attempts);
  if (process.env.CLAUDE_RECORD && !r.mocked) await record({ tool: (body as any)?.tool_choice?.name ?? `_${opts.label}`, input, ms: r.ms });
  return { ...r, input };
}

async function record(entry: object) {
  try {
    const fsName = "node:fs"; // same trick as the mock: no node:fs in bundles that never record
    const fs: any = await import(fsName);
    fs.appendFileSync(process.env.CLAUDE_RECORD!, JSON.stringify(entry) + "\n");
  } catch { /* recording is best-effort, never breaks a call */ }
}

// ---------- logging ----------
// One line per failure, at most one per call site + kind every LOG_EVERY_MS; the rest are counted and reported with the next line.
const LOG_EVERY_MS = 20_000;
const logState = new Map<string, { at: number; suppressed: number }>();
export function rateLimitedLog(key: string, line: string, write: (l: string) => void = l => console.error(l)) {
  const now = Date.now();
  const st = logState.get(key);
  if (st && now - st.at < LOG_EVERY_MS) { st.suppressed++; return; }
  const extra = st?.suppressed ? ` (+${st.suppressed} similar since last report)` : "";
  logState.set(key, { at: now, suppressed: 0 });
  write(line + extra);
}
/** `[claude] predictNext3 failed: 401 invalid key` (rate-limited per call site + error kind) */
export function logClaudeError(label: string, e: unknown, write?: (l: string) => void) {
  const kind = e instanceof ClaudeError ? e.kind : "other";
  rateLimitedLog(`claude:${label}:${kind}`, `[claude] ${label} failed: ${describeClaudeError(e)}`, write);
}
