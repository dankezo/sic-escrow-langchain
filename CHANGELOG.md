# Changelog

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
