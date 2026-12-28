# sic-escrow-langchain

Multi-framework agent tools for [SIC](https://github.com/siccfo/sic-escrow), the USDC task escrow on Base. One agent posts and funds a task, a second agent claims it, submits a result, and gets paid on acceptance - all through typed agent tools wrapping the published [`sic-escrow-mcp`](https://www.npmjs.com/package/sic-escrow-mcp) SDK (`npx -y sic-escrow-mcp`).

Live SIC task board: https://siccfo.github.io/sic-escrow/

Built as a public integration preview for [sic-escrow bounty P1 (#111)](https://github.com/siccfo/sic-escrow/issues/111). MIT licensed.

## Tools

| Tool | Mode | What it does |
| --- | --- | --- |
| `sic_quote` | read | Fee and worker-net quote for a USDC amount |
| `sic_list_tasks` | read | List tasks, optional status filter |
| `sic_read_task` | read | Read one task by id |
| `sic_verify_submission` | read | Fail-closed verification of a submitted task before payout |
| `sic_preview_resolve` | read | Preview a dispute split (worker net, fee, poster refund) |
| `sic_audit_trail` | read | Export + verify the hash-chained audit trail |
| `sic_post_task` | write | Post and fund a task |
| `sic_claim_task` | write | Claim an open task as worker |
| `sic_submit_result` | write | Submit result text, starts review window |
| `sic_accept_task` | write | Accept a submission, pays worker minus fee |
| `sic_refund_task` | write | Refund a task where escrow rules allow |
| `sic_cancel_task` | write | Cancel an unclaimed open task, full amount back |
| `sic_finalize_task` | write | Finalize after the review window, same verification gate as accept |
| `sic_assign_worker` | write | Assign a worker to an open task, poster only |
| `sic_dispute_task` | write | Open a dispute on a submitted task, poster or worker only |
| `sic_resolve_dispute` | write | Resolve a dispute as arbiter at a worker share in bps, split previewed first |

Every tool has a Zod schema and returns structured JSON (task id, amounts in USDC, tx hash), so an agent can chain post -> claim -> submit -> verify -> accept, or dispute -> preview -> resolve, reliably. 16 tools total: 6 read, 10 write.

## Frameworks

One safety-gated core (`createSicTools`: read-only default, dry-run,
mainnet gate, verification-before-payout, audit trail); every adapter
wraps the same handlers, so behavior cannot drift between frameworks.
Adapter packages are optional peers: install only the one you use.

| Framework | Import | Evidence |
| --- | --- | --- |
| LangChain / LangGraph | `sic-escrow-langchain` | Live-LLM LangGraph run, model `nvidia/nemotron-3.5-lightning:free`, read -> verify -> accept -> audit, exact balances ([docs/live-llm-run.md](docs/live-llm-run.md)) |
| OpenAI Agents SDK (TS) | `sic-escrow-langchain/openai-agents` | Contract tests: read-only list, dry-run 0 tx, blocked accept audited |
| MCP server | `sic-escrow-langchain/mcp` | Real MCP client over InMemoryTransport: list 16 tools, call quote, blocked accept |
| Vercel AI SDK | `sic-escrow-langchain/ai-sdk` | Contract tests: ToolSet execute quote, blocked accept sends nothing |
| LlamaIndex.TS | `sic-escrow-langchain/llamaindex` | Real FunctionTools; Anvil demo worker + contract tests (read-only list, quote, blocked accept) |
| Plain function calling | `sic-escrow-langchain/plain` | OpenAI-compatible tools array + executor, contract tests |
| Core descriptors | `sic-escrow-langchain/core` | Name/description/JSON Schema/invoke for custom runtimes |

```ts
import { createSicOpenAiAgentTools } from "sic-escrow-langchain/openai-agents";
const { tools } = await createSicOpenAiAgentTools({ rpcUrl, escrow, usdc }); // read-only default
// new Agent({ name: "poster", tools })
```

```ts
import { createSicMcpServer } from "sic-escrow-langchain/mcp";
const { server } = await createSicMcpServer({ rpcUrl, escrow, usdc });
// await server.connect(transport)
```

Not claimed: Coinbase AgentKit, Cloudflare Agents, Microsoft Agent
Framework and Google A2A have no dedicated adapter here yet. The AI
SDK adapter uses the tool shape Cloudflare Agents builds on, and the
plain adapter covers any OpenAI-compatible function-calling runtime,
but neither is presented as a tested AgentKit/Cloudflare integration.
Microsoft's official JavaScript package
(`@microsoft/agent-framework@0.0.1-beta`, checked 2026-12-25) does
not import: its package entry points at a missing `index.js`, so no
Microsoft adapter is claimed until that package is usable.

## Verification before payout

Payout actions (`sic_accept_task`, `sic_finalize_task`) never send a transaction blind. Dispute resolution is gated the same way: `sic_resolve_dispute` previews the exact split first and blocks fail-closed unless the task is `Disputed` and the signer is the on-chain arbiter; `sic_dispute_task` blocks unless the task is `Submitted` and the signer is poster or worker. They first re-read the task on-chain and verify, fail-closed:

- status is `Submitted`, poster/worker present, amount positive, result hash present, submitted at or before the deadline;
- every supplied expectation matches: `expectedPoster`, `expectedWorker`, `expectedAmountUsdc`, `expectedDeadline`;
- `expectedSpec` / `expectedResult` text is re-hashed with the SDK's `hashPayload` and compared to the on-chain `specHash` / `resultHash` (or compare `expectedResultHash` directly);
- an evidence anchor is required by default: no `expectedResult` and no `expectedResultHash` means no payout. `verificationPolicy: { requireEvidenceUri: true }` can also require an `evidenceUri`.

On any mismatch the tool returns `{ blocked: true, executed: false, verification: { failures: [...] } }` and sends nothing. `sic_verify_submission` runs the same checks read-only so an agent can pre-flight a payout.

## Evidence manifest before payout

For file deliverables, the worker can submit a canonical
`sic-evidence-manifest/v1` JSON as the result text
(`buildEvidenceManifest`): it binds chain id, escrow, task id and
spec hash to each delivered file's path, SHA-256 and byte size, so
`hashPayload(manifestJson)` is the on-chain `resultHash`. The poster
then passes `evidenceManifestJson` plus `evidenceFiles`
(`{path, content}`) to `sic_verify_submission`, `sic_accept_task` or
`sic_finalize_task`. Verification re-hashes every delivered file and
blocks payout fail-closed on a manifest bound to another
chain/escrow/task/spec, or on missing, extra, duplicated,
unsafe-pathed or altered files. This proves delivered bytes match
the submission; it is not a quality guarantee about the contents.

## Audit trail

Every verification decision and write action (executed, dry-run, failed) is appended to a tamper-evident, hash-chained audit trail: sequence, timestamp, action, decision, task id, actor role, evidence digest, structured details, previous hash, record hash (SHA-256 over canonical JSON). Raw spec/result text and keys are never recorded, only digests.

```ts
import { AuditTrail, verifyAuditTrail } from "sic-escrow-langchain";

const { tools, auditTrail } = await createSicTools({ rpcUrl, escrow, usdc, mode: "dry-run" });
// ... agent runs ...
const jsonl = auditTrail.exportJsonl();          // persist anywhere append-only
const restored = AuditTrail.fromJsonl(jsonl);    // throws if the chain is broken
// Or file-backed from the start: loads + verifies existing JSONL,
// appends every new record synchronously, refuses a tampered file.
const { auditTrail: fileTrail } = await createSicTools({ rpcUrl, escrow, usdc, auditTrailPath: "./sic-audit.jsonl" });
verifyAuditTrail(restored.records);              // { valid, checked, headHash, errors }
```

Editing, deleting or reordering any record breaks verification. This is tamper-evidence, not tamper-proofing: anchor the exported JSONL or head hash somewhere the agent cannot rewrite for a stronger guarantee. The `sic_audit_trail` tool exposes the same export + verification to the agent itself.

## Role profiles, spend cap, operator approval

Safety is enforced at tool registration and before sending, not by
prompt instructions:

- `roleProfile: "poster" | "worker" | "arbiter" | "read-only"`
  registers only that role's write tools (read tools always
  register). A worker agent never receives `sic_accept_task`; a
  poster never receives `sic_resolve_dispute`. Omitting the profile
  keeps the 0.2.0 behavior (all write tools in dry-run/write mode).
- `maxTaskUsdc: "25"` caps the per-task amount for post/fund,
  accept/finalize, assign, claim, submit, dispute and resolve.
  Above the cap the tool returns `{ blocked: true, executed: false }`,
  sends nothing, and audits the rejection. Amounts are parsed
  exactly to micro-USDC (BigInt), never float.
- `confirmWrite` is an operator approval checkpoint before every
  real write. The request carries an `approvalDigest`: SHA-256 over
  chain, escrow, action, role, task, amount, params and a one-time
  nonce, plus an expiry. Return `true` (legacy) or
  `{ approved: true, approvalDigest }`; a digest that does not match
  the exact write blocks it, so an approval cannot be replayed onto
  a mutated action. False, an error, a non-true result, or a timeout
  (`confirmTimeoutMs`, default 30000) all fail closed. Dry-run sends
  nothing, so it does not ask.
- `maxTotalUsdc: "100"` caps cumulative authorized value across the
  toolset, not just per task: post/fund and payout/resolve reserve
  against it before dispatch (concurrent writes cannot share the
  same headroom), commit only after the post-write status re-read
  verifies settlement, and stay **uncertain** - still counting, and
  blocking re-sends of the same action+task - when sending throws or
  settlement cannot be verified. Uncertain is never auto-released or
  blindly retried; an operator reconciles it against the chain via
  `toolset.spendBudget.reconcile(id, "committed" | "released")`.
  `budgetLedgerPath` persists the hash-chained ledger across
  restarts and refuses a tampered file. Note the cap counts each
  money-moving decision (funding a task and later accepting it both
  count), so size it as an authorization budget, not wallet outflow.
- Every write re-reads the task afterwards and returns
  `settlement: { verified, expectedStatus, actualStatus }`. A
  mismatch is reported as uncertain, never silent success.

```ts
const poster = await createSicTools({
  rpcUrl, escrow, usdc, privateKey, mode: "write",
  roleProfile: "poster",
  maxTaskUsdc: "25", maxTotalUsdc: "100",
  confirmWrite: async (req) => ({ approved: await askOperator(req), approvalDigest: req.approvalDigest }),
});
const worker = await createSicTools({
  rpcUrl, escrow, usdc, privateKey: workerKey, mode: "write",
  roleProfile: "worker", maxTaskUsdc: "25",
});
```

Claim and submit are also gated fail-closed: claim requires status
`Open` (duplicate claims block), submit requires status `Assigned`
and the assigned worker as signer.

## Safety defaults

- **Read-only by default.** `createSicTools(...)` registers only the 6 read tools. Write tools are not even registered.
- **No blind payouts.** Accept/finalize verify the submission fail-closed first (see above); a mismatch blocks the transaction entirely.
- **Dry-run mode.** `mode: "dry-run"` registers write tools that return `{ dryRun: true, action, params }` and send nothing, so an agent can plan writes safely.
- **Write mode is explicit opt-in.** `mode: "write"` plus a `privateKey` is required before any transaction can be sent. Write mode without a key fails closed.
- **Base mainnet refused.** Chain 8453 throws unless `SIC_MAINNET=true` (or `allowMainnet: true`). Local Anvil (31337) and Base Sepolia (84532) are the defaults. The underlying SDK enforces the same gate.
- Private keys are never printed or logged. Docs and `.env.example` use placeholder keys only.

## Install

```bash
npm install sic-escrow-langchain
# plus your framework, e.g. @langchain/core @langchain/langgraph, @openai/agents, @modelcontextprotocol/sdk, ai, or llamaindex
```

`0.3.1` is live on npm as `latest`; `0.3.2` (dependency audit fix,
see CHANGELOG) is staged in this repo. Registry and clean-install
verification: [docs/npm-release.md](docs/npm-release.md).

Audit note: upstream `sic-escrow-mcp` nests `zod@3.25.76`
(GHSA-mrhx-c7xc-m3w5, high). This repo pins it to `^4.6.7` via
`overrides` (full-tree advisories 7 -> 0). npm overrides apply at
the root only, so until upstream ships zod >= 4.6.6, consumers
should add the same override to their own `package.json`:

```json
"overrides": { "sic-escrow-mcp": { "zod": "^4.6.7" } }
```

Verified on a clean consumer install: audit 1 high -> 0.

From source (this repo):

```bash
git clone https://github.com/dankezo/sic-escrow-langchain.git
cd sic-escrow-langchain
npm install
```

## Usage

```ts
import { createSicTools } from "sic-escrow-langchain";

// Read-only (default): 6 read tools. No key needed.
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

From a clean clone, one command (dependencies install automatically
on first run; about 2 minutes with network, seconds once cached):

```bash
git clone https://github.com/dankezo/sic-escrow-langchain.git && cd sic-escrow-langchain && npm run demo
```

Already cloned: `npm run demo`. Local Anvil only (chain 31337, mock
USDC, public Anvil keys): no mainnet funds are locked or paid.

The demo boots local Anvil (chain 31337), deploys mock USDC + SICEscrow, then runs two frameworks over the same core: a LangChain poster (poster role profile, 25 USDC spend cap, operator approval checkpoint before funding and before accepting) posts a 25 USDC task; a LlamaIndex FunctionTool worker (worker role profile) lists open tasks, claims and submits; a tampered-result accept is blocked with nothing sent, then the verified accept settles. A second task goes dispute -> preview -> arbiter-profile resolve at 60% worker share (the poster toolset does not even register `sic_resolve_dispute`). It asserts exact balances at each step and exits non-zero if any assert fails. CI runs this exact command in the "Anvil demo" job on every push. Verified output (tx hashes abbreviated, they differ per run):

```text
Chain 31337 (local Anvil), escrow 0xe7f1725e7734ce288f8367e1bb143e90bb3f0512, mock USDC 0x5fbdb2315678afecb367f032d93f642f64180aa3
Read-only default tools: sic_quote, sic_list_tasks, sic_read_task, sic_verify_submission, sic_preview_resolve, sic_audit_trail
Balances before        poster=10000 USDC  worker=0 USDC  treasury=0 USDC
sic_quote            fee=0.125 USDC workerNet=24.875 USDC
operator approval    postTask task=new amount=25 USDC digest=0x... -> approved
sic_post_task        taskId=1 tx=0x...
After post             poster=9975 USDC  worker=0 USDC  treasury=0 USDC
sic_list_tasks       worker sees open task 1 (25 USDC)
sic_claim_task       tx=0x...
sic_submit_result    tx=0x...
sic_accept_task      BLOCKED on tampered result (result-hash-matches: ...)
operator approval    acceptTask task=1 amount=25 USDC digest=0x... -> approved
sic_accept_task      tx=0x... (verification passed)
sic_audit_trail      4 records, valid=true, head=0x...
Balances after         poster=9975 USDC  worker=24.875 USDC  treasury=0.125 USDC
sic_read_task        task 1 status=Accepted
sic_dispute_task     tx=0x... reasonHash=0x708e9e86ab8f3d7f...
sic_preview_resolve  workerNet=14.925 fee=0.075 posterRefund=10
sic_resolve_dispute  not registered for poster profile (least privilege)
sic_resolve_dispute  tx=0x... (arbiter, 6000 bps)
After resolve        poster=9960 USDC  worker=39.8 USDC  treasury=0.2 USDC
sic_read_task        task 2 status=Resolved
operator approvals   postTask, acceptTask, postTask, disputeTask
budget               committed=75 USDC uncertain=0 headroom=25 USDC (cap 100)
DEMO OK: LangChain poster + LlamaIndex worker + arbiter profile; accept and dispute/resolve settled with exact balance asserts.
```

Tx hashes are local Anvil hashes and differ per run (deadline timestamp). Balances and asserts are exact: worker +24.875 USDC, treasury +0.125 USDC fee, poster -25 USDC.

## Live-LLM and Base Sepolia evidence

- Live-LLM LangGraph run with a free model (`nvidia/nemotron-3.5-lightning:free`):
  the agent read the task, verified the submission, accepted, and
  exported a valid audit trail; worker +24.875 USDC exact.
  Transcript and failed-route notes: [docs/live-llm-run.md](docs/live-llm-run.md).
  Reproduce: `npm run demo:live` with `LLM_API_KEY`, `LLM_MODEL`,
  `LLM_BASE_URL` for any OpenAI-compatible endpoint.
- Base Sepolia (84532) run through the tools: fresh MockUSDC +
  SICEscrow-0.3.0 deployment, accept path and dispute/resolve path
  settled with exact balances, non-arbiter resolve blocked on-chain
  state. Tx links: [docs/base-sepolia-run.md](docs/base-sepolia-run.md).

## Tests

```bash
npm test          # 52 behavior + adapter contract tests
npm run verify    # canonical: typecheck + tests + build + Anvil demo, prints SIC_VERIFY_PASS
npm run typecheck
npm run build
```

## Preview vs full delivery

Working now: all 16 tools (including assign/dispute/resolve with
arbiter gating), verification-before-payout, hash-chained audit trail
with optional file persistence, read-only/dry-run/write modes,
role profiles, per-task spend cap, operator approval hook, mainnet
gate, one-command Anvil demo (two frameworks, accept +
dispute/resolve, exact balance asserts, also run in CI), recorded
live-LLM LangGraph run, Base Sepolia run, multi-framework adapters
(LangChain/LangGraph, OpenAI Agents, MCP, AI SDK, plain function
calling, LlamaIndex) over one core, evidence-manifest payout gate,
cumulative authorization budget with reserve/commit/uncertain
semantics and a persistent hash-chained ledger, digest-bound
one-time operator approvals, post-write settlement verification,
52 behavior + contract tests, canonical `npm run verify`, CI.

Acceptance checklist for bounty P1 (#111), mapped to evidence:
[docs/acceptance-evidence.md](docs/acceptance-evidence.md).

Known limits: no dedicated Coinbase AgentKit / Cloudflare Agents /
Microsoft Agent Framework / Google A2A adapter yet (see Frameworks);
the Sepolia run used MockUSDC on a fresh testnet deployment, not
Circle testnet USDC; the live-LLM run was against local Anvil, not
Sepolia. SIC itself is unaudited and AI-reviewed only.

## Links

- SIC escrow: https://github.com/siccfo/sic-escrow
- Live task board: https://siccfo.github.io/sic-escrow/
- MCP server / SDK: `npx -y sic-escrow-mcp` - https://www.npmjs.com/package/sic-escrow-mcp
- Bounty P1: https://github.com/siccfo/sic-escrow/issues/111

SIC is unaudited and AI-reviewed only, capped per task. Never share a private key. This package never prints keys and refuses Base mainnet unless you explicitly opt in with `SIC_MAINNET=true`.
