import { hashPayload, type TaskView } from "sic-escrow-mcp";
import {
  verifyEvidenceManifest,
  type EvidenceFileInput,
  type EvidenceManifestContext,
} from "./evidence-manifest.js";

/**
 * Fail-closed verification of a submitted SIC task before any payout
 * action (accept or finalize) is allowed to send a transaction.
 *
 * The on-chain task only stores hashes of the spec and result text.
 * Verification therefore re-hashes the expected spec/result text with
 * the SDK's own hashPayload and compares against the on-chain hashes,
 * alongside status, parties, amount and deadline expectations. Any
 * missing anchor or mismatch blocks the payout; there is no
 * "accept anyway" path in this layer.
 */
export type SubmissionExpectations = {
  expectedPoster?: string;
  expectedWorker?: string;
  /** Exact amount in micro-USDC. */
  expectedAmountMicro?: bigint;
  /** Exact deadline, unix seconds. */
  expectedDeadline?: bigint;
  /** Expected spec text; hashed and compared to on-chain specHash. */
  expectedSpec?: string;
  /** Expected result text; hashed and compared to on-chain resultHash. */
  expectedResult?: string;
  /** Expected on-chain resultHash (0x + 64 hex), alternative anchor. */
  expectedResultHash?: string;
  /** Off-chain evidence location, recorded in the audit trail. */
  evidenceUri?: string;
  /** Off-chain evidence digest (0x + 64 hex), recorded in audit. */
  evidenceDigest?: string;
  /** Canonical evidence manifest JSON submitted as the result text. */
  evidenceManifestJson?: string;
  /** Delivered file contents checked against the manifest. */
  evidenceFiles?: EvidenceFileInput[];
};

export type VerificationPolicy = {
  /**
   * Require an evidence anchor (expectedResult text or
   * expectedResultHash) before payout. Default true.
   */
  requireEvidenceAnchor?: boolean;
  /** Also require an evidenceUri. Default false. */
  requireEvidenceUri?: boolean;
};

export type VerificationCheck = {
  name: string;
  ok: boolean;
  detail: string;
};

export type VerificationResult = {
  ok: boolean;
  taskId: string;
  status: string;
  checks: VerificationCheck[];
  failures: string[];
  evidenceDigest: string | null;
};

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ZERO_HASH = `0x${"0".repeat(64)}`;
const HEX64 = /^0x[0-9a-fA-F]{64}$/;

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function verifySubmission(
  task: TaskView,
  expectations: SubmissionExpectations = {},
  policy: VerificationPolicy = {},
  manifestContext?: Omit<EvidenceManifestContext, "taskId" | "specHash">,
): VerificationResult {
  const checks: VerificationCheck[] = [];
  const check = (name: string, ok: boolean, detail: string) => {
    checks.push({ name, ok, detail });
  };

  check("status-submitted", task.statusName === "Submitted", `status is ${task.statusName}`);
  check("poster-present", !sameAddress(task.poster, ZERO_ADDRESS), `poster ${task.poster}`);
  check("worker-present", !sameAddress(task.worker, ZERO_ADDRESS), `worker ${task.worker}`);
  check("amount-positive", task.amount > 0n, `amountMicro ${task.amount.toString()}`);
  check(
    "result-hash-present",
    task.resultHash.toLowerCase() !== ZERO_HASH,
    `resultHash ${task.resultHash}`,
  );
  check(
    "submitted-before-deadline",
    task.submittedAt > 0n && task.submittedAt <= task.deadline,
    `submittedAt ${task.submittedAt.toString()}, deadline ${task.deadline.toString()}`,
  );

  if (expectations.expectedPoster !== undefined) {
    check(
      "poster-matches",
      sameAddress(task.poster, expectations.expectedPoster),
      `expected ${expectations.expectedPoster}, on-chain ${task.poster}`,
    );
  }
  if (expectations.expectedWorker !== undefined) {
    check(
      "worker-matches",
      sameAddress(task.worker, expectations.expectedWorker),
      `expected ${expectations.expectedWorker}, on-chain ${task.worker}`,
    );
  }
  if (expectations.expectedAmountMicro !== undefined) {
    check(
      "amount-matches",
      task.amount === expectations.expectedAmountMicro,
      `expected ${expectations.expectedAmountMicro.toString()}, on-chain ${task.amount.toString()}`,
    );
  }
  if (expectations.expectedDeadline !== undefined) {
    check(
      "deadline-matches",
      task.deadline === expectations.expectedDeadline,
      `expected ${expectations.expectedDeadline.toString()}, on-chain ${task.deadline.toString()}`,
    );
  }
  if (expectations.expectedSpec !== undefined) {
    const specHash = hashPayload(expectations.expectedSpec);
    check(
      "spec-hash-matches",
      specHash.toLowerCase() === task.specHash.toLowerCase(),
      `expected spec hash ${specHash}, on-chain ${task.specHash}`,
    );
  }

  const hasResultAnchor =
    expectations.expectedResult !== undefined || expectations.expectedResultHash !== undefined ||
    expectations.evidenceManifestJson !== undefined;
  if (expectations.expectedResult !== undefined) {
    const resultHash = hashPayload(expectations.expectedResult);
    check(
      "result-hash-matches",
      resultHash.toLowerCase() === task.resultHash.toLowerCase(),
      `expected result hash ${resultHash}, on-chain ${task.resultHash}`,
    );
  }
  if (expectations.expectedResultHash !== undefined) {
    check(
      "result-hash-format",
      HEX64.test(expectations.expectedResultHash),
      "expectedResultHash must be 0x + 64 hex characters",
    );
    check(
      "result-hash-matches",
      expectations.expectedResultHash.toLowerCase() === task.resultHash.toLowerCase(),
      `expected ${expectations.expectedResultHash}, on-chain ${task.resultHash}`,
    );
  }
  if (policy.requireEvidenceAnchor !== false) {
    check(
      "evidence-anchor-present",
      hasResultAnchor,
      hasResultAnchor
        ? "expected result anchor supplied"
        : "supply expectedResult, expectedResultHash or evidenceManifestJson before payout",
    );
  }
  if (policy.requireEvidenceUri) {
    check(
      "evidence-uri-present",
      Boolean(expectations.evidenceUri?.trim()),
      expectations.evidenceUri ? `evidenceUri ${expectations.evidenceUri}` : "evidenceUri missing",
    );
  }
  if (expectations.evidenceManifestJson !== undefined) {
    const manifestHash = hashPayload(expectations.evidenceManifestJson);
    check(
      "evidence-manifest-result-hash",
      manifestHash.toLowerCase() === task.resultHash.toLowerCase(),
      `manifest hash ${manifestHash}, on-chain ${task.resultHash}`,
    );
    if (!manifestContext) {
      check("evidence-manifest-context", false, "chain/escrow context required for manifest verification");
    } else if (!expectations.evidenceFiles) {
      check("evidence-files-present", false, "delivered evidenceFiles required with evidenceManifestJson");
    } else {
      const manifest = verifyEvidenceManifest(expectations.evidenceManifestJson, expectations.evidenceFiles, {
        ...manifestContext,
        taskId: task.id.toString(),
        specHash: task.specHash,
      });
      for (const c of manifest.checks) check(c.name, c.ok, c.detail);
    }
  } else if (expectations.evidenceFiles !== undefined) {
    check("evidence-manifest-present", false, "evidenceManifestJson required with evidenceFiles");
  }
  if (expectations.evidenceDigest !== undefined) {
    check(
      "evidence-digest-format",
      HEX64.test(expectations.evidenceDigest),
      "evidenceDigest must be 0x + 64 hex characters",
    );
  }

  const failures = checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`);
  return {
    ok: failures.length === 0,
    taskId: task.id.toString(),
    status: task.statusName,
    checks,
    failures,
    evidenceDigest:
      expectations.evidenceDigest?.toLowerCase() ?? task.resultHash.toLowerCase(),
  };
}
