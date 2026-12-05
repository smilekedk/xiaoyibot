import { complete, modelRequestBody } from "./model.mjs";
import { outputLimit } from "../shared/output-limits.mjs";

const nonnegative = (n) => Number.isSafeInteger(n) && n >= 0;

// Optional admission control for a bounded run, not a user's model setting.
// Providers report usage after a response. Reserve conservatively before the
// POST and include concurrent/unknown requests instead of refunding them on
// timeout. UTF-8 bytes plus framing allowance are an upper estimate, not an
// exact provider tokenizer; an underestimated receipt faults the whole run.
export class ModelBudget {
  constructor(
    limit,
    { snapshot, reportedTokens = 0, persist = () => {} } = {},
  ) {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw Error("Invalid model budget");
    if (snapshot && snapshot.limit !== limit)
      throw Error("Cannot reset an existing run's budget");
    if (
      !nonnegative(reportedTokens) ||
      (snapshot &&
        (!nonnegative(snapshot.used) ||
          !Array.isArray(snapshot.pending) ||
          !Array.isArray(snapshot.reported) ||
          snapshot.reported.some((id) => typeof id !== "string" || !id) ||
          snapshot.pending.some(
            (r) =>
              !r ||
              typeof r.id !== "string" ||
              !r.id ||
              !nonnegative(r.input) ||
              !nonnegative(r.output) ||
              r.output < 1 ||
              !nonnegative(r.total) ||
              r.total !== r.input + r.output,
          ) ||
          new Set(snapshot.pending.map((r) => r.id)).size !==
            snapshot.pending.length ||
          snapshot.pending.some((r) => snapshot.reported.includes(r.id))))
    )
      throw Error("Invalid saved model budget; cannot safely resume");
    this.limit = limit;
    this.used = Math.max(reportedTokens, snapshot?.used || 0);
    this.pending = new Map((snapshot?.pending || []).map((r) => [r.id, r]));
    this.reported = new Set(snapshot?.reported || []);
    this.fault = snapshot?.fault || null;
    const accounted =
      this.used + [...this.pending.values()].reduce((n, r) => n + r.total, 0);
    if (!Number.isSafeInteger(accounted) || accounted > limit)
      this.fault = "budget_already_reserved";
    this.persist = persist;
  }
  snapshot() {
    return {
      limit: this.limit,
      used: this.used,
      pending: [...this.pending.values()],
      reported: [...this.reported],
      fault: this.fault,
    };
  }
  save() {
    try {
      const result = this.persist(this.snapshot());
      if (result?.then)
        throw Error("Model budget persistence must finish synchronously");
    } catch (error) {
      this.fault = "budget_persistence_failed";
      throw Object.assign(
        new Error(`Cannot persist model budget: ${error.message}`, {
          cause: error,
        }),
        { budgetReason: this.fault },
      );
    }
  }
  reserve(id, bot, messages, tools) {
    if (this.fault) return { allowed: false, reason: this.fault };
    if (typeof id !== "string" || !id) throw Error("Invalid model request ID");
    if (this.pending.has(id) || this.reported.has(id))
      throw Error("A model request ID cannot be reused");
    const held = [...this.pending.values()].reduce((n, r) => n + r.total, 0);
    const available = Math.max(0, this.limit - this.used - held);
    const input =
      Buffer.byteLength(
        JSON.stringify(modelRequestBody(bot, messages, tools)),
        "utf8",
      ) + 16_384;
    const configured = outputLimit(bot);
    if (
      configured != null &&
      (!Number.isSafeInteger(configured) || configured < 1)
    )
      throw Error("Invalid model output limit");
    const output = Math.min(
      configured == null ? available : configured,
      available - input,
    );
    if (
      !Number.isSafeInteger(output) ||
      output < Math.min(configured ?? 1024, 1024)
    )
      return {
        allowed: false,
        reason: "insufficient_request_reserve",
        available,
        input,
      };
    const reservation = { id, input, output, total: input + output };
    this.pending.set(id, reservation);
    this.save(); // Persistence failure prevents the caller from sending.
    return {
      allowed: true,
      reservation,
      bot: { ...bot, _requestOutputTokens: output },
    };
  }
  report(id, usage) {
    if (this.reported.has(id)) return;
    const reservation = this.pending.get(id);
    const input = usage?.prompt_tokens ?? usage?.input_tokens;
    const output = usage?.completion_tokens ?? usage?.output_tokens;
    if (
      !reservation ||
      !Number.isSafeInteger(input) ||
      input < 0 ||
      !Number.isSafeInteger(output) ||
      output < 0
    ) {
      this.fault = "unverifiable_usage";
      this.save();
      throw Error("Model usage cannot be reconciled; stop the bounded run");
    }
    this.used += input + output;
    this.pending.delete(id);
    this.reported.add(id);
    if (
      !Number.isSafeInteger(this.used) ||
      input + output > reservation.total ||
      this.used > this.limit
    )
      this.fault = "provider_usage_exceeded_reserve";
    this.save();
    if (this.fault)
      throw Error(
        "Provider usage exceeded its reservation; stop the bounded run",
      );
  }
}

// Keep the authoritative ledger in SQLite WAL, alongside task usage. Reading
// an exported JSON snapshot must not contend with replacing a live ledger on
// Windows. A revision check also prevents two restored instances from admitting
// requests against the same stale allowance. Commit finishes before dispatch.
export function storedModelBudget(
  store,
  runId,
  limit,
  { reportedTokens = 0 } = {},
) {
  if (typeof runId !== "string" || !runId) throw Error("Invalid budget run ID");
  const kind = "modelBudgets";
  const saved = store.get(kind, runId);
  if (
    saved &&
    (!Number.isSafeInteger(saved.revision) ||
      saved.revision < 1 ||
      !saved.budget)
  )
    throw Error("Invalid stored model budget; cannot safely resume");
  let revision = saved?.revision || 0;
  return new ModelBudget(limit, {
    snapshot: saved?.budget,
    reportedTokens,
    persist(budget) {
      store.transaction(() => {
        const current = store.get(kind, runId);
        if ((current?.revision || 0) !== revision)
          throw Error(
            "Model budget changed in another instance; stop this run",
          );
        store.put(kind, { id: runId, revision: revision + 1, budget });
      });
      revision++;
    },
  });
}

// Only requests still executing in this process can release capacity soon.
// Persisted/failed unknown reservations never enter this set and remain held.
const activeBudgets = new WeakMap();
function budgetActivity(budget) {
  let activity = activeBudgets.get(budget);
  if (!activity) {
    activity = { active: new Set(), waiters: new Set() };
    activeBudgets.set(budget, activity);
  }
  return activity;
}
function waitForBudget(activity, signal) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      activity.waiters.delete(wake);
      signal?.removeEventListener("abort", abort);
    };
    const wake = () => {
      cleanup();
      resolve();
    };
    const abort = () => {
      cleanup();
      reject(signal.reason || new DOMException("Aborted", "AbortError"));
    };
    if (signal?.aborted) return abort();
    activity.waiters.add(wake);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

// The same wrapper is used by the bounded acceptance runner and HTTP tests.
// Queue admission behind live requests instead of aborting those requests.
// Unknown usage stays reserved; this never retries a provider request or resets
// a budget. The caller's deadline/cancellation also applies while waiting.
export async function completeWithinBudget(
  budget,
  { id, bot, messages, tools, key, signal, onUsage, onReserved, onWaiting },
) {
  const activity = budgetActivity(budget);
  let admission;
  for (;;) {
    signal?.throwIfAborted();
    admission = budget.reserve(id, bot, messages, tools);
    if (admission.allowed) break;
    if (
      admission.reason === "insufficient_request_reserve" &&
      activity.active.size
    ) {
      onWaiting?.({ ...admission, activeRequests: activity.active.size });
      await waitForBudget(activity, signal);
      continue;
    }
    throw Object.assign(new Error("Model request blocked by the run budget"), {
      budgetReason: admission.reason,
    });
  }
  activity.active.add(id);
  try {
    onReserved?.(admission.reservation);
    let reported = false;
    const result = await complete(
      admission.bot,
      messages,
      tools,
      key,
      signal,
      (usage) => {
        reported = true;
        try {
          budget.report(id, usage);
        } finally {
          onUsage?.(usage);
        }
      },
    );
    if (!reported) budget.report(id, null);
    return result;
  } finally {
    activity.active.delete(id);
    for (const wake of [...activity.waiters]) wake();
  }
}
