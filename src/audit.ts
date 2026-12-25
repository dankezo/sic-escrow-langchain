import { createHash } from "node:crypto";

/**
 * Append-only, tamper-evident audit trail.
 *
 * Every record commits to the previous record's SHA-256 hash, so
 * editing, deleting or reordering any earlier record breaks
 * verification of every later record. This is tamper-evidence, not
 * tamper-proofing: persist the exported JSONL (or just the head hash)
 * somewhere the agent cannot rewrite for a stronger guarantee.
 *
 * Records never contain private keys, raw spec/result text or other
 * secrets. Callers pass digests and structured decision metadata only.
 */
export type AuditDecision =
  | "verified"
  | "rejected"
  | "executed"
  | "dry-run"
  | "failed";

export type AuditRecord = {
  seq: number;
  timestamp: string;
  action: string;
  decision: AuditDecision;
  taskId: string | null;
  actorRole: string;
  evidenceDigest: string | null;
  details: Record<string, unknown>;
  prevHash: string;
  hash: string;
};

export type AuditAppendInput = {
  action: string;
  decision: AuditDecision;
  taskId?: string | null;
  actorRole: string;
  evidenceDigest?: string | null;
  details?: Record<string, unknown>;
  timestamp?: string;
};

export const AUDIT_GENESIS_HASH = `0x${"0".repeat(64)}`;

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
}

export function auditRecordHash(record: Omit<AuditRecord, "hash">): string {
  return `0x${createHash("sha256").update(canonical(record)).digest("hex")}`;
}

export type AuditVerification = {
  valid: boolean;
  checked: number;
  headHash: string;
  errors: string[];
};

/** Verify sequence, previous-hash links and every record hash. */
export function verifyAuditTrail(records: readonly AuditRecord[]): AuditVerification {
  const errors: string[] = [];
  let prevHash = AUDIT_GENESIS_HASH;
  records.forEach((record, index) => {
    if (record.seq !== index + 1) {
      errors.push(`record ${index}: seq ${record.seq}, expected ${index + 1}`);
    }
    if (record.prevHash !== prevHash) {
      errors.push(`record ${record.seq}: prevHash does not match previous record hash`);
    }
    const { hash, ...unsigned } = record;
    if (auditRecordHash(unsigned) !== hash) {
      errors.push(`record ${record.seq}: hash mismatch (record was modified)`);
    }
    prevHash = record.hash;
  });
  return {
    valid: errors.length === 0,
    checked: records.length,
    headHash: records.at(-1)?.hash ?? AUDIT_GENESIS_HASH,
    errors,
  };
}

export class AuditTrail {
  readonly #records: AuditRecord[] = [];

  constructor(records: readonly AuditRecord[] = []) {
    const check = verifyAuditTrail(records);
    if (!check.valid) {
      throw new Error(`Refusing to extend a broken audit trail: ${check.errors.join("; ")}`);
    }
    this.#records.push(...records.map((r) => structuredClone(r)));
  }

  append(input: AuditAppendInput): AuditRecord {
    const unsigned: Omit<AuditRecord, "hash"> = {
      seq: this.#records.length + 1,
      timestamp: input.timestamp ?? new Date().toISOString(),
      action: input.action,
      decision: input.decision,
      taskId: input.taskId ?? null,
      actorRole: input.actorRole,
      evidenceDigest: input.evidenceDigest ?? null,
      details: structuredClone(input.details ?? {}),
      prevHash: this.headHash,
    };
    const record: AuditRecord = { ...unsigned, hash: auditRecordHash(unsigned) };
    this.#records.push(record);
    return structuredClone(record);
  }

  get records(): AuditRecord[] {
    return structuredClone(this.#records);
  }

  get headHash(): string {
    return this.#records.at(-1)?.hash ?? AUDIT_GENESIS_HASH;
  }

  verify(): AuditVerification {
    return verifyAuditTrail(this.#records);
  }

  /** One JSON object per line, ready to append to a file or log sink. */
  exportJsonl(): string {
    return this.#records.map((r) => JSON.stringify(r)).join("\n");
  }

  static fromJsonl(jsonl: string): AuditTrail {
    const records = jsonl
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as AuditRecord);
    return new AuditTrail(records);
  }
}
