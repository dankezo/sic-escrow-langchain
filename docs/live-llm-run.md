# Recorded live-LLM LangGraph run (2026-12-25)

Model: `nvidia/nemotron-3.5-lightning:free` via OpenRouter (free tier,
no paid model). Runtime: LangGraph `createReactAgent` with the poster
write tools against local Anvil (chain 31337, mock USDC + SICEscrow
deployed by the upstream DeployLocal flow). Setup (post/claim/submit)
was deterministic; the read -> verify -> accept -> audit decision was
driven by the model. Reproduce with `npm run demo:live` and
`LLM_API_KEY` / `LLM_MODEL` / `LLM_BASE_URL` set for any
OpenAI-compatible endpoint.

Earlier attempts the same day, for honesty: Groq free tier returned
403 from this network and the run timed out; several OpenRouter free
models were upstream rate-limited (429). The run below is the first
successful one, not a cherry-picked retry of a failing agent loop:
the agent called the four tools in the instructed order first try.

Transcript (redacted, truncated):

```text
setup: task 1 posted, claimed, submitted (deterministic)
live LLM: model=nvidia/nemotron-3.5-lightning:free baseURL=https://openrouter.ai/api/v1
tool_call sic_read_task {"taskId":"1"}
tool_result sic_read_task {"taskId":"1","poster":"0x90F7...","worker":"0x15d3...","amountUsdc":"25","status":"Submitted",...}
tool_call sic_verify_submission {"taskId":"1","expectedPoster":"0x90F7...","expectedWorker":"0x15d3...","expectedAmountUsdc":"25","expectedSpec":"Write a two-sentence status report on the SIC escrow.","expectedResult":"SIC locks USDC until the poster accepts. On acceptance the worker is paid minus a 0.50% fee."}
tool_result sic_verify_submission {"ok":true,"taskId":"1","status":"Submitted",...}
tool_call sic_accept_task {"taskId":"1", ...same expectations...}
tool_result sic_accept_task {"dryRun":false,"action":"acceptTask","taskId":"1","txHash":"0x596532a186c31e6fc8a6f0522c7c14dccf9add0ac012fc6f95b300311138cdc8","executed":true,...}
tool_call sic_audit_trail {}
tool_result sic_audit_trail {"valid":true,"checked":4,...}
assistant The SIC escrow task 1 is now Accepted after the poster's verification passed; verification ok = true. Acceptance tx 0x596532a1...cdc8, audit trail valid (4 records).
final: task 1 status=Accepted workerDelta=24.875 USDC auditValid=true auditRecords=4
LIVE LLM OK: LangGraph agent verified and accepted with exact balance assert.
```

Tx hashes are local Anvil hashes. Balances are exact: worker
+24.875 USDC on a 25 USDC task (0.50% fee).
