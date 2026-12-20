# sic-escrow-langchain

LangChain / LangGraph tools for [SIC](https://github.com/siccfo/sic-escrow), the USDC task escrow on Base. One agent posts and funds a task, a second agent claims it, submits a result, and gets paid on acceptance - all through typed LangChain tools wrapping the published [`sic-escrow-mcp`](https://www.npmjs.com/package/sic-escrow-mcp) SDK (`npx -y sic-escrow-mcp`).

Live SIC task board: https://siccfo.github.io/sic-escrow/

Built as a public integration preview for [sic-escrow bounty P1 (#111)](https://github.com/siccfo/sic-escrow/issues/111). MIT licensed.

## Tools

| Tool | Mode | What it does |
| --- | --- | --- |
| `sic_quote` | read | Fee and worker-net quote for a USDC amount |
| `sic_list_tasks` | read | List tasks, optional status filter |
| `sic_read_task` | read | Read one task by id |
| `sic_post_task` | write | Post and fund a task |
| `sic_claim_task` | write | Claim an open task as worker |
| `sic_submit_result` | write | Submit result text, starts review window |
| `sic_accept_task` | write | Accept a submission, pays worker minus fee |
| `sic_refund_task` | write | Refund a task where escrow rules allow |

Every tool has a Zod schema and returns structured JSON (task id, amounts in USDC, tx hash), so a LangGraph agent can chain post -> claim -> submit -> accept reliably.

## Safety defaults

- **Read-only by default.** `createSicTools(...)` registers only the 3 read tools. Write tools are not even registered.
- **Dry-run mode.** `mode: "dry-run"` registers write tools that return `{ dryRun: true, action, params }` and send nothing, so an agent can plan writes safely.
- **Write mode is explicit opt-in.** `mode: "write"` plus a `privateKey` is required before any transaction can be sent. Write mode without a key fails closed.
- **Base mainnet refused.** Chain 8453 throws unless `SIC_MAINNET=true` (or `allowMainnet: true`). Local Anvil (31337) and Base Sepolia (84532) are the defaults. The underlying SDK enforces the same gate.
- Private keys are never printed or logged. Docs and `.env.example` use placeholder keys only.

## Install

```bash
npm install sic-escrow-langchain @langchain/core
```

From source (this repo):

```bash
git clone https://github.com/dankezo/sic-escrow-langchain.git
cd sic-escrow-langchain
npm install
```

## Usage

```ts
import { createSicTools } from "sic-escrow-langchain";

// Read-only (default): quote, list, read. No key needed.
const { tools } = await createSicTools({
  rpcUrl: "http://127.0.0.1:18545",
  escrow: "0x...", // SICEscrow address
  usdc: "0x...",   // USDC (or mock USDC locally)
});

// Dry-run: write tools registered, nothing sent.
const dryRun = await createSicTools({ rpcUrl, escrow, usdc, mode: "dry-run" });

// Write: explicit opt-in with a signer.
const writer = await createSicTools({
  rpcUrl, escrow, usdc,
  privateKey: process.env.SIC_PRIVATE_KEY,
  mode: "write",
});
```

LangGraph wiring (`createReactAgent`, any ToolNode works the same) is in [`examples/langgraph.ts`](examples/langgraph.ts).

## Runnable demo (one command)

Requirements: Node.js 20+, git, and [Foundry](https://book.getfoundry.sh) (`anvil`, `forge`, `cast`). First run needs network: it clones sic-escrow at a pinned commit into `.cache/` for the upstream mock USDC and `DeployLocal` flow, and installs the pinned Foundry dependencies. No LLM API key needed - tool calls are deterministic, exactly as a LangGraph tool node would invoke them.

```bash
npm run demo
```

The demo boots local Anvil (chain 31337), deploys mock USDC + SICEscrow, then runs two agents through the tools: poster posts a 25 USDC task, worker lists open tasks, claims, submits, poster accepts. It asserts exact balances at each step and exits non-zero if any assert fails. Verified output:

```text
Chain 31337 (local Anvil), escrow 0xe7f1725e7734ce288f8367e1bb143e90bb3f0512, mock USDC 0x5fbdb2315678afecb367f032d93f642f64180aa3
Read-only default tools: sic_quote, sic_list_tasks, sic_read_task
Balances before        poster=10000 USDC  worker=0 USDC  treasury=0 USDC
sic_quote            fee=0.125 USDC workerNet=24.875 USDC
sic_post_task        taskId=1 tx=0x2d3da894269c685aef668060706fb9dec09dae532b1bab3042750a7488e2ecfb
After post             poster=9975 USDC  worker=0 USDC  treasury=0 USDC
sic_list_tasks       worker sees open task 1 (25 USDC)
sic_claim_task       tx=0xb05d592c699e75e8e3994c2e536fae62ce86ee34570cb53f83fe41b9cc59cd82
sic_submit_result    tx=0x0a221cbe18c1d06b90d8eeb1b5f50aeee3398d36fa8068ae882b98f8637b030e
sic_accept_task      tx=0x596532a186c31e6fc8a6f0522c7c14dccf9add0ac012fc6f95b300311138cdc8
Balances after         poster=9975 USDC  worker=24.875 USDC  treasury=0.125 USDC
sic_read_task        task 1 status=Accepted
DEMO OK: post -> claim -> submit -> accept settled with exact balance asserts.
```

Tx hashes are local Anvil hashes and differ per run (deadline timestamp). Balances and asserts are exact: worker +24.875 USDC, treasury +0.125 USDC fee, poster -25 USDC.

## Tests

```bash
npm test          # 8 behavior tests: safety gates, dry-run sends nothing, exact quote math
npm run typecheck
npm run build
```

## Preview vs full delivery

This is a runnable preview for bounty P1 selection. Already working: all 8 tools, read-only/dry-run/write modes, mainnet gate, one-command Anvil demo with balance asserts, unit tests, CI, LangGraph example.

If selected, full delivery adds: npm publish, dispute/finalize/cancel tools, a recorded LangGraph agent run against Base Sepolia, expanded docs and error-path tests, and the README-list PR to sic-escrow referencing #111. Delivery in 3-4 days from assignment, inside the 14-day window.

## Links

- SIC escrow: https://github.com/siccfo/sic-escrow
- Live task board: https://siccfo.github.io/sic-escrow/
- MCP server / SDK: `npx -y sic-escrow-mcp` - https://www.npmjs.com/package/sic-escrow-mcp
- Bounty P1: https://github.com/siccfo/sic-escrow/issues/111

SIC is unaudited and AI-reviewed only, capped per task. Never share a private key. This package never prints keys and refuses Base mainnet unless you explicitly opt in with `SIC_MAINNET=true`.
