import assert from "node:assert/strict";
import { test } from "node:test";
import { hashPayload, type SicClient, type SicReader, type TaskView } from "sic-escrow-mcp";
import {
  assertChainAllowed,
  createSicToolsFromClients,
  formatMicroUsdc,
  parseUsdc,
} from "../src/tools.js";
import { AuditTrail, verifyAuditTrail } from "../src/audit.js";
import { verifySubmission } from "../src/verification.js";

const POSTER = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as const;
const WORKER = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" as const;
const HASH = `0x${"ab".repeat(32)}` as const;
const SPEC = "Write a two-sentence status report on the SIC escrow.";
const RESULT = "SIC locks USDC until the poster accepts.";

function task(id: bigint, statusName: string): TaskView {
  return {
    id,
    poster: POSTER,
    worker: WORKER,
    amount: 25_000_000n,
    deadline: 1_800_000_000n,
    postedAt: 1_700_000_000n,
    submittedAt: statusName === "Submitted" ? 1_700_100_000n : 0n,
    feeBpsSnapshot: 50,
    status: statusName === "Open" ? 1 : statusName === "Submitted" ? 3 : 5,
    statusName,
    specHash: hashPayload(SPEC),
    resultHash: hashPayload(RESULT),
    disputeReasonHash: HASH,
  };
}

function mockReader(chainId = 31337, taskStatus = "Open"): SicReader {
  return {
    chainId,
    escrow: POSTER,
    usdc: WORKER,
    readConfig: async () => {
      throw new Error("not used");
    },
    readTask: async (id) => task(id, taskStatus),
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

function mockClient(calls: string[], taskStatus = "Submitted"): SicClient {
  const reader = mockReader(31337, taskStatus);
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
    ["sic_quote", "sic_list_tasks", "sic_read_task", "sic_verify_submission", "sic_audit_trail"],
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
  assert.equal(toolset.tools.length, 12);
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

const GOOD_EXPECTATIONS = {
  expectedPoster: POSTER,
  expectedWorker: WORKER,
  expectedAmountUsdc: "25",
  expectedDeadline: "1800000000",
  expectedSpec: SPEC,
  expectedResult: RESULT,
  evidenceUri: "https://example.invalid/evidence/1",
};

test("verification passes only with matching parties, amount and result hash", () => {
  const submitted = task(1n, "Submitted");
  const ok = verifySubmission(submitted, {
    expectedPoster: POSTER,
    expectedWorker: WORKER,
    expectedAmountMicro: 25_000_000n,
    expectedDeadline: 1_800_000_000n,
    expectedSpec: SPEC,
    expectedResult: RESULT,
  });
  assert.equal(ok.ok, true, ok.failures.join("; "));
  const wrongResult = verifySubmission(submitted, { expectedResult: "different result" });
  assert.equal(wrongResult.ok, false);
  assert.match(wrongResult.failures.join(" "), /result-hash-matches/);
  const noAnchor = verifySubmission(submitted, {});
  assert.equal(noAnchor.ok, false);
  assert.match(noAnchor.failures.join(" "), /evidence-anchor-present/);
  const notSubmitted = verifySubmission(task(1n, "Open"), { expectedResult: RESULT });
  assert.equal(notSubmitted.ok, false);
  assert.match(notSubmitted.failures.join(" "), /status-submitted/);
});

test("accept is blocked fail-closed on mismatch and sends nothing", async () => {
  const calls: string[] = [];
  const toolset = createSicToolsFromClients({
    reader: mockReader(31337, "Submitted"),
    client: mockClient(calls),
    mode: "write",
  });
  const blocked = JSON.parse(
    await toolNamed(toolset, "sic_accept_task").invoke({
      taskId: "1",
      ...GOOD_EXPECTATIONS,
      expectedResult: "tampered result",
    }),
  );
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.executed, false);
  assert.deepEqual(calls, [], "blocked accept must not call the signing client");
  const audit = toolset.auditTrail.records;
  assert.equal(audit.at(-1)?.decision, "rejected");
  assert.equal(toolset.auditTrail.verify().valid, true);
});

test("accept and finalize pay out only after verification passes", async () => {
  const calls: string[] = [];
  const toolset = createSicToolsFromClients({
    reader: mockReader(31337, "Submitted"),
    client: mockClient(calls),
    mode: "write",
  });
  const accepted = JSON.parse(
    await toolNamed(toolset, "sic_accept_task").invoke({ taskId: "1", ...GOOD_EXPECTATIONS }),
  );
  assert.equal(accepted.executed, true);
  assert.equal(accepted.txHash, HASH);
  const finalized = JSON.parse(
    await toolNamed(toolset, "sic_finalize_task").invoke({ taskId: "1", ...GOOD_EXPECTATIONS }),
  );
  assert.equal(finalized.executed, true);
  assert.deepEqual(calls, ["acceptTask", "finalizeTask"]);
  const decisions = toolset.auditTrail.records.map((r) => `${r.action}:${r.decision}`);
  assert.deepEqual(decisions, [
    "verifySubmission:verified",
    "acceptTask:executed",
    "verifySubmission:verified",
    "finalizeTask:executed",
  ]);
});

test("cancel and refund tools call the SDK and are audited", async () => {
  const calls: string[] = [];
  const toolset = createSicToolsFromClients({
    reader: mockReader(),
    client: mockClient(calls),
    mode: "write",
  });
  const cancelled = JSON.parse(await toolNamed(toolset, "sic_cancel_task").invoke({ taskId: "2" }));
  const refunded = JSON.parse(await toolNamed(toolset, "sic_refund_task").invoke({ taskId: "3" }));
  assert.equal(cancelled.txHash, HASH);
  assert.equal(refunded.txHash, HASH);
  assert.deepEqual(calls, ["cancelTask", "refundTask"]);
  assert.equal(toolset.auditTrail.verify().valid, true);
  assert.equal(toolset.auditTrail.records.length, 2);
});

test("dry-run payout still verifies, audits, and sends nothing", async () => {
  const calls: string[] = [];
  const toolset = createSicToolsFromClients({
    reader: mockReader(31337, "Submitted"),
    client: mockClient(calls),
    mode: "dry-run",
  });
  const out = JSON.parse(
    await toolNamed(toolset, "sic_accept_task").invoke({ taskId: "1", ...GOOD_EXPECTATIONS }),
  );
  assert.equal(out.dryRun, true);
  assert.deepEqual(calls, []);
  assert.deepEqual(
    toolset.auditTrail.records.map((r) => r.decision),
    ["verified", "dry-run"],
  );
});

test("audit trail detects tampering, deletion and reordering", () => {
  const trail = new AuditTrail();
  trail.append({ action: "verifySubmission", decision: "verified", taskId: "1", actorRole: "poster" });
  trail.append({ action: "acceptTask", decision: "executed", taskId: "1", actorRole: "poster" });
  trail.append({ action: "refundTask", decision: "executed", taskId: "2", actorRole: "poster" });
  assert.equal(trail.verify().valid, true);
  const exported = trail.exportJsonl();
  assert.equal(AuditTrail.fromJsonl(exported).headHash, trail.headHash);

  const tampered = trail.records;
  tampered[1].decision = "rejected";
  assert.equal(verifyAuditTrail(tampered).valid, false);
  assert.throws(() => new AuditTrail(tampered), /broken audit trail/);

  const deleted = trail.records.filter((r) => r.seq !== 2);
  assert.equal(verifyAuditTrail(deleted).valid, false);

  const reordered = trail.records;
  [reordered[0], reordered[1]] = [reordered[1], reordered[0]];
  assert.equal(verifyAuditTrail(reordered).valid, false);
});

test("verify and audit tools work read-only and record the decision", async () => {
  const toolset = createSicToolsFromClients({ reader: mockReader(31337, "Submitted") });
  const verification = JSON.parse(
    await toolNamed(toolset, "sic_verify_submission").invoke({
      taskId: "1",
      ...GOOD_EXPECTATIONS,
    }),
  );
  assert.equal(verification.ok, true);
  const audit = JSON.parse(await toolNamed(toolset, "sic_audit_trail").invoke({}));
  assert.equal(audit.valid, true);
  assert.equal(audit.checked, 1);
  assert.equal(audit.records[0].action, "verifySubmission");
});
