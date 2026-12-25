# Changelog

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
