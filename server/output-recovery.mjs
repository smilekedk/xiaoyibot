import { hash, Suspend } from "./runtime.mjs";
import {
  MAX_OUTPUT_RECOVERIES,
  outputLimit,
  outputMode,
} from "../shared/output-limits.mjs";

export class OutputRecovery {
  constructor(runtime) {
    this.runtime = runtime;
    this.store = runtime.store;
  }
  key(bot) {
    return hash({
      provider: bot.provider,
      baseUrl: bot.baseUrl,
      model: bot.model,
      connection: bot.modelConnectionId,
      reasoningEffort: bot.reasoningEffort,
      reasoningProtocol: bot.reasoningProtocol,
      extraBody: bot.extraBody,
      output: outputLimit(bot),
      outputMode: outputMode(bot),
      auto: bot.autoContinue !== false,
    });
  }
  state(task, bot) {
    return task.outputRecovery?.configuration === this.key(bot)
      ? task.outputRecovery
      : null;
  }
  request(task, bot) {
    const state = this.state(task, bot);
    if (state?.halted)
      throw new Suspend("paused", {
        pauseReason: state.pauseReason,
        error: state.error,
      });
    return {
      ...bot,
      _requestOutputTokens: state?.providerDefault ? null : outputLimit(bot),
    };
  }
  guidance(task, bot) {
    const state = this.state(task, bot);
    if (!state?.pending) return "";
    return `\n输出恢复要求：上一条回复未完成，其中所有工具调用都没有执行。正在第 ${state.attempts}/${MAX_OUTPUT_RECOVERIES} 次自动恢复。原始片段见 ${task.partialResponse?.ref || "任务历史"}，只供核对，不是已执行的回执。请依据当前目标、用户补充与已完成工具回执重新生成完整回复：每次最多一个完整工具调用，缩短说明；长文分节写入文件，每节完整闭合。不要拼接或执行半截 JSON，也不要重做已完成的发布、上传或文件写入。\n`;
  }
  interrupted(task, bot, requestBot, response) {
    task = this.store.get("tasks", task.id);
    const previous = this.state(task, bot) || {};
    const corrected = task.steering.length > 0;
    const canRecover =
      response._finishReason === "length" &&
      bot.autoContinue !== false &&
      (previous.attempts || 0) < MAX_OUTPUT_RECOVERIES;
    const usedLimit = outputLimit(requestBot);
    const error =
      response._finishReason !== "length"
        ? "服务商中断了本次模型响应，回复未完成，该响应中的工具调用均未执行。片段已保留，请核对服务商状态后继续。"
        : bot.autoContinue === false
          ? "模型达到单次输出 Token 上限，回复未完成，该响应中的工具调用均未执行。自动续接已关闭；片段已保留，可调整输出预算后继续。"
          : `已自动恢复 ${MAX_OUTPUT_RECOVERIES} 次，回复仍被长度限制截断，该响应中的工具调用均未执行。片段和先前成果已保留；请检查模型输出上限、服务商上下文容量，或补充要求分段处理后继续。`;
    const state = corrected
      ? null
      : {
          ...previous,
          configuration: this.key(bot),
          attempts: (previous.attempts || 0) + (canRecover ? 1 : 0),
          pending: canRecover,
          halted: !canRecover,
          ...(canRecover
            ? { error: null, pauseReason: null }
            : {
                error,
                pauseReason:
                  response._finishReason === "length"
                    ? "output_limit"
                    : "provider_interrupted",
              }),
        };
    // The recovery decision and the non-executable archive are durable together.
    task = this.runtime.contexts.interruptResponse(task.id, response, {
      outputRecovery: state,
    });
    if (response.content)
      this.store.message(
        task.conversationId,
        "assistant",
        `未完成回复：${response.content}`,
        {
          botId: task.botId,
          taskId: task.id,
          interim: true,
          partial: true,
        },
      );
    this.runtime.record("model_interrupted", task.id, {
      reason: response._finishReason,
      maxOutputTokens: usedLimit,
    });
    if (canRecover || corrected) {
      this.runtime.flow.notify(
        task,
        corrected
          ? "上一条回复未完成，片段已保留，正在按你的最新补充重新规划；未执行其中的工具指令。"
          : `回复达到长度限制，正在自动恢复（${state.attempts}/${MAX_OUTPUT_RECOVERIES}）。将按更短步骤生成完整回复；保留已有上下文和成果，不执行这次的半截指令。`,
        `output:${task.partialResponse.ref}`,
      );
      this.runtime.record("output_recovery_scheduled", task.id, {
        attempt: state?.attempts || 0,
        maxOutputTokens: usedLimit,
      });
      throw new Suspend("queued", {
        nextRunAt: Date.now() + 500,
        error: null,
        pauseReason: null,
        lastChatStatus: null,
      });
    }
    throw new Suspend("paused", { pauseReason: state.pauseReason, error });
  }
  rejected(task, bot, requestBot, error) {
    task = this.store.get("tasks", task.id);
    const state = this.state(task, bot);
    if (
      !error.outputLimitRejected ||
      outputMode(bot) !== "model" ||
      state?.providerDefault ||
      outputLimit(requestBot) == null ||
      task.status !== "running" ||
      task.steering.length
    )
      return;
    if ((state?.attempts || 0) >= MAX_OUTPUT_RECOVERIES) {
      const message =
        "服务商拒绝了模型输出预算，自动恢复次数已用完。已有记录和成果已保留；请按实际 API 通道调整输出设置后继续。";
      this.store.patch("tasks", task.id, {
        outputRecovery: {
          ...state,
          pending: false,
          halted: true,
          pauseReason: "output_limit",
          error: message,
        },
      });
      throw new Suspend("paused", {
        pauseReason: "output_limit",
        error: message,
      });
    }
    this.store.patch("tasks", task.id, {
      outputRecovery: {
        ...state,
        configuration: this.key(bot),
        attempts: (state?.attempts || 0) + 1,
        pending: true,
        providerDefault: true,
      },
    });
    this.runtime.flow.notify(
      task,
      "当前 API 通道拒绝了官方模型的输出上限，正在改用此通道的默认额度重试；软件不再附加固定的小额度。可在 Bot 设置中填写该通道实际支持的上限。",
      `output-fallback:${task.steps}`,
    );
    this.runtime.record("output_recovery_fallback", task.id, {
      maxOutputTokens: null,
    });
    throw new Suspend("queued", {
      nextRunAt: Date.now() + 500,
      error: null,
      pauseReason: null,
    });
  }
  completed(task, bot) {
    const state = this.state(this.store.get("tasks", task.id), bot);
    if (!state?.pending) return;
    this.store.patch("tasks", task.id, {
      outputRecovery: {
        ...state,
        attempts: 0,
        pending: false,
        halted: false,
      },
    });
  }
}
