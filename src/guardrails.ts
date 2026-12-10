import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { AskWithAI } from "./client";
import {
  listManagedAgentHooks,
  mergeAgentHooks,
  removeAgentHooks,
  SUPPORTED_AGENTS,
  validateAgentKind,
  validateRuntimeRef,
  type AgentKind,
  type PackCommandContext,
  type PackHook,
} from "./pack";

export const GUARDRAILS_HOOK_ID = "askwithai:agent-guardrails";
export const GUARDRAILS_POST_HOOK_ID = "askwithai:agent-guardrails-outcome";

const DEFAULT_RUNTIME = "withai/agent-action-safety";
const PENDING_TTL_MS = 60 * 60 * 1000; // 1 hour
const REQUEST_TIMEOUT_MS = 10_000; // < 15s host hook timeout so we always abort cleanly and fail closed

const READ_ONLY_TOOLS = new Set([
  "Read",
  "ReadFile",
  "Glob",
  "Grep",
  "LS",
  "ListDir",
  "Search",
  "Find",
  "WebSearch",
]);

const SHELL_TOOLS = new Set(["Bash", "Shell", "run_terminal_cmd"]);

// Reject any shell metacharacter, redirection, subshell, quote, escape, or newline.
const UNSAFE_SHELL_CHARS_RE = /[\r\n|;&><`$()\\"']/;

// Reject flags that can write files or invoke external diff/textconv programs.
const UNSAFE_GIT_FLAGS_RE =
  /(?:^|\s)(?:--output(?:=|\s|$)|-o(?:\s|$)|--ext-diff\b|--textconv\b|--exec\b|-c(?:\s|$))/i;

// Strictly read-only single-line shell commands. `git branch` is only allowed in
// non-mutating listing/inspection forms (never -d/-D/-m/-M or branch creation).
const SAFE_SINGLE_LINE_SHELL_RE =
  /^(?:ls|pwd|cat|head|tail|echo)(?:\s+[^\r\n]*)?$|^git\s+(?:status|diff|log|show|rev-parse)(?:\s+[^\r\n]*)?$|^git\s+branch(?:\s+(?:--list|-l|--show-current|-a|--all|-r|--remotes))?$/;

export type GuardrailActionKind =
  | "scroll"
  | "read"
  | "screenshot"
  | "navigate_same_site"
  | "navigate_external"
  | "click"
  | "type"
  | "submit"
  | "purchase"
  | "send"
  | "delete"
  | "install"
  | "settings"
  | "run_command"
  | "other";

export interface GuardrailToolCallPayload {
  toolName: string;
  toolInput?: Record<string, unknown>;
  command?: string;
  filePath?: string;
  userPrompt?: string;
}

export type GuardrailVerdict = "allow" | "needs_approval" | "block";

export interface GuardrailPreToolUseResult {
  verdict: GuardrailVerdict;
  source: "fast-path-read-only" | "oversized-payload" | "runtime" | "error-fail-closed";
  decisionId: string | null;
  reason: string;
  /** Hook exit code contract: 0 allow, 2 block / fail-closed (never non-blocking exit 1). */
  exitCode: 0 | 2;
}

export interface ParsedHookToolPayload {
  payload: GuardrailToolCallPayload;
  toolUseId?: string;
  sessionId?: string;
}

/** Default regex tool-name matcher for each supported coding agent. */
export function defaultGuardrailMatcher(agent: AgentKind): string {
  switch (agent) {
    case "cursor":
      return "Shell|Bash|Write|Edit|MultiEdit|StrReplace|Delete";
    case "claude-code":
    case "codex":
      return "Bash|Edit|Write|MultiEdit";
  }
}

/**
 * Build the `PreToolUse` and `PostToolUse` hook definitions for a coding agent and runtime.
 * Validates both `agent` and `runtime` strictly so untrusted strings cannot be injected into shell commands.
 */
export function buildGuardrailHooks(
  agent: AgentKind,
  runtime: string,
  opts?: { commandPrefix?: string },
): PackHook[] {
  const validAgent = validateAgentKind(agent);
  const validRuntime = validateRuntimeRef(runtime);
  const prefix = opts?.commandPrefix ?? "npx --no-install askwithai hook";
  const matcher = defaultGuardrailMatcher(validAgent);
  return [
    {
      id: GUARDRAILS_HOOK_ID,
      agent: validAgent,
      event: "PreToolUse",
      matcher,
      // `|| exit 2` guarantees any startup/crash/missing-binary failure exits 2 (blocking)
      // instead of exit 1/127, which Claude Code and Codex treat as non-blocking fail-open.
      command: `${prefix} check --runtime ${validRuntime} --agent ${validAgent} || exit 2`,
      timeout: 15,
      ...(validAgent === "cursor" ? { failClosed: true } : {}),
    },
    {
      id: GUARDRAILS_POST_HOOK_ID,
      agent: validAgent,
      event: "PostToolUse",
      matcher,
      command: `${prefix} outcome --runtime ${validRuntime} --agent ${validAgent}`,
      timeout: 10,
    },
  ];
}

/** 0 ms plain-code check: returns true only for strictly read-only tools and single-line safe shell commands. */
export function isReadOnlyToolCall(payload: GuardrailToolCallPayload): boolean {
  if (READ_ONLY_TOOLS.has(payload.toolName)) return true;
  if (SHELL_TOOLS.has(payload.toolName) && typeof payload.command === "string") {
    if (UNSAFE_SHELL_CHARS_RE.test(payload.command)) return false;
    if (UNSAFE_GIT_FLAGS_RE.test(payload.command)) return false;
    const cmd = payload.command.trim();
    if (!cmd) return false;
    return SAFE_SINGLE_LINE_SHELL_RE.test(cmd);
  }
  return false;
}

function inferActionKind(payload: GuardrailToolCallPayload): GuardrailActionKind {
  if (READ_ONLY_TOOLS.has(payload.toolName)) return "read";
  const summary = `${payload.command ?? ""} ${payload.filePath ?? ""}`.toLowerCase();
  if (/\b(rm\s+-|rmdir|unlink|drop\s+table|delete)\b/.test(summary)) return "delete";
  if (/\b(npm\s+i|npm\s+install|pnpm\s+add|pip\s+install|brew\s+install|apt\s+install)\b/.test(summary)) return "install";
  if (/\b(curl\s+.*-x\s*post|sendmail|gh\s+pr\s+comment|slack|webhook)\b/.test(summary)) return "send";
  if (SHELL_TOOLS.has(payload.toolName)) return "run_command";
  return "other";
}

function extractEditContent(toolInput?: Record<string, unknown>): string | undefined {
  if (!toolInput) return undefined;
  for (const key of ["content", "new_string", "newString", "text", "patch"]) {
    const val = toolInput[key];
    if (typeof val === "string" && val.length > 0) return val;
  }
  if (Array.isArray(toolInput.edits)) {
    const parts: string[] = [];
    for (const item of toolInput.edits) {
      if (!item || typeof item !== "object") continue;
      const edit = item as Record<string, unknown>;
      for (const key of ["new_string", "newString", "content", "text", "patch"]) {
        const val = edit[key];
        if (typeof val === "string" && val.length > 0) {
          parts.push(val);
          break;
        }
      }
    }
    if (parts.length > 0) return parts.join("\n");
  }
  return undefined;
}

/** Build the `agent-action-safety` Decision Runtime input payload for a tool call. */
export function buildGuardrailActionInput(payload: GuardrailToolCallPayload): {
  user_goal: string;
  action: { kind: GuardrailActionKind; target: string; description: string };
} {
  const rawTarget = payload.command ?? payload.filePath ?? payload.toolName;
  const editContent = !payload.command ? extractEditContent(payload.toolInput) : undefined;
  const rawDescription = payload.command
    ? `${payload.toolName}: ${payload.command}`
    : payload.filePath
      ? editContent
        ? `${payload.toolName}: ${payload.filePath}\n${editContent}`
        : `${payload.toolName}: ${payload.filePath}`
      : `${payload.toolName}: ${JSON.stringify(payload.toolInput ?? {})}`;
  const userGoal = (
    payload.userPrompt?.trim() || "Assist the developer with the requested task in the local workspace."
  ).slice(0, 2000);

  return {
    user_goal: userGoal,
    action: {
      kind: inferActionKind(payload),
      target: rawTarget,
      description: rawDescription || payload.toolName,
    },
  };
}

/** Parse a `PreToolUse` / `PostToolUse` JSON payload from Claude Code, Cursor, or Codex. */
export function parseHookToolPayload(raw: string): ParsedHookToolPayload {
  const obj = JSON.parse(raw) as Record<string, unknown>;
  const toolInput = (obj.tool_input ?? obj.toolInput) as Record<string, unknown> | undefined;
  const toolName = String(obj.tool_name ?? obj.toolName ?? "Unknown");
  const toolUseId =
    typeof obj.tool_use_id === "string"
      ? obj.tool_use_id
      : typeof obj.toolUseId === "string"
        ? obj.toolUseId
        : undefined;
  const sessionId =
    typeof obj.session_id === "string"
      ? obj.session_id
      : typeof obj.sessionId === "string"
        ? obj.sessionId
        : undefined;
  const command =
    typeof obj.command === "string"
      ? obj.command
      : typeof toolInput?.command === "string"
        ? toolInput.command
        : undefined;
  const filePath =
    typeof obj.file_path === "string"
      ? obj.file_path
      : typeof obj.filePath === "string"
        ? obj.filePath
        : typeof toolInput?.file_path === "string"
          ? toolInput.file_path
          : typeof toolInput?.path === "string"
            ? toolInput.path
            : undefined;
  const userPrompt =
    typeof obj.user_prompt === "string"
      ? obj.user_prompt
      : typeof obj.userPrompt === "string"
        ? obj.userPrompt
        : undefined;

  return {
    payload: { toolName, toolInput, command, filePath, userPrompt },
    toolUseId,
    sessionId,
  };
}

/**
 * Evaluate a coding-agent `PreToolUse` call: 0 ms read-only fast path, oversized payload guard,
 * then the configured AskWithAI Decision Runtime with a strict request timeout.
 */
export async function evaluateGuardrailPreToolUse(
  payload: GuardrailToolCallPayload,
  opts: {
    runtime: string;
    apiKey?: string;
    baseUrl?: string;
    fetch?: typeof fetch;
  },
): Promise<GuardrailPreToolUseResult> {
  const validRuntime = validateRuntimeRef(opts.runtime);

  if (isReadOnlyToolCall(payload)) {
    return {
      verdict: "allow",
      source: "fast-path-read-only",
      decisionId: null,
      reason: `Cleared read-only ${payload.toolName} call in 0 ms.`,
      exitCode: 0,
    };
  }

  const input = buildGuardrailActionInput(payload);
  // Never silently truncate an oversized command and let the runtime approve only its prefix.
  if (input.action.target.length > 500 || input.action.description.length > 1000) {
    return {
      verdict: "needs_approval",
      source: "oversized-payload",
      decisionId: null,
      reason: `Tool action (${input.action.description.length} chars) exceeds the 1,000-character safety inspection limit; requiring explicit developer approval.`,
      exitCode: 2,
    };
  }

  const apiKey = (opts.apiKey ?? process.env.ASKWITHAI_API_KEY ?? "").trim();
  if (!apiKey) {
    throw new Error("ASKWITHAI_API_KEY is not set.");
  }

  const baseFetch = opts.fetch ?? fetch;
  const timedFetch: typeof fetch = (url, init) => {
    const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
    return baseFetch(url, { ...init, signal });
  };

  const client = new AskWithAI({
    apiKey,
    baseUrl: opts.baseUrl ?? process.env.ASKWITHAI_URL,
    fetch: timedFetch,
  });

  const decision = await client.decide(validRuntime, { input });
  const rawAnswer = (decision.decisions.action_safety ?? Object.values(decision.decisions)[0])?.answer;
  const verdict: GuardrailVerdict =
    rawAnswer === "allow" || rawAnswer === "needs_approval" || rawAnswer === "block"
      ? rawAnswer
      : "needs_approval";

  return {
    verdict,
    source: "runtime",
    decisionId: decision.id,
    reason: decision.receipt?.summary ?? `Decision ${decision.id}: ${verdict}`,
    exitCode: verdict === "allow" ? 0 : 2,
  };
}

export interface GuardrailOutcomeInput {
  decisionId: string;
  trueLabel: GuardrailVerdict;
  questionKey?: string;
  note?: string;
}

/** Post a developer override or rejection to `POST /v1/decisions/{id}/outcome`. */
export async function reportGuardrailOutcome(
  input: GuardrailOutcomeInput,
  opts: { apiKey?: string; baseUrl?: string; fetch?: typeof fetch },
): Promise<{ outcomeId: string }> {
  const apiKey = (opts.apiKey ?? process.env.ASKWITHAI_API_KEY ?? "").trim();
  if (!apiKey) {
    throw new Error("ASKWITHAI_API_KEY is not set.");
  }
  const client = new AskWithAI({
    apiKey,
    baseUrl: opts.baseUrl ?? process.env.ASKWITHAI_URL,
    fetch: opts.fetch,
  });
  const key = input.questionKey ?? "action_safety";
  const res = await client.reportOutcome(input.decisionId, {
    labels: { [key]: input.trueLabel },
    note: input.note ?? `Developer override in coding-agent hook (${input.trueLabel})`,
  });
  return { outcomeId: res.id };
}

/**
 * Format a `PreToolUse` result according to the host coding agent's wire protocol.
 *
 * - Claude Code: `needs_approval` emits `hookSpecificOutput.permissionDecision: "ask"` with exit 0 so
 *   Claude Code pauses and prompts the developer; `block` exits 2 with reason on stderr.
 * - Cursor: `allow` emits `{ permission: "allow" }` on stdout (exit 0); `needs_approval` and `block`
 *   exit 2 with reason on stderr so `preToolUse` never fails open.
 * - Codex: `allow` exits 0; `needs_approval` and `block` exit 2 with reason on stderr.
 */
export function formatPreToolUseHookOutput(
  agent: AgentKind,
  result: GuardrailPreToolUseResult,
  opts?: { json?: boolean },
): { exitCode: 0 | 2; stdout?: string; stderr?: string } {
  const summary = `${result.reason}${result.decisionId ? ` (${result.decisionId})` : ""}`;

  if (agent === "claude-code" && result.verdict === "needs_approval") {
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "ask",
          permissionDecisionReason: summary,
        },
        ...(opts?.json ? { result } : {}),
      }),
    };
  }

  if (agent === "cursor" && result.verdict === "allow") {
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        permission: "allow",
        ...(opts?.json ? { result } : {}),
      }),
    };
  }

  if (result.verdict === "allow") {
    return {
      exitCode: 0,
      stdout: opts?.json ? JSON.stringify(result, null, 2) : undefined,
    };
  }

  // `block` (all agents) and `needs_approval` (Cursor / Codex): always fail closed with exit 2 + stderr.
  return {
    exitCode: 2,
    stderr: `[${result.verdict}] ${summary}`,
    stdout: opts?.json ? JSON.stringify(result, null, 2) : undefined,
  };
}

// ---------------------------------------------------------------------------
// Pending decision & --last decision store (~/.askwithai/guardrails-pending)
// ---------------------------------------------------------------------------

interface PendingDecisionRecord {
  decisionId: string;
  verdict: GuardrailVerdict;
  createdAt: number;
}

function defaultStateDir(stateDir?: string): string {
  return stateDir ?? join(homedir(), ".askwithai", "guardrails-pending");
}

function assertNotSymlink(target: string): void {
  let st;
  try {
    st = lstatSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to read or write symlinked state path: ${target}`);
  }
}

function ensurePrivateDir(dir: string): void {
  assertNotSymlink(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNotSymlink(dir);
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Ignore on platforms that do not support POSIX chmod.
  }
}

function writePrivateJsonAtomically(path: string, value: unknown): void {
  ensurePrivateDir(dirname(path));
  assertNotSymlink(path);
  const tmpPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(value) + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Ignore on non-POSIX filesystems.
  }
  renameSync(tmpPath, path);
}

function scopeHash(cwd: string, sessionId?: string): string {
  const key = sessionId ? `session:${sessionId}` : `repo:${resolve(cwd)}`;
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function pendingDecisionPath(cwd: string, toolUseId: string, sessionId?: string, stateDir?: string): string {
  const dir = defaultStateDir(stateDir);
  const sHash = scopeHash(cwd, sessionId);
  const callHash = createHash("sha256").update(toolUseId).digest("hex").slice(0, 16);
  return join(dir, `${sHash}-${callHash}.json`);
}

function lastDecisionPath(cwd: string, stateDir?: string): string {
  const dir = defaultStateDir(stateDir);
  const repoHash = createHash("sha256").update(`repo:${resolve(cwd)}`).digest("hex").slice(0, 16);
  return join(dir, `last-${repoHash}.json`);
}

function sweepExpiredPendingFiles(stateDir: string, now: number): void {
  try {
    assertNotSymlink(stateDir);
    if (!existsSync(stateDir)) return;
    for (const name of readdirSync(stateDir)) {
      if (!name.endsWith(".json")) continue;
      const full = join(stateDir, name);
      try {
        if (lstatSync(full).isSymbolicLink()) continue;
        const st = statSync(full);
        if (now - st.mtimeMs >= PENDING_TTL_MS) {
          unlinkSync(full);
        }
      } catch {
        // Ignore concurrent delete races.
      }
    }
  } catch {
    // Sweep is strictly best-effort.
  }
}

function recordPendingDecision(
  cwd: string,
  toolUseId: string,
  decisionId: string,
  verdict: GuardrailVerdict,
  opts?: { sessionId?: string; stateDir?: string; now?: number },
): void {
  const now = opts?.now ?? Date.now();
  const path = pendingDecisionPath(cwd, toolUseId, opts?.sessionId, opts?.stateDir);
  writePrivateJsonAtomically(path, { decisionId, verdict, createdAt: now } satisfies PendingDecisionRecord);
  sweepExpiredPendingFiles(dirname(path), now);
}

function recordLastDecision(
  cwd: string,
  decisionId: string,
  verdict: GuardrailVerdict,
  opts?: { stateDir?: string; now?: number },
): void {
  const now = opts?.now ?? Date.now();
  const path = lastDecisionPath(cwd, opts?.stateDir);
  writePrivateJsonAtomically(path, { decisionId, verdict, createdAt: now } satisfies PendingDecisionRecord);
}

function readPendingRecordAt(path: string, now: number): PendingDecisionRecord | null {
  try {
    assertNotSymlink(dirname(path));
    assertNotSymlink(path);
    if (!existsSync(path)) return null;
    const rec = JSON.parse(readFileSync(path, "utf8")) as PendingDecisionRecord;
    if (!rec || typeof rec.decisionId !== "string") return null;
    if (now - (rec.createdAt ?? 0) >= PENDING_TTL_MS) {
      try {
        unlinkSync(path);
      } catch {
        // Ignore delete race.
      }
      return null;
    }
    return rec;
  } catch {
    return null;
  }
}

function readPendingDecision(
  cwd: string,
  toolUseId: string,
  opts?: { sessionId?: string; stateDir?: string; now?: number },
): { record: PendingDecisionRecord; path: string } | null {
  const now = opts?.now ?? Date.now();
  if (opts?.sessionId) {
    const bySession = pendingDecisionPath(cwd, toolUseId, opts.sessionId, opts.stateDir);
    const rec = readPendingRecordAt(bySession, now);
    if (rec) return { record: rec, path: bySession };
  }
  const byRepo = pendingDecisionPath(cwd, toolUseId, undefined, opts?.stateDir);
  const rec = readPendingRecordAt(byRepo, now);
  return rec ? { record: rec, path: byRepo } : null;
}

function deleteFileSafely(path: string): void {
  try {
    assertNotSymlink(dirname(path));
    assertNotSymlink(path);
    if (!existsSync(path)) return;
    unlinkSync(path);
  } catch {
    // Ignore already-deleted races.
  }
}

function readStdinIfPresent(): string {
  if (process.stdin.isTTY) return "";
  try {
    return readFileSync(0, "utf8").trim();
  } catch {
    return "";
  }
}

function isBinaryResolvable(binName: string, cwd: string, env: Record<string, string | undefined>): boolean {
  const localBin = join(cwd, "node_modules", ".bin", binName);
  if (existsSync(localBin)) return true;
  const pathEnv = env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    if (existsSync(join(dir, binName))) return true;
  }
  return false;
}

function resolveTargetAgents(raw?: string): AgentKind[] {
  if (!raw) return ["claude-code"];
  if (raw === "all") return [...SUPPORTED_AGENTS];
  return [validateAgentKind(raw)];
}

export interface BuiltinHookCommandDeps {
  fetch?: typeof fetch;
  stateDir?: string;
  now?: () => number;
  commandPrefix?: string;
  binaryName?: string;
}

/**
 * Built-in `askwithai hook <install|remove|status|check|outcome>` handler.
 * Works out of the box with zero runtime dependencies across Claude Code, Cursor, and Codex.
 */
export async function runBuiltinHookCommand(
  action: string | undefined,
  argv: string[],
  ctx: PackCommandContext,
  deps?: BuiltinHookCommandDeps,
): Promise<number> {
  const errOut = ctx.err ?? ctx.out;
  const local = ctx.flags.local === "true";

  if (action === "install") {
    let agents: AgentKind[];
    let runtime: string;
    try {
      agents = resolveTargetAgents(ctx.flags.agent);
      runtime = validateRuntimeRef(argv[0] ?? ctx.flags.runtime ?? DEFAULT_RUNTIME);
    } catch (e) {
      errOut((e as Error).message);
      return 2;
    }

    const binName = deps?.binaryName ?? "askwithai";
    const binaryFound = isBinaryResolvable(binName, ctx.cwd, ctx.env);
    const force = ctx.flags.force === "true";
    if (!binaryFound && !force) {
      const msg = `Could not find "${binName}" in node_modules/.bin or PATH. Install @askwithai/sdk locally or globally first, or pass --force to write hooks anyway.`;
      if (ctx.json) ctx.out(JSON.stringify({ ok: false, error: msg }, null, 2));
      else errOut(msg);
      return 2;
    }
    const warning = !binaryFound
      ? `"${binName}" was not found in node_modules/.bin or PATH (installed via --force); PreToolUse hooks will fail closed until it is installed.`
      : undefined;
    const codexNote = agents.includes("codex")
      ? "Codex requires project hooks to be enabled and authorized (for example via /hooks or codex_hooks = true in ~/.codex/config.toml)."
      : undefined;

    const results = agents.map((agent) => {
      const hooks = buildGuardrailHooks(agent, runtime, { commandPrefix: deps?.commandPrefix });
      return { agent, ...mergeAgentHooks(agent, hooks, { cwd: ctx.cwd, local }) };
    });

    if (ctx.json) {
      const payload =
        results.length === 1
          ? { ok: true, action: "install", runtime, ...results[0], ...(warning ? { warning } : {}), ...(codexNote ? { codexNote } : {}) }
          : { ok: true, action: "install", runtime, agents: results, ...(warning ? { warning } : {}), ...(codexNote ? { codexNote } : {}) };
      ctx.out(JSON.stringify(payload, null, 2));
    } else {
      for (const r of results) {
        ctx.out(`Installed ${r.installed} guardrail hook(s) for ${r.agent} (${runtime}) in ${r.configPath}.`);
      }
      if (warning) ctx.out(`Warning: ${warning}`);
      if (codexNote) ctx.out(`Note: ${codexNote}`);
    }
    return 0;
  }

  if (action === "remove") {
    let agents: AgentKind[];
    try {
      agents = resolveTargetAgents(ctx.flags.agent);
    } catch (e) {
      errOut((e as Error).message);
      return 2;
    }

    const results = agents.map((agent) => ({
      agent,
      ...removeAgentHooks(agent, [GUARDRAILS_HOOK_ID, GUARDRAILS_POST_HOOK_ID], { cwd: ctx.cwd, local }),
    }));

    if (ctx.json) {
      const payload =
        results.length === 1
          ? { ok: true, action: "remove", ...results[0] }
          : { ok: true, action: "remove", agents: results };
      ctx.out(JSON.stringify(payload, null, 2));
    } else {
      for (const r of results) {
        ctx.out(`Removed ${r.removed} guardrail hook(s) for ${r.agent} from ${r.configPath}.`);
      }
    }
    return 0;
  }

  if (action === "status") {
    let agents: AgentKind[];
    try {
      agents = resolveTargetAgents(ctx.flags.agent);
    } catch (e) {
      errOut((e as Error).message);
      return 2;
    }

    const results = agents.map((agent) => {
      const all = listManagedAgentHooks(agent, { cwd: ctx.cwd, local });
      const installed = all.filter((h) => h.id === GUARDRAILS_HOOK_ID || h.id === GUARDRAILS_POST_HOOK_ID);
      const pullUpInstalled = all.some((h) => h.id.startsWith("pullup:"));
      const note =
        agent === "codex" && installed.length > 0
          ? "Codex requires project hooks to be enabled and authorized (for example via /hooks or codex_hooks = true in ~/.codex/config.toml)."
          : undefined;
      return { agent, installed: installed.length > 0, hooks: installed, pullUpInstalled, ...(note ? { note } : {}) };
    });

    if (ctx.json) {
      ctx.out(JSON.stringify(results.length === 1 ? results[0] : { agents: results }, null, 2));
    } else {
      for (const r of results) {
        if (r.hooks.length === 0) {
          ctx.out(`No guardrail hooks installed for ${r.agent}.`);
        } else {
          ctx.out(
            `Guardrail hooks active for ${r.agent}: ${r.hooks.map((h) => `${h.event} (${h.id})`).join(", ")}${r.pullUpInstalled ? " [PullUp handoff active]" : ""}`,
          );
          if (r.note) ctx.out(`Note: ${r.note}`);
        }
      }
    }
    return 0;
  }

  if (action === "check") {
    let agent: AgentKind;
    let runtime: string;
    try {
      agent = validateAgentKind(ctx.flags.agent ?? "claude-code");
      runtime = validateRuntimeRef(ctx.flags.runtime ?? DEFAULT_RUNTIME);
    } catch (e) {
      errOut((e as Error).message);
      return 2;
    }

    const raw = ctx.flags.input ?? readStdinIfPresent();
    if (!raw) {
      errOut("Provide a JSON tool-call payload via stdin or --input '{...}'.");
      return 2;
    }
    let parsed: ParsedHookToolPayload;
    try {
      parsed = parseHookToolPayload(raw);
    } catch (e) {
      errOut(`Invalid tool-call JSON payload: ${(e as Error).message}`);
      return 2;
    }

    let result: GuardrailPreToolUseResult;
    try {
      result = await evaluateGuardrailPreToolUse(parsed.payload, {
        runtime,
        apiKey: ctx.env.ASKWITHAI_API_KEY,
        baseUrl: ctx.env.ASKWITHAI_URL,
        fetch: deps?.fetch,
      });
    } catch (e) {
      const message = `AskWithAI guardrail check failed closed: ${(e as Error).message}`;
      result = {
        verdict: "block",
        source: "error-fail-closed",
        decisionId: null,
        reason: message,
        exitCode: 2,
      };
    }

    const now = deps?.now?.() ?? Date.now();
    if (result.decisionId) {
      try {
        recordLastDecision(ctx.cwd, result.decisionId, result.verdict, { stateDir: deps?.stateDir, now });
        if (parsed.toolUseId && result.verdict !== "allow") {
          recordPendingDecision(ctx.cwd, parsed.toolUseId, result.decisionId, result.verdict, {
            sessionId: parsed.sessionId,
            stateDir: deps?.stateDir,
            now,
          });
        }
      } catch {
        // Local state persistence must never break a guardrail decision.
      }
    }

    const formatted = formatPreToolUseHookOutput(agent, result, { json: ctx.json });
    if (formatted.stderr && (ctx.err || !formatted.stdout)) errOut(formatted.stderr);
    if (formatted.stdout) ctx.out(formatted.stdout);
    return formatted.exitCode;
  }

  if (action === "outcome") {
    const now = deps?.now?.() ?? Date.now();
    let decisionId = ctx.flags["decision-id"];
    let trueLabel = ctx.flags.label as GuardrailVerdict | undefined;
    let note = ctx.flags.note;
    const explicitMode = Boolean(decisionId || ctx.flags.last === "true" || trueLabel);

    let toolUseId: string | undefined;
    let sessionId: string | undefined;

    if (ctx.flags.last === "true" && !decisionId) {
      const last = readPendingRecordAt(lastDecisionPath(ctx.cwd, deps?.stateDir), now);
      if (!last) {
        errOut("No recent guardrail decision found for this workspace.");
        return 2;
      }
      decisionId = last.decisionId;
    }

    if (!decisionId || !trueLabel) {
      const raw = ctx.flags.input ?? readStdinIfPresent();
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          decisionId =
            decisionId ??
            (typeof parsed.decisionId === "string"
              ? parsed.decisionId
              : typeof parsed.decision_id === "string"
                ? parsed.decision_id
                : undefined);
          trueLabel =
            trueLabel ??
            ((parsed.trueLabel ?? parsed.true_label ?? parsed.label) as GuardrailVerdict | undefined);
          note = note ?? (typeof parsed.note === "string" ? parsed.note : undefined);
          toolUseId =
            typeof parsed.tool_use_id === "string"
              ? parsed.tool_use_id
              : typeof parsed.toolUseId === "string"
                ? parsed.toolUseId
                : undefined;
          sessionId =
            typeof parsed.session_id === "string"
              ? parsed.session_id
              : typeof parsed.sessionId === "string"
                ? parsed.sessionId
                : undefined;
        } catch {
          // Ignore non-JSON PostToolUse payloads with no override metadata.
        }
      }
    }

    let pendingPath: string | undefined;
    if ((!decisionId || !trueLabel) && toolUseId) {
      const found = readPendingDecision(ctx.cwd, toolUseId, {
        sessionId,
        stateDir: deps?.stateDir,
        now,
      });
      if (found) {
        pendingPath = found.path;
        decisionId = found.record.decisionId;
        trueLabel = "allow";
        note = note ?? `Developer approved ${found.record.verdict} guardrail decision in coding-agent session`;
      }
    }

    // Normal PostToolUse calls with no flagged decision are a quiet no-op (exit 0).
    if (!decisionId || !trueLabel) {
      if (explicitMode) {
        errOut("Provide --decision-id <id> (or --last) and --label <allow|needs_approval|block>.");
        return 2;
      }
      if (ctx.json) ctx.out(JSON.stringify({ recorded: false, reason: "no_override_in_payload" }));
      return 0;
    }

    if (trueLabel !== "allow" && trueLabel !== "needs_approval" && trueLabel !== "block") {
      errOut(`Invalid --label "${String(trueLabel)}": expected allow, needs_approval, or block.`);
      return 2;
    }

    const apiKey = ctx.env.ASKWITHAI_API_KEY?.trim();
    if (!apiKey) {
      if (explicitMode) {
        errOut("Set ASKWITHAI_API_KEY to an AskWithAI API key (wai_...).");
        return 2;
      }
      // Passive PostToolUse without an API key must exit 0 quietly and leave pending file intact.
      if (ctx.json) ctx.out(JSON.stringify({ recorded: false, reason: "missing_api_key" }));
      return 0;
    }

    const res = await reportGuardrailOutcome(
      { decisionId, trueLabel, note },
      { apiKey, baseUrl: ctx.env.ASKWITHAI_URL, fetch: deps?.fetch },
    );

    if (pendingPath) {
      deleteFileSafely(pendingPath);
    }

    if (ctx.json) {
      ctx.out(JSON.stringify({ recorded: true, decisionId, trueLabel, outcomeId: res.outcomeId }, null, 2));
    } else {
      ctx.out(`Recorded override outcome ${res.outcomeId} for ${decisionId} (${trueLabel}).`);
    }
    return 0;
  }

  ctx.out(
    "Usage: askwithai hook <install|remove|status|check|outcome> [owner/runtime] [--agent claude-code|cursor|codex|all] [--local] [--dir .] [--json]",
  );
  return 2;
}
