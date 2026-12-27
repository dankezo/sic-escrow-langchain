import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Cumulative spend budget with reserve / commit / uncertain semantics.
 *
 * A per-task cap alone lets a prompt-injected agent drain a wallet in
 * many small tasks. This ledger caps total authorized exposure across
 * the whole toolset lifetime (and across restarts when file-backed):
 *
 * - reserve() before sending: exposure counts immediately, so two
 *   concurrent writes cannot both pass against the same headroom.
 * - commit() after the transaction is confirmed settled on-chain.
 * - markUncertain() when sending threw or settlement could not be
 *   verified: the transaction may still have landed, so the amount
 *   keeps counting against the cap and the same action+task cannot be
 *   re-sent until an operator reconciles it. Uncertain is never
 *   auto-released and never blindly retried.
 * - release() only for reservations that provably never sent
 *   (operator rejection before dispatch).
 *
 * File-backed ledgers are append-only JSONL with a SHA-256 hash chain
 * (same tamper-evidence model as the audit trail). Deleting or
 * rolling back the whole file resets state; anchor the head hash
 * externally for rollback resistance. Amounts are micro-USDC BigInt.
 */
export type BudgetReservationState = "reserved" | "committed" | "uncertain" | "released";

export type BudgetRecord = {
  seq: number;
  timestamp: string;
  reservationId: string;
  action: string;
  taskId: string | null;
  amountMicro: string;
  state: BudgetReservationState;
  prevHash: string;
  hash: string;
};

export type BudgetSnapshot = {
  maxTotalMicro: string;
  committedMicro: string;
  reservedMicro: string;
  uncertainMicro: string;
  exposureMicro: string;
  headroomMicro: string;
  reservations: number;
  headHash: string;
};

export const BUDGET_GENESIS_HASH = `0x${"0".repeat(64)}`;

function recordHash(record: Omit<BudgetRecord, "hash">): string {
  const canonical = [
    record.seq, record.timestamp, record.reservationId, record.action,
    record.taskId ?? "", record.amountMicro, record.state, record.prevHash,
  ].join("|");
  return `0x${createHash("sha256").update(canonical).digest("hex")}`;
}

export class SpendBudget {
  readonly #maxTotalMicro: bigint;
  readonly #filePath?: string;
  readonly #records: BudgetRecord[] = [];
  /** Latest state per reservation id. */
  readonly #latest = new Map<string, BudgetRecord>();

  constructor(maxTotalMicro: bigint, options: { filePath?: string } = {}) {
    if (maxTotalMicro <= 0n) throw new Error("maxTotalUsdc must be greater than zero.");
    this.#maxTotalMicro = maxTotalMicro;
    this.#filePath = options.filePath;
    if (options.filePath && existsSync(options.filePath)) {
      const lines = readFileSync(options.filePath, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
      let prevHash = BUDGET_GENESIS_HASH;
      lines.forEach((line, index) => {
        const record = JSON.parse(line) as BudgetRecord;
        if (record.seq !== index + 1 || record.prevHash !== prevHash) {
          throw new Error(`Refusing to extend a broken budget ledger at record ${index + 1}.`);
        }
        const { hash, ...unsigned } = record;
        if (recordHash(unsigned) !== hash) {
          throw new Error(`Refusing to extend a tampered budget ledger at record ${record.seq}.`);
        }
        prevHash = record.hash;
        this.#records.push(record);
        this.#latest.set(record.reservationId, record);
      });
    }
  }

  get maxTotalMicro(): bigint { return this.#maxTotalMicro; }
  get headHash(): string { return this.#records.at(-1)?.hash ?? BUDGET_GENESIS_HASH; }
  get records(): BudgetRecord[] { return structuredClone(this.#records); }

  #sum(state: BudgetReservationState): bigint {
    let total = 0n;
    for (const record of this.#latest.values()) {
      if (record.state === state) total += BigInt(record.amountMicro);
    }
    return total;
  }

  /** Committed + reserved + uncertain: everything that may have spent. */
  exposureMicro(): bigint {
    return this.#sum("committed") + this.#sum("reserved") + this.#sum("uncertain");
  }

  snapshot(): BudgetSnapshot {
    const exposure = this.exposureMicro();
    return {
      maxTotalMicro: this.#maxTotalMicro.toString(),
      committedMicro: this.#sum("committed").toString(),
      reservedMicro: this.#sum("reserved").toString(),
      uncertainMicro: this.#sum("uncertain").toString(),
      exposureMicro: exposure.toString(),
      headroomMicro: (this.#maxTotalMicro - exposure).toString(),
      reservations: this.#latest.size,
      headHash: this.headHash,
    };
  }

  /**
   * True when this exact action+task already has a committed or
   * uncertain reservation: re-sending could double-pay, so callers
   * must block until an operator reconciles.
   */
  hasBlockingReservation(action: string, taskId: string | null): boolean {
    if (taskId === null) return false;
    for (const record of this.#latest.values()) {
      if (record.action === action && record.taskId === taskId &&
          (record.state === "committed" || record.state === "uncertain" || record.state === "reserved")) {
        return true;
      }
    }
    return false;
  }

  /**
   * Reserve amountMicro against the cap. Returns the reservation id,
   * or null when it would exceed the cap (caller blocks fail-closed).
   */
  reserve(action: string, taskId: string | null, amountMicro: bigint): string | null {
    if (amountMicro <= 0n) throw new Error("Budget reservation amount must be positive.");
    if (this.exposureMicro() + amountMicro > this.#maxTotalMicro) return null;
    const reservationId = randomUUID();
    this.#append(reservationId, action, taskId, amountMicro, "reserved");
    return reservationId;
  }

  #transition(reservationId: string, state: BudgetReservationState): void {
    const current = this.#latest.get(reservationId);
    if (!current) throw new Error(`Unknown budget reservation ${reservationId}.`);
    if (current.state === state) return;
    if (current.state === "committed" || current.state === "released") {
      throw new Error(`Budget reservation already ${current.state}; cannot become ${state}.`);
    }
    this.#append(reservationId, current.action, current.taskId, BigInt(current.amountMicro), state);
  }

  commit(reservationId: string): void { this.#transition(reservationId, "committed"); }
  markUncertain(reservationId: string): void { this.#transition(reservationId, "uncertain"); }
  /** Only for reservations that provably never sent. */
  release(reservationId: string): void { this.#transition(reservationId, "released"); }

  /**
   * Operator reconciliation of an uncertain reservation after checking
   * the chain: "committed" if the transaction landed, "released" if
   * it provably did not.
   */
  reconcile(reservationId: string, outcome: "committed" | "released"): void {
    const current = this.#latest.get(reservationId);
    if (!current) throw new Error(`Unknown budget reservation ${reservationId}.`);
    if (current.state !== "uncertain" && current.state !== "reserved") {
      throw new Error(`Only uncertain/reserved reservations reconcile; this one is ${current.state}.`);
    }
    this.#append(reservationId, current.action, current.taskId, BigInt(current.amountMicro), outcome);
  }

  #append(reservationId: string, action: string, taskId: string | null, amountMicro: bigint, state: BudgetReservationState): void {
    const unsigned: Omit<BudgetRecord, "hash"> = {
      seq: this.#records.length + 1,
      timestamp: new Date().toISOString(),
      reservationId, action, taskId,
      amountMicro: amountMicro.toString(),
      state,
      prevHash: this.headHash,
    };
    const record: BudgetRecord = { ...unsigned, hash: recordHash(unsigned) };
    if (this.#filePath) {
      mkdirSync(dirname(this.#filePath), { recursive: true });
      appendFileSync(this.#filePath, `${JSON.stringify(record)}\n`, "utf8");
    }
    this.#records.push(record);
    this.#latest.set(reservationId, record);
  }
}
