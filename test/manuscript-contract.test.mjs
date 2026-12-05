import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { writeFileSync } from "node:fs";
import { legacyPublicationFixture as controlFixture } from "./control-fixture.mjs";
import {
  inspectManuscript,
  languageKey,
  manuscriptGaps,
  requiredLanguages,
  normalizeDeliveryContract,
} from "../server/manuscripts.mjs";

test("a continuing author retains explicit language and custom CMS mapping from the handed-off version", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const created = await f.exec(root, "spawn_agent", {
    name: "译者",
    role: "translator",
    task: "Write a French manuscript",
  });
  const author = f.store.get("tasks", created.taskId);
  const written = await f.exec(author, "file_write", {
    path: "final.json",
    expectedHash: "",
    content: '{"cms":{"prose":"Texte"}}',
    manuscript: { language: "fr", bodyPointer: "/cms/prose" },
  });
  assert.ok(written.sha256, JSON.stringify(written));
  f.store.patch("tasks", author.id, {
    status: "completed",
    result: "Draft ready",
  });
  await f.exec(root, "wait_for_tasks", { taskIds: [author.id] });
  const next = await f.exec(root, "send_task_message", {
    taskId: author.id,
    content: "Correct the specified French sentence",
    artifactIds: [written.id],
  });
  const changed = await f.exec(
    f.store.get("tasks", next.taskId),
    "file_write",
    {
      path: "final.json",
      expectedHash: written.sha256,
      jsonEdits: [{ pointer: "/cms/prose", value: "Texte corrigé" }],
    },
  );
  assert.equal(
    changed.manuscriptBodies?.[0]?.language,
    "fr-Latn",
    JSON.stringify(changed),
  );
  assert.equal(changed.manuscriptBodies[0].pointer, "/cms/prose");
});

test("plain completion text cannot bypass missing image or language delivery requirements", async (t) => {
  const f = controlFixture(t, {
    complete: async () => ({
      content: "Everything is finished and ready for publication.",
    }),
  });
  const root = f.root();
  const spawned = await f.exec(root, "spawn_agent", {
    name: "作者",
    role: "writer",
    task: "交付英语稿与新配图",
    deliveryContract: {
      outputs: [{ path: "draft.json", language: "en" }],
      languages: ["en"],
      imageRequired: true,
    },
  });
  const child = f.store.get("tasks", spawned.taskId);
  await f.exec(child, "file_write", {
    path: "draft.json",
    expectedHash: "",
    content: '{"body":"Real manuscript."}',
  });
  await f.runtime.run(child.id, new AbortController().signal);
  assert.notEqual(f.store.get("tasks", child.id).status, "completed");
  assert.match(JSON.stringify(f.store.get("tasks", child.id)), /图片|配图/);
});

test("manuscripts recognize independent JSON and different CMS layouts without borrowing filename language", () => {
  const flat = inspectManuscript(
    JSON.stringify({
      title: "Final title",
      slug: "final-id",
      body: [{ heading: "A", paragraphs: ["Real body."] }],
    }),
    { language: "en" },
  );
  assert.equal(flat[0].language, "en-Latn");
  assert.equal(flat[0].title, "Final title");
  assert.equal(flat[0].slug, "final-id");
  assert.equal(flat[0].nonempty, true);
  assert.equal(flat[0].pointer, "/body");
  const nested = inspectManuscript(
    '{"translations":{"fr":{"content":"Texte"},"de":{"content":"Text"}}}',
  );
  assert.deepEqual(
    nested.map((b) => b.language),
    ["fr-Latn", "de-Latn"],
  );
  const custom = inspectManuscript(
    '{"title":"Page","data":{"blocks":[{"type":"paragraph","text":"Words"}]}}',
    { language: "pt", bodyPointer: "/data/blocks" },
  );
  assert.equal(custom[0].nonempty, true);
  assert.equal(custom[0].language, "pt-Latn");
  assert.equal(
    inspectManuscript('{"body":[{"type":"paragraph","text":""}]}')[0].nonempty,
    false,
  );
  assert.equal(inspectManuscript('{"body":"Text"}')[0].language, undefined);
  assert.deepEqual(
    inspectManuscript('{"data":{"text":"X"}}', { bodyPointer: "/wrong" }),
    [],
  );
});

test("language coverage is an explicit set or arbitrary count, not a three/seven-layout shortcut", () => {
  for (const [goal, count] of [
    ["按三语完成", 3],
    ["四语文章", 4],
    ["按 8 种语言发布", 8],
    ["七语种要求", 7],
  ])
    assert.equal(requiredLanguages({ goal }).count, count);
  const requested = { count: 2, languages: ["zh-Hans", "zh-Hant"] };
  const artifacts = [
    {
      manuscriptBodies: inspectManuscript(
        '{"zh-cn":{"body":"简体"},"zh-tw":{"body":"繁體"}}',
      ),
    },
  ];
  assert.deepEqual(manuscriptGaps(artifacts, requested), []);
  artifacts[0].manuscriptBodies[1].language = "ja-Jpan";
  assert.match(manuscriptGaps(artifacts, requested).join(" "), /缺少语言/);
  assert.equal(languageKey("not a locale"), undefined);
  assert.throws(
    () =>
      normalizeDeliveryContract(
        { outputs: [{ path: "../other.json" }] },
        process.cwd(),
      ),
    /工作区/,
  );
});

test("typed non-manuscript work never inherits an incidental edition count; writing still enforces its language contract", () => {
  for (const kind of ["research", "development", "verification"]) {
    assert.deepEqual(
      requiredLanguages({
        goal: "参考中英双语资料，网站有七语文章",
        workContract: { kind },
        publicationPlan: { languages: ["en", "zh-Hans", "ja"] },
        deliveryContract: { languages: ["en", "zh-Hans"] },
      }),
      { count: 0, languages: [] },
    );
  }
  for (const kind of ["writing", "translation", "review"]) {
    const expected = requiredLanguages({
      workContract: { kind },
      deliveryContract: { languages: ["en", "zh-Hans"] },
    });
    assert.deepEqual(expected, { count: 2, languages: ["en", "zh-Hans"] });
    assert.ok(manuscriptGaps([], expected).some((g) => g.includes("缺少语言")));
  }
});

test("persisted single-edition authors do not inherit the site's edition count from schema prose", () => {
  const task = {
    goal: "只写简体中文初稿，不翻译。slug：全站七语种共用。",
    workContract: { kind: "writing", targetLanguage: "zh-Hans" },
    deliveryContract: {
      languages: [],
      outputs: [{ path: "article.zh.json", language: "zh-Hans" }],
    },
    publicationPlan: {
      languages: ["zh-Hans", "en", "ja", "fr", "de", "es", "ru"],
    },
  };
  const required = requiredLanguages(task);
  assert.deepEqual(required, { count: 1, languages: ["zh-Hans"] });
  const chinese = [
    {
      manuscriptBodies: inspectManuscript('{"body":"已核实的正文。"}', {
        language: "zh-Hans",
      }),
    },
  ];
  assert.deepEqual(manuscriptGaps(chinese, required), []);
  assert.ok(manuscriptGaps([], required).length);
  const english = [
    {
      manuscriptBodies: inspectManuscript('{"body":"English only."}', {
        language: "en",
      }),
    },
  ];
  assert.ok(
    manuscriptGaps(english, required).some((g) => g.includes("缺少语言")),
  );
  // The overall publication and its independent review still need all seven.
  for (const kind of [undefined, "review"]) {
    const aggregate = requiredLanguages({
      ...task,
      workContract: kind ? { kind } : undefined,
      deliveryContract: undefined,
    });
    assert.equal(aggregate.count, 7);
    assert.ok(manuscriptGaps(chinese, aggregate).length);
  }
});

test("scoped writing contracts materialize one language and reject contradictory editions before dispatch", () => {
  const spec = {
    work: { kind: "writing", targetLanguage: "zh-CN" },
    outputs: [{ path: "draft.json", language: "zh-Hans" }],
  };
  const normalized = normalizeDeliveryContract(spec, process.cwd());
  assert.deepEqual(normalized.languages, ["zh-Hans"]);
  for (const conflict of [
    { languages: ["en"] },
    { languages: ["zh-Hans", "en"] },
    { outputs: [{ path: "draft.json", language: "en" }] },
  ])
    assert.throws(
      () => normalizeDeliveryContract({ ...spec, ...conflict }, process.cwd()),
      /目标语言/,
    );
});

test("real file manifests override a stale narrative slug and bind translated work to exact versions", async (t) => {
  const f = controlFixture(t);
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "自主派活发布一篇文章，独立审核最终稿。",
    siteOrigin: "https://cms-a.test",
  });
  const spawned = await f.exec(root, "spawn_agent", {
    name: "作者",
    role: "写作",
    task: "交付文章",
    deliveryContract: { outputs: [{ path: "draft.json", language: "en" }] },
  });
  const child = f.store.get("tasks", spawned.taskId);
  const written = await f.exec(child, "file_write", {
    path: "draft.json",
    expectedHash: "",
    content:
      '{"title":"Current title","slug":"current-slug","body":"A final manuscript."}',
  });
  assert.ok(written.sha256, JSON.stringify(written));
  assert.equal(written.manuscriptBodies[0].language, "en-Latn");
  const receipt = await f.exec(child, "submit_work", {
    finishTask: true,
    content:
      "The draft is ready for review. slug=old-wrong-slug. All source notes are in the file.",
  });
  assert.equal(receipt.completionAllowed, true, JSON.stringify(receipt));
  assert.equal(receipt.manifest[0].sha256, written.sha256);
  assert.match(receipt.content, /current-slug/);
  assert.doesNotMatch(receipt.content, /old-wrong-slug/);
  assert.ok(
    f.store
      .all("runtimeIssues")
      .some((i) => i.title === "交稿附言与实际稿件标识不一致"),
  );
  writeFileSync(
    path.join(f.runtime.workspace, "draft.json"),
    '{"body":"External change"}',
  );
  const changed = await f.exec(child, "submit_work", {
    finishTask: true,
    content: "Trying to hand off the old version after an external edit.",
  });
  assert.match(changed.error, /文件已变化|旧版本/);
});

test("missing declared files, body and image are partial deliveries, never a successful task finish", async (t) => {
  const f = controlFixture(t);
  const root = f.root();
  const spawned = await f.exec(root, "spawn_agent", {
    name: "写作",
    role: "写作",
    task: "交付双语稿与图片",
    deliveryContract: {
      outputs: [
        { path: "en.json", language: "en" },
        { path: "fr.json", language: "fr" },
      ],
      languages: ["en", "fr"],
      imageRequired: true,
    },
  });
  const child = f.store.get("tasks", spawned.taskId);
  const en = await f.exec(child, "file_write", {
    path: "en.json",
    expectedHash: "",
    content: '{"body":"English"}',
  });
  assert.ok(en.id, JSON.stringify(en));
  const result = await f.exec(child, "submit_work", {
    finishTask: true,
    content: "All done, including the image and the French translation.",
  });
  assert.equal(result.completionAllowed, false);
  assert.match(result.gaps.join(" "), /fr.json/);
  assert.match(result.gaps.join(" "), /图片/);
  assert.equal(
    f.store.get("tasks", child.id).stageDelivery.completionAllowed,
    false,
  );
});

test("four-language separate CMS files enter one review and a partial rewrite retains unchanged versions", async (t) => {
  const f = controlFixture(t);
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: "https://different-cms.test",
    goal: "自主派活，选题并发布一篇新文章，按四语完成，独立审核最终稿。",
  });
  const langs = ["en", "fr", "de", "pt"];
  const created = await f.exec(root, "spawn_agent", {
    name: "作者",
    role: "写作",
    task: "交付四语稿",
    deliveryContract: {
      outputs: langs.map((language) => ({
        path: `${language}.json`,
        language,
        bodyPointer: "/data/article",
      })),
      languages: langs,
    },
  });
  const author = f.store.get("tasks", created.taskId),
    hashes = {};
  for (const lang of langs) {
    const written = await f.exec(author, "file_write", {
      path: `${lang}.json`,
      content: JSON.stringify({
        title: lang,
        slug: "same-article",
        data: { article: `Final ${lang} content` },
      }),
      expectedHash: "",
    });
    hashes[lang] = written.sha256;
    assert.ok(written.sha256, JSON.stringify(written));
  }
  const delivered = await f.exec(author, "submit_work", {
    content: "四语全文已经保存到四个文件中，请对最终文件版本进行独立审核。",
    finishTask: true,
  });
  assert.equal(delivered.completionAllowed, true, JSON.stringify(delivered));
  f.store.patch("tasks", author.id, {
    status: "completed",
    result: delivered.content,
  });
  await f.exec(root, "wait_for_tasks", { taskIds: [author.id] });
  let state = f.runtime.editorial.state(f.store.get("tasks", root.id));
  assert.equal(state.phase, "review");
  assert.equal(state.artifacts.length, 4);
  const follow = await f.exec(root, "send_task_message", {
    taskId: author.id,
    content: "只修正法文的已指出错误，其他文件不改。",
    artifactIds: [state.artifacts.find((a) => a.path === "fr.json").id],
  });
  assert.ok(follow.taskId, JSON.stringify(follow));
  const revision = f.store.get("tasks", follow.taskId);
  const updated = await f.exec(revision, "file_write", {
    path: "fr.json",
    expectedHash: hashes.fr,
    jsonEdits: [{ pointer: "/data/article", value: "Texte corrigé." }],
  });
  assert.ok(updated.sha256, JSON.stringify(updated));
  const revised = await f.exec(revision, "submit_work", {
    content: "仅修正法文指定错误，其余语种版本未变化。",
    finishTask: true,
  });
  assert.equal(revised.completionAllowed, true, JSON.stringify(revised));
  assert.equal(revised.manifest.length, 4);
  f.store.patch("tasks", revision.id, {
    status: "completed",
    result: revised.content,
  });
  await f.exec(root, "wait_for_tasks", { taskIds: [revision.id] });
  state = f.runtime.editorial.state(f.store.get("tasks", root.id));
  assert.equal(state.phase, "review");
  assert.equal(state.artifacts.length, 4);
  assert.equal(
    state.artifacts.find((a) => a.path === "fr.json").sha256,
    updated.sha256,
  );
  assert.equal(
    state.artifacts.find((a) => a.path === "en.json").sha256,
    hashes.en,
  );
});
