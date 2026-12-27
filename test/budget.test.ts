import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hashPayload, type SicClient, type SicReader, type TaskView } from "sic-escrow-mcp";
import { SpendBudget } from "../src/budget.js";
import { approvalDigestFor, createSicToolsFromClients, formatMicroUsdc } from "../src/tools.js";

const POSTER = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as const;
const WORKER = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" as const;
const ARBITER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as const;
const HASH = `0x${"cd".repeat(32)}` as const;
const SPEC = "spec";
const RESULT = "result";

/** Stateful mock: writes move the task status like the real contract. */
function harness(options: {
  failAccept?: boolean;
  stuckStatus?: boolean;
} = {}) {
  const state = { status: "Submitted", calls: [] as string[], nextId: 7n };
  const task = (id: bigint): TaskView => ({
    id, poster: POSTER, worker: WORKER, amount: 25_000_000n,
    deadline: 1_800_000_000n, postedAt: 1_700_000_000n,
    submittedAt: 1_700_100_000n, feeBpsSnapshot: 50,
    status: 3, statusName: state.status,
    specHash: hashPayload(SPEC), resultHash: hashPayload(RESULT),
    disputeReasonHash: HASH,
  });
  const reader: SicReader = {
    chainId: 31337, escrow: POSTER, usdc: WORKER,
    readConfig: async () => ({
      chainId: 31337, usdc: WORKER, escrow: POSTER, feeRecipient: ARBITER,
      arbiter: ARBITER, feeBps: 50, maxFeeBps: 100, reviewWindow: 86400n,
      newTasksPaused: false, nextTaskId: 3n, totalEscrowed: 0n,
      version: "test", maxTaskAmount: 100_000_000n,
      maxTotalEscrowed: 1_000_000_000n, mainnetEnabled: false,
    }),
    readTask: async (id) => task(id),
    listTasks: async () => [task(1n)],
    balanceOf: async () => 0n, allowanceOf: async () => 0n,
    decimals: async () => 6, symbol: async () => "USDC",
    format: async (a) => formatMicroUsdc(a),
    quoteFee: async (a) => ({ fee: (a * 50n) / 10_000n, workerNet: a - (a * 50n) / 10_000n }),
    previewRelease: async () => ({ workerNet: 0n, fee: 0n, posterRefund: 0n }),
    previewResolve: async (_id, bps) => {
      const g = (25_000_000n * BigInt(bps)) / 10_000n;
      const fee = (g * 50n) / 10_000n;
      return { workerGross: g, fee, workerNet: g - fee, posterRefund: 25_000_000n - g };
    },
  };
  const move = (name: string, status: string) => async () => {
    state.calls.push(name);
    if (!options.stuckStatus) state.status = status;
    return { hash: HASH };
  };
  const client: SicClient = {
    ...reader, account: POSTER,
    postTask: async () => {
      state.calls.push("postTask");
      if (!options.stuckStatus) state.status = "Open";
      return { hash: HASH, taskId: state.nextId++ };
    },
    postAndAssign: async () => ({ hash: HASH, taskId: 7n }),
    claimTask: move("claimTask", "Assigned"),
    assignWorker: move("assignWorker", "Assigned"),
    submitResult: move("submitResult", "Submitted"),
    acceptTask: async () => {
      state.calls.push("acceptTask");
      if (options.failAccept) throw new Error("rpc timeout after broadcast");
      if (!options.stuckStatus) state.status = "Accepted";
      return { hash: HASH };
    },
    disputeTask: move("disputeTask", "Disputed"),
    resolveDispute: move("resolveDispute", "Resolved"),
    refundTask: move("refundTask", "Refunded"),
    cancelTask: move("cancelTask", "Cancelled"),
    finalizeTask: move("finalizeTask", "Accepted"),
  };
  return { state, reader, client };
}

function toolNamed(toolset: ReturnType<typeof createSicToolsFromClients>, name: string) {
  const found = toolset.tools.find((t) => t.name === name);
  assert.ok(found, name);
  return found;
}
const parse = async (p: Promise<unknown>) => JSON.parse(String(await p));

// --- SpendBudget unit matrix ---
for (const [cap, amounts, expected] of [
  [100n, [60n, 40n], [true, true]],
  [100n, [60n, 41n], [true, false]],
  [100n, [100n, 1n], [true, false]],
  [50n, [25n, 25n, 25n], [true, true, false]],
  [10n, [11n], [false]],
] as const) {
  test(`budget cap ${cap} sequence ${amounts.join(",")}`, () => {
    const budget = new SpendBudget(cap);
    amounts.forEach((amount, i) => {
      const id = budget.reserve("postTask", null, amount);
      assert.equal(id !== null, expected[i]);
      if (id) budget.commit(id);
    });
    assert.ok(budget.exposureMicro() <= cap);
  });
}

test("uncertain keeps counting and blocks same action+task until reconcile", () => {
  const budget = new SpendBudget(100n);
  const id = budget.reserve("acceptTask", "1", 80n)!;
  budget.markUncertain(id);
  assert.equal(budget.exposureMicro(), 80n);
  assert.equal(budget.hasBlockingReservation("acceptTask", "1"), true);
  assert.equal(budget.reserve("postTask", null, 21n), null);
  budget.reconcile(id, "released");
  assert.equal(budget.exposureMicro(), 0n);
  assert.equal(budget.hasBlockingReservation("acceptTask", "1"), false);
});

test("released reservation frees headroom; committed is terminal", () => {
  const budget = new SpendBudget(100n);
  const a = budget.reserve("postTask", null, 90n)!;
  budget.release(a);
  const b = budget.reserve("postTask", null, 90n)!;
  budget.commit(b);
  assert.throws(() => budget.release(b), /already committed/);
  assert.throws(() => budget.reconcile(b, "released"), /Only uncertain/);
});

test("file-backed budget survives restart and refuses tampering", () => {
  const dir = mkdtempSync(join(tmpdir(), "sic-budget-"));
  const path = join(dir, "budget.jsonl");
  const first = new SpendBudget(100n, { filePath: path });
  const id = first.reserve("acceptTask", "9", 70n)!;
  first.markUncertain(id);
  const reopened = new SpendBudget(100n, { filePath: path });
  assert.equal(reopened.exposureMicro(), 70n);
  assert.equal(reopened.hasBlockingReservation("acceptTask", "9"), true);
  const lines = readFileSync(path, "utf8").trim().split("\n");
  const tampered = JSON.parse(lines[0]);
  tampered.amountMicro = "1";
  writeFileSync(path, `${JSON.stringify(tampered)}\n${lines[1]}\n`);
  assert.throws(() => new SpendBudget(100n, { filePath: path }), /tampered|broken/);
});

// --- Tool-level behavior ---
test("cumulative cap blocks second payout-sized post, sends nothing", async () => {
  const { state, reader, client } = harness();
  const toolset = createSicToolsFromClients({
    reader, client, mode: "write", roleProfile: "poster", maxTotalUsdc: "40",
  });
  const post = toolNamed(toolset, "sic_post_task");
  const first = await parse(post.invoke({ amountUsdc: "25", deadlineHours: 24, spec: SPEC }));
  assert.equal(first.settlement.verified, true);
  const second = await parse(post.invoke({ amountUsdc: "25", deadlineHours: 24, spec: SPEC }));
  assert.equal(second.blocked, true);
  assert.match(second.reason, /cumulative spend cap/);
  assert.deepEqual(state.calls, ["postTask"]);
  assert.equal(toolset.spendBudget!.snapshot().committedMicro, "25000000");
});

test("failed accept marks budget uncertain and blocks blind retry", async () => {
  const { state, reader, client } = harness({ failAccept: true });
  const toolset = createSicToolsFromClients({
    reader, client, mode: "write", roleProfile: "poster", maxTotalUsdc: "100",
  });
  const accept = toolNamed(toolset, "sic_accept_task");
  await assert.rejects(() => accept.invoke({ taskId: "1", expectedResult: RESULT }));
  assert.equal(toolset.spendBudget!.snapshot().uncertainMicro, "25000000");
  const retry = await parse(accept.invoke({ taskId: "1", expectedResult: RESULT }));
  assert.equal(retry.blocked, true);
  assert.match(retry.reason, /reconcile/);
  assert.deepEqual(state.calls, ["acceptTask"]); // retry sent nothing
});

test("settlement mismatch is flagged uncertain, never silent success", async () => {
  const { reader, client } = harness({ stuckStatus: true });
  const toolset = createSicToolsFromClients({
    reader, client, mode: "write", roleProfile: "poster", maxTotalUsdc: "100",
  });
  const out = await parse(toolNamed(toolset, "sic_accept_task")
    .invoke({ taskId: "1", expectedResult: RESULT }));
  assert.equal(out.settlement.verified, false);
  assert.equal(out.settlement.expectedStatus, "Accepted");
  assert.equal(toolset.spendBudget!.snapshot().uncertainMicro, "25000000");
});

test("verified accept commits budget and reports settlement", async () => {
  const { reader, client } = harness();
  const toolset = createSicToolsFromClients({
    reader, client, mode: "write", roleProfile: "poster", maxTotalUsdc: "100",
  });
  const out = await parse(toolNamed(toolset, "sic_accept_task")
    .invoke({ taskId: "1", expectedResult: RESULT }));
  assert.deepEqual(
    [out.settlement.verified, out.settlement.actualStatus], [true, "Accepted"]);
  assert.equal(toolset.spendBudget!.snapshot().committedMicro, "25000000");
  // Double-accept now blocked by budget guard before any second send.
  const again = await parse(toolNamed(toolset, "sic_accept_task")
    .invoke({ taskId: "1", expectedResult: RESULT }));
  assert.equal(again.blocked, true);
});

// --- Approval digest binding ---
const baseDescriptor = {
  chainId: 31337, escrow: POSTER, action: "acceptTask", actorRole: "poster",
  taskId: "1", amountUsdc: "25", params: { taskId: "1" },
};
for (const [label, mutated] of [
  ["action", { ...baseDescriptor, action: "finalizeTask" }],
  ["taskId", { ...baseDescriptor, taskId: "2" }],
  ["amount", { ...baseDescriptor, amountUsdc: "26" }],
  ["chain", { ...baseDescriptor, chainId: 84532 }],
  ["escrow", { ...baseDescriptor, escrow: WORKER }],
  ["role", { ...baseDescriptor, actorRole: "arbiter" }],
  ["params", { ...baseDescriptor, params: { taskId: "1", extra: true } }],
] as const) {
  test(`approval digest changes when ${label} mutates`, () => {
    assert.notEqual(approvalDigestFor(baseDescriptor), approvalDigestFor(mutated));
  });
}
test("approval digest is deterministic and key-order independent", () => {
  assert.equal(
    approvalDigestFor(baseDescriptor),
    approvalDigestFor({ ...baseDescriptor, params: { taskId: "1" } }),
  );
});

test("digest-bound approval: matching digest executes, replayed digest blocks", async () => {
  const okHarness = harness();
  const okSet = createSicToolsFromClients({
    reader: okHarness.reader, client: okHarness.client, mode: "write",
    roleProfile: "poster",
    confirmWrite: async (req) => ({ approved: true, approvalDigest: req.approvalDigest }),
  });
  const ok = await parse(toolNamed(okSet, "sic_accept_task")
    .invoke({ taskId: "1", expectedResult: RESULT }));
  assert.equal(ok.settlement.verified, true);

  const badHarness = harness();
  const badSet = createSicToolsFromClients({
    reader: badHarness.reader, client: badHarness.client, mode: "write",
    roleProfile: "poster", maxTotalUsdc: "100",
    confirmWrite: async () => ({ approved: true, approvalDigest: `0x${"00".repeat(32)}` }),
  });
  const bad = await parse(toolNamed(badSet, "sic_accept_task")
    .invoke({ taskId: "1", expectedResult: RESULT }));
  assert.equal(bad.blocked, true);
  assert.match(bad.reason, /digest does not match/);
  assert.deepEqual(badHarness.state.calls, []);
  // Rejected approval releases the reservation: headroom fully restored.
  assert.equal(badSet.spendBudget!.exposureMicro(), 0n);
});
