# Acceptance evidence manifest - sic-escrow #111

Package: `sic-escrow-langchain@0.3.1`
Repository: https://github.com/dankezo/sic-escrow-langchain
npm: https://www.npmjs.com/package/sic-escrow-langchain
Issue: https://github.com/siccfo/sic-escrow/issues/111

Each row maps one acceptance requirement to evidence a maintainer can
re-check without trusting this document. Hashes are SHA-256 of the
evidence files in this repository at the 0.3.1 release commit.

| # | Requirement | Status | Evidence |
| --- | --- | --- | --- |
| 1 | Public MIT repository controlled by the builder, calling SIC through `sic-escrow-mcp` SDK | Done | Repo above, `LICENSE` (MIT), `sic-escrow-mcp` dependency in `package.json`, tools in `src/tools.ts` |
| 2 | One documented command runs a local Anvil demo: poster posts/funds, second agent claims, submits, gets paid on acceptance, output shows each step | Done | `npm run demo`; `examples/demo.ts` asserts exact balances (worker +24.875, treasury +0.125 on 25 USDC) and exits non-zero on mismatch. CI job "Anvil demo (accept + dispute/resolve)" runs the same command, green run: https://github.com/dankezo/sic-escrow-langchain/actions/runs/52088352809 (HEAD `bbcf1c0`, success). Re-run from a clean clone on 2026-12-28: `git clone ... && cd sic-escrow-langchain && npm run demo` exited 0 in 1m55s first run, printing post -> claim -> submit -> blocked tampered accept -> verified accept (worker 24.875, treasury 0.125) -> dispute/resolve, ending `DEMO OK` |
| 3 | README explains install/run and links SIC, the live task board, and `npx -y sic-escrow-mcp` | Done | `README.md` (Install, Usage, Runnable demo, Links) |
| 4 | Safe by default: read-only or dry-run unless writes are explicitly enabled | Done | Read-only default registers 6 read tools only; `mode: "dry-run"` sends nothing; `mode: "write"` needs a key. Role profiles (`poster`/`worker`/`arbiter`/`read-only`) filter write tools at registration; `maxTaskUsdc` cap and `confirmWrite` operator approval fail closed. Tests: `test/tools.test.ts` |
| 5 | Never prints private keys; placeholder keys only in docs | Done | Keys are options/env only, never logged; audit records digests, not spec/result text or keys. Demo uses public Anvil development keys on chain 31337 only and refuses other chains |
| 6 | Refuses Base mainnet unless `SIC_MAINNET=true` | Done | `assertChainAllowed` in `src/tools.ts`, re-checked above the SDK gate; test "mainnet gate refuses 8453 without explicit opt-in" |
| 7 | Short pull request to siccfo/sic-escrow adding the integration to the README list, referencing #111 | Done | https://github.com/siccfo/sic-escrow/pull/148 - adds one integrations row, no contract changes |
| 8 | Optional Base mainnet round trip of 1 USDC or less | Not claimed | No mainnet funds moved. Instead: Base Sepolia accept + dispute/resolve run with exact balances and tx links, `docs/base-sepolia-run.md` |

## Maintainer judging note (2026-12-28) mapping

- Real integration calling SIC through `sic-escrow-mcp`/SDK: yes,
  `sic-escrow-mcp` dependency (`^0.1.0`, resolves 0.1.1), imported in
  `src/tools.ts` / `src/verification.ts`; every tool handler calls the SDK.
- Public MIT repo controlled by the builder: this repo, `LICENSE` MIT.
- One documented command, full local Anvil flow, step output: yes,
  clean-clone command above; output shows each step and exact balances.
- Not README-only: PR #148 is the short README row; the runnable
  integration is this repo + npm package, CI runs the demo on every push.
- No self-claim on-chain, nothing locked/paid before selection: the
  demo is local Anvil mock USDC only; no mainnet task was posted,
  claimed, locked or paid for this entry.

## Extra evidence beyond the minimum

- Live-LLM LangGraph run (free model): read -> verify -> accept ->
  audit, worker +24.875 USDC exact. `docs/live-llm-run.md`,
  SHA-256 `025ca19fe73c5aa67d68ea9430d2a36485031fd6e7a6a54d8c48fc1f44d4efb8`.
- Base Sepolia (84532) accept + dispute/resolve, non-arbiter resolve
  blocked, exact final balances. `docs/base-sepolia-run.md`,
  SHA-256 `9207dd791fae2fb30d9981eddb47a532ee5327d9127233b578e3f9b60d300e3d`.
- npm registry + clean-install verification for every public export:
  `docs/npm-release.md`,
  SHA-256 `724164e88319d8a37398dffdf1bb6f916c07337f4d625e06d207c90418d04f32`
  (0.3.1 live as npm `latest`, MIT; clean install verified for all 7 exports).
- Two frameworks in one demo over the same core: LangChain poster
  (role profile + spend cap + operator approval before fund/accept)
  and LlamaIndex FunctionTool worker, plus an arbiter-profile toolset
  for dispute resolution. `examples/demo.ts`.
- Cumulative authorization budget (`maxTotalUsdc`, reserve/commit/
  uncertain, persistent hash-chained ledger), digest-bound one-time
  operator approvals, and post-write settlement verification with
  uncertain-state retry blocking (`src/budget.ts`, `src/tools.ts`).
- Canonical verification: `npm run verify` (typecheck + tests +
  build + Anvil demo) prints `SIC_VERIFY_PASS`.
- 52 behavior + adapter contract tests, including negative cases:
  duplicate claim, early accept, wrong-worker submit, second payout,
  cap exceeded, approval false/error/timeout. `npm test`.

## Known limits

- No dedicated Coinbase AgentKit / Cloudflare Agents / Microsoft
  Agent Framework / Google A2A adapter yet. Microsoft's official JS
  package `@microsoft/agent-framework@0.0.1-beta` does not import
  (entry points at a missing `index.js`, checked 2026-12-25), so it
  is not claimed.
- Sepolia run used MockUSDC on a fresh testnet deployment, not
  Circle testnet USDC. Live-LLM run was local Anvil, not Sepolia.
- SIC itself is unaudited and AI-reviewed only.
- LlamaIndex.TS adapter (`./llamaindex`) with real FunctionTools;
  Anvil demo worker runs through it. Evidence manifest
  (`sic-evidence-manifest/v1`) gates accept/finalize on
  chain/escrow/task/spec binding and exact SHA-256/size of every
  delivered file; altered/missing/extra/wrong-task cases block in
  tests with 0 tx sent.
