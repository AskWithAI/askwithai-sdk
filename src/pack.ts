import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type AgentKind = "claude-code" | "cursor" | "codex";
export type AgentHookEvent = "PreToolUse" | "PostToolUse";

export const SUPPORTED_AGENTS: readonly AgentKind[] = ["claude-code", "cursor", "codex"];

const RUNTIME_REF_RE = /^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}(?:@v[1-9]\d*)?$/;

/** Validate an AskWithAI Decision Runtime reference (`owner/slug` or `owner/slug@v3`). */
export function validateRuntimeRef(raw: string): string {
  const ref = raw.trim();
  if (!RUNTIME_REF_RE.test(ref)) {
    throw new Error(`Invalid runtime reference "${raw}". Use owner/slug (for example, acme/agent-action-safety or acme/agent-action-safety@v3).`);
  }
  return ref;
}

/** Validate a supported coding-agent name (`claude-code`, `cursor`, or `codex`). */
export function validateAgentKind(raw: string): AgentKind {
  if (raw === "claude-code" || raw === "cursor" || raw === "codex") return raw;
  throw new Error(`Unsupported agent "${raw}". Use claude-code, cursor, or codex.`);
}

/**
 * Declarative `"askwithai"` manifest inside an AskWithAI Package's `package.json`.
 * A single `runtime.yaml` folder is a runtime bundle; an AskWithAI Package (pack)
 * bundles starter runtime bundles, agent skills, CLI commands, agent hooks, and/or
 * outcome connectors under one namespace.
 */
export interface AskWithAiPackManifest {
  apiVersion: 1;
  namespace: string;
  description?: string;
  runtimes?: string[];
  skills?: string[];
  commands?: string[];
  hooks?: string[];
  connectors?: string[];
}

export interface PackCommandContext {
  argv: string[];
  flags: Record<string, string | undefined>;
  cwd: string;
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  /** Optional stderr writer used by hooks that fail closed with exit code 2. */
  err?: (line: string) => void;
  json: boolean;
}

export interface PackCommand {
  name: string;
  description: string;
  run: (ctx: PackCommandContext) => Promise<number> | number;
}

export interface PackHook {
  /** Stable identifier so installing or removing one tool's hooks never clobbers another's (e.g. `askwithai:agent-guardrails`, `pullup:preflight`). */
  id: string;
  agent: AgentKind;
  event: AgentHookEvent;
  /** Tool-name matcher passed to the host agent (for example `Bash|Edit|Write` or `*`). */
  matcher?: string;
  /** Shell command the host agent invokes for this hook. */
  command: string;
  /** Optional hook timeout in seconds. */
  timeout?: number;
  /** When true, marks the hook fail-closed on hosts that support it (such as Cursor `preToolUse`). */
  failClosed?: boolean;
}

export interface VerifiedPackConnectorEvent {
  eventId: string;
  type: string;
  body: Record<string, unknown>;
}

export interface PackConnector {
  kind: string;
  description?: string;
  verify: (
    secret: string,
    headers: Headers,
    raw: string,
    now?: number,
  ) => VerifiedPackConnectorEvent;
}

export interface AskWithAiPackDefinition {
  manifest: AskWithAiPackManifest;
  commands?: PackCommand[];
  hooks?: PackHook[];
  connectors?: PackConnector[];
}

export interface DiscoveredPack {
  name: string;
  version: string;
  dir: string;
  source: "config" | "node_modules";
  manifest: AskWithAiPackManifest;
}

const NAMESPACE_RE = /^[a-z][a-z0-9-]{0,39}$/;

/** Validate an `"askwithai"` manifest object from `package.json`. Throws an Error with a plain message if invalid. */
export function parsePackManifest(raw: unknown): AskWithAiPackManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error('AskWithAI pack manifest ("askwithai" in package.json) must be an object.');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.apiVersion !== 1) {
    throw new Error(`Unsupported AskWithAI pack apiVersion: ${String(obj.apiVersion)} (expected 1).`);
  }
  if (typeof obj.namespace !== "string" || !NAMESPACE_RE.test(obj.namespace)) {
    throw new Error(`Invalid AskWithAI pack namespace "${String(obj.namespace)}": use lowercase letters, digits, and dashes.`);
  }
  const stringList = (key: string): string[] | undefined => {
    const val = obj[key];
    if (val === undefined) return undefined;
    if (!Array.isArray(val) || !val.every((x) => typeof x === "string" && x.length > 0)) {
      throw new Error(`AskWithAI pack manifest "${key}" must be an array of non-empty strings.`);
    }
    return val;
  };
  return {
    apiVersion: 1,
    namespace: obj.namespace,
    description: typeof obj.description === "string" ? obj.description : undefined,
    runtimes: stringList("runtimes"),
    skills: stringList("skills"),
    commands: stringList("commands"),
    hooks: stringList("hooks"),
    connectors: stringList("connectors"),
  };
}

export function definePack(def: AskWithAiPackDefinition): AskWithAiPackDefinition {
  parsePackManifest(def.manifest);
  return def;
}

export function defineCommand(cmd: PackCommand): PackCommand {
  return cmd;
}

export function defineHook(hook: PackHook): PackHook {
  return hook;
}

export function defineConnector(connector: PackConnector): PackConnector {
  return connector;
}

// ---------------------------------------------------------------------------
// Thin pack discovery (Option A: standard npm/node_modules + .askwithai/packages.json)
// ---------------------------------------------------------------------------

interface PackagesConfigFile {
  packages?: Array<string | { source: string }>;
}

function readPackDir(dir: string, source: "config" | "node_modules"): DiscoveredPack | null {
  const pkgPath = join(dir, "package.json");
  if (!existsSync(pkgPath)) return null;
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!pkg.askwithai) return null;
  const manifest = parsePackManifest(pkg.askwithai);
  return {
    name: typeof pkg.name === "string" ? pkg.name : manifest.namespace,
    version: typeof pkg.version === "string" ? pkg.version : "0.0.0",
    dir,
    source,
    manifest,
  };
}

function resolvePackageEntry(cwd: string, spec: string): string | null {
  if (spec.startsWith(".") || spec.startsWith("/")) {
    const abs = resolve(cwd, spec);
    return existsSync(join(abs, "package.json")) ? abs : null;
  }
  const nm = join(cwd, "node_modules", ...spec.split("/"));
  return existsSync(join(nm, "package.json")) ? nm : null;
}

/**
 * Discover AskWithAI Packages declared in `.askwithai/packages.json` and/or installed
 * under `node_modules/@askwithai/pack-*`. Pure metadata inspection: never executes pack code.
 */
export function discoverPacks(cwd = process.cwd()): DiscoveredPack[] {
  const found: DiscoveredPack[] = [];
  const seenDirs = new Set<string>();

  const configPath = join(cwd, ".askwithai", "packages.json");
  if (existsSync(configPath)) {
    let parsed: PackagesConfigFile;
    try {
      parsed = JSON.parse(readFileSync(configPath, "utf8")) as PackagesConfigFile;
    } catch (err) {
      throw new Error(`Could not parse ${configPath}: ${(err as Error).message}`);
    }
    for (const entry of parsed.packages ?? []) {
      const spec = typeof entry === "string" ? entry : entry?.source;
      if (!spec) continue;
      const dir = resolvePackageEntry(cwd, spec);
      if (!dir || seenDirs.has(dir)) continue;
      const pack = readPackDir(dir, "config");
      if (pack) {
        seenDirs.add(dir);
        found.push(pack);
      }
    }
  }

  const scopeDir = join(cwd, "node_modules", "@askwithai");
  if (existsSync(scopeDir)) {
    for (const name of readdirSync(scopeDir)) {
      if (!name.startsWith("pack-")) continue;
      const dir = join(scopeDir, name);
      if (seenDirs.has(dir)) continue;
      const pack = readPackDir(dir, "node_modules");
      if (pack) {
        seenDirs.add(dir);
        found.push(pack);
      }
    }
  }

  return found;
}

// ---------------------------------------------------------------------------
// Shared idempotent hook-config merger (Claude Code, Cursor, Codex)
// ---------------------------------------------------------------------------

export const MANAGED_HOOK_ID_FIELD = "_askwithaiId";

/** Nested hook entry used by Claude Code (`.claude/settings.json`) and Codex (`.codex/hooks.json`). */
export interface NestedManagedHookEntry {
  matcher?: string;
  hooks: Array<{ type: "command"; command: string; timeout?: number }>;
  [MANAGED_HOOK_ID_FIELD]?: string;
  [key: string]: unknown;
}

/** Flat hook entry used by Cursor (`.cursor/hooks.json`, `version: 1`). */
export interface FlatManagedHookEntry {
  command: string;
  matcher?: string;
  timeout?: number;
  failClosed?: boolean;
  [MANAGED_HOOK_ID_FIELD]?: string;
  [key: string]: unknown;
}

export type ManagedHookEntry = NestedManagedHookEntry | FlatManagedHookEntry;

export interface HookConfigFile {
  version?: number;
  hooks?: Record<string, ManagedHookEntry[]>;
  [key: string]: unknown;
}

/** Map canonical hook event names to the host agent's config key. */
export function hookEventKeyForAgent(agent: AgentKind, event: AgentHookEvent): string {
  if (agent === "cursor") {
    return event === "PreToolUse" ? "preToolUse" : "postToolUse";
  }
  return event;
}

/** Default project-relative hook configuration file path for each supported coding agent. */
export function defaultHookConfigPath(agent: AgentKind, cwd = process.cwd(), opts?: { local?: boolean }): string {
  switch (agent) {
    case "claude-code":
      return join(cwd, ".claude", opts?.local ? "settings.local.json" : "settings.json");
    case "cursor":
      return join(cwd, ".cursor", "hooks.json");
    case "codex":
      return join(cwd, ".codex", "hooks.json");
  }
}

function assertNotSymlinkPath(target: string): void {
  let st;
  try {
    st = lstatSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to read or write symlinked hook config path: ${target}`);
  }
}

function writeJsonAtomically(configPath: string, data: HookConfigFile): void {
  const dir = dirname(configPath);
  assertNotSymlinkPath(dir);
  mkdirSync(dir, { recursive: true });
  assertNotSymlinkPath(dir);
  assertNotSymlinkPath(configPath);
  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  renameSync(tmpPath, configPath);
}

function extractEntryCommand(entry: ManagedHookEntry): string {
  if (typeof entry.command === "string") return entry.command;
  const nested = (entry as NestedManagedHookEntry).hooks;
  if (Array.isArray(nested) && typeof nested[0]?.command === "string") {
    return nested[0].command;
  }
  return "";
}

/**
 * Pure, idempotent merge of managed hooks into a host agent's hook config object.
 * Replaces existing entries with the same `_askwithaiId` across all event keys (including
 * migrating legacy PascalCase Cursor entries) and preserves all unrelated hooks untouched.
 */
export function mergeHookConfigObject(
  existing: HookConfigFile,
  hooksToInstall: readonly PackHook[],
  agent?: AgentKind,
): HookConfigFile {
  const effectiveAgent = agent ?? hooksToInstall[0]?.agent;
  const next: HookConfigFile = {
    ...(effectiveAgent === "cursor" && existing.version === undefined ? { version: 1 } : {}),
    ...existing,
    hooks: { ...(existing.hooks ?? {}) },
  };
  const idsToReplace = new Set(hooksToInstall.map((h) => h.id));

  // Remove any stale entries owned by the same IDs across all events first (handles event/case changes cleanly).
  for (const [event, entries] of Object.entries(next.hooks!)) {
    if (!Array.isArray(entries)) continue;
    const kept = entries.filter((e) => !e || !idsToReplace.has(String(e[MANAGED_HOOK_ID_FIELD] ?? "")));
    if (kept.length > 0) next.hooks![event] = kept;
    else delete next.hooks![event];
  }

  for (const hook of hooksToInstall) {
    const hookAgent = agent ?? hook.agent;
    const eventKey = hookEventKeyForAgent(hookAgent, hook.event);
    const list = Array.isArray(next.hooks![eventKey]) ? [...next.hooks![eventKey]!] : [];
    const entry: ManagedHookEntry =
      hookAgent === "cursor"
        ? {
            command: hook.command,
            ...(hook.matcher ? { matcher: hook.matcher } : {}),
            ...(hook.timeout !== undefined ? { timeout: hook.timeout } : {}),
            ...(hook.failClosed !== undefined ? { failClosed: hook.failClosed } : {}),
            [MANAGED_HOOK_ID_FIELD]: hook.id,
          }
        : {
            ...(hook.matcher ? { matcher: hook.matcher } : {}),
            hooks: [
              {
                type: "command",
                command: hook.command,
                ...(hook.timeout !== undefined ? { timeout: hook.timeout } : {}),
              },
            ],
            [MANAGED_HOOK_ID_FIELD]: hook.id,
          };
    list.push(entry);
    next.hooks![eventKey] = list;
  }

  return next;
}

/** Pure removal of managed hooks matching any of `ids` from a host agent's hook config object. */
export function removeHookConfigObject(existing: HookConfigFile, ids: readonly string[]): { config: HookConfigFile; removed: number } {
  const idSet = new Set(ids);
  const next: HookConfigFile = { ...existing, hooks: { ...(existing.hooks ?? {}) } };
  let removed = 0;

  for (const [event, entries] of Object.entries(next.hooks!)) {
    if (!Array.isArray(entries)) continue;
    const kept = entries.filter((e) => {
      const match = Boolean(e && idSet.has(String(e[MANAGED_HOOK_ID_FIELD] ?? "")));
      if (match) removed++;
      return !match;
    });
    if (kept.length > 0) next.hooks![event] = kept;
    else delete next.hooks![event];
  }

  return { config: next, removed };
}

/** Read, idempotently merge, and atomically write hooks into the host agent's config file. */
export function mergeAgentHooks(
  agent: AgentKind,
  hooksToInstall: readonly PackHook[],
  opts?: { cwd?: string; configPath?: string; local?: boolean },
): { configPath: string; installed: number } {
  const validAgent = validateAgentKind(agent);
  const configPath = opts?.configPath ?? defaultHookConfigPath(validAgent, opts?.cwd, { local: opts?.local });
  assertNotSymlinkPath(dirname(configPath));
  assertNotSymlinkPath(configPath);
  const existing: HookConfigFile = existsSync(configPath)
    ? (JSON.parse(readFileSync(configPath, "utf8")) as HookConfigFile)
    : {};
  const matching = hooksToInstall.filter((h) => h.agent === validAgent);
  const merged = mergeHookConfigObject(existing, matching, validAgent);
  writeJsonAtomically(configPath, merged);
  return { configPath, installed: matching.length };
}

/** Remove managed hooks by stable ID from the host agent's config file, preserving all other entries. */
export function removeAgentHooks(
  agent: AgentKind,
  ids: readonly string[],
  opts?: { cwd?: string; configPath?: string; local?: boolean },
): { configPath: string; removed: number } {
  const validAgent = validateAgentKind(agent);
  const configPath = opts?.configPath ?? defaultHookConfigPath(validAgent, opts?.cwd, { local: opts?.local });
  assertNotSymlinkPath(dirname(configPath));
  assertNotSymlinkPath(configPath);
  if (!existsSync(configPath)) return { configPath, removed: 0 };
  const existing = JSON.parse(readFileSync(configPath, "utf8")) as HookConfigFile;
  const { config, removed } = removeHookConfigObject(existing, ids);
  if (removed > 0) {
    writeJsonAtomically(configPath, config);
  }
  return { configPath, removed };
}

/** List all managed hook IDs currently installed in the host agent's config file. */
export function listManagedAgentHooks(
  agent: AgentKind,
  opts?: { cwd?: string; configPath?: string; local?: boolean },
): Array<{ id: string; event: string; matcher?: string; command: string }> {
  const validAgent = validateAgentKind(agent);
  const configPath = opts?.configPath ?? defaultHookConfigPath(validAgent, opts?.cwd, { local: opts?.local });
  assertNotSymlinkPath(dirname(configPath));
  assertNotSymlinkPath(configPath);
  if (!existsSync(configPath)) return [];
  const existing = JSON.parse(readFileSync(configPath, "utf8")) as HookConfigFile;
  const out: Array<{ id: string; event: string; matcher?: string; command: string }> = [];
  for (const [event, entries] of Object.entries(existing.hooks ?? {})) {
    if (!Array.isArray(entries)) continue;
    for (const e of entries) {
      const id = e?.[MANAGED_HOOK_ID_FIELD];
      if (typeof id === "string" && id.length > 0) {
        out.push({
          id,
          event,
          matcher: typeof e.matcher === "string" ? e.matcher : undefined,
          command: extractEntryCommand(e),
        });
      }
    }
  }
  return out;
}

export * from "./guardrails";
