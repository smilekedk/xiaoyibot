// Work types are dispatch data, not words matched inside a Bot's display role.
export const workKinds = {
  research: "研究",
  writing: "原创写作",
  translation: "翻译",
  review: "审核",
  development: "软件开发",
  verification: "验证",
  publishing: "发布",
  image: "配图",
};
const language = { type: "string", minLength: 2, maxLength: 35 };
export const workSpecSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind"],
  properties: {
    kind: { type: "string", enum: Object.keys(workKinds) },
    sourceLanguage: language,
    targetLanguage: language,
    media: { type: "string", enum: ["self", "shared", "none"] },
  },
};
export const workCapabilitiesSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kinds"],
  properties: {
    kinds: {
      type: "array",
      maxItems: 8,
      uniqueItems: true,
      items: workSpecSchema.properties.kind,
    },
    languages: {
      type: "array",
      maxItems: 30,
      uniqueItems: true,
      items: language,
    },
    translationPairs: {
      type: "array",
      maxItems: 60,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["from", "to"],
        properties: { from: language, to: language },
      },
    },
  },
};
export function workLanguage(value) {
  if (
    typeof value !== "string" ||
    !/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(value)
  )
    return;
  try {
    const l = new Intl.Locale(value).maximize();
    return `${l.language}-${l.script}`;
  } catch {
    return;
  }
}
function validLanguage(value) {
  const key = workLanguage(value);
  if (!key) throw new Error("工作能力与约定的语种须使用有效语言代码。");
  return key;
}
export function normalizeWorkSpec(value) {
  if (value === undefined) return;
  if (
    !value ||
    !Object.hasOwn(workKinds, value.kind) ||
    Object.keys(value).some((k) => !Object.hasOwn(workSpecSchema.properties, k))
  )
    throw new Error("工作类型或任务约定无效。");
  const out = { kind: value.kind };
  for (const k of ["sourceLanguage", "targetLanguage"])
    if (value[k] !== undefined) out[k] = validLanguage(value[k]);
  if (
    value.kind === "translation" &&
    (!out.sourceLanguage ||
      !out.targetLanguage ||
      out.sourceLanguage === out.targetLanguage)
  )
    throw new Error("翻译约定须明确不同的源语言和目标语言。");
  if (value.media !== undefined) {
    if (!["self", "shared", "none"].includes(value.media))
      throw new Error("图片交付责任无效。");
    out.media = value.media;
  }
  return out;
}
export function normalizeWorkCapabilities(value) {
  if (value == null) return undefined;
  if (
    !Array.isArray(value.kinds) ||
    value.kinds.length > 8 ||
    value.kinds.some((k) => !Object.hasOwn(workKinds, k)) ||
    Object.keys(value).some(
      (k) => !Object.hasOwn(workCapabilitiesSchema.properties, k),
    )
  )
    throw new Error("请选择有效的 Bot 工作能力。");
  if (
    (value.languages && !Array.isArray(value.languages)) ||
    (value.translationPairs && !Array.isArray(value.translationPairs)) ||
    (value.languages?.length || 0) > 30 ||
    (value.translationPairs?.length || 0) > 60
  )
    throw new Error("Bot 语言能力配置无效。");
  const pairs = (value.translationPairs || []).map((p) => {
    if (!p || Object.keys(p).some((k) => !["from", "to"].includes(k)))
      throw new Error("翻译语对无效。");
    const from = validLanguage(p.from),
      to = validLanguage(p.to);
    if (from === to) throw new Error("翻译语对的源语言与目标语言应不同。");
    return { from, to };
  });
  return {
    kinds: [...new Set(value.kinds)],
    languages: [...new Set((value.languages || []).map(validLanguage))],
    translationPairs: [
      ...new Map(pairs.map((p) => [JSON.stringify(p), p])).values(),
    ],
  };
}
// Existing free-text profiles are unknown capabilities, never implicit permits.
// In particular, a language name or the word "translation" inside a negation
// must not automatically qualify a stored writer for an unrelated task.
export function workCompatibility(bot, spec) {
  if (!spec) return { compatible: true, reason: "legacy-assignment" };
  const capabilities = bot?.workCapabilities;
  if (!capabilities?.kinds?.includes(spec.kind))
    return { compatible: false, reason: "capability-not-declared" };
  if (
    spec.kind === "translation" &&
    !capabilities.translationPairs?.some(
      (p) =>
        workLanguage(p.from) === workLanguage(spec.sourceLanguage) &&
        workLanguage(p.to) === workLanguage(spec.targetLanguage),
    )
  )
    return { compatible: false, reason: "translation-pair-not-declared" };
  if (
    spec.targetLanguage &&
    spec.kind !== "translation" &&
    !capabilities.languages?.some(
      (l) => workLanguage(l) === workLanguage(spec.targetLanguage),
    )
  )
    return { compatible: false, reason: "language-not-declared" };
  return { compatible: true, reason: "declared-capability" };
}

// Discovery and execution share workCompatibility. Scope access is separate
// from suitability; an undeclared legacy profile is never advertised as ready.
export function workCandidate(bot, spec, scopeAllowed = true) {
  const declared = Boolean(bot?.workCapabilities?.kinds?.length);
  const match = spec
    ? workCompatibility(bot, normalizeWorkSpec(spec))
    : {
        compatible: declared,
        reason: declared ? "work-not-specified" : "capability-not-declared",
      };
  return {
    workCapabilities: bot?.workCapabilities || null,
    capabilityStatus: declared ? "declared" : "unknown",
    scopeAllowed,
    canDelegate: scopeAllowed && match.compatible,
    suitability: {
      compatible: scopeAllowed && match.compatible,
      reason: scopeAllowed ? match.reason : "different-workspace",
      work: spec || null,
    },
  };
}
