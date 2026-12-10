import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "./cli";
import {
  definePack,
  discoverPacks,
  listManagedAgentHooks,
  mergeAgentHooks,
  mergeHookConfigObject,
  parsePackManifest,
  removeAgentHooks,
} from "./pack";

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "askwithai-pack-test-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("@askwithai/sdk/pack", () => {
  it("validates pack manifests and rejects bad versions or namespaces", () => {
    const ok = parsePackManifest({
      apiVersion: 1,
      namespace: "guardrails",
      runtimes: ["./runtimes/agent-action-safety"],
      commands: ["./dist/commands.js"],
    });
    expect(ok.namespace).toBe("guardrails");
    expect(() => parsePackManifest({ apiVersion: 2, namespace: "guardrails" })).toThrow(/apiVersion/);
    expect(() => parsePackManifest({ apiVersion: 1, namespace: "Bad_Name" })).toThrow(/namespace/);
    expect(definePack({ manifest: ok }).manifest.namespace).toBe("guardrails");
  });

  it("merges and removes managed hooks idempotently without clobbering unrelated hooks", () => {
    const existing = {
      permissions: { allow: ["Read"] },
      hooks: {
        PreToolUse: [
          { matcher: "Write", hooks: [{ type: "command" as const, command: "echo user-custom" }] },
        ],
      },
    };

    const withGuardrails = mergeHookConfigObject(existing, [
      { id: "askwithai:agent-guardrails", agent: "claude-code", event: "PreToolUse", matcher: "Bash|Edit", command: "askwithai-guardrails check" },
    ]);
    const withBoth = mergeHookConfigObject(withGuardrails, [
      { id: "pullup:preflight", agent: "claude-code", event: "PreToolUse", matcher: "Bash", command: "pullup preflight" },
    ]);
    // Re-installing guardrails replaces only its own entry.
    const reinstalled = mergeHookConfigObject(withBoth, [
      { id: "askwithai:agent-guardrails", agent: "claude-code", event: "PreToolUse", matcher: "Bash", command: "askwithai-guardrails check --v2" },
    ]);

    expect(reinstalled.permissions).toEqual({ allow: ["Read"] });
    expect(reinstalled.hooks?.PreToolUse).toHaveLength(3);
    expect(
      reinstalled.hooks?.PreToolUse?.map((e) =>
        "hooks" in e && Array.isArray(e.hooks) ? e.hooks[0]?.command : e.command,
      ),
    ).toEqual([
      "echo user-custom",
      "pullup preflight",
      "askwithai-guardrails check --v2",
    ]);

    const dir = tempDir();
    const res = mergeAgentHooks("claude-code", [
      { id: "askwithai:agent-guardrails", agent: "claude-code", event: "PreToolUse", matcher: "Bash", command: "guardrails" },
      { id: "pullup:watch", agent: "claude-code", event: "PostToolUse", matcher: "Bash", command: "pullup watch" },
    ], { cwd: dir });
    expect(res.installed).toBe(2);
    expect(listManagedAgentHooks("claude-code", { cwd: dir }).map((h) => h.id)).toEqual([
      "askwithai:agent-guardrails",
      "pullup:watch",
    ]);

    const removed = removeAgentHooks("claude-code", ["askwithai:agent-guardrails"], { cwd: dir });
    expect(removed.removed).toBe(1);
    expect(listManagedAgentHooks("claude-code", { cwd: dir }).map((h) => h.id)).toEqual(["pullup:watch"]);
    expect(JSON.parse(readFileSync(res.configPath, "utf8")).hooks.PreToolUse).toBeUndefined();
  });

  it("discovers packs from .askwithai/packages.json and node_modules and dispatches CLI commands", async () => {
    const dir = tempDir();
    const localPackDir = join(dir, "local-pack");
    mkdirSync(localPackDir, { recursive: true });
    writeFileSync(
      join(localPackDir, "package.json"),
      JSON.stringify({
        name: "@askwithai/pack-demo",
        version: "0.1.0",
        type: "module",
        askwithai: {
          apiVersion: 1,
          namespace: "demo",
          commands: ["./commands.mjs"],
        },
      }),
    );
    writeFileSync(
      join(localPackDir, "commands.mjs"),
      `export const commands = [{ name: "ping", description: "Say pong", run: (ctx) => { ctx.out(ctx.json ? JSON.stringify({ pong: true, arg: ctx.argv[0] ?? null }) : "pong"); return 0; } }];\n`,
    );

    mkdirSync(join(dir, ".askwithai"), { recursive: true });
    writeFileSync(join(dir, ".askwithai", "packages.json"), JSON.stringify({ packages: ["./local-pack"] }));

    const found = discoverPacks(dir);
    expect(found).toHaveLength(1);
    expect(found[0]!.manifest.namespace).toBe("demo");

    const listLines: string[] = [];
    const listCode = await run(["packs", "list", "--dir", dir, "--json"], {}, (l) => listLines.push(l));
    expect(listCode).toBe(0);
    expect(JSON.parse(listLines.join("\n")).data[0].name).toBe("@askwithai/pack-demo");

    const cmdLines: string[] = [];
    const cmdCode = await run(["demo", "ping", "hello", "--dir", dir, "--json"], {}, (l) => cmdLines.push(l));
    expect(cmdCode).toBe(0);
    expect(JSON.parse(cmdLines.join("\n"))).toEqual({ pong: true, arg: "hello" });
  });
});
