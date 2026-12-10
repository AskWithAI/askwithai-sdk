# @askwithai/sdk

Call [AskWithAI](https://askwith.ai) Decision Runtimes from your app: a typed client, `createDecision`, a faux server for tests (`@askwithai/sdk/testing`), and the `askwithai` command.

## Install

```bash
pnpm add @askwithai/sdk
# or: npm install @askwithai/sdk
```

Node 22 or later.

## Quick example

```ts
import { AskWithAI, formatReceipt } from "@askwithai/sdk";

const askwithai = new AskWithAI({ apiKey: process.env.ASKWITHAI_API_KEY! });
const d = await askwithai.decide("acme/refund-check", { input: { amount: 42 }, idempotencyKey: orderId });
console.log(formatReceipt(d).join("\n")); // the plain-language summary, three steps, time and cost
```

The `askwithai` command covers the full Decision API — decisions, runtimes, versions, reviews,
learning, templates and privacy — plus a generic `askwithai call <method> <path>` and
`askwithai endpoints` that read the API's own live description, so they work against any
endpoint, including ones added after this package's last release. Run `askwithai help` for the
full list. Start with `askwithai init`, which reads your workspace and prints the next steps for the path you chose in the guided start; `askwithai clone <owner/runtime>` downloads a runtime package (`runtime.yaml` and test cases) into `./askwithai/` and installs `.agents/skills/<runtime>/SKILL.md` and the typed Code Mode MCP config (`/api/mcp/<owner>/<runtime>`); `askwithai skill add <owner/runtime>` installs a runtime's generated `SKILL.md` and typed Code Mode MCP config into `.agents/skills/<runtime>/`; `askwithai status <owner/runtime>` prints the runtime's Fast, Accurate and Improving scorecard; and `askwithai compare` tries fast and second-opinion model pairings on the same test cases.

Full documentation — the client's methods, typed decisions with `createDecision`, the faux test server, waiting for input requests, and the `askwithai` command — is published at [askwith.ai](https://askwith.ai).

## License

MIT, see [LICENSE](LICENSE).

## AskWithAI Packages (`@askwithai/sdk/pack`)

Build domain packs (bundles of starter runtime bundles, agent skills, CLI commands, coding-agent hooks, and outcome connectors) using `@askwithai/sdk/pack`:

```ts
import { defineCommand, definePack, mergeAgentHooks } from "@askwithai/sdk/pack";
```

List discovered packs in a repository and invoke pack commands:

```bash
askwithai packs list --json
askwithai <namespace> <command> --json
```

Wire a Decision Runtime into coding-agent guardrail hooks (Claude Code, Cursor, or Codex) with automatic override-to-outcome learning:

```bash
askwithai hook install acme/agent-action-safety --agent claude-code
askwithai hook status --agent all --json
askwithai hook outcome --last --label block --note "Should not touch production"
```
