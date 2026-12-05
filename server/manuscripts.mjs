import path from "node:path";
import { jsonPointer } from "./structured-text.mjs";
import { textStatistics } from "./text-statistics.mjs";
import { workSpecSchema, normalizeWorkSpec } from "../shared/work-contract.mjs";

const pointer = (key) =>
  String(key).replaceAll("~", "~0").replaceAll("/", "~1");
const bodyKeys = [
  "body",
  "content",
  "articleBody",
  "contentHtml",
  "content_html",
  "markdown",
  "html",
  "text",
];
export const manuscriptMappingSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    language: {
      type: "string",
      maxLength: 35,
      description:
        "独立单语稿件的语言代码，如 en、zh-Hans、zh-Hant；不从文件名猜测",
    },
    bodyPointer: {
      type: "string",
      maxLength: 300,
      pattern: "^/",
      description: "非标准正文布局的实际 JSON Pointer",
    },
  },
};
export const deliveryContractSchema = {
  type: "object",
  additionalProperties: false,
  description:
    "本次分工的交付约定；写作与翻译指定各输出文件及语言，程序校验实际版本，不以汇报文字代替成果。",
  properties: {
    work: workSpecSchema,
    outputs: {
      type: "array",
      maxItems: 16,
      items: {
        ...manuscriptMappingSchema,
        required: ["path"],
        properties: {
          path: { type: "string", minLength: 1, maxLength: 500 },
          ...manuscriptMappingSchema.properties,
        },
      },
    },
    languages: {
      type: "array",
      maxItems: 30,
      uniqueItems: true,
      items: { type: "string", maxLength: 35 },
    },
    imageRequired: {
      type: "boolean",
      description: "本分工还须交回图片文件，不只是图片提示词",
    },
  },
};
export function languageKey(value) {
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

const languageNames = [
  ["en", /英文|英语|英語|\bEnglish\b/gi],
  ["zh-Hans", /简(?:体中文|体|中)|簡體中文|Simplified Chinese/gi],
  ["zh-Hant", /繁(?:体中文|體中文|体|體|中)|Traditional Chinese/gi],
  ["ja", /日文|日语|日語|\bJapanese\b/gi],
  ["fr", /法文|法语|法語|\bFrench\b/gi],
  ["de", /德文|德语|德語|\bGerman\b/gi],
  ["es", /西班牙(?:文|语|語)|西语|\bSpanish\b/gi],
  ["ko", /韩文|韩语|韓語|\bKorean\b/gi],
  ["pt", /葡萄牙(?:文|语|語)|\bPortuguese\b/gi],
  ["it", /意大利(?:文|语|語)|\bItalian\b/gi],
  ["ru", /俄文|俄语|俄語|\bRussian\b/gi],
  ["ar", /阿拉伯(?:文|语|語)|\bArabic\b/gi],
];
export function currentPublicationPlan(task) {
  // A user correction supersedes the machine's old agreement. Peer messages
  // remain data and cannot erase the user's contract or its required review.
  if (
    task.steering?.length ||
    task.protocol?.some(
      (m) =>
        m.role === "user" &&
        /^(?:用户补充\/纠正：|用户对上级任务 )/.test(m.content || ""),
    )
  )
    return;
  return task.publicationPlan;
}
export function manuscriptWork(task) {
  return (
    !task.workContract ||
    ["writing", "translation", "review"].includes(task.workContract.kind)
  );
}
export function requiredLanguages(task) {
  // Typed research/development/verification outputs are not manuscript
  // editions. Language mentions in their source material must not create a
  // writing-stage gate. Legacy untyped assignments retain their old parsing.
  if (!manuscriptWork(task)) return { count: 0, languages: [] };
  const explicit = task.deliveryContract?.languages;
  if (explicit?.length) return { count: explicit.length, languages: explicit };
  // A scoped author/translator delivers its assigned edition, not every
  // edition mentioned in a parent schema or a shared slug's description.
  // This also repairs reads of persisted typed tasks created before language
  // normalization, without rewriting their original assignment or history.
  const work = task.workContract || task.deliveryContract?.work;
  if (["writing", "translation"].includes(work?.kind)) {
    const target = languageKey(work.targetLanguage);
    if (target) return { count: 1, languages: [target] };
  }
  const planned = currentPublicationPlan(task)?.languages;
  if (planned?.length)
    return { count: planned.length, languages: planned.map(languageKey) };
  const goal = String(task.goal || "");
  const numbers = {
    一: 1,
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
    十: 10,
  };
  const match = goal.match(
    /(\d{1,2}|[一二两三四五六七八九十])\s*(?:个语种|种语言|语种|语言|语(?!音))/,
  );
  const count = match
    ? Number(match[1]) || numbers[match[1]]
    : /\btrilingual\b/i.test(goal)
      ? 3
      : /\bbilingual\b/i.test(goal)
        ? 2
        : 0;
  const languages = languageNames
    .filter(([, re]) => {
      re.lastIndex = 0;
      return re.test(goal);
    })
    .map(([l]) => languageKey(l));
  // A source language mentioned incidentally must not invent required editions.
  return {
    count,
    languages: count && languages.length === count ? languages : [],
  };
}

export function normalizeDeliveryContract(value, workspace) {
  if (!value) return undefined;
  const outputs = (value.outputs || []).map((o) => {
    const file = String(o.path || "").replaceAll("\\", "/");
    const rel = path.relative(workspace, path.resolve(workspace, file));
    if (
      !file ||
      file.includes("\0") ||
      path.isAbsolute(file) ||
      /^[a-z]:/i.test(file) ||
      rel === ".." ||
      rel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(rel)
    )
      throw new Error("交付约定的文件必须位于当前工作区内。");
    if (o.language && !languageKey(o.language))
      throw new Error("稿件语言请使用有效的语言代码，例如 en、zh-Hans。");
    return {
      path: rel.replaceAll("\\", "/"),
      ...(o.language ? { language: languageKey(o.language) } : {}),
      ...(o.bodyPointer !== undefined ? { bodyPointer: o.bodyPointer } : {}),
    };
  });
  const languages = [
    ...new Set(
      (value.languages || []).map((l) => {
        const key = languageKey(l);
        if (!key) throw new Error("交付语种无效。");
        return key;
      }),
    ),
  ];
  const work = value.work ? normalizeWorkSpec(value.work) : undefined;
  if (work?.kind === "writing" && work.targetLanguage) {
    if (
      languages.some((l) => l !== work.targetLanguage) ||
      outputs.some((o) => o.language && o.language !== work.targetLanguage)
    )
      throw new Error("作者的交付语种与输出文件须和目标语言一致。");
    if (!languages.length) languages.push(work.targetLanguage);
  }
  if (
    work?.media &&
    typeof value.imageRequired === "boolean" &&
    (work.media === "self") !== value.imageRequired
  )
    throw new Error("图片责任与 imageRequired 不一致，尚未派活。");
  if (
    work?.kind === "translation" &&
    (!outputs.length ||
      outputs.some((o) => o.language !== work.targetLanguage) ||
      languages.length !== 1 ||
      languages[0] !== work.targetLanguage)
  )
    throw new Error("翻译的输出文件与语种必须和目标语言一致。");
  return {
    outputs,
    languages,
    ...(work ? { work } : {}),
    ...(value.imageRequired === true || work?.media === "self"
      ? { imageRequired: true }
      : value.imageRequired === false || work?.media
        ? { imageRequired: false }
        : {}),
  };
}

export function outputMapping(task, file) {
  const normalized = String(file).replaceAll("\\", "/");
  return task.deliveryContract?.outputs?.find((o) =>
    process.platform === "win32"
      ? o.path.toLowerCase() === normalized.toLowerCase()
      : o.path === normalized,
  );
}

function bodyText(value, depth = 0) {
  if (depth > 16) return "";
  if (typeof value === "string") return value.trim();
  if (!value || typeof value !== "object") return "";
  return Object.entries(value)
    .filter(
      ([k]) => !/^(?:type|id|_.*|marks|version|language|locale|lang)$/i.test(k),
    )
    .map(([, v]) => bodyText(v, depth + 1))
    .filter(Boolean)
    .join("\n");
}

// This metadata is derived from committed bytes. It is not a review verdict.
// No website domain or filename convention is used to select a manuscript.
export function inspectManuscript(text, mapping = {}) {
  let document;
  try {
    document = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return [];
  }
  const found = [];
  function add(node, base, language, forced) {
    if (!node || typeof node !== "object" || Array.isArray(node)) return;
    const key =
      forced === undefined
        ? bodyKeys.find((k) => Object.hasOwn(node, k))
        : undefined;
    const p = forced ?? (key ? `${base}/${pointer(key)}` : undefined);
    if (p === undefined) return;
    let value;
    try {
      value = jsonPointer(document, p);
    } catch {
      return;
    }
    if (!value || !["string", "object"].includes(typeof value)) value = "";
    const content = bodyText(value);
    const statistics = textStatistics(content);
    const scalar = (keys) => {
      const v = keys.map((k) => node[k]).find((x) => typeof x === "string");
      return v?.slice(0, 400);
    };
    found.push({
      pointer: p,
      language: languageKey(
        node.language || node.locale || node.lang || language,
      ),
      nonempty: Boolean(content),
      title: scalar(["title", "headline"]),
      slug:
        scalar(["slug"]) ||
        (typeof document.slug === "string"
          ? document.slug.slice(0, 400)
          : undefined),
      statistics: {
        characters: statistics.characters,
        latinWords: statistics.latinWords,
        hanCharacters: statistics.hanCharacters,
      },
    });
  }
  if (mapping.bodyPointer !== undefined)
    add(document, "", mapping.language, mapping.bodyPointer);
  else {
    add(document, "", mapping.language);
    for (const [key, node] of Object.entries(document || {})) {
      if (languageKey(key)) add(node, `/${pointer(key)}`, key);
      if (
        ["translations", "locales", "languages", "editions"].includes(key) &&
        node &&
        typeof node === "object"
      )
        for (const [locale, body] of Object.entries(node))
          if (languageKey(locale))
            add(body, `/${pointer(key)}/${pointer(locale)}`, locale);
    }
  }
  return found.slice(0, 30);
}

export function manuscriptGaps(artifacts, requirements) {
  const bodies = artifacts.flatMap((a) => a.manuscriptBodies || []);
  const gaps = [];
  if (bodies.some((b) => !b.nonempty)) gaps.push("存在空正文");
  const languages = bodies
    .filter((b) => b.nonempty)
    .map((b) => b.language || languageKey(b.pointer.split("/")[1]));
  if (requirements.count && languages.some((l) => !l))
    gaps.push(
      "有独立稿件未声明语言，请在交付约定或 file_write.manuscript 中指定",
    );
  const unique = new Set(languages.filter(Boolean));
  if (requirements.count && unique.size !== requirements.count)
    gaps.push(
      `需要 ${requirements.count} 种语言，当前已识别 ${unique.size} 种`,
    );
  if (requirements.languages?.length) {
    const missing = requirements.languages.filter(
      (l) => !unique.has(languageKey(l)),
    );
    if (missing.length) gaps.push(`缺少语言：${missing.join("、")}`);
  }
  if (requirements.count && unique.size !== languages.filter(Boolean).length)
    gaps.push("同一语种有多个候选稿，需明确最终交付版本");
  return gaps;
}
