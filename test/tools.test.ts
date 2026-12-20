import assert from "node:assert/strict";
import { test } from "node:test";
import type { SicClient, SicReader, TaskView } from "sic-escrow-mcp";
import {
  assertChainAllowed,
  createSicToolsFromClients,
  formatMicroUsdc,
  parseUsdc,
} from "../src/tools.js";

const POSTER = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as const;
const WORKER = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" as const;
const HASH = `0x${"ab".repeat(32)}` as const;

function task(id: bigint, statusName: string): TaskView {
  return {
    id,
    poster: POSTER,
    worker: WORKER,
    amount: 25_000_000n,
    deadline: 1_800_000_000n,
    postedAt: 1_700_000_000n,
    submittedAt: 0n,
    feeBpsSnapshot: 50,
    status: statusName === "Open" ? 1 : 5,
    statusName,
    specHash: HASH,
    resultHash: HASH,
    disputeReasonHash: HASH,
  };
}

function mockReader(chainId = 31337): SicReader {
  return {
    chainId,
    escrow: POSTER,
    usdc: WORKER,
    readConfig: async () => {
      throw new Error("not used");
    },
    readTask: async (id) => task(id, "Open"),
    listTasks: async () => [task(1n, "Open"), task(2n, "Accepted")],
    balanceOf: async () => 0n,
    allowanceOf: async () => 0n,
    decimals: async () => 6,
    symbol: async () => "USDC",
    format: async (amount) => formatMicroUsdc(amount),
    // 0.50% fee, matching the deployed SIC config.
    quoteFee: async (amount) => {
      const fee = (amount * 50n) / 10_000n;
      return { fee, workerNet: amount - fee };
    },
    previewRelease: async () => ({ workerNet: 0n, fee: 0n, posterRefund: 0n }),
    previewResolve: async () => ({ workerNet: 0n, fee: 0n, posterRefund: 0n, workerGross: 0n }),
  };
}

function mockClient(calls: string[]): SicClient {
  const reader = mockReader();
  const tx = async (name: string) => {
    calls.push(name);
    return { hash: HASH };
  };
  return {
    ...reader,
    account: POSTER,
    postTask: async () => {
      calls.push("postTask");
      return { hash: HASH, taskId: 7n };
    },
    postAndAssign: async () => ({ hash: HASH, taskId: 7n }),
    claimTask: () => tx("claimTask"),
    assignWorker: () => tx("assignWorker"),
    submitResult: () => tx("submitResult"),
    acceptTask: () => tx("acceptTask"),
    disputeTask: () => tx("disputeTask"),
    resolveDispute: () => tx("resolveDispute"),
    refundTask: () => tx("refundTask"),
    cancelTask: () => tx("cancelTask"),
    finalizeTask: () => tx("finalizeTask"),
  };
}

function toolNamed(toolset: ReturnType<typeof createSicToolsFromClients>, name: string) {
  const found = toolset.tools.find((t) => t.name === name);
  assert.ok(found, `tool ${name} must be registered`);
  return found;
}

test("parseUsdc parses exact decimals and rejects junk", () => {
  assert.equal(parseUsdc("25"), 25_000_000n);
  assert.equal(parseUsdc("24.875"), 24_875_000n);
  assert.equal(parseUsdc("0.000001"), 1n);
  assert.throws(() => parseUsdc("0"), /greater than zero/);
  assert.throws(() => parseUsdc("-5"), /Invalid USDC amount/);
  assert.throws(() => parseUsdc("1.1234567"), /Invalid USDC amount/);
  assert.throws(() => parseUsdc("abc"), /Invalid USDC amount/);
  assert.equal(formatMicroUsdc(24_875_000n), "24.875");
  assert.equal(formatMicroUsdc(25_000_000n), "25");
});

test("mainnet gate refuses 8453 without explicit opt-in", () => {
  assert.throws(() => assertChainAllowed(8453, false), /Refusing Base mainnet/);
  assert.doesNotThrow(() => assertChainAllowed(8453, true));
  assert.doesNotThrow(() => assertChainAllowed(31337, false));
  assert.doesNotThrow(() => assertChainAllowed(84532, false));
  assert.throws(
    () => createSicToolsFromClients({ reader: mockReader(8453), allowMainnet: false }),
    /Refusing Base mainnet/,
  );
});

test("read-only is the default and registers no write tools", () => {
  const toolset = createSicToolsFromClients({ reader: mockReader() });
  assert.equal(toolset.mode, "read-only");
  assert.deepEqual(
    toolset.tools.map((t) => t.name),
    ["sic_quote", "sic_list_tasks", "sic_read_task"],
  );
});

test("quote returns exact fee math as structured JSON", async () => {
  const toolset = createSicToolsFromClients({ reader: mockReader() });
  const out = JSON.parse(await toolNamed(toolset, "sic_quote").invoke({ amountUsdc: "25" }));
  assert.deepEqual(out, { amountUsdc: "25", feeUsdc: "0.125", workerNetUsdc: "24.875" });
});

test("list_tasks filters by status", async () => {
  const toolset = createSicToolsFromClients({ reader: mockReader() });
  const all = JSON.parse(await toolNamed(toolset, "sic_list_tasks").invoke({}));
  assert.equal(all.count, 2);
  const open = JSON.parse(await toolNamed(toolset, "sic_list_tasks").invoke({ status: "Open" }));
  assert.equal(open.count, 1);
  assert.equal(open.tasks[0].taskId, "1");
  assert.equal(open.tasks[0].amountUsdc, "25");
});

test("dry-run registers write tools but sends nothing", async () => {
  const calls: string[] = [];
  const toolset = createSicToolsFromClients({
    reader: mockReader(),
    client: mockClient(calls),
    mode: "dry-run",
  });
  assert.equal(toolset.tools.length, 8);
  const out = JSON.parse(
    await toolNamed(toolset, "sic_post_task").invoke({
      amountUsdc: "25",
      deadlineHours: 24,
      spec: "Write a report",
    }),
  );
  assert.equal(out.dryRun, true);
  assert.equal(out.action, "postTask");
  assert.deepEqual(calls, [], "dry-run must not call the signing client");
});

test("write mode calls the SDK client and returns tx hash", async () => {
  const calls: string[] = [];
  const toolset = createSicToolsFromClients({
    reader: mockReader(),
    client: mockClient(calls),
    mode: "write",
  });
  const posted = JSON.parse(
    await toolNamed(toolset, "sic_post_task").invoke({
      amountUsdc: "25",
      deadlineHours: 24,
      spec: "Write a report",
    }),
  );
  assert.equal(posted.dryRun, false);
  assert.equal(posted.taskId, "7");
  assert.equal(posted.txHash, HASH);
  const claimed = JSON.parse(await toolNamed(toolset, "sic_claim_task").invoke({ taskId: "7" }));
  assert.equal(claimed.txHash, HASH);
  assert.deepEqual(calls, ["postTask", "claimTask"]);
});

test("write mode without a signing client fails closed", () => {
  assert.throws(
    () => createSicToolsFromClients({ reader: mockReader(), mode: "write" }),
    /requires a signing client/,
  );
});
