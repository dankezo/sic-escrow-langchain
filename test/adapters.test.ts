import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { hashPayload, type SicClient, type SicReader, type TaskView } from "sic-escrow-mcp";
import { createSicToolsFromClients, formatMicroUsdc } from "../src/tools.js";
import { describeSicTools } from "../src/core.js";
import { toOpenAiAgentTools } from "../src/adapters/openai-agents.js";
import { toAiSdkTools } from "../src/adapters/ai-sdk.js";
import { registerSicMcpTools } from "../src/adapters/mcp.js";
import { toPlainFunctionTools } from "../src/adapters/plain.js";

const POSTER = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as const;
const WORKER = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" as const;
const ARBITER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as const;
const HASH = `0x${"ab".repeat(32)}` as const;
const SPEC = "Write a two-sentence status report on the SIC escrow.";
const RESULT = "SIC locks USDC until the poster accepts.";

function task(id: bigint, statusName: string): TaskView {
  return {
    id, poster: POSTER, worker: WORKER, amount: 25_000_000n,
    deadline: 1_800_000_000n, postedAt: 1_700_000_000n, submittedAt: 1_700_100_000n,
    feeBpsSnapshot: 50, status: 3, statusName,
    specHash: hashPayload(SPEC), resultHash: hashPayload(RESULT), disputeReasonHash: HASH,
  };
}
function reader(status = "Submitted"): SicReader {
  return {
    chainId: 31337, escrow: POSTER, usdc: WORKER,
    readConfig: async () => ({
      chainId: 31337, usdc: WORKER, escrow: POSTER, feeRecipient: ARBITER, arbiter: ARBITER,
      feeBps: 50, maxFeeBps: 100, reviewWindow: 86400n, newTasksPaused: false, nextTaskId: 2n,
      totalEscrowed: 0n, version: "test", maxTaskAmount: 100_000_000n,
      maxTotalEscrowed: 1_000_000_000n, mainnetEnabled: false,
    }),
    readTask: async (id) => task(id, status),
    listTasks: async () => [task(1n, status)],
    balanceOf: async () => 0n, allowanceOf: async () => 0n,
    decimals: async () => 6, symbol: async () => "USDC",
    format: async (a) => formatMicroUsdc(a),
    quoteFee: async (a) => ({ fee: (a * 50n) / 10_000n, workerNet: a - (a * 50n) / 10_000n }),
    previewRelease: async () => ({ workerNet: 0n, fee: 0n, posterRefund: 0n }),
    previewResolve: async (_id, bps) => {
      const g = (25_000_000n * BigInt(bps)) / 10_000n; const fee = (g * 50n) / 10_000n;
      return { workerGross: g, fee, workerNet: g - fee, posterRefund: 25_000_000n - g };
    },
  };
}
function client(calls: string[], status = "Submitted"): SicClient {
  const tx = async (n: string) => { calls.push(n); return { hash: HASH }; };
  return {
    ...reader(status), account: POSTER,
    postTask: async () => { calls.push("postTask"); return { hash: HASH, taskId: 7n }; },
    postAndAssign: async () => ({ hash: HASH, taskId: 7n }),
    claimTask: () => tx("claimTask"), assignWorker: () => tx("assignWorker"),
    submitResult: () => tx("submitResult"), acceptTask: () => tx("acceptTask"),
    disputeTask: () => tx("disputeTask"), resolveDispute: () => tx("resolveDispute"),
    refundTask: () => tx("refundTask"), cancelTask: () => tx("cancelTask"),
    finalizeTask: () => tx("finalizeTask"),
  };
}
const READ_ONLY = ["sic_quote", "sic_list_tasks", "sic_read_task", "sic_verify_submission", "sic_preview_resolve", "sic_audit_trail"];
const TAMPERED_ACCEPT = {
  taskId: "1", expectedPoster: POSTER, expectedWorker: WORKER,
  expectedAmountUsdc: "25", expectedSpec: SPEC, expectedResult: "tampered",
};

test("core descriptors carry JSON schema and shared handlers", async () => {
  const toolset = createSicToolsFromClients({ reader: reader() });
  const descriptors = describeSicTools(toolset);
  assert.deepEqual(descriptors.map((d) => d.name), READ_ONLY);
  assert.equal((descriptors[0].parameters as { type?: string }).type, "object");
  const quote = JSON.parse(await descriptors[0].invoke({ amountUsdc: "25" }));
  assert.equal(quote.workerNetUsdc, "24.875");
});

test("OpenAI Agents adapter: read-only list, dry-run 0 tx, blocked accept audited", async () => {
  const readOnly = toOpenAiAgentTools(createSicToolsFromClients({ reader: reader() }));
  assert.deepEqual(readOnly.map((t) => t.name), READ_ONLY);
  const calls: string[] = [];
  const toolset = createSicToolsFromClients({ reader: reader(), client: client(calls), mode: "dry-run" });
  const tools = toOpenAiAgentTools(toolset);
  assert.equal(tools.length, 16);
  const accept = tools.find((t) => t.name === "sic_accept_task")!;
  const out = JSON.parse(String(await accept.invoke({} as never, JSON.stringify(TAMPERED_ACCEPT))));
  assert.equal(out.blocked, true);
  assert.deepEqual(calls, []);
  assert.equal(toolset.auditTrail.verify().valid, true);
});

test("AI SDK adapter: read-only list, execute quote, blocked accept sends nothing", async () => {
  const readOnly = toAiSdkTools(createSicToolsFromClients({ reader: reader() }));
  assert.deepEqual(Object.keys(readOnly), READ_ONLY);
  const calls: string[] = [];
  const toolset = createSicToolsFromClients({ reader: reader(), client: client(calls), mode: "write" });
  const tools = toAiSdkTools(toolset) as Record<string, { execute: (a: never, o: never) => Promise<unknown> }>;
  const quote = (await tools.sic_quote.execute({ amountUsdc: "25" } as never, {} as never)) as { workerNetUsdc: string };
  assert.equal(quote.workerNetUsdc, "24.875");
  const blocked = (await tools.sic_accept_task.execute(TAMPERED_ACCEPT as never, {} as never)) as { blocked: boolean };
  assert.equal(blocked.blocked, true);
  assert.deepEqual(calls, []);
});

test("plain function-calling adapter: tools array + executor, unknown tool throws", async () => {
  const calls: string[] = [];
  const toolset = createSicToolsFromClients({ reader: reader(), client: client(calls), mode: "dry-run" });
  const plain = toPlainFunctionTools(toolset);
  assert.equal(plain.tools.length, 16);
  assert.equal(plain.tools[0].type, "function");
  const out = JSON.parse(await plain.execute("sic_accept_task", TAMPERED_ACCEPT));
  assert.equal(out.blocked, true);
  assert.deepEqual(calls, []);
  await assert.rejects(() => plain.execute("nope", {}), /Unknown SIC tool/);
});

test("MCP adapter: real client lists tools, calls quote, blocked accept audited", async () => {
  const calls: string[] = [];
  const toolset = createSicToolsFromClients({ reader: reader(), client: client(calls), mode: "write" });
  const server = registerSicMcpTools(new McpServer({ name: "sic-test", version: "0.2.0" }), toolset);
  const mcpClient = new Client({ name: "sic-test-client", version: "0.2.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
  const listed = await mcpClient.listTools();
  assert.equal(listed.tools.length, 16);
  assert.ok(listed.tools.some((t) => t.name === "sic_resolve_dispute"));
  const quote = await mcpClient.callTool({ name: "sic_quote", arguments: { amountUsdc: "25" } });
  assert.match(JSON.stringify(quote.content), /24\.875/);
  const blocked = await mcpClient.callTool({ name: "sic_accept_task", arguments: TAMPERED_ACCEPT });
  assert.match(JSON.stringify(blocked.content), /blocked/);
  assert.deepEqual(calls, []);
  assert.equal(toolset.auditTrail.verify().valid, true);
  await mcpClient.close();
  await server.close();
});

import { toLlamaIndexTools } from "../src/adapters/llamaindex.js";
import { buildEvidenceManifest } from "../src/evidence-manifest.js";

test("LlamaIndex adapter: real FunctionTools, read-only list, quote + blocked accept", async () => {
  const readOnly = toLlamaIndexTools(createSicToolsFromClients({ reader: reader() }));
  assert.deepEqual(readOnly.map((t) => t.metadata.name), READ_ONLY);
  const calls: string[] = [];
  const toolset = createSicToolsFromClients({ reader: reader(), client: client(calls), mode: "write", roleProfile: "poster", maxTaskUsdc: "25", confirmWrite: async () => true });
  const tools = toLlamaIndexTools(toolset);
  assert.equal(tools.length, 13); // 6 read + 7 poster write
  const quote = JSON.parse(String(await tools.find((t) => t.metadata.name === "sic_quote")!.call({ amountUsdc: "25" })));
  assert.equal(quote.workerNetUsdc, "24.875");
  const blocked = JSON.parse(String(await tools.find((t) => t.metadata.name === "sic_accept_task")!.call(TAMPERED_ACCEPT)));
  assert.equal(blocked.blocked, true);
  assert.deepEqual(calls, []);
});

test("evidence manifest gates payout: exact files pass, altered/missing/extra/wrong-task block", async () => {
  const files = [
    { path: "report.md", content: "# Report\nSIC locks USDC.\n" },
    { path: "data/result.json", content: "{\"ok\":true}\n" },
  ];
  const { manifestJson } = buildEvidenceManifest(
    { chainId: 31337, escrow: POSTER, taskId: "1", specHash: hashPayload(SPEC) }, files,
  );
  // Reader whose on-chain resultHash is the manifest hash.
  const manifestReader = (): SicReader => {
    const base = reader();
    return { ...base, readTask: async (id) => ({ ...task(id, "Submitted"), resultHash: hashPayload(manifestJson) }) };
  };
  const calls: string[] = [];
  const toolset = createSicToolsFromClients({ reader: manifestReader(), client: client(calls), mode: "write" });
  const accept = toolset.tools.find((t) => t.name === "sic_accept_task")!;
  const base = { taskId: "1", expectedPoster: POSTER, expectedWorker: WORKER, expectedAmountUsdc: "25", expectedSpec: SPEC, evidenceManifestJson: manifestJson };
  const altered = JSON.parse(String(await accept.invoke({ ...base, evidenceFiles: [{ path: "report.md", content: "tampered" }, files[1]] })));
  assert.equal(altered.blocked, true);
  assert.match(altered.verification.failures.join(" "), /delivered-sha256:report\.md/);
  const missing = JSON.parse(String(await accept.invoke({ ...base, evidenceFiles: [files[0]] })));
  assert.equal(missing.blocked, true);
  const extra = JSON.parse(String(await accept.invoke({ ...base, evidenceFiles: [...files, { path: "extra.txt", content: "x" }] })));
  assert.equal(extra.blocked, true);
  assert.deepEqual(calls, []);
  const ok = JSON.parse(String(await accept.invoke({ ...base, evidenceFiles: files })));
  assert.equal(ok.executed, true);
  assert.deepEqual(calls, ["acceptTask"]);
  // Manifest bound to another task blocks even with exact files.
  const wrong = buildEvidenceManifest({ chainId: 31337, escrow: POSTER, taskId: "2", specHash: hashPayload(SPEC) }, files);
  const wrongReader = { ...manifestReader(), readTask: async (id: bigint) => ({ ...task(id, "Submitted"), resultHash: hashPayload(wrong.manifestJson) }) };
  const toolset2 = createSicToolsFromClients({ reader: wrongReader, client: client(calls), mode: "write" });
  const blocked2 = JSON.parse(String(await toolset2.tools.find((t) => t.name === "sic_accept_task")!.invoke({ ...base, evidenceManifestJson: wrong.manifestJson, evidenceFiles: files })));
  assert.equal(blocked2.blocked, true);
  assert.match(blocked2.verification.failures.join(" "), /manifest-task/);
});
