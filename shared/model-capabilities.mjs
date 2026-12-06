export const MODEL_CAPABILITIES = {
  general: "日常问答",
  planning: "规划与协作",
  writing: "写作",
  translation: "翻译",
  review: "审核与核查",
  coding: "软件开发",
  research: "资料研究",
};
export const COMPLEXITIES = ["未评估", "轻量", "常规", "复杂"];

export function replacementModel(models, bot) {
  const available = models.filter(
    (model) => model.available && model.connectionId !== bot.modelConnectionId,
  );
  const visual = bot.vision ? available.filter((model) => model.vision) : [];
  const choices = visual.length ? visual : available;
  return (
    choices.find((m) => m.provider === bot.provider && m.model === bot.model) ||
    choices.find((m) => m.model === bot.model) ||
    choices.find((m) => m.provider === bot.provider) ||
    choices[0]
  );
}

export function capabilitySettings(input, existing = {}) {
  const capabilities = input.capabilities ?? existing.capabilities ?? [];
  const maxComplexity = input.maxComplexity ?? existing.maxComplexity ?? 0;
  const costTier = input.costTier ?? existing.costTier ?? 0;
  const toolSupport = input.toolSupport ?? existing.toolSupport ?? "unknown";
  if (
    !Array.isArray(capabilities) ||
    capabilities.length > 7 ||
    capabilities.some((c) => !Object.hasOwn(MODEL_CAPABILITIES, c))
  )
    throw new Error("请选择有效的模型能力。");
  if (![0, 1, 2, 3].includes(maxComplexity) || ![0, 1, 2, 3].includes(costTier))
    throw new Error("模型能力或成本档位无效。");
  if (!["unknown", "supported", "unsupported"].includes(toolSupport))
    throw new Error("工具调用能力无效。");
  return {
    capabilities: [...new Set(capabilities)],
    maxComplexity,
    costTier,
    toolSupport,
  };
}

// A cheap initial estimate, not a benchmark of model quality. The working Bot
// can refine this estimate after seeing the actual task; model names are unused.
export function assessTask(task, role = "") {
  const text = String(task.goal || "");
  const tests = [
    [
      "planning",
      /派活|分派|统筹|协调|协作|\b(delegate|coordinate|orchestrat\w*)\b/i,
    ],
    [
      "coding",
      /编程|代码|开发|软件|重构|调试|\b(code|coding|software|debug|refactor)\b/i,
    ],
    ["review", /审核|核查|审稿|审查|\b(review|audit|verify)\b/i],
    ["translation", /翻译|译文|\b(translat\w*)\b/i],
    [
      "writing",
      /写作|撰写|写一|文章|文稿|润色|标题|\b(write|writing|article|draft)\b/i,
    ],
    ["research", /研究|选题|资料|调研|搜索|\b(research|search)\b/i],
  ];
  const capability = task.contentReviewRequestId
    ? "review"
    : tests.find(([, re]) => re.test(text))?.[0] ||
      tests.find(([, re]) => re.test(role))?.[0] ||
      "general";
  let complexity =
    text.length > 2500 ||
    /复杂|长程|多阶段|端到端|架构|多语言|三语|完整.{0,8}(系统|流程)|\b(complex|architecture|end.to.end|multilingual)\b/i.test(
      text,
    )
      ? 3
      : 2;
  if (
    text.length < 160 &&
    !task.contentReviewRequestId &&
    complexity < 3 &&
    /简单|一句|标题|简短|打招呼|你好|\b(simple|short|hello)\b/i.test(text)
  )
    complexity = 1;
  return { capability, complexity, basis: "任务描述与职责的初步估计" };
}
export function chooseCandidate(
  candidates,
  demand,
  { vision = false, current } = {},
) {
  return candidates
    .filter(
      (p) =>
        p.available &&
        p.toolSupport === "supported" &&
        p.capabilities.includes(demand.capability) &&
        p.maxComplexity >= demand.complexity &&
        (!vision || p.vision),
    )
    .sort(
      (a, b) =>
        (a.costTier || 2) - (b.costTier || 2) ||
        a.maxComplexity - b.maxComplexity ||
        Number(b.id === current) - Number(a.id === current) ||
        a.id.localeCompare(b.id),
    )[0];
}
