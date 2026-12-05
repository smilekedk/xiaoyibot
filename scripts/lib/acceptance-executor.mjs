import { randomUUID, createHash } from "node:crypto";
import {
  storedModelBudget,
  completeWithinBudget,
} from "../../server/model-budget.mjs";

// The same admission adapter is exercised by local HTTP fault rehearsals and
// real model runs. No business task or model result is supplied by the harness.
export function acceptanceExecutor(run, runtime, emit = () => {}) {
  const budget = storedModelBudget(
    run.store,
    run.spec.id,
    run.spec.limits.tokens,
  );
  const inflight = new Set();
  const sent = new Map();
  const note = (event, data) => {
    try {
      emit({ event, at: new Date().toISOString(), ...data });
    } catch {
      /* Diagnostics are secondary to SQLite. */
    }
  };
  const complete = async (bot, messages, schemas, key, signal, onUsage) => {
    const taskId = [...runtime.active.entries()].find(
      ([, v]) => v.controller.signal === signal,
    )?.[0];
    if (!taskId) {
      run.stop("untracked_request");
      throw Error("Untracked acceptance model request");
    }
    try {
      run.assertTree(runtime);
    } catch (error) {
      run.stop("run_identity_failed");
      throw error;
    }
    run.checkpoint(taskId);
    const combined = AbortSignal.any([signal, run.controller.signal]);
    const task = run.store.get("tasks", taskId),
      seen = sent.get(taskId) || new Set(),
      names = new Map();
    for (const m of task.protocol || [])
      for (const c of m.tool_calls || []) names.set(c.id, c.function?.name);
    const messageSizes = messages.map((m) => {
      const encoded = JSON.stringify(m),
        digest = createHash("sha256").update(encoded).digest("hex");
      const repeated = seen.has(digest);
      seen.add(digest);
      return {
        role: m.role,
        tool: names.get(m.tool_call_id),
        chars: encoded.length,
        reasoningChars: m.reasoning_content?.length || 0,
        argumentChars: (m.tool_calls || []).reduce(
          (n, c) => n + (c.function?.arguments?.length || 0),
          0,
        ),
        hash: digest,
        repeated,
      };
    });
    sent.set(taskId, seen);
    const call = {
      id: randomUUID(),
      taskId,
      model: bot.model,
      messageCount: messages.length,
      messageChars: JSON.stringify(messages).length,
      toolCount: schemas.length,
      phase: run.store.get("tasks", taskId)?.contextState?.requestProfile,
      kind: task.workContract?.kind || "coordinator",
      step: task.steps,
      messageSizes,
      schemaSizes: schemas.map((s) => ({
        name: s.function?.name,
        chars: JSON.stringify(s).length,
      })),
    };
    inflight.add(call.id);
    note("admission", call);
    try {
      const response = await completeWithinBudget(budget, {
        id: call.id,
        bot,
        messages,
        tools: schemas,
        key,
        signal: combined,
        onWaiting: (state) => note("budget-wait", { ...call, ...state }),
        onReserved: (reservation) => {
          note("start", { ...call, reservation });
          // Recheck after diagnostic I/O as well as budget waits: either can
          // outlive an independent watchdog stop while IPC remains queued.
          run.checkpoint(taskId);
        },
        onUsage: (usage) => {
          try {
            onUsage?.(usage);
          } catch (error) {
            run.stop("usage_record_failed");
            throw error;
          }
          note("usage", { id: call.id, taskId, usage });
        },
      });
      note("response", {
        id: call.id,
        taskId,
        contentChars: response.content?.length || 0,
        tools: response.tool_calls?.map((c) => c.function?.name) || [],
      });
      return response;
    } catch (error) {
      if (error.budgetReason || budget.fault)
        run.stop(error.budgetReason || budget.fault);
      note("request-error", {
        id: call.id,
        taskId,
        reason: error.budgetReason || error.name,
      });
      throw error;
    } finally {
      inflight.delete(call.id);
    }
  };
  return { complete, budget, inflight };
}
