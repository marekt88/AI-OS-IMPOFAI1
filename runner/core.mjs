// Shared runner core: paths, secrets, process definitions, locking and one `claude -p` run.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { todayAt } from "./cron.mjs";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME = process.env.AIOS_RUNNER_HOME || path.join(os.homedir(), ".aios-runner");
export const DIRS = {
  home: HOME,
  state: path.join(HOME, "state"),
  runs: path.join(HOME, "runs"),
  work: path.join(HOME, "work"),
  locks: path.join(HOME, "locks"),
  logs: path.join(HOME, "logs"),
};
export const CLAUDE_BIN = process.env.CLAUDE_BIN || path.join(os.homedir(), ".local/bin/claude");
// process definitions; AIOS_PROCESSES_DIR only for tests (runner/test)
export const PROCESSES_DIR = process.env.AIOS_PROCESSES_DIR || path.join(REPO, "processes");
export const DEFAULT_TZ = "Europe/Bratislava";

export function ensureDirs() {
  for (const d of Object.values(DIRS)) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
}

// ---------- secrets (~/.aios-runner/secrets.env, never in git) ----------
let secretsCache;
export function secrets() {
  if (secretsCache) return secretsCache;
  secretsCache = {};
  try {
    for (const line of fs.readFileSync(path.join(HOME, "secrets.env"), "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m) secretsCache[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {
    /* no secrets file yet */
  }
  return secretsCache;
}
/** Remove secret values from any text before it is logged or reported. */
export function redact(text) {
  let out = String(text ?? "");
  for (const v of Object.values(secrets())) if (v && v.length >= 8) out = out.split(v).join("[secret]");
  return out;
}

// ---------- process definitions (processes/<name>/process.json) ----------
export function listProcesses() {
  const dir = PROCESSES_DIR;
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(dir, d.name, "process.json")))
    .map((d) => d.name)
    .sort();
}

export function loadProcess(name) {
  const dir = path.join(PROCESSES_DIR, name);
  const def = JSON.parse(fs.readFileSync(path.join(dir, "process.json"), "utf8"));
  const file = (f) => (fs.existsSync(path.join(dir, f)) ? path.join(dir, f) : null);
  const p = {
    name,
    dir,
    description: def.description ?? "",
    enabled: def.enabled !== false,
    schedule: def.schedule ?? null, // cron string or null = manual only
    tz: def.tz ?? DEFAULT_TZ,
    model: def.model ?? "sonnet",
    effort: def.effort ?? null,
    maxTurns: def.maxTurns ?? 30,
    timeoutMin: def.timeoutMin ?? 20,
    allowedTools: def.allowedTools ?? [],
    // built-in tools besides the always-present ToolSearch (it keeps MCP tool definitions deferred;
    // without it every connector's schema is loaded up front and the prompt overflows)
    builtinTools: ["ToolSearch", ...(def.builtinTools ?? [])],
    requireTools: def.requireTools ?? [], // tools that must have been called successfully, else the run fails
    // K2 extension: in dry-run these replace allowedTools / requireTools (missing = same as live)
    dryRunAllowedTools: def.dryRunAllowedTools ?? null,
    dryRunRequireTools: def.dryRunRequireTools ?? null,
    connectorFallback: def.connectorFallback === true, // login down → run on the setup token without claude.ai connectors
    cwd: def.cwd === "repo" ? REPO : path.join(DIRS.work, name),
    catchUpMin: def.catchUpMin ?? 30,
    firstSinceHours: def.firstSinceHours ?? 24,
    deliverAt: def.deliverAt ?? null, // "HH:MM" in tz: the after-step waits until then (scheduled runs only)
    afterTimeoutMin: def.afterTimeoutMin ?? 15,
    keepRuns: def.keepRuns ?? 30,
    claude: def.claude !== false, // false = no claude -p step, the (JSON) input is the output
    // [{ "var": "last_followup", "process": "call-followup" }] → last successful output (mode "last", default)
    // [{ "var": "followups", "process": "call-followup", "mode": "since" }] → all successful outputs since lastSuccessAt (max 20)
    context: def.context ?? [],
    prompt: file("prompt.md"),
    system: file("system.md"),
    schema: file("schema.json"),
    after: file("after.mjs"),
  };
  if (p.claude && !p.prompt) throw new Error(`process ${name}: prompt.md missing`);
  if (!Array.isArray(p.allowedTools)) throw new Error(`process ${name}: allowedTools must be an array`);
  for (const k of ["dryRunAllowedTools", "dryRunRequireTools"]) if (p[k] != null && !Array.isArray(p[k])) throw new Error(`process ${name}: ${k} must be an array`);
  for (const c of p.context) {
    if (!c?.var || !c?.process) throw new Error(`process ${name}: context entries need "var" and "process"`);
    if (c.mode && !["last", "since"].includes(c.mode)) throw new Error(`process ${name}: context mode "${c.mode}" (use "last" or "since")`);
  }
  return p;
}

// ---------- state ----------
const stateFile = (name) => path.join(DIRS.state, `${name}.json`);
/** State of a process. Missing file = {}. A damaged file throws (never silently replaced by {}). */
export function readState(name) {
  let text;
  try {
    text = fs.readFileSync(stateFile(name), "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`state file ${stateFile(name)} is not valid JSON; fix or remove it by hand`);
  }
}
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** Read-modify-write under a short lock (tick and runs write the same file), written atomically (tmp + rename). */
export function writeState(name, patch) {
  let release = null;
  for (let i = 0; i < 100 && !(release = acquireLock(`state-${name}`)); i++) sleepSync(20);
  try {
    const next = { ...readState(name), ...patch };
    const tmp = `${stateFile(name)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
    fs.renameSync(tmp, stateFile(name));
    return next;
  } finally {
    release?.();
  }
}

// ---------- locking (one run per process; stale locks are taken over) ----------
/** false when the pid is gone or (Linux) was reused by a process that is not node. */
function lockOwnerAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    return err.code === "EPERM";
  }
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    return /node/.test(cmd); // every lock holder is a node process (runner, after.mjs, tests)
  } catch {
    return true; // no /proc: trust kill(0)
  }
}
export function acquireLock(key) {
  const file = path.join(DIRS.locks, `${key}.lock`);
  const mine = `${process.pid} ${new Date().toISOString()}`;
  for (let i = 0; i < 3; i++) {
    try {
      const fd = fs.openSync(file, "wx");
      fs.writeSync(fd, mine);
      fs.closeSync(fd);
      // release only our own lock (never one that was taken over meanwhile)
      return () => {
        try {
          if (fs.readFileSync(file, "utf8") === mine) fs.rmSync(file, { force: true });
        } catch {
          /* already gone */
        }
      };
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      let seen;
      try {
        seen = fs.readFileSync(file, "utf8");
      } catch {
        continue; // removed meanwhile
      }
      if (lockOwnerAlive(Number(seen.split(" ")[0]))) return null;
      // take over a stale lock: move it aside under a unique name, so only one waiter wins
      const aside = `${file}.stale.${process.pid}.${Date.now()}`;
      try {
        fs.renameSync(file, aside);
      } catch {
        continue; // someone else moved it
      }
      const moved = fs.readFileSync(aside, "utf8");
      if (moved !== seen) {
        // we moved a fresh lock of another waiter: put it back unless a new one exists
        try {
          fs.linkSync(aside, file);
        } catch {
          /* a newer lock exists */
        }
        fs.rmSync(aside, { force: true });
        return null;
      }
      fs.rmSync(aside, { force: true });
    }
  }
  return null;
}

// ---------- auth ----------
const BILLING_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_OAUTH_TOKEN"];
/**
 * Long-lived subscription token from `claude setup-token` (secrets.env CLAUDE_SETUP_TOKEN, Marek 2026-11-22):
 * the interactive login in ~/.claude rotates its refresh token and can drop out when many claude processes
 * refresh at once (18.–22. 11. every claude -p run failed on auth). The setup token is a claude.ai
 * subscription token (not API billing) and does not rotate.
 */
export const SETUP_TOKEN_KEY = "CLAUDE_SETUP_TOKEN";
/**
 * The setup token carries inference only: with it claude -p loads NO claude.ai connectors (verified 2026-11-23,
 * mcp_servers: []). So it is used only for processes without claude.ai connector tools (e.g. ai-news);
 * processes that need KAPSA, Gmail, Calendar or Fireflies keep the interactive login.
 */
/**
 * A revoked setup token (25. 11. 2026: "OAuth token revoked", ai-news failed at 05:00 and nobody knew) is remembered
 * by its hash in state/setup-token-revoked.json: processes then fall back to the interactive login until Marek puts
 * a NEW token into secrets.env (a different hash clears the mark by itself). claude-auth-watch reports it.
 */
const REVOKED_FILE = () => path.join(DIRS.state, "setup-token-revoked.json");
const tokenHash = (t) => crypto.createHash("sha256").update(String(t)).digest("hex").slice(0, 16);
export function setupTokenRevoked() {
  const t = secrets()[SETUP_TOKEN_KEY];
  if (!t) return null;
  try {
    const r = JSON.parse(fs.readFileSync(REVOKED_FILE(), "utf8"));
    return r.hash === tokenHash(t) ? r : null;
  } catch {
    return null;
  }
}
export function markSetupTokenRevoked(reason) {
  const t = secrets()[SETUP_TOKEN_KEY];
  if (!t || setupTokenRevoked()) return;
  fs.mkdirSync(DIRS.state, { recursive: true });
  fs.writeFileSync(REVOKED_FILE(), JSON.stringify({ hash: tokenHash(t), at: new Date().toISOString(), reason: String(reason).slice(0, 300) }), { mode: 0o600 });
}
export const AUTH_REJECTED_RE = /OAuth token (revoked|has expired|expired)|Failed to authenticate|invalid[_ ](api[_ ]key|token|x-api-key)|authentication_error/i;
/** A real (tiny) call with the setup token: `claude auth status` only reads the token, it does not ask Anthropic. */
export function probeSetupToken() {
  const t = secrets()[SETUP_TOKEN_KEY];
  if (!t) return { ok: false, reason: "no setup token" };
  const env = claudeEnv(null);
  env.CLAUDE_CODE_OAUTH_TOKEN = t;
  const r = spawnSync(CLAUDE_BIN, ["-p", "Reply with: ok", "--model", "haiku", "--max-turns", "1", "--output-format", "json"], { env, encoding: "utf8", timeout: 120_000, cwd: os.tmpdir() });
  const text = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
  if (AUTH_REJECTED_RE.test(text)) return { ok: false, rejected: true, reason: (text.match(AUTH_REJECTED_RE) ?? [""])[0] };
  if (r.status !== 0) return { ok: false, rejected: false, reason: `exit ${r.status}: ${text.trim().slice(-200)}` };
  return { ok: true };
}
export function usesSetupToken(p) {
  if (!secrets()[SETUP_TOKEN_KEY]) return false;
  if (setupTokenRevoked()) return false; // fallback: the interactive login
  const tools = [...(p?.allowedTools ?? []), ...(p?.requireTools ?? []), ...(p?.dryRunAllowedTools ?? [])];
  return !!p && !tools.some((t) => String(t).startsWith("mcp__claude_ai_"));
}
/**
 * KAPSA straight over its MCP server with a server token (Marek 2026-11-23), not through the claude.ai connector:
 * works with the setup token (no claude.ai login needed) and does not break when the connector is renamed.
 * Tools are mcp__kapsa__pm_*. Token: secrets.env KAPSA_MCP_TOKEN, else PM_ACTIONS_TOKEN (full read_write).
 */
export const KAPSA_MCP_URL = "https://kapsa.impofai.com/api/mcp";
export const KAPSA_PREFIX = "mcp__kapsa__";
export function kapsaMcpConfig(tools) {
  if (!tools.some((t) => String(t).startsWith(KAPSA_PREFIX))) return null;
  const token = secrets().KAPSA_MCP_TOKEN || secrets().PM_ACTIONS_TOKEN;
  if (!token) throw new RunError("input", "KAPSA_MCP_TOKEN (or PM_ACTIONS_TOKEN) missing in ~/.aios-runner/secrets.env");
  const file = path.join(HOME, "mcp-kapsa.json"); // next to secrets.env, 0600, never in a run folder
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { kapsa: { type: "http", url: KAPSA_MCP_URL, headers: { Authorization: `Bearer ${token}` } } } }), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}
export function claudeEnv(p = null) {
  const env = { ...process.env, PATH: `${path.dirname(CLAUDE_BIN)}:${process.env.PATH ?? ""}` };
  for (const k of BILLING_ENV) delete env[k]; // always the claude.ai subscription login, never API billing
  for (const k of Object.keys(secrets())) delete env[k]; // secrets.env is for after.mjs only, never for the model
  if (usesSetupToken(p)) env.CLAUDE_CODE_OAUTH_TOKEN = secrets()[SETUP_TOKEN_KEY]; // subscription token, set after the cleanup above on purpose
  return env;
}

/** p = the process (its auth path: setup token or login); without p the interactive login is checked. */
export function checkAuth(p = null) {
  const r = spawnSync(CLAUDE_BIN, ["auth", "status"], { env: claudeEnv(p), encoding: "utf8", timeout: 60_000 });
  if (r.error) return { ok: false, reason: `claude CLI not runnable: ${r.error.message}` };
  let s = {};
  try {
    s = JSON.parse(r.stdout);
  } catch {
    /* fall through */
  }
  const viaToken = usesSetupToken(p);
  if (r.status !== 0 || !s.loggedIn) {
    return { ok: false, reason: viaToken ? "Claude Code setup token (CLAUDE_SETUP_TOKEN) is not accepted: run `claude setup-token` again" : "Claude Code is not logged in (run `claude` → /login on the server)" };
  }
  // the setup token is a subscription token; only an API key / cloud provider login is refused
  if (viaToken ? /api|bedrock|vertex|foundry/i.test(String(s.authMethod ?? "")) : s.authMethod !== "claude.ai") {
    return { ok: false, reason: `Claude Code uses "${s.authMethod}" instead of the claude.ai subscription` };
  }
  return { ok: true, subscription: s.subscriptionType, method: viaToken ? "setup-token" : "login" };
}

// ---------- one run ----------
/** Tools for this run: dry-run uses dryRunAllowedTools / dryRunRequireTools when the process defines them. */
export function toolsFor(p, dryRun) {
  if (!dryRun) return { allowed: p.allowedTools, require: p.requireTools };
  const allowed = p.dryRunAllowedTools ?? p.allowedTools;
  // without dryRunRequireTools: only the required tools that dryRunAllowedTools still allows (a server prefix covers its tools)
  const covered = (t) => allowed.some((a) => t === a || t.startsWith(a + "__"));
  const require = p.dryRunRequireTools ?? (p.dryRunAllowedTools ? p.requireTools.filter(covered) : p.requireTools);
  return { allowed, require };
}
const AUTH_PATTERNS = /(needs? (re-?)?authentication|not authenticated|unauthori[sz]ed|invalid[_ ]token|token (has )?expired|login expired|please run \/login|authentication required|401\b)/i;
/**
 * A login/token problem of a run, or null. Only connector (mcp__*) errors count: the output of Bash, Read… is any text
 * (2026-12-08 a file listing matched "401" and a finished video was thrown away).
 */
export function findAuthError(out) {
  const tool = (out?.toolErrors ?? []).find((e) => String(e.tool).startsWith("mcp__") && AUTH_PATTERNS.test(e.text));
  if (tool) return tool;
  return out?.result?.is_error && AUTH_PATTERNS.test(out.result.result ?? "") ? { tool: "claude", text: out.result.result } : null;
}

// ---------- transient `claude -p` failures (retried inside one run) ----------
// 2026-10-18: "Failed to refresh OAuth token: another Claude Code process is refreshing it…" came back as
// subtype "success" with is_error=true, terminal_reason "api_error" and the message in `result`.
const TRANSIENT_AUTH = /failed to refresh oauth token|another claude code process is refreshing|oauth token refresh (failed|in progress)|exited mid-refresh/i;
const TRANSIENT_NETWORK = /\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR_[A-Z_]+)\b|socket hang up|fetch failed|network error|network is unreachable|connection (error|reset|refused|closed)|request timed out|timed out connecting/i;
const TRANSIENT_RATE = /\b(429|529)\b|rate[ _-]?limit|too many requests|overloaded|\b50[234]\b|service unavailable|bad gateway|internal server error/i;
const TRANSIENT_STATUS = new Set([429, 500, 502, 503, 504, 529]);
/** Default waits before attempt 2 and 3 (ms). RUN_RETRY_DELAYS_MS="0,0" only for tests. */
export function retryDelays() {
  const raw = process.env.RUN_RETRY_DELAYS_MS;
  if (raw != null && raw !== "") return raw.split(",").map((x) => Math.max(0, Number(x) || 0));
  return [60_000, 120_000];
}
/** A tool that only reads (safe to repeat). Everything else counts as a write. */
export function isReadOnlyTool(name) {
  const short = String(name).split("__").pop();
  return ["ToolSearch", "StructuredOutput", "Read", "Grep", "Glob"].includes(short) ||
    /^(pm_)?(get|list|search|read|fetch)(_|$)/.test(short) || /^(fireflies|creative|agents)_(get|list|search|fetch)/.test(short);
}

/**
 * Decides whether a finished `claude -p` attempt failed on a transient problem worth repeating.
 * Returns null when the attempt did not fail transiently, else
 * { cls: "auth-refresh"|"network"|"rate", text, retrySafe, why } (retrySafe=false when a write tool already ran).
 */
export function classifyTransient(out) {
  if (!out || out.timedOut) return null;
  const r = out.result;
  const failed = !r || r.is_error || r.subtype !== "success" || out.exitCode !== 0;
  if (!failed) return null;
  const texts = [];
  if (r && (r.is_error || r.subtype !== "success")) texts.push(String(r.result ?? ""));
  if (out.apiError?.text) texts.push(String(out.apiError.text));
  if (!r || out.exitCode !== 0) texts.push(String(out.stderr ?? "").slice(-2000));
  const text = texts.filter(Boolean).join(" | ");
  // network/rate patterns only for API-level failures (a model answer may mention "502" in a task key)
  const apiLike = !r || !!out.apiError || r.terminal_reason === "api_error" || r.api_error_status != null;
  let cls = null;
  if (TRANSIENT_AUTH.test(text)) cls = "auth-refresh";
  else if (AUTH_REJECTED_RE.test(text)) cls = "auth-rejected"; // setup token refused: runClaude marked it, the next attempt uses the login
  else if (apiLike && TRANSIENT_NETWORK.test(text)) cls = "network";
  else if (apiLike && (TRANSIENT_RATE.test(text) || TRANSIENT_STATUS.has(Number(r?.api_error_status)))) cls = "rate";
  else if (r?.terminal_reason === "api_error" && (r.num_turns ?? 0) <= 1 && !(out.toolCalls ?? []).length) cls = "rate"; // API error before any work
  if (!cls) return null;
  const writes = [...new Set((out.toolCalls ?? []).filter((t) => !isReadOnlyTool(t)))];
  return { cls, text: text.slice(0, 1000), retrySafe: writes.length === 0, why: writes.length ? `write tools already called: ${writes.join(", ")}` : null };
}

/**
 * 2026-10-23 morning-brief: after an OAuth refresh race the retry started without the claude.ai connectors
 * (they connected only later); the model saw nothing but ToolSearch and gave up after one turn → required-tools.
 * A finished attempt in which some required tools were never even called is repeated like a transient failure.
 * Required tools that were called but failed (e.g. permission denied after a connector rename) are a config
 * problem, not transient → null.
 * Returns null or { cls: "connectors", text, retrySafe, why }.
 */
export function classifyMissingTools(out, require = []) {
  if (!out || out.timedOut || !out.result || !require.length) return null;
  const neverCalled = require.filter((t) => !(out.toolOk ?? []).includes(t) && !(out.toolCalls ?? []).includes(t));
  if (!neverCalled.length) return null;
  const c = out.connectors;
  const seen = c ? ` (claude.ai konektory pri štarte: ${c.total}, pripojené ${c.connected}, čakajúce ${c.pending}, chybné ${c.failed})` : "";
  const writes = [...new Set((out.toolCalls ?? []).filter((t) => !isReadOnlyTool(t)))];
  return { cls: "connectors", text: `required tools never called: ${neverCalled.join(", ")}${seen}`, retrySafe: writes.length === 0,
    why: writes.length ? `write tools already called: ${writes.join(", ")}` : null };
}

/** Status counts of the claude.ai connectors in the stream-json init message (diagnostics only). */
export function connectorSummary(init) {
  const list = (init?.mcp_servers ?? []).filter((s) => String(s.name).startsWith("claude.ai "));
  const n = (st) => list.filter((s) => s.status === st).length;
  return { total: list.length, connected: n("connected"), pending: n("pending"), failed: n("failed") + n("needs-auth") };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function render(template, vars) {
  return template.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

class RunError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

/** Last successful output.json of a process (for `context` and later runs), or null. */
export function lastOutput(name) {
  const st = readState(name);
  if (!st.lastSuccessRunId) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(DIRS.runs, name, st.lastSuccessRunId, "output.json"), "utf8"));
  } catch {
    return null;
  }
}

export const SUCCESS_INDEX_MAX = 100;
export const SINCE_MAX = 20;
/**
 * Index of successful (non dry-run) runs: [{ runId, at, finishedAt }], oldest first, at most 100.
 * Kept in state/<name>.json → successRuns. Built once from the run directories when missing.
 */
export function successRuns(name) {
  const st = readState(name);
  if (Array.isArray(st.successRuns)) return st.successRuns;
  const dir = path.join(DIRS.runs, name);
  const list = [];
  if (fs.existsSync(dir)) {
    for (const id of fs.readdirSync(dir).sort()) {
      try {
        const l = JSON.parse(fs.readFileSync(path.join(dir, id, "run.json"), "utf8"));
        if (l.ok && !l.dryRun) list.push({ runId: id, at: l.startedAt, finishedAt: l.finishedAt ?? l.startedAt });
      } catch {
        /* incomplete run */
      }
    }
  }
  return list.slice(-SUCCESS_INDEX_MAX);
}

/**
 * Outputs of all successful runs of `name` that finished after `sinceIso`, oldest first, at most `max`
 * (the newest ones). Each item: { runId, at, finishedAt, output }. Runs whose output.json was pruned are skipped.
 */
export function outputsSince(name, sinceIso, max = SINCE_MAX) {
  const since = Date.parse(sinceIso);
  const hits = successRuns(name).filter((r) => Date.parse(r.finishedAt ?? r.at) > since).slice(-max);
  const out = [];
  for (const r of hits) {
    try {
      const o = JSON.parse(fs.readFileSync(path.join(DIRS.runs, name, r.runId, "output.json"), "utf8"));
      out.push({ runId: r.runId, at: r.at, finishedAt: r.finishedAt ?? r.at, output: o.output });
    } catch {
      /* pruned */
    }
  }
  return out;
}

/**
 * Runs one process end to end. Returns the run log object. Throws nothing: failures are recorded
 * in the log and returned with ok=false (the caller reports them).
 *
 * dryRun: env RUN_DRY=1 for claude -p and after.mjs, {{dry_run}}="true", log.dryRun; the run directory ends
 * with "-dry" and state (lastSuccessAt, lastSuccessRunId, successRuns, lastStatus) is not touched, only lastDryRun.
 */
/** Fail-safe: an inherited RUN_DRY=1 or VOICE_NO_CALL=1 always means dry-run, whatever the options say. */
export function envForcesDry(env = process.env) {
  return env.RUN_DRY === "1" || env.VOICE_NO_CALL === "1";
}

/** Fail-safe: a JSON input with `"dry_run": true` means dry-run as well (manual tests of executors). */
export function inputForcesDry(inputFile) {
  if (!inputFile) return false;
  try {
    const v = JSON.parse(fs.readFileSync(inputFile, "utf8"));
    return v != null && typeof v === "object" && v.dry_run === true;
  } catch {
    return false; // not JSON / not readable: decided by the process
  }
}

export async function runProcess(p, { manual = false, slot = null, noDeliverWait = false, inputFile = null, dryRun = false, retryOf = null } = {}) {
  if (envForcesDry() || inputForcesDry(inputFile)) dryRun = true;
  if (dryRun) process.env.RUN_DRY = "1"; // claude -p, after.mjs and spawnProcess children inherit it
  const started = new Date();
  const runId = started.toISOString().replace(/[:.]/g, "-") + (dryRun ? "-dry" : "");
  const runDir = path.join(DIRS.runs, p.name, runId);
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(p.cwd, { recursive: true });
  const state = readState(p.name);
  const since = state.lastSuccessAt ? new Date(state.lastSuccessAt) : new Date(started.getTime() - p.firstSinceHours * 3600e3);
  const input = inputFile ? fs.readFileSync(inputFile, "utf8") : "";
  if (inputFile) fs.copyFileSync(inputFile, path.join(runDir, "input.json"));
  const log = { process: p.name, runId, manual, slot, inputFile, dryRun, retryOf, startedAt: started.toISOString(), since: since.toISOString(), ok: false, steps: {} };
  const save = () => fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify(log, null, 2));

  try {
    const vars = {
      since: since.toISOString(),
      now: started.toISOString(),
      tz: p.tz,
      today: new Intl.DateTimeFormat("sk-SK", { timeZone: p.tz, dateStyle: "full" }).format(started),
      input,
      dry_run: dryRun ? "true" : "false",
    };
    log.context = [];
    for (const c of p.context) {
      if (c.mode === "since") {
        const items = outputsSince(c.process, vars.since, c.max ?? SINCE_MAX);
        vars[c.var] = JSON.stringify(items, null, 1);
        log.context.push({ var: c.var, process: c.process, mode: "since", runIds: items.map((i) => i.runId) });
      } else {
        const o = lastOutput(c.process);
        vars[c.var] = o ? JSON.stringify(o.output, null, 1) : "(žiadny predchádzajúci výstup)";
        log.context.push({ var: c.var, process: c.process, mode: "last", runId: o ? readState(c.process).lastSuccessRunId : null });
      }
    }
    let output;
    if (!p.claude) {
      try {
        output = JSON.parse(input || "{}");
      } catch {
        throw new RunError("input", "input is not valid JSON");
      }
    } else {
      // 1. + 2. login check and claude -p; transient failures (OAuth refresh race, network, 429/overloaded, required
      // tools never called because connectors were not loaded yet) are
      // repeated up to 3 attempts with 60 s and 120 s waits, each attempt logged in log.steps.claudeAttempts
      // connectorFallback (morning-brief, Marek 2026-11-25): the interactive login is down, the setup token works →
      // run on the token without the claude.ai connector tools (Gmail, Calendar, Fireflies) instead of failing;
      // the prompt learns it from {{connectors}}
      let pr = p;
      vars.connectors = "dostupné (Gmail, Kalendár, Fireflies)";
      if (p.connectorFallback && !checkAuth(p).ok && secrets()[SETUP_TOKEN_KEY] && !setupTokenRevoked()) {
        const keep = (list) => (list ?? []).filter((t) => !String(t).startsWith("mcp__claude_ai_"));
        pr = { ...p, allowedTools: keep(p.allowedTools), requireTools: keep(p.requireTools), dryRunAllowedTools: p.dryRunAllowedTools && keep(p.dryRunAllowedTools), dryRunRequireTools: p.dryRunRequireTools && keep(p.dryRunRequireTools) };
        vars.connectors = "NEDOSTUPNÉ: Claude na serveri nie je prihlásený, Gmail, Kalendár a Fireflies sa dnes nedajú čítať (uveď to na začiatku)";
        log.steps.degraded = "login down: setup token without claude.ai connectors";
      }
      const tools = toolsFor(pr, dryRun);
      log.tools = { allowed: tools.allowed, require: tools.require };
      const prompt = render(fs.readFileSync(p.prompt, "utf8"), vars);
      const args = ["-p", "--output-format", "stream-json", "--verbose", "--no-session-persistence",
        "--model", p.model, "--max-turns", String(p.maxTurns), "--permission-mode", "dontAsk",
        // no hooks/plugins/skills from the user profile; claude.ai connectors stay available
        "--settings", JSON.stringify({ disableAllHooks: true }), "--disable-slash-commands",
        "--tools", p.builtinTools.join(",")];
      if (p.effort) args.push("--effort", p.effort);
      if (tools.allowed.length) args.push("--allowedTools", ...tools.allowed);
      const kapsaConfig = kapsaMcpConfig([...tools.allowed, ...tools.require]);
      if (kapsaConfig) args.push("--mcp-config", kapsaConfig);
      if (p.system) args.push("--append-system-prompt", render(fs.readFileSync(p.system, "utf8"), vars));
      if (p.schema) args.push("--json-schema", fs.readFileSync(p.schema, "utf8"));
      args.push("--", prompt);

      const delays = retryDelays();
      const attempts = (log.steps.claudeAttempts = []);
      const transcript = path.join(runDir, "transcript.jsonl");
      let out = null;
      let msTotal = 0;
      for (let i = 0; ; i++) {
        const last = i >= delays.length;
        const at = new Date().toISOString();
        const auth = checkAuth(pr);
        log.steps.auth = auth;
        if (!auth.ok) {
          attempts.push({ attempt: i + 1, at, phase: "auth-status", ok: false, transient: !last, message: redact(auth.reason).slice(0, 300) });
          if (last) throw new RunError("auth", `${auth.reason} (${i + 1} pokusy)`);
          save();
          await sleep(delays[i]);
          continue;
        }
        if (i > 0 && fs.existsSync(transcript)) fs.renameSync(transcript, path.join(runDir, `transcript-attempt${i}.jsonl`));
        const t0 = Date.now();
        out = await runClaude(args, pr, transcript);
        const ms = Date.now() - t0;
        msTotal += ms;
        const tr = classifyTransient(out) ?? classifyMissingTools(out, tools.require);
        attempts.push({ attempt: i + 1, at, phase: "claude", ms, exitCode: out.exitCode, timedOut: out.timedOut, subtype: out.result?.subtype ?? null,
          isError: out.result?.is_error ?? null, terminalReason: out.result?.terminal_reason ?? null, ok: !tr && !!out.result && !out.result.is_error && out.result.subtype === "success" && out.exitCode === 0,
          transient: tr ? tr.cls : null, retried: !!(tr && tr.retrySafe && !last), note: tr && !tr.retrySafe ? tr.why : null,
          message: tr ? redact(tr.text).slice(0, 300) : null, connectors: out.connectors ?? null });
        if (!tr || !tr.retrySafe) break;
        if (last) {
          if (tr.cls === "auth-refresh") throw new RunError("auth", `claude -p: obnova prihlásenia zlyhala aj po ${i + 1} pokusoch: ${redact(tr.text).slice(0, 400)}`);
          break; // network / rate / connectors: falls through to the normal classification below (claude-error, required-tools)
        }
        save();
        await sleep(delays[i]);
      }

      log.steps.claude = { ms: msTotal, attempts: attempts.length, exitCode: out.exitCode, timedOut: out.timedOut, turns: out.result?.num_turns ?? null,
        subtype: out.result?.subtype ?? null, toolCalls: out.toolCalls, toolErrors: out.toolErrors.map((e) => ({ tool: e.tool, text: redact(e.text).slice(0, 500) })) };
      if (out.timedOut) throw new RunError("timeout", `claude -p exceeded ${p.timeoutMin} min`);
      const authErr = findAuthError(out);
      if (authErr) throw new RunError("mcp-auth", `login/token problem in ${authErr.tool}: ${redact(authErr.text).slice(0, 300)}`);
      if (!out.result) throw new RunError("no-result", `claude -p ended without a result (exit ${out.exitCode}): ${redact(out.stderr).slice(-500)}`);
      if (out.result.subtype !== "success" || out.result.is_error) {
        throw new RunError(out.result.subtype === "error_max_turns" ? "max-turns" : "claude-error", `claude -p: ${out.result.subtype}: ${redact(String(out.result.result ?? "")).slice(0, 500)}`);
      }
      if (out.exitCode !== 0) throw new RunError("claude-error", `claude -p exit code ${out.exitCode}`);
      if (/^Prompt is too long/i.test(String(out.result.result ?? ""))) throw new RunError("claude-error", redact(out.result.result).slice(0, 300));
      // a required tool counts once at least one of its calls succeeded (a failed retry before is fine)
      const missing = tools.require.filter((t) => !out.toolOk.includes(t));
      if (missing.length) throw new RunError("required-tools", `required tools not called successfully: ${missing.join(", ")}`);
      output = out.result.result;
      if (p.schema) {
        output = out.result.structured_output;
        if (output == null) throw new RunError("schema", "no structured output matching schema.json");
        // convention: a process reports its own failure with { "ok": false, "error": "..." }
        if (output.ok === false) throw new RunError("process-reported", `process reported failure: ${redact(output.error ?? "").slice(0, 500)}`);
      }
    }
    fs.writeFileSync(path.join(runDir, "output.json"), JSON.stringify({ output, since: vars.since, now: vars.now, dryRun }, null, 2));
    log.steps.output = { file: "output.json" };
    log.prepMs = Date.now() - started.getTime(); // until the output was ready (before deliverAt waiting)

    // 3. optional delivery time + after-step
    if (p.after) {
      if (p.deliverAt && !manual && !noDeliverWait) {
        const at = todayAt(p.deliverAt, p.tz, new Date());
        const wait = at ? at.getTime() - Date.now() : 0;
        if (wait > 0) {
          log.steps.deliverWaitMs = wait;
          save();
          await new Promise((r) => setTimeout(r, wait));
        }
      }
      const t1 = Date.now();
      const a = await runAfter(p, runDir, { manual, since: vars.since, dryRun });
      log.steps.after = { ms: Date.now() - t1, exitCode: a.exitCode, timedOut: a.timedOut, stdout: redact(a.stdout).slice(-2000), stderr: redact(a.stderr).slice(-2000) };
      if (a.timedOut) throw new RunError("after-timeout", `after.mjs exceeded ${p.afterTimeoutMin} min`);
      if (a.exitCode !== 0) throw new RunError("after-failed", `after.mjs exit ${a.exitCode}: ${redact(a.stderr || a.stdout).slice(-500)}`);
    }

    log.ok = true;
    if (dryRun) {
      writeState(p.name, { lastDryRun: { runId, at: started.toISOString(), ok: true } });
    } else {
      const index = [...successRuns(p.name), { runId, at: started.toISOString(), finishedAt: new Date().toISOString() }].slice(-SUCCESS_INDEX_MAX);
      // after.mjs may say "done, but not delivered" (e.g. the brief call was not answered): the run counts as a
      // success, but lastSuccessAt stays, so the next run covers this period again (context "since", {{since}})
      const advance = readAdvance(runDir);
      log.advanceSince = advance;
      const patch = { lastRunAt: started.toISOString(), lastStatus: advance ? "ok" : "ok:not-delivered", lastRunId: runId, lastSuccessRunId: runId,
        lastPrepMs: log.prepMs ?? null, successRuns: index, pendingRetry: null }; // a success also cancels a planned slot retry
      if (advance) patch.lastSuccessAt = started.toISOString();
      writeState(p.name, patch);
    }
  } catch (err) {
    log.ok = false;
    log.error = { kind: err.kind ?? "crash", message: redact(err.message ?? String(err)) };
    if (dryRun) writeState(p.name, { lastDryRun: { runId, at: started.toISOString(), ok: false, error: log.error.kind } });
    else writeState(p.name, { lastRunAt: started.toISOString(), lastStatus: `failed:${log.error.kind}`, lastRunId: runId });
  } finally {
    log.finishedAt = new Date().toISOString();
    log.durationMs = Date.now() - started.getTime();
    save();
    fs.appendFileSync(path.join(DIRS.logs, "runs.jsonl"),
      JSON.stringify({ process: p.name, runId, at: log.startedAt, ms: log.durationMs, ok: log.ok, manual, dryRun, retryOf, error: log.error ?? null }) + "\n");
    pruneRuns(p);
  }
  return log;
}

function runClaude(args, p, transcriptFile) {
  return new Promise((resolve) => {
    const viaToken = usesSetupToken(p);
    const child = spawn(CLAUDE_BIN, args, { cwd: p.cwd, env: claudeEnv(p), stdio: ["ignore", "pipe", "pipe"] });
    const transcript = fs.createWriteStream(transcriptFile, { mode: 0o600 });
    let buf = "", stderr = "", result = null, timedOut = false, apiError = null, connectors = null;
    const toolNames = new Map(), toolCalls = [], toolErrors = [], toolOk = [];
    const onLine = (line) => {
      if (!line.trim()) return;
      transcript.write(line + "\n");
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m.type === "system" && m.subtype === "init") connectors = connectorSummary(m);
      else if (m.type === "assistant") {
        if (m.is_api_error_message || m.error) apiError = { error: m.error ?? null, text: (m.message?.content ?? []).map((c) => c.text ?? "").join(" ") };
        for (const c of m.message?.content ?? []) if (c.type === "tool_use") { toolNames.set(c.id, c.name); toolCalls.push(c.name); }
      } else if (m.type === "user") {
        for (const c of m.message?.content ?? []) {
          if (c.type === "tool_result" && !c.is_error) toolOk.push(toolNames.get(c.tool_use_id) ?? "?");
          if (c.type === "tool_result" && c.is_error) {
            const text = Array.isArray(c.content) ? c.content.map((x) => x.text ?? "").join(" ") : String(c.content ?? "");
            toolErrors.push({ tool: toolNames.get(c.tool_use_id) ?? "?", text });
          }
        }
      } else if (m.type === "result") result = m;
    };
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        onLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
    }, p.timeoutMin * 60_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (buf) onLine(buf);
      transcript.end();
      // the setup token was refused → mark it, the next attempt (and every process) uses the interactive login
      const said = `${result?.result ?? ""} ${apiError?.text ?? ""} ${stderr}`;
      if (viaToken && code !== 0 && AUTH_REJECTED_RE.test(said)) markSetupTokenRevoked(said.match(AUTH_REJECTED_RE)[0]);
      resolve({ exitCode: code, timedOut, result, stderr, toolCalls, toolErrors, toolOk, apiError, connectors });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      transcript.end();
      resolve({ exitCode: -1, timedOut, result: null, stderr: String(err.message), toolCalls, toolErrors, toolOk, apiError, connectors });
    });
  });
}

function runAfter(p, runDir, { manual, since, dryRun }) {
  return new Promise((resolve) => {
    const env = { ...process.env, ...secrets(), RUN_DIR: runDir, RUN_OUTPUT: path.join(runDir, "output.json"), RUN_MANUAL: manual ? "1" : "0", RUN_INPUT: path.join(runDir, "input.json"), RUN_SINCE: since, RUN_PROCESS: p.name, RUN_ID: path.basename(runDir), RUNNER: path.join(REPO, "runner", "run.mjs"), RUN_DRY: dryRun || envForcesDry() ? "1" : "0", RUN_ADVANCE_FILE: path.join(runDir, ADVANCE_FILE) }; // never downgrade an inherited RUN_DRY=1
    const child = spawn(process.execPath, [p.after], { cwd: p.dir, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", timedOut = false;
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, p.afterTimeoutMin * 60_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      fs.writeFileSync(path.join(runDir, "after.log"), redact(`--- stdout\n${stdout}\n--- stderr\n${stderr}`));
      resolve({ exitCode: code, timedOut, stdout, stderr });
    });
  });
}

/** <runDir>/advance-since.json { "advance": false } written by after.mjs → do not move lastSuccessAt. */
export const ADVANCE_FILE = "advance-since.json";
function readAdvance(runDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(runDir, ADVANCE_FILE), "utf8")).advance !== false;
  } catch {
    return true;
  }
}

export const KEEP_DRY_RUNS = 20;
/**
 * Keeps the newest `keepRuns` live runs and the newest 20 dry runs ("-dry"). The runs behind the newest
 * 20 entries of successRuns are never deleted (they feed `context` mode "since").
 */
export function pruneRuns(p) {
  const dir = path.join(DIRS.runs, p.name);
  if (!fs.existsSync(dir)) return;
  const all = fs.readdirSync(dir).sort();
  const protect = new Set(successRuns(p.name).slice(-SINCE_MAX).map((r) => r.runId));
  const live = all.filter((r) => !r.endsWith("-dry"));
  const dry = all.filter((r) => r.endsWith("-dry"));
  const drop = [...live.slice(0, Math.max(0, live.length - p.keepRuns)), ...dry.slice(0, Math.max(0, dry.length - KEEP_DRY_RUNS))];
  for (const old of drop) if (!protect.has(old)) fs.rmSync(path.join(dir, old), { recursive: true, force: true });
}
