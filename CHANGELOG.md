# Changelog

## 0.3.2 - 2026-12-28

- Dependency audit fix: `sic-escrow-mcp` bumped to `^0.1.1` and
  root `overrides` pin its nested `zod` to `^4.6.7` (was 3.25.76,
  GHSA-mrhx-c7xc-m3w5 / CVE-2023-54404, high) and dev-only
  `domutils` to `^4.1.0`. Full-tree advisory count 7 -> 0
  (measured 2026-12-28 against the npm registry advisory data;
  consumer install of 0.3.1 showed exactly 1 high, the nested
  zod). The vulnerable path was not reachable through the
  upstream tools (scalar schemas only, no unbounded collections),
  but the advisory is removed, not argued away.
- Honest limit: npm `overrides` apply at the root only, so
  consumers of the published package still need the one-line
  override in the README until upstream `sic-escrow-mcp` ships
  zod >= 4.6.6. Verified on a clean 0.3.1 consumer install:
  adding the override takes audit 1 high -> 0, import intact.
- No code changes. Typecheck, 52/52 tests, build and the
  one-command Anvil demo (`DEMO OK`) re-verified after the bump.

## 0.3.1 - 2026-12-27

- Cumulative authorization budget `maxTotalUsdc` (+ optional
  `budgetLedgerPath` persistent hash-chained JSONL, `SpendBudget`
  export): post/fund and payout/resolve reserve before dispatch,
  commit only after settlement verifies, and stay uncertain -
  still counting against the cap and blocking re-sends of the same
  action+task - when sending throws or settlement is unverifiable.
  Operator reconciliation via `spendBudget.reconcile(...)`; tampered
  ledger files are refused. Counts each money-moving decision, so
  size it as an authorization budget, not wallet outflow.
- Digest-bound operator approvals: `confirmWrite` requests carry
  `approvalDigest` (SHA-256 over chain/escrow/action/role/task/
  amount/params + one-time nonce) and `expiresAt`; returning
  `{ approved: true, approvalDigest }` with a mismatched digest
  blocks the write. Boolean approvals keep working.
- Post-write settlement verification on every write: the task is
  re-read and `settlement: { verified, expectedStatus,
  actualStatus }` is returned and audited; mismatch is uncertain,
  never silent success.
- Canonical verification: `npm run verify` runs typecheck, the full
  suite, build and the Anvil demo, printing `SIC_VERIFY_PASS`.
  Demo now exercises the budget (75/100 committed, 0 uncertain)
  and digest-bound approvals with exact asserts.
- 52 behavior + adapter contract tests (was 31), including budget
  cap sequences, uncertain/retry blocking, ledger tamper refusal,
  settlement mismatch, and approval-digest mutation matrix.

## 0.3.0 - 2026-12-25

- LlamaIndex.TS adapter (`./llamaindex`, optional peer): real
  FunctionTools over the same safety-gated core; the Anvil demo
  worker now runs through it.
- Evidence manifest (`sic-evidence-manifest/v1`):
  `buildEvidenceManifest` / `verifyEvidenceManifest`, and
  `evidenceManifestJson` + `evidenceFiles` on verify/accept/finalize
  gate payout on chain/escrow/task/spec binding plus exact SHA-256
  and size of every delivered file (missing/extra/duplicate/unsafe
  path/altered file blocks, sends nothing).
- 31 behavior + adapter contract tests.
- Microsoft Agent Framework JS not claimed: official
  `@microsoft/agent-framework@0.0.1-beta` entry points at a missing
  `index.js` and does not import (checked 2026-12-25).

## 0.2.1 - 2026-12-25

- Role profiles: `roleProfile: "poster" | "worker" | "arbiter" |
  "read-only"` filters write tools at registration (least
  privilege). Omitting it keeps 0.2.0 behavior.
- Per-task spend cap `maxTaskUsdc` (exact BigInt micro-USDC) and
  operator approval hook `confirmWrite` with `confirmTimeoutMs`;
  both fail closed, send nothing on rejection, and audit it.
- Claim requires `Open`, submit requires `Assigned` + assigned
  worker signer (duplicate claim / wrong worker block fail-closed).
- Demo now runs two frameworks over one core (LangChain poster with
  approval checkpoints + plain function-calling worker + arbiter
  profile) and CI runs the Anvil demo on every push.
- Acceptance evidence manifest: docs/acceptance-evidence.md.
- 29 behavior + adapter contract tests.

## 0.2.0 - 2026-12-25

- Multi-framework adapters over one safety-gated core: LangChain /
  LangGraph (default export), OpenAI Agents SDK (`./openai-agents`),
  MCP server (`./mcp`), Vercel AI SDK (`./ai-sdk`), plain
  function calling (`./plain`), core descriptors (`./core`).
  Framework packages are optional peers.
- Dispute flow wrapped: `sic_assign_worker`, `sic_dispute_task`,
  `sic_preview_resolve`, `sic_resolve_dispute` with fail-closed
  status/actor gating (arbiter-only resolve, split previewed first).
  16 tools total: 6 read, 10 write.
- File-backed audit trail: `auditTrailPath` option and
  `AuditTrail.openFile()` load, verify and append JSONL; a tampered
  file is refused.
- Recorded live-LLM LangGraph run (free model) and Base Sepolia
  accept + dispute/resolve run; see docs/.
- zod 4.

## 0.1.0

- Initial preview: 12 LangChain tools, verification-before-payout,
  hash-chained audit trail, Anvil demo.
