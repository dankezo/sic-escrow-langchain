# npm release verification

Verified 2026-12-25 14:15 Asia/Bangkok.

- Package: `sic-escrow-langchain`
- Registry version: `0.2.0`
- `dist-tags.latest`: `0.2.0`
- Maintainer: `dannyphan190`
- Install: `npm install sic-escrow-langchain`
- Package page: https://www.npmjs.com/package/sic-escrow-langchain

The staged placeholder `0.0.0-stage` remains in registry version
history, but it is not `latest`; `latest` resolves to `0.2.0`.

## Clean install smoke

Installed from the public registry into a clean directory outside this
repository, with these peer versions:

- `@langchain/core@1.5.7`
- `@openai/agents@0.25.0`
- `@modelcontextprotocol/sdk@1.32.3`
- `ai@7.1.20`

Imports passed for every public export:

- `sic-escrow-langchain`
- `sic-escrow-langchain/core`
- `sic-escrow-langchain/openai-agents`
- `sic-escrow-langchain/mcp`
- `sic-escrow-langchain/ai-sdk`
- `sic-escrow-langchain/plain`

The default toolset was `read-only` with exactly six tools:
`sic_quote`, `sic_list_tasks`, `sic_read_task`,
`sic_verify_submission`, `sic_preview_resolve`, and
`sic_audit_trail`. The plain adapter executed `sic_quote` for
25 USDC and returned fee `0.125` and worker net `24.875`.
No transaction was sent.
