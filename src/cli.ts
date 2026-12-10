#!/usr/bin/env node
import { readdirSync, readFileSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { AskWithAI, AskWithAIError, type Decision, type ExpertReviewKind, type JudgeRequest, type Scorecard, type ServingMode } from "./client";
import { runBuiltinHookCommand } from "./guardrails";
import { discoverPacks, type DiscoveredPack, type PackCommand } from "./pack";

/*
 * `askwithai`: call the full Decision API from a terminal or a script.
 * Reads ASKWITHAI_URL (default https://api.askwith.ai) and
 * ASKWITHAI_API_KEY. Run `askwithai help` for usage. Add `--json` to any
 * command for the raw response instead of the formatted summary.
 *
 * `call` and `endpoints` read the live /api/v1/openapi.json, so they work
 * against any endpoint — including ones added after this was written. The
 * other commands are curated shortcuts over the typed client in `client.ts`;
 * see AGENTS.md in this repository for when to add one.
 */

const USAGE = `askwithai: call AskWithAI Decision Runtimes from a terminal or a script.

Packages
  askwithai packs list [--dir .] [--json]                     list installed AskWithAI Packages (packs)
  askwithai <namespace> <cmd> [...]                           run a command from an installed AskWithAI Package
  askwithai clone owner/slug [--out dir] [--dir .]            clone a runtime bundle into ./askwithai/ and install its skill and MCP config
  askwithai push  [dir] --runtime owner/slug [--note "why"]   save the package in dir (default ./askwithai) as a new version
  askwithai check [dir] --runtime owner/slug                  run the release gates on the package without saving it
  askwithai package owner/slug [--version 3] [--out dir]      export a version as a decision package (the reverse of push)
  askwithai skill add owner/slug [--dir .]                    install the runtime's SKILL.md and typed Code Mode MCP entry into .agents/skills/<slug>/

Agent Hooks
  askwithai hook install owner/slug [--agent claude-code|cursor|codex|all] [--local] [--dir .] [--json]
  askwithai hook status  [--agent claude-code|cursor|codex|all] [--local] [--dir .] [--json]
  askwithai hook remove  [--agent claude-code|cursor|codex|all] [--local] [--dir .] [--json]
  askwithai hook outcome [--last | --decision-id id] --label allow|needs_approval|block [--note x]

Decisions
  askwithai decide owner/slug --input '{"...": ...}' [--version n] [--escalate] [--serving parity|shadow]
                    [--wait-ms n] [--trace-id x] [--request-id x] [--idempotency-key x] [--callback-url x]
  askwithai status <decisionId>                                fetch a decision and its timeline
  askwithai status owner/slug [--window 7d|30d]                the runtime's scorecard: fast, accurate, improving
  askwithai input  <decisionId> --field f --value v [--expected-version n]   answer a fact it's waiting for
  askwithai resume <decisionId> --raise-budget 5               resume a decision paused by its budget
  askwithai outcome <decisionId> --labels '{"key":"label"}' [--key x] [--note x]   report what really happened
  askwithai erase  <decisionId>                                erase a decision (right to erasure)

Runtimes
  askwithai runtimes list
  askwithai runtimes get   owner/slug
  askwithai runtimes create --slug x [--name y] [dir]          dir: a package to create it from
  askwithai runtimes patch owner/slug [--name] [--description] [--slug] [--serving-mode parity|shadow|active]
  askwithai mode owner/slug parity|shadow|active               shorthand for patch --serving-mode
  askwithai decisions list owner/slug [--status] [--answered-by] [--trace-id] [--since] [--before] [--disagree] [--limit n]
  askwithai stats owner/slug [--window 1h|24h|7d|30d]

Versions and replay
  askwithai versions list    owner/slug
  askwithai versions promote owner/slug <v> [--override-reason x]
  askwithai replay --runtime owner/slug --version 3 [--against live|2] [--since 24h] [--limit 50] [--cap 1] [--trials 3]
  askwithai compare owner/slug --fast <models> --escalate <models> [--test-set id] [--cap 5] [--fresh] [--json]

Judges
  askwithai judge owner/slug --last 50|--next 50|--decisions id,id|--test-set id [--judge name] [--cap 1] [--yes] [--json]
                                                               shows the estimate; --yes starts the run and waits for it

Reviews
  askwithai review list <owner/runtime> [--kind ruling|fact|rules_disagree|spot_check|traffic_changed|improvement_ready]
  askwithai review show <owner/runtime> <itemId>
  askwithai review settle <owner/runtime> <itemId> --answer x [--reason x]   (rulings and missing facts)
  askwithai reviews list [--status pending|settled|expired]
  askwithai reviews settle <reviewId> --decision x --expected-version n [--reason x]

Learning
  askwithai learn   owner/slug [--cap 5]                       propose a learned candidate from settled cases
  askwithai learned list            owner/slug
  askwithai learned promote|discard owner/slug <id> [--override-reason x]

Templates
  askwithai templates list
  askwithai templates use      <id> [--slug x] [--name y]
  askwithai templates evaluate owner/slug [--cap 10]

Other
  askwithai models                                             the runtimes this key can call, OpenRouter-style
  askwithai privacy purge [--request-id x] [--input-hash y]     erase every decision with that id or hash

Escape hatch (always in sync, including endpoints added after this was written)
  askwithai endpoints [--grep text]                            list every endpoint from the live API description
  askwithai call <METHOD> </v1/...> [--body '<json>'|--body-file f|-] [--query "k=v,k2=v2"] [--header "k:v"]

Environment: ASKWITHAI_API_KEY (required except for endpoints), ASKWITHAI_URL (default https://api.askwith.ai).`;

const TEXT_FILE = /\.(ya?ml|md|json|jsonl|csv|txt)$/i;
const MAX_FILES = 200;
const RUNTIME_RE = /^[a-z0-9-]+\/[a-z0-9-]+$/;

/** Every text file in a package folder, by its path inside the folder. */
export function readPackage(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      if (name.startsWith(".") || name === "node_modules") continue;
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (TEXT_FILE.test(name)) {
        if (Object.keys(files).length >= MAX_FILES) throw new Error(`The package has more than ${MAX_FILES} files.`);
        files[relative(dir, p).split("\\").join("/")] = readFileSync(p, "utf8");
      }
    }
  };
  walk(dir);
  if (!files["runtime.yaml"] && !files["runtime.yml"]) throw new Error(`${dir} has no runtime.yaml.`);
  return files;
}

/** The reverse of readPackage: write a file map to a folder, refusing paths that escape it. */
function writePackage(dir: string, files: Record<string, string>): void {
  const root = resolve(dir);
  for (const [path, contents] of Object.entries(files)) {
    if (!path || path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:/.test(path)) {
      throw new Error(`Refusing to write unsafe package path "${path}".`);
    }
    const full = resolve(root, path);
    if (full !== root && !full.startsWith(root + sep)) {
      throw new Error(`Refusing to write package path outside "${dir}": "${path}".`);
    }
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, contents);
  }
}

/** Write .agents/skills/<slug>/SKILL.md and .agents/skills/<slug>/mcp.json inside rootDir. */
function writeSkillFiles(rootDir: string, owner: string, slug: string, baseUrl: string, md: string) {
  const skillDir = resolve(rootDir, ".agents", "skills", slug);
  if (!skillDir.startsWith(rootDir + sep)) {
    throw new Error(`Refusing to write skill outside "${rootDir}": "${slug}".`);
  }
  mkdirSync(skillDir, { recursive: true });
  const skillPath = join(skillDir, "SKILL.md");
  writeFileSync(skillPath, md.endsWith("\n") ? md : `${md}\n`);
  const mcpPath = join(skillDir, "mcp.json");
  const mcpUrl = `${baseUrl}/api/mcp/${encodeURIComponent(owner)}/${encodeURIComponent(slug)}`;
  const mcpServer = `askwithai-${slug}`;
  const mcpConfig = {
    mcpServers: {
      [mcpServer]: {
        type: "http",
        url: mcpUrl,
        headers: {
          Authorization: "Bearer ${ASKWITHAI_API_KEY}",
        },
      },
    },
  };
  writeFileSync(mcpPath, `${JSON.stringify(mcpConfig, null, 2)}\n`);
  const relSkill = relative(rootDir, skillPath).split("\\").join("/");
  const relMcp = relative(rootDir, mcpPath).split("\\").join("/");
  return { skillPath: relSkill, mcpPath: relMcp, mcpServer, mcpUrl };
}

const BOOLEAN_FLAGS = new Set(["json", "escalate", "disagree", "fresh", "help", "local", "force", "yes"]);

export function parseArgs(argv: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const body = a.slice(2);
      const eq = body.indexOf("=");
      const k = eq >= 0 ? body.slice(0, eq) : body;
      const inline = eq >= 0 ? body.slice(eq + 1) : undefined;
      if (inline !== undefined) flags[k] = inline;
      else if (BOOLEAN_FLAGS.has(k)) flags[k] = "true";
      else flags[k] = argv[i + 1] && !argv[i + 1]!.startsWith("--") ? argv[++i]! : "true";
    } else positional.push(a);
  }
  return { positional, flags };
}

const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
const usd = (x: number | null) => (x === null ? "unknown" : `$${x.toFixed(4)}`);

function requireRuntime(ref: string | undefined, label = "the runtime"): string {
  if (!ref || !RUNTIME_RE.test(ref)) throw new CliUsageError(`Name ${label} as owner/slug.`);
  return ref;
}

function parseJsonFlag(raw: string | undefined, label: string): Record<string, unknown> {
  if (raw === undefined) throw new CliUsageError(`Give ${label} as JSON.`);
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new CliUsageError(`${label} is not valid JSON.`);
  }
}

/** "k=v,k2=v2" or "k:v,k2:v2" -> { k: "v", k2: "v2" }. Splits on the primary separator first so header values may contain "=". */
function parsePairs(raw: string | undefined, primary: "=" | ":" = "="): Record<string, string> {
  if (!raw) return {};
  const fallback = primary === "=" ? ":" : "=";
  return Object.fromEntries(
    raw.split(",").map((pair) => {
      const pIdx = pair.indexOf(primary);
      const i = pIdx >= 0 ? pIdx : pair.indexOf(fallback);
      if (i < 0) throw new CliUsageError(`"${pair}" is not a k${primary}v pair.`);
      return [pair.slice(0, i).trim(), pair.slice(i + 1).trim()];
    }),
  );
}

function summarizeDecision(d: Decision): string[] {
  // The plain-language summary goes above the trace when the server sends one.
  const summary = d.receipt?.summary ? [d.receipt.summary] : [];
  const lines = [...summary, `${d.id}  ${d.status}  path=${d.path}  serving=${d.servingMode}  cost=${usd(d.costUsd)}${d.costUnknownCalls ? ` (${d.costUnknownCalls} unknown)` : ""}`];
  for (const [key, a] of Object.entries(d.decisions ?? {})) lines.push(`  ${key}: ${a.answer ?? "(none yet)"}  by=${a.answeredBy}${a.final ? "" : " (provisional)"}${a.probability !== null ? `  p=${a.probability}` : ""}`);
  for (const r of d.inputRequests ?? []) lines.push(`  waiting for input: ${r.field} — ${r.question}`);
  for (const r of d.reviews ?? []) lines.push(`  waiting for a person: ${r.question} (deadline ${r.deadlineAt})`);
  return lines;
}

/** The three promise sentences, each with where its number comes from and the next step. */
function formatScorecard(s: Scorecard): string[] {
  const src = (x: string | null) => (x ? ` [${x === "synthetic" ? "SIMULATED" : x.toUpperCase()}]` : "");
  const confidence = s.accurate.confidence ? `Confidence: ${s.accurate.confidence}. ` : "";
  return [
    `${s.runtime}  stage=${s.stage}  last ${s.window.days} days`,
    `  Fast       ${s.fast.summary}${src(s.fast.source)}`,
    `             next: ${s.fast.nextStep}`,
    `  Accurate   ${confidence}${s.accurate.summary}${s.accurate.confidence ? ` (${s.accurate.n} checked)` : ""}${src(s.accurate.source)}`,
    `             next: ${s.accurate.nextStep}`,
    `  Improving  ${s.improving.summary}`,
    `             next: ${s.improving.nextStep}`,
  ];
}

/** A bad command, a bad flag, or a bad argument. Exits 2, like a missing API key. */
class CliUsageError extends Error {}

async function loadPackCommands(pack: DiscoveredPack): Promise<PackCommand[]> {
  const modules = pack.manifest.commands ?? [];
  const commands: PackCommand[] = [];
  const packRoot = resolve(pack.dir);
  for (const rel of modules) {
    const modPath = resolve(packRoot, rel);
    if (!modPath.startsWith(packRoot + sep)) {
      throw new Error(`Refusing to load pack command module outside "${packRoot}": "${rel}".`);
    }
    const mod = (await import(pathToFileURL(modPath).href)) as {
      default?: PackCommand[] | { commands?: PackCommand[] };
      commands?: PackCommand[];
    };
    const list = Array.isArray(mod.commands)
      ? mod.commands
      : Array.isArray(mod.default)
        ? mod.default
        : Array.isArray(mod.default?.commands)
          ? mod.default.commands
          : [];
    commands.push(...list);
  }
  return commands;
}

/** Run one command. Returns the exit code; output goes to `out`, errors to `err`. */
export async function run(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
  out: (line: string) => void = console.log,
  fetchImpl?: typeof fetch,
  err: (line: string) => void = console.error,
): Promise<number> {
  const { positional, flags } = parseArgs(argv);
  const [command, sub, ...rest] = positional;
  if (!command || command === "help" || flags.help) {
    out(USAGE);
    return command ? 0 : 1;
  }
  const baseUrl = env.ASKWITHAI_URL || undefined;
  if (command === "endpoints") {
    const base = (baseUrl ?? "https://api.askwith.ai").replace(/\/+$/, "");
    const res = await (fetchImpl ?? fetch)(`${base}/api/v1/openapi.json`);
    if (!res.ok) {
      out(`Could not fetch ${base}/api/v1/openapi.json (HTTP ${res.status}).`);
      return 1;
    }
    const spec = (await res.json()) as { paths: Record<string, Record<string, { summary?: string }>> };
    const grep = flags.grep?.toLowerCase();
    for (const [path, ops] of Object.entries(spec.paths)) {
      for (const [method, op] of Object.entries(ops)) {
        const line = `${method.toUpperCase().padEnd(6)} ${path}  ${op.summary ?? ""}`;
        if (!grep || line.toLowerCase().includes(grep)) out(line);
      }
    }
    return 0;
  }
  const cwd = resolve(flags.dir ?? ".");
  if (command === "packs") {
    if (sub !== "list") {
      out("Use askwithai packs list [--dir .] [--json].");
      return 2;
    }
    const packs = discoverPacks(cwd);
    if (flags.json) {
      out(JSON.stringify({ data: packs }, null, 2));
    } else if (packs.length === 0) {
      out("No AskWithAI Packages found (install @askwithai/pack-* or list packs in .askwithai/packages.json).");
    } else {
      for (const p of packs) {
        const parts = [
          p.manifest.runtimes?.length ? `${p.manifest.runtimes.length} runtime(s)` : null,
          p.manifest.commands?.length ? `${p.manifest.commands.length} command module(s)` : null,
          p.manifest.hooks?.length ? `${p.manifest.hooks.length} hook(s)` : null,
          p.manifest.skills?.length ? `${p.manifest.skills.length} skill(s)` : null,
        ].filter(Boolean).join(", ");
        out(`${p.manifest.namespace}  ${p.name}@${p.version}${parts ? `  (${parts})` : ""}`);
      }
    }
    return 0;
  }

  if (command === "hook") {
    try {
      // Only management subcommands (`install`, `remove`, `status`) may delegate, and ONLY to the
      // installed `@askwithai/pack-agent-guardrails` package in `node_modules` — NEVER to repo-local
      // `.askwithai/packages.json` paths and NEVER for `check`/`outcome` — so running `askwithai hook`
      // inside an untrusted clone cannot execute repo-controlled JavaScript.
      if (sub === "install" || sub === "remove" || sub === "status") {
        const packs = discoverPacks(cwd);
        const guardrailsPack = packs.find(
          (p) =>
            p.source === "node_modules" &&
            p.name === "@askwithai/pack-agent-guardrails" &&
            p.manifest.namespace === "guardrails",
        );
        if (guardrailsPack) {
          const packCommands = await loadPackCommands(guardrailsPack);
          const hookCmd = packCommands.find((c) => c.name === "hook");
          if (hookCmd) {
            return await hookCmd.run({
              argv: [sub, ...rest],
              flags,
              cwd,
              env,
              out,
              err,
              json: Boolean(flags.json),
            });
          }
        }
      }
      return await runBuiltinHookCommand(
        sub,
        rest,
        { argv: rest, flags, cwd, env, out, err, json: Boolean(flags.json) },
        { fetch: fetchImpl },
      );
    } catch (e) {
      err(e instanceof AskWithAIError ? `AskWithAI answered ${e.status} (${e.code}): ${e.message}` : `Error: ${(e as Error).message}`);
      return sub === "check" ? 2 : 1;
    }
  }

  const BUILTIN_COMMANDS = new Set([
    "push", "check", "package", "clone", "skill", "hook", "replay", "mode", "decide", "status",
    "input", "resume", "outcome", "erase", "runtimes", "decisions", "stats", "versions",
    "reviews", "learned", "benchmarks", "templates", "models", "privacy", "call", "judge",
  ]);
  if (!BUILTIN_COMMANDS.has(command)) {
    const packs = discoverPacks(cwd);
    const pack = packs.find((p) => p.manifest.namespace === command);
    if (pack) {
      const commands = await loadPackCommands(pack);
      if (!sub || sub === "--help" || sub === "-h") {
        out(`${pack.name}@${pack.version} (${pack.manifest.namespace})`);
        for (const c of commands) out(`  askwithai ${pack.manifest.namespace} ${c.name}  ${c.description}`);
        return 0;
      }
      const match = commands.find((c) => c.name === sub);
      if (!match) {
        out(`Unknown ${pack.manifest.namespace} command "${sub}". Available: ${commands.map((c) => c.name).join(", ") || "(none)"}`);
        return 2;
      }
      return await match.run({ argv: rest, flags, cwd, env, out, err, json: Boolean(flags.json) });
    }
  }

  const apiKey = env.ASKWITHAI_API_KEY?.trim();
  if (!apiKey && command !== "clone" && command !== "skill") {
    out("Set ASKWITHAI_API_KEY to an AskWithAI API key (wai_...).");
    return 2;
  }
  const client = new AskWithAI({ apiKey: apiKey || "public", baseUrl, fetch: fetchImpl });
  const show = (result: unknown, lines: () => string[]) => {
    if (flags.json) out(JSON.stringify(result, null, 2));
    else for (const l of lines()) out(l);
  };
  try {
    switch (command) {
      case "push": {
        const runtime = requireRuntime(flags.runtime);
        const files = readPackage(sub ?? "askwithai");
        const r = await client.push(runtime, files, { note: flags.note });
        out(r.created ? `Created ${runtime}; version 1 is live.` : `Saved ${runtime} version ${r.version.number} as a ${r.version.status}. Check it, replay it, then promote it in the studio or with POST .../versions/${r.version.number}/promote.`);
        return 0;
      }
      case "check": {
        const runtime = requireRuntime(flags.runtime);
        const files = readPackage(sub ?? "askwithai");
        const r = await client.check(runtime, files);
        for (const g of r.gates) out(`${g.passed ? "PASS" : "FAIL"}  ${g.name}: ${g.detail}`);
        if (r.flips && (r.flips.fixed > 0 || r.flips.broken > 0)) {
          out(`Flips (holdout): ${r.flips.fixed} fixed, ${r.flips.broken} broken${r.flips.brokenIds.length ? ` (broken: ${r.flips.brokenIds.join(", ")})` : ""}`);
        }
        out(r.passed ? "All release gates passed." : "Some release gates failed.");
        return r.passed ? 0 : 1;
      }
      case "package": {
        const runtime = requireRuntime(sub);
        const ref = flags.version ? `${runtime}@v${flags.version}` : runtime;
        const r = await client.exportPackage(ref);
        if (flags.out) {
          writePackage(flags.out, r.files);
          out(`Wrote ${Object.keys(r.files).length} files to ${flags.out}.`);
        } else show(r, () => Object.keys(r.files));
        return 0;
      }
      case "clone": {
        const runtime = requireRuntime(sub);
        const [owner, rawSlug] = runtime.split("/");
        const slug = rawSlug!.replace(/@.*$/, "");
        const ref = flags.version ? `${owner}/${slug}@v${flags.version}` : `${owner}/${slug}`;
        const rootDir = resolve(flags.dir ?? ".");
        const pkgDir = resolve(rootDir, flags.out ?? rest[0] ?? "askwithai");
        if (pkgDir !== rootDir && !pkgDir.startsWith(rootDir + sep)) {
          throw new Error(`Refusing to write package outside "${rootDir}": "${pkgDir}".`);
        }
        const [pkg, md] = await Promise.all([client.exportPackage(ref), client.skill(ref)]);
        writePackage(pkgDir, pkg.files);
        const installed = writeSkillFiles(rootDir, owner!, slug, client.baseUrl, md);
        const relPkg = (relative(rootDir, pkgDir) || ".").split("\\").join("/");
        show(
          { runtime: `${owner}/${slug}`, dir: relPkg, files: Object.keys(pkg.files), ...installed },
          () => [`Cloned ${owner}/${slug} (${Object.keys(pkg.files).length} files in ${relPkg}) and installed ${installed.skillPath} and ${installed.mcpPath}.`],
        );
        return 0;
      }
      case "skill": {
        if (sub !== "add" && sub !== "install" && sub !== "show") {
          throw new CliUsageError("Use skill add <owner/slug> [--dir .] or skill show <owner/slug>.");
        }
        const runtime = requireRuntime(rest[0]);
        const [owner, rawSlug] = runtime.split("/");
        const slug = rawSlug!.replace(/@.*$/, "");
        const ref = flags.version ? `${owner}/${slug}@v${flags.version}` : `${owner}/${slug}`;
        const md = await client.skill(ref);
        if (sub === "show") {
          show({ runtime: `${owner}/${slug}`, skill: md }, () => [md.trimEnd()]);
          return 0;
        }
        const rootDir = resolve(flags.dir ?? ".");
        const installed = writeSkillFiles(rootDir, owner!, slug, client.baseUrl, md);
        show(
          { runtime: `${owner}/${slug}`, ...installed },
          () => [`Installed ${owner}/${slug} skill to ${installed.skillPath} and typed Code Mode MCP config (${installed.mcpUrl}) to ${installed.mcpPath}.`],
        );
        return 0;
      }
      case "replay": {
        const runtime = requireRuntime(flags.runtime);
        const version = Number(flags.version);
        if (!Number.isInteger(version) || version < 1) throw new CliUsageError("Give the candidate version with --version.");
        const against = flags.against === undefined || flags.against === "live" ? "live" : Number(flags.against);
        const r = await client.replay(runtime, version, { against, since: flags.since, limit: flags.limit ? Number(flags.limit) : undefined, capUsd: flags.cap ? Number(flags.cap) : undefined, trials: flags.trials ? Number(flags.trials) : undefined });
        show(r, () => {
          const lines = [`Replayed ${r.candidate.cases} cases (${r.sources.testCases} test cases, ${r.sources.labeledDecisions} labeled decisions).`];
          for (const side of [r.candidate, r.baseline]) lines.push(`  v${side.version}: accuracy ${pct(side.accuracy)}, realized loss per 1,000 ${usd(side.realizedLossPer1000Usd)}, cost per 1,000 ${usd(side.costPer1000Usd)}, escalated ${pct(side.escalationShare)}${side.synthetic ? " (simulated)" : ""}`);
          const flipSummary = r.flips ? ` (${r.flips.fixed} fixed, ${r.flips.broken} broken${r.flips.other ? `, ${r.flips.other} other` : ""})` : "";
          lines.push(`${r.changedCount} cases changed answer${flipSummary}.`);
          for (const c of r.changed.slice(0, 10)) {
            const tag = c.outcome ? `[${c.outcome.toUpperCase()}]${c.regression ? " [REGRESSION]" : ""} ` : "";
            lines.push(`  ${tag}${c.source} ${c.case}: ${JSON.stringify(c.baseline)} -> ${JSON.stringify(c.candidate)} (truth ${JSON.stringify(c.truth)})`);
          }
          for (const p of (r.regressionPassRates ?? []).filter((x) => x.passed < x.trials)) {
            lines.push(`  [REGRESSION ${p.flaky ? "FLAKY" : "FAIL"}] ${p.case}: ${p.passed}/${p.trials} trials passed`);
          }
          for (const n of r.notes) lines.push(`Note: ${n}`);
          return lines;
        });
        return 0;
      }
      case "mode": {
        const runtime = requireRuntime(sub);
        const mode = (rest[0] ?? flags.mode) as ServingMode | undefined;
        if (!mode || !["parity", "shadow", "active"].includes(mode)) throw new CliUsageError("Give the mode: parity, shadow or active.");
        const r = await client.setServingMode(runtime, mode);
        out(`${r.ref} now serves in ${r.servingMode} mode.`);
        return 0;
      }
      case "decide": {
        const runtime = requireRuntime(sub);
        const input = parseJsonFlag(flags.input, "--input");
        const d = await client.decide(runtime, {
          input,
          version: flags.version ? Number(flags.version) : undefined,
          requestId: flags["request-id"],
          traceId: flags["trace-id"],
          waitForMs: flags["wait-ms"] ? Number(flags["wait-ms"]) : undefined,
          callbackUrl: flags["callback-url"],
          serving: flags.serving as "parity" | "shadow" | undefined,
          escalate: flags.escalate === "true",
          idempotencyKey: flags["idempotency-key"],
        });
        show(d, () => summarizeDecision(d));
        return 0;
      }
      case "status": {
        if (!sub) throw new CliUsageError("Give the decision id, or owner/slug for a runtime's scorecard.");
        if (RUNTIME_RE.test(sub)) {
          const w = flags.window ?? "7d";
          if (w !== "7d" && w !== "30d") throw new CliUsageError("--window must be 7d or 30d.");
          const s = await client.scorecard(sub, w);
          show(s, () => formatScorecard(s));
          return 0;
        }
        const d = await client.getDecision(sub);
        show(d, () => summarizeDecision(d));
        return 0;
      }
      case "input": {
        if (!sub) throw new CliUsageError("Give the decision id.");
        if (flags.value === undefined) throw new CliUsageError("Give the answer with --value.");
        const d = await client.answerInput(sub, { field: flags.field, value: flags.value, expectedVersion: flags["expected-version"] ? Number(flags["expected-version"]) : undefined });
        show(d, () => summarizeDecision(d));
        return 0;
      }
      case "resume": {
        if (!sub) throw new CliUsageError("Give the decision id.");
        const raise = Number(flags["raise-budget"]);
        if (!Number.isFinite(raise) || raise <= 0) throw new CliUsageError("Give --raise-budget as a positive number of dollars.");
        const d = await client.resumeDecision(sub, raise);
        show(d, () => summarizeDecision(d));
        return 0;
      }
      case "outcome": {
        if (!sub) throw new CliUsageError("Give the decision id.");
        const labels = parseJsonFlag(flags.labels, "--labels");
        const r = await client.reportOutcome(sub, { labels: labels as Record<string, string>, key: flags.key, note: flags.note });
        out(`Recorded outcome ${r.id}${r.replayed ? " (replayed the decision)" : ""}.`);
        return 0;
      }
      case "erase": {
        if (!sub) throw new CliUsageError("Give the decision id.");
        const r = await client.eraseDecision(sub);
        out(r.deleted ? `Erased ${sub}.` : `${sub} was not erased.`);
        return 0;
      }
      case "runtimes": {
        if (sub === "list") {
          const r = await client.listRuntimes();
          show(r, () => r.data.map((rt) => `${rt.ref}  serving=${rt.servingMode}`));
          return 0;
        }
        if (sub === "get") {
          const runtime = requireRuntime(rest[0]);
          const r = await client.getRuntime(runtime);
          show(r, () => [`${r.ref}  "${r.name}"  serving=${r.servingMode}${r.description ? `\n  ${r.description}` : ""}`]);
          return 0;
        }
        if (sub === "create") {
          if (!flags.slug) throw new CliUsageError("Give --slug.");
          const files = rest[0] ? readPackage(rest[0]) : undefined;
          const r = await client.createRuntime({ slug: flags.slug, name: flags.name, files });
          show(r, () => [`Created ${r.ref}.`]);
          return 0;
        }
        if (sub === "patch") {
          const runtime = requireRuntime(rest[0]);
          const r = await client.patchRuntime(runtime, { name: flags.name, description: flags.description, slug: flags.slug, servingMode: flags["serving-mode"] as ServingMode | undefined });
          show(r, () => [`${r.ref}  "${r.name}"  serving=${r.servingMode}${r.description ? `\n  ${r.description}` : ""}`]);
          return 0;
        }
        throw new CliUsageError("Use runtimes list, get, create or patch.");
      }
      case "decisions": {
        if (sub !== "list") throw new CliUsageError("Use decisions list.");
        const runtime = requireRuntime(rest[0]);
        const r = await client.listDecisions(runtime, {
          status: flags.status,
          answeredBy: flags["answered-by"],
          traceId: flags["trace-id"],
          since: flags.since,
          before: flags.before,
          disagree: flags.disagree === "true",
          limit: flags.limit ? Number(flags.limit) : undefined,
        });
        show(r, () => r.data.map((d) => `${d.id}  ${d.status}  ${d.path}  ${usd(d.costUsd)}`));
        return 0;
      }
      case "stats": {
        const runtime = requireRuntime(sub);
        const window = (flags.window ?? "24h") as "1h" | "24h" | "7d" | "30d";
        const r = await client.stats(runtime, window);
        out(JSON.stringify(r, null, 2));
        return 0;
      }
      case "versions": {
        if (sub === "list") {
          const runtime = requireRuntime(rest[0]);
          const r = await client.listVersions(runtime);
          show(r, () => r.data.map((v) => `v${v.number}  ${v.status}${v.note ? `  ${v.note}` : ""}`));
          return 0;
        }
        if (sub === "promote") {
          const runtime = requireRuntime(rest[0]);
          const version = Number(rest[1]);
          if (!Number.isInteger(version) || version < 1) throw new CliUsageError("Give the version number to promote.");
          const r = await client.promoteVersion(runtime, version, { overrideReason: flags["override-reason"] });
          show(r, () => [`Promoted version ${r.promoted}.`]);
          return 0;
        }
        throw new CliUsageError("Use versions list or promote.");
      }
      case "review": {
        // Expert Review for one runtime; rulings and missing facts can be settled from here.
        const runtime = requireRuntime(rest[0]);
        if (sub !== "list" && sub !== "show" && sub !== "settle") throw new CliUsageError("Use review list, show or settle.");
        const items = (await client.expertReview(runtime, sub === "list" ? (flags.kind as ExpertReviewKind | undefined) : undefined)).data;
        const money = (n: number | null) => (n === null ? "" : `  at stake $${n.toFixed(2)}`);
        if (sub === "list") {
          show({ data: items }, () => (items.length ? items.map((i) => `${i.id}  ${i.kind}  ${i.title}${money(i.costAtStake)}${i.deadline ? `  deadline=${i.deadline}` : ""}`) : ["Nothing to review right now."]));
          return 0;
        }
        if (!rest[1]) throw new CliUsageError("Give the item id (from review list).");
        const item = items.find((i) => i.id === rest[1]);
        if (!item) throw new CliUsageError(`No open item ${rest[1]} in ${runtime}.`);
        if (sub === "show") {
          show(item, () => [item.title, item.explanation, ...(item.options.length ? [`Answers: ${item.options.join(", ")}`] : []), ...(item.receiptRef ? [`Receipt: askwithai status ${item.receiptRef}`] : []), ...item.actions.map((a) => `${a.label}: ${a.method} ${a.path}${a.platformOnly ? " (in the AskWithAI Platform)" : ""}`)]);
          return 0;
        }
        if (!flags.answer) throw new CliUsageError("Give --answer.");
        let r: unknown;
        if (item.kind === "ruling") r = await client.settleReview(item.id, { decision: flags.answer, reason: flags.reason, expectedVersion: item.expectedVersion ?? 0 });
        else if (item.kind === "fact") r = await client.answerInput(item.receiptRef!, { field: item.field, value: flags.answer, expectedVersion: item.expectedVersion });
        else throw new CliUsageError(item.kind === "improvement_ready" ? "Release it with learned promote, or discard it with learned discard." : "This kind is settled in the AskWithAI Platform.");
        show(r, () => [JSON.stringify(r)]);
        return 0;
      }
      case "reviews": {
        if (sub === "list") {
          const r = await client.listReviews((flags.status as "pending" | "settled" | "expired") ?? "pending");
          show(r, () => r.data.map((rv) => `${rv.id}  ${rv.question}  labels=${rv.labels.join(",")}  deadline=${rv.deadlineAt}`));
          return 0;
        }
        if (sub === "settle") {
          if (!rest[0]) throw new CliUsageError("Give the review id.");
          if (!flags.decision) throw new CliUsageError("Give --decision.");
          const expectedVersion = Number(flags["expected-version"]);
          if (!Number.isInteger(expectedVersion)) throw new CliUsageError("Give --expected-version (from reviews list).");
          const r = await client.settleReview(rest[0], { decision: flags.decision, expectedVersion, reason: flags.reason });
          out(JSON.stringify(r));
          return 0;
        }
        throw new CliUsageError("Use reviews list or settle.");
      }
      case "compare": {
        const runtime = requireRuntime(sub);
        const splitList = (raw: string | undefined) =>
          (raw ?? "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        const fastCandidates = splitList(flags.fast);
        const escalationCandidates = splitList(flags.escalate);
        if (!fastCandidates.length && !escalationCandidates.length) {
          throw new CliUsageError("Give --fast <models> and/or --escalate <models> (comma-separated, e.g. --fast jev,google:gemini-3.1-flash-lite --escalate anthropic:claude-haiku-5-5).");
        }
        const started = await client.compareModels(runtime, {
          testSetId: flags["test-set"],
          fastCandidates,
          escalationCandidates,
          capUsd: flags.cap ? Number(flags.cap) : undefined,
          forceFresh: flags.fresh === "true",
        });
        let cmp = await client.getComparison(runtime, started.id);
        const deadline = Date.now() + 120_000;
        while ((cmp.status === "queued" || cmp.status === "running") && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1000));
          cmp = await client.getComparison(runtime, started.id);
        }
        show(cmp, () => {
          const lines: string[] = [];
          lines.push(`Comparison ${cmp.id} (${cmp.status}) · ${cmp.cachedCalls} cached · ${cmp.freshCalls} fresh · spent ${usd(cmp.spentUsd)}`);
          if (cmp.status === "failed") {
            lines.push(`Failed: ${cmp.error ?? "unknown error"}`);
            return lines;
          }
          const report = cmp.report;
          if (!report) {
            lines.push("Still running; check again with askwithai call GET /v1/runtimes/<owner>/<slug>/comparisons/<id>.");
            return lines;
          }
          lines.push(`Source: ${report.source.toUpperCase()} (${report.splits.holdout ?? 0} routine, ${report.splits.hard ?? 0} hard)`);
          if (report.takeaway) {
            lines.push(
              `Takeaway: ${report.takeaway.pairingLabel} escalated ${Math.round(report.takeaway.routineEscalationShare * 100)}% of routine cases and ${Math.round(report.takeaway.hardEscalationShare * 100)}% of hard cases automatically.`,
            );
          }
          lines.push("");
          lines.push("Pairing | Confidence | Routine cases | Hard cases");
          const fmtSplit = (m: { n: number; lossPer1000: number; costPer1000: number; escalationShare: number }, showEsc: boolean) => {
            if (!m.n) return "—";
            const esc = showEsc ? ` · ${Math.round(m.escalationShare * 100)}% esc` : "";
            return `$${m.lossPer1000.toFixed(0)}/1k loss · $${m.costPer1000.toFixed(3)}/1k spend${esc} (n=${m.n})`;
          };
          for (const row of report.rows) {
            const conf = row.confidence ? (row.confidence.honest ? "Honest" : "Overconfident") : "—";
            const tag = row.isCurrent ? " [current]" : "";
            lines.push(`${row.label}${tag} | ${conf} | ${fmtSplit(row.routine, row.kind === "pair")} | ${fmtSplit(row.hard, row.kind === "pair")}`);
          }
          return lines;
        });
        return cmp.status === "failed" ? 1 : 0;
      }
      case "judge": {
        const runtime = requireRuntime(sub);
        const target: JudgeRequest = {
          ...(flags.last ? { last: Number(flags.last) } : {}),
          ...(flags.next ? { next: Number(flags.next) } : {}),
          ...(flags.decisions ? { decisionIds: flags.decisions.split(",").map((s) => s.trim()).filter(Boolean) } : {}),
          ...(flags["test-set"] ? { testSetId: flags["test-set"] } : {}),
        };
        if (Object.keys(target).length !== 1) throw new CliUsageError("Give exactly one of --last N, --next N, --decisions id,id or --test-set id.");
        const opts: JudgeRequest = { ...target, judge: flags.judge, capUsd: flags.cap ? Number(flags.cap) : undefined };
        const planOnly = await client.judge(runtime, { ...opts, dryRun: true });
        const p = planOnly.plan;
        const planLine = `Judge ${p.judge} (${p.model}) on ${p.items} answer${p.items === 1 ? "" : "s"} · estimate ${usd(p.estimateUsd)} · cap ${usd(p.capUsd)}${p.overCap ? " (stops at the cap)" : ""}`;
        const skippedLine = p.skippedNoInput ? `${p.skippedNoInput} past decision${p.skippedNoInput === 1 ? "" : "s"} did not store their input and cannot be judged; use --next to judge new ones.` : null;
        if (flags.yes !== "true") {
          show(planOnly, () => [planLine, ...(skippedLine ? [skippedLine] : []), "Run again with --yes to start."]);
          return 0;
        }
        const started = await client.judge(runtime, opts);
        let r = started.run!;
        const deadline = Date.now() + 120_000;
        while (r.status === "running" && Date.now() < deadline) {
          await new Promise((res) => setTimeout(res, 1000));
          r = await client.getJudgeRun(runtime, r.id);
        }
        show(r, () => {
          const lines = [planLine, ...(skippedLine ? [skippedLine] : [])];
          if (r.status === "collecting") {
            lines.push(`Run ${r.id} is waiting for the next ${r.requested} decisions. Check it with askwithai call GET /v1/runtimes/${runtime}/judge-runs/${r.id}.`);
            return lines;
          }
          lines.push(`Run ${r.id} (${r.status}) · judged ${r.judged} · skipped ${r.skipped} · spent ${usd(r.spentUsd)}`);
          lines.push(`Agree ${r.verdicts.agree} · disagree ${r.verdicts.disagree} · unsure ${r.verdicts.unsure}`);
          for (const d of r.disagreements.slice(0, 20)) lines.push(`  ${d.decisionId ?? d.testCaseId}  ${d.question}: ${d.answer} → judge ${d.judge ?? "?"}${d.reason ? `  ${d.reason}` : ""}`);
          if (r.verdicts.disagree) lines.push("Disagreements are leads, not labels: settle them in Expert Review (askwithai review list).");
          return lines;
        });
        return r.status === "failed" ? 1 : 0;
      }
      case "learn": {
        const runtime = requireRuntime(sub);
        const r = await client.learn(runtime, { capUsd: flags.cap ? Number(flags.cap) : undefined });
        show(r, () => [JSON.stringify(r)]);
        return 0;
      }
      case "learned": {
        if (sub === "list") {
          const runtime = requireRuntime(rest[0]);
          const r = await client.listLearned(runtime);
          show(r, () => r.data.map((c) => JSON.stringify(c)));
          return 0;
        }
        if (sub === "promote" || sub === "discard") {
          const runtime = requireRuntime(rest[0]);
          if (!rest[1]) throw new CliUsageError("Give the candidate id.");
          const r = await client.decideLearned(runtime, rest[1], sub, { overrideReason: flags["override-reason"] });
          show(r, () => [JSON.stringify(r)]);
          return 0;
        }
        throw new CliUsageError("Use learned list, promote or discard.");
      }
      case "init": {
        const ws = await client.workspace();
        const nextSteps: Record<string, string[]> = {
          decisionModel: [
            "1. Create a runtime from a template or push your package: askwithai push --runtime <owner>/<slug>",
            "2. Start in parity so answers stay identical: askwithai mode <owner>/<slug> parity",
            "3. Point your existing decision-model client at AskWithAI, then switch to shadow mode.",
          ],
          reasoningModel: [
            "1. Create a runtime from a template: askwithai templates use <id>",
            "2. Benchmark on your cases and check the trade-off curve: askwithai templates evaluate <owner>/<slug>",
            "3. Call it from your app with createDecision() from @askwithai/sdk.",
          ],
          rules: [
            "1. Put your plain-code rules in askwithai/runtime.yaml (rules + combine) and push: askwithai push --runtime <owner>/<slug>",
            "2. Add yes/no checks for the cases your rules do not cover.",
            "3. Replay against labeled cases: askwithai replay --runtime <owner>/<slug> --version 2",
          ],
          people: [
            "1. Add a person tier to runtime.yaml and push: askwithai push --runtime <owner>/<slug>",
            "2. Settle escalated cases from the terminal or Platform Expert Review: askwithai review list <owner>/<slug>",
          ],
          none: [
            "1. Browse templates: askwithai templates list",
            "2. Create one: askwithai templates use payment-refund",
            "3. Send your first decision: askwithai decide <owner>/payment-refund --input '{...}'",
          ],
        };
        const pathKey = ws.startingPath && ws.startingPath in nextSteps ? ws.startingPath : "none";
        show(ws, () => [
          `Workspace: ${ws.name} (${ws.handle})${ws.demoMode ? " · DEMO MODE" : ""}`,
          `Starting path: ${ws.startingPath ?? "not set (run guided start in the Platform)"}`,
          ...nextSteps[pathKey]!,
        ]);
        return 0;
      }
      case "templates": {
        if (sub === "list") {
          const r = await client.listTemplates();
          show(r, () => {
            const groups = new Map<string, typeof r.data>();
            for (const t of r.data) {
              const cat = t.category ?? "other";
              groups.set(cat, [...(groups.get(cat) ?? []), t]);
            }
            const lines: string[] = [];
            for (const [cat, items] of groups) {
              lines.push(`[${cat}]`);
              for (const t of items) {
                const extra = [t.cases ? `${t.cases} cases` : null, t.costliestMistake ? `costliest: ${t.costliestMistake}` : null, t.available ? null : "not available yet"].filter(Boolean).join(" · ");
                lines.push(`  ${t.id}  ${t.name}${extra ? `  (${extra})` : ""}`);
              }
            }
            return lines;
          });
          return 0;
        }
        if (sub === "use") {
          if (!rest[0]) throw new CliUsageError("Give the template id.");
          const r = await client.useTemplate(rest[0], { slug: flags.slug, name: flags.name });
          show(r, () => [`Created ${r.ref} from ${r.template} with ${r.cases} test cases.`]);
          return 0;
        }
        if (sub === "evaluate") {
          const runtime = requireRuntime(rest[0]);
          const r = await client.evaluateTemplate(runtime, { capUsd: flags.cap ? Number(flags.cap) : undefined });
          show(r, () => [JSON.stringify(r)]);
          return 0;
        }
        throw new CliUsageError("Use templates list, use or evaluate.");
      }
      case "models": {
        const r = await client.listModels();
        show(r, () => r.data.map((m) => m.id));
        return 0;
      }
      case "privacy": {
        if (sub !== "purge") throw new CliUsageError("Use privacy purge.");
        if (!flags["request-id"] && !flags["input-hash"]) throw new CliUsageError("Give --request-id or --input-hash.");
        const r = await client.purge({ requestId: flags["request-id"], inputHash: flags["input-hash"] });
        out(`Purged ${r.purged} decision(s).`);
        return 0;
      }
      case "call": {
        const method = command === "call" ? sub : undefined;
        const path = rest[0];
        if (!method || !path) throw new CliUsageError("Give the method and path, e.g. askwithai call GET /v1/models.");
        let body: unknown;
        if (flags.body === "-") body = JSON.parse(readFileSync(0, "utf8"));
        else if (flags.body !== undefined) body = JSON.parse(flags.body);
        else if (flags["body-file"] !== undefined) body = JSON.parse(readFileSync(flags["body-file"], "utf8"));
        const query = parsePairs(flags.query, "=");
        const qs = Object.keys(query).length ? `${path.includes("?") ? "&" : "?"}${new URLSearchParams(query)}` : "";
        const r = await client.request<unknown>(method.toUpperCase(), `${path}${qs}`, body, parsePairs(flags.header, ":"));
        out(JSON.stringify(r, null, 2));
        return 0;
      }
      default:
        out(`Unknown command "${command}".\n\n${USAGE}`);
        return 2;
    }
  } catch (e) {
    if (e instanceof CliUsageError) {
      out(e.message);
      return 2;
    }
    if (!apiKey && e instanceof AskWithAIError && (e.status === 401 || e.status === 403)) {
      out("Set ASKWITHAI_API_KEY to an AskWithAI API key (wai_...).");
      return 2;
    }
    out(e instanceof AskWithAIError ? `AskWithAI answered ${e.status} (${e.code}): ${e.message}` : `Error: ${(e as Error).message}`);
    return 1;
  }
}

// Run when executed as a program (not when imported by tests).
const invoked = process.argv[1] ?? "";
if (/askwithai$|cli\.(c?js|ts)$/.test(invoked)) {
  void run(process.argv.slice(2)).then((code) => process.exit(code));
}
