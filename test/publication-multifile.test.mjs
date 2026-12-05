import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { writeFileSync } from "node:fs";
import { controlFixture } from "./control-fixture.mjs";
import { currentBrowserViews } from "../server/browser-context-views.mjs";
import { browserContextView } from "../server/browser-observation.mjs";
import {
  assertUnambiguousReviewedFields,
  mergeReviewedFields,
} from "../server/reviewed-publication.mjs";

const write = (f, task, name, value) =>
  f.exec(task, "file_write", {
    path: name,
    content: JSON.stringify(value),
    expectedHash: "",
  });
async function review(f, task, files) {
  const reviewer = f.runtime.saveBot({ name: "Independent reviewer" });
  f.runtime.saveBot({ id: task.botId, reviewerId: reviewer.id });
  const requested = await f.exec(task, "request_content_review", {
    files,
    criteria: "核对最终版本全部语言",
  });
  assert.ok(requested.taskId, JSON.stringify(requested));
  const result = await f.exec(
    f.store.get("tasks", requested.taskId),
    "submit_content_review",
    {
      files,
      summary: "所有语言与来源已核对",
      findings: [],
    },
  );
  assert.equal(result.verdict, "pass", JSON.stringify(result));
  f.store.patch("tasks", requested.taskId, { status: "completed" });
  return result;
}

test("explicit linked completed work is handed off without copies, while site, workspace and version boundaries remain enforced", async (t) => {
  const f = controlFixture(t);
  const previous = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "old",
    siteOrigin: "https://a.example",
  });
  const a = await write(f, previous, "draft.json", { title: "delivered" });
  f.store.patch("tasks", previous.id, { status: "completed" });
  const task = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "continue",
    siteOrigin: "https://a.example",
    contextTaskId: previous.id,
  });
  assert.ok(f.runtime.handoffInputs(task).some((x) => x.id === a.id));
  assert.ok(
    f.runtime.taskDeliveries(task.id).artifacts.some((x) => x.id === a.id),
  );
  const received = await f.runtime.handoffArtifacts(task, [a.id]);
  assert.equal(received[0].sha256, a.sha256);
  for (const patch of [
    { conversationId: "other" },
    { workspace: path.join(f.directory, "other") },
    { botWorkspaceId: "other" },
    {
      knowledgeContext: {
        ...task.knowledgeContext,
        siteOrigin: "https://b.example",
      },
    },
  ])
    assert.deepEqual(f.runtime.linkedTaskInputs({ ...task, ...patch }), []);
  assert.deepEqual(
    f.runtime.linkedTaskInputs({ ...task, parentId: "another-parent" }),
    [],
  );
  f.store.patch("tasks", previous.id, { status: "cancelled" });
  assert.deepEqual(f.runtime.linkedTaskInputs(task), []);
  f.store.patch("tasks", previous.id, { status: "completed" });
  writeFileSync(path.join(f.runtime.workspace, a.path), '{"title":"changed"}');
  await assert.rejects(
    f.runtime.handoffArtifacts(task, [a.id]),
    /旧版本|已变化/,
  );
});

test("targeted file searches omit repeated bodies by default while explicit context reads remain available", async (t) => {
  const f = controlFixture(t),
    task = f.root();
  const body =
    "汉字😀 prefix ".repeat(2000) +
    "corrected unique fact" +
    " tail".repeat(2000);
  const written = await write(f, task, "search-draft.json", {
    en: { body },
    zh: { body: "独立正文" },
  });
  const query = {
    path: written.path,
    jsonPointer: "/en/body",
    findAll: ["corrected unique fact", "absent"],
  };
  const result = await f.exec(task, "file_read", query);
  assert.equal(result.sha256, written.sha256);
  assert.equal(result.content, "");
  assert.equal(result.contentOmitted, true);
  assert.equal(result.nextOffset, null);
  assert.equal(result.matches[0].count, 1);
  assert.equal(result.matches[1].count, 0);
  assert.equal(
    result.matches[0].offsets[0],
    body.indexOf("corrected unique fact"),
  );
  assert(JSON.stringify(result).length < 1800);
  const contextual = await f.exec(task, "file_read", {
    ...query,
    offset: result.matches[0].offsets[0],
    limit: 64,
  });
  assert.equal(
    contextual.content,
    body.slice(
      body.indexOf("corrected unique fact"),
      body.indexOf("corrected unique fact") + 64,
    ),
  );
  const explicit = await f.exec(task, "file_read", {
    ...query,
    statisticsOnly: false,
  });
  assert.equal(explicit.content, body.slice(0, 16000));
  assert.equal(explicit.nextOffset, 16000);
  const batch = await f.exec(task, "file_read", {
    path: written.path,
    jsonPointers: ["/en/body", "/zh/body"],
    findAll: ["corrected unique fact"],
  });
  assert(batch.sections.every((s) => s.contentOmitted && s.content === ""));
  assert.equal(batch.sections[0].matches[0].count, 1);
  assert.equal(batch.sections[1].matches[0].count, 0);
  assert.equal(f.store.all("approvals").length, 0);
});

test("local file statistics and literal searches require no terminal or repeated full-manuscript reads", async (t) => {
  const f = controlFixture(t),
    task = f.root();
  await write(f, task, "draft.json", {
    body: "## Heading\n\nFirst apple.\n\nSecond apple.",
    sources: [{ url: "https://a.example" }],
  });
  const result = await f.exec(task, "file_read", {
    path: "draft.json",
    jsonPointers: ["/body", "/sources/0/note"],
    statisticsOnly: true,
    findAll: ["apple"],
  });
  assert.ok(result.sections, JSON.stringify(result));
  assert.equal(result.sections[0].content, "");
  assert.equal(result.sections[0].contentOmitted, true);
  assert.equal(result.sections[0].hasMore, false);
  assert.equal(result.sections[0].statistics.paragraphs, 3);
  assert.equal(result.sections[0].matches[0].count, 2);
  assert.deepEqual(result.availablePointers, ["/sources/0/url"]);
  const outline = await f.exec(task, "file_read", {
    path: "draft.json",
    jsonOutline: true,
  });
  assert.equal(outline.fields.find((x) => x.pointer === "/sources").length, 1);
  assert.equal(
    outline.fields.find((x) => x.pointer === "/body").statistics.paragraphs,
    3,
  );
  assert.equal(f.store.all("approvals").length, 0);
});

async function editor(t, { seo = false } = {}) {
  const codes = ["en", "zh-cn", "zh-hant", "ja", "fr", "de", "es"];
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC1sAAAAASUVORK5CYII=",
    "base64",
  );
  const languages = [
    "English",
    "简体中文",
    "繁體中文",
    "日本語",
    "Français",
    "Deutsch",
    "Español",
  ];
  const posts = [];
  const server = http.createServer(async (req, res) => {
    const base = `http://127.0.0.1:${server.address().port}`;
    if (req.url === "/cover.png") {
      res.setHeader("content-type", "image/png");
      return res.end(png);
    }
    if (req.url === "/sitemap.xml") {
      res.setHeader("content-type", "application/xml");
      return res.end(
        `<urlset>${codes.map((code) => `<url><loc>${base}/${code}/stories/seven-files</loc></url>`).join("")}</urlset>`,
      );
    }
    const index = codes.findIndex(
      (code) => req.url === `/${code}/stories/seven-files`,
    );
    if (index >= 0 && posts.length) {
      res.setHeader("content-type", "text/html;charset=utf-8");
      const article = posts.at(-1)[index];
      return res.end(
        `<html lang="${codes[index]}"><head><link rel="canonical" href="${base}${req.url}"></head><body><h1>${article.title}</h1><article><p>${article.body}</p><a href="https://source.example/text">Primary source</a><img src="/cover.png" alt="Reviewed cover"></article></body></html>`,
      );
    }
    if (req.url === "/publish") {
      let body = "";
      for await (const part of req) body += part;
      posts.push(JSON.parse(body));
      res.setHeader("content-type", "application/json");
      return res.end('{"published":true}');
    }
    res.setHeader("content-type", "text/html;charset=utf-8");
    res.end(`<!doctype html><style>[contenteditable]{white-space:pre-wrap}</style><body><input name="slug" value="seven-files"><nav id="language-nav">${languages.map((l, i) => `<button type="button" onclick="tab(${i})">${l}</button>`).join("")}</nav>
      <button id="rerender" type="button" onclick="document.querySelector('#click-count').value++">Ready</button><input id="click-count" readonly value="0">
      <main id="editor"></main><button id="disabled" disabled>保存草稿</button><button id="publish" onclick="publish()">发布七种语言</button><div role="status" id="status"></div>
      <button id="tamper" onclick="data[0].title='Unreviewed';tab(active)">改变第一语种</button>
      <button id="tamper-seo" onclick="data[0].seo='Unreviewed SEO';tab(active)">改变 SEO</button>
      <script>let active=0;let data=Array.from({length:7},()=>({title:'',body:''}));
      function tab(n){active=n;const e=document.querySelector('#editor');e.innerHTML='<label>标题 <span>*</span><input id="title" name="title"></label><div contenteditable="true"></div><button>Add block</button>${seo === "lazy" ? '<div style="height:1800px"></div><section id="field-seo"><h3>SEO</h3><aside id="seo-fields"></aside></section><div style="height:700px"></div>' : seo ? '<button id="seo-toggle" type="button" onclick="showSeo()">SEO 与分享</button><aside id="seo-fields"></aside>' : ""}';e.querySelector('input').dataset.language=n;e.querySelector('input').value=data[n].title;e.querySelector('[contenteditable]').textContent=data[n].body;e.querySelector('input').oninput=x=>data[n].title=x.target.value;e.querySelector('[contenteditable]').oninput=x=>data[n].body=x.target.innerText;if(${seo === "lazy"}){window.scrollTo(0,0);const io=new IntersectionObserver(es=>{if(es.some(x=>x.isIntersecting)){showSeo();document.querySelector('#seo-title').id='field-seo__title';io.disconnect()}});io.observe(document.querySelector('#field-seo'));}}
      function showSeo(){const e=document.querySelector('#seo-fields');e.innerHTML='<label>SEO title<input id="seo-title"></label>';const input=e.querySelector('input');input.value=data[active].seo||'';input.oninput=x=>data[active].seo=x.target.value;}
      async function publish(){await fetch('/publish',{method:'POST',body:JSON.stringify(data)});document.querySelector('#status').textContent='发布成功';}tab(0);
      document.querySelector('#rerender').scrollIntoView=function(){this.replaceWith(this.cloneNode(true));};</script></body>`);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", {
    allowLocalNetwork: true,
    operationPolicy: "workspace_auto",
  });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  const origin = `http://127.0.0.1:${server.address().port}`,
    task = f.runtime.enqueue({
      botId: f.bot.id,
      siteOrigin: origin,
      goal: "自主派活发布一篇七种语言的文章，公开页面核验通过后直接交付链接。",
    });
  const opened = await f.exec(task, "browser_open", { url: origin });
  assert.ok(opened.pageId, JSON.stringify(opened));
  const files = [];
  for (let i = 0; i < languages.length; i++) {
    const a = await write(f, task, `lang-${i}.json`, {
      slug: "seven-files",
      title: `Reviewed title ${i}`,
      body: `Approved body ${i}\n\nParagraph two ${i}`,
      alt: "Reviewed cover",
      sources: [
        { citation: "Primary source", url: "https://source.example/text" },
      ],
    });
    files.push({ path: a.path, sha256: a.sha256 });
  }
  await review(f, task, files);
  for (let i = 0; i < files.length; i++) {
    const filled = await f.exec(task, "browser_fill_from_file", {
      pageId: opened.pageId,
      ...files[i],
      fields: [
        {
          target: "#title",
          pointer: "/title",
          before: [`button:text-is(${JSON.stringify(languages[i])}):visible`],
        },
        { target: "div[contenteditable=true]", pointer: "/body" },
      ],
    });
    assert.equal(filled.status, "completed", JSON.stringify(filled));
  }
  return { ...f, task, origin, opened, posts, files, languages, codes };
}

test("collapsed SEO validation identifies the exact destination and a scoped refill preserves the original review and publishes once", async (t) => {
  const f = await editor(t, { seo: true });
  const pageId = f.opened.pageId;
  const fields = [
    {
      target: "#seo-title",
      pointer: "/title",
      before: ['button:text-is("English"):visible', "#seo-toggle"],
    },
  ];
  const fill = await f.exec(f.task, "browser_fill_from_file", {
    pageId,
    ...f.files[0],
    fields,
  });
  assert.equal(fill.status, "completed");
  const reviews = f.store.all("contentReviews").length;
  const key = JSON.stringify([f.origin, "seven-files"]);
  const drafts = structuredClone(
    f.store.get("tasks", f.task.id).reviewedPublicationDrafts,
  );
  drafts[key].fields.find((x) => x.target === "#seo-title").before = [
    'button:text-is("English"):visible',
  ];
  f.store.patch("tasks", f.task.id, { reviewedPublicationDrafts: drafts });
  const args = { pageId, slug: "seven-files", target: "#publish" };
  const blocked = await f.exec(f.task, "browser_publish_reviewed", args);
  assert.equal(f.posts.length, 0);
  assert.equal(blocked.fieldMismatch.target, "#seo-title");
  assert.equal(blocked.fieldMismatch.pointer, "/title");
  assert.equal(blocked.fieldMismatch.reason, "control_unavailable");
  assert.match(blocked.error, /#seo-title/);
  const compact = JSON.parse(
    browserContextView(
      {
        _toolName: "browser_publish_reviewed",
        _contextId: 1,
        content: JSON.stringify(blocked),
      },
      6000,
    ).content,
  );
  assert.deepEqual(
    compact.fieldMismatch,
    blocked.fieldMismatch,
    "the exact repair survives long-page projection",
  );
  await f.exec(f.task, "browser_fill_from_file", {
    pageId,
    ...f.files[0],
    fields: fields.map((field) => ({
      ...field,
      replaceBefore: blocked.fieldMismatch.replaceBefore,
    })),
  });
  const published = await f.exec(f.task, "browser_publish_reviewed", args);
  assert.equal(published.status, "completed", JSON.stringify(published));
  assert.equal(f.posts.length, 1);
  await f.exec(f.task, "browser_publish_reviewed", args);
  assert.equal(f.posts.length, 1);
  assert.equal(f.store.all("contentReviews").length, reviews);
});

test("seven language SEO fields lazily mounted by scrolling verify against the final reviewed files and publish exactly once", async (t) => {
  const f = await editor(t, { seo: "lazy" }),
    pageId = f.opened.pageId;
  const languages = [
    "English",
    "简体中文",
    "繁體中文",
    "日本語",
    "Français",
    "Deutsch",
    "Español",
  ];
  for (let i = 0; i < f.files.length; i++) {
    const result = await f.exec(f.task, "browser_fill_from_file", {
      pageId,
      ...f.files[i],
      fields: [
        {
          target: "#field-seo__title",
          pointer: "/title",
          before: [`button:text-is(${JSON.stringify(languages[i])}):visible`],
        },
      ],
    });
    assert.equal(result.status, "completed", JSON.stringify(result));
  }
  const reviews = f.store.all("contentReviews").length;
  const args = { pageId, slug: "seven-files", target: "#publish" };
  await f.exec(f.task, "browser_action", {
    pageId,
    actions: [{ kind: "click", target: "#tamper-seo", value: "" }],
  });
  const blocked = await f.exec(f.task, "browser_publish_reviewed", args);
  assert.equal(blocked.fieldMismatch.target, "#field-seo__title");
  assert.equal(blocked.fieldMismatch.reason, "value_differs");
  assert.equal(f.posts.length, 0, "mounting does not certify an altered field");
  await f.exec(f.task, "browser_fill_from_file", {
    pageId,
    ...f.files[0],
    fields: [
      {
        target: "#field-seo__title",
        pointer: "/title",
        before: ['button:text-is("English"):visible'],
      },
    ],
  });
  const result = await f.exec(f.task, "browser_publish_reviewed", args);
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(f.posts.length, 1);
  for (let i = 0; i < 7; i++)
    assert.equal(f.posts[0][i].seo, `Reviewed title ${i}`);
  assert.equal(f.store.all("contentReviews").length, reviews);
  await f.exec(f.task, "browser_publish_reviewed", args);
  assert.equal(f.posts.length, 1);
});

test("seven reviewed files survive unmounted language tabs and publish exactly once without retyping", async (t) => {
  const f = await editor(t),
    pageId = f.opened.pageId;
  const binding = f.store.get("tasks", f.task.id).reviewedPublicationDrafts[
    JSON.stringify([f.origin, "seven-files"])
  ];
  assert.equal(binding.fields.length, 14);
  assert.equal(new Set(binding.fields.map((x) => x.path)).size, 7);
  const snapshot = await f.exec(f.task, "browser_read", { pageId });
  assert.match(snapshot.inputs.find((x) => x.id === "title").label, /标题/);
  const english = snapshot.elements.find(
    (x) => x.text === "English" || x.label === "English",
  );
  assert.ok(english.selector);
  const selectedEnglish = await f.exec(f.task, "browser_action", {
    pageId,
    actions: [{ kind: "click", target: english.selector, value: "" }],
  });
  assert.equal(
    selectedEnglish.completedActions,
    1,
    JSON.stringify(selectedEnglish),
  );
  assert.equal(
    selectedEnglish.inputs.find((i) => i.id === "title").value,
    "Reviewed title 0",
  );
  const refreshed = await f.exec(f.task, "browser_action", {
    pageId,
    actions: [{ kind: "click", target: "#rerender", value: "" }],
  });
  assert.equal(refreshed.completedActions, 1, JSON.stringify(refreshed));
  assert.equal(refreshed.inputs.find((i) => i.id === "click-count").value, "1");
  const blocked = await f.exec(f.task, "browser_action", {
    pageId,
    actions: [{ kind: "click", target: "#disabled", value: "" }],
  });
  assert.equal(blocked.completedActions, 0);
  assert.match(blocked.error, /禁用/);
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "ask" } });
  const publishArgs = { pageId, slug: "seven-files", target: "#publish" };
  await assert.rejects(
    f.exec(f.task, "browser_publish_reviewed", publishArgs, "publish-approved"),
    (e) => e.status === "waiting_approval",
  );
  const approval = f.store.all("approvals").find((a) => a.status === "pending");
  assert.ok(approval.args.actions.every((a) => a.kind === "click"));
  f.runtime.answer(approval.id, true);
  const published = await f.exec(
    f.task,
    "browser_publish_reviewed",
    publishArgs,
    "publish-approved",
  );
  assert.equal(published.status, "completed", JSON.stringify(published));
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].length, 7);
  assert.equal(f.posts[0][0].title, "Reviewed title 0");
  const receipts = Object.values(
    f.store.get("tasks", f.task.id).publicationSubmissions,
  );
  assert.equal(receipts[0].reviewedFiles.length, 7);
  const again = await f.exec(f.task, "browser_publish_reviewed", {
    pageId,
    slug: "seven-files",
    target: "#publish",
  });
  assert.equal(f.posts.length, 1, JSON.stringify(again));
  assert.equal(again.completedActions, 0);
  assert.equal(
    f.store.all("approvals").length,
    1,
    "same publication must not ask for another approval",
  );
  const verifyArgs = {
    pages: f.files.map((file, i) => ({
      ...file,
      language: f.codes[i],
      titlePointer: "/title",
      contentPointers: ["/body"],
      contentSelector: "article",
      imageSelector: "article img",
    })),
    image: { url: f.origin + "/cover.png" },
    sitemapUrl: f.origin + "/sitemap.xml",
    finishTask: true,
  };
  const verified = await f.exec(
    f.task,
    "web_verify_publication",
    verifyArgs,
    "verify-public",
  );
  assert.equal(verified.passed, true, JSON.stringify(verified));
  assert.equal(verified.pages.length, 7);
  assert.equal(new Set(verified.pages.map((p) => p.edition)).size, 7);
  const assistant = {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: "verify-public",
        type: "function",
        function: {
          name: "web_verify_publication",
          arguments: JSON.stringify(verifyArgs),
        },
      },
    ],
  };
  const saved = f.runtime.contexts.append(f.task.id, [
    assistant,
    {
      role: "tool",
      tool_call_id: "verify-public",
      _toolName: "web_verify_publication",
      content: JSON.stringify(verified),
    },
  ]);
  const final = f.runtime.deliveries.finalToolReply(saved, assistant);
  assert.match(final, /\/es\/stories\/seven-files/);
  const incomplete = {
    ...saved,
    publicationVerification: {
      ...saved.publicationVerification,
      pages: saved.publicationVerification.pages.slice(0, 6),
    },
  };
  assert.equal(
    f.runtime.deliveries.finalToolReply(incomplete, assistant),
    null,
  );
  assert.equal(f.posts.length, 1);
});

test("upgrading an old one-file binding replaces refilled targets and blocks untouched legacy fields without another review", async (t) => {
  const f = await editor(t),
    pageId = f.opened.pageId,
    key = JSON.stringify([f.origin, "seven-files"]),
    reviewCount = f.store.all("contentReviews").length;
  f.store.patch("tasks", f.task.id, {
    reviewedPublicationDrafts: {
      [key]: {
        ...f.files.at(-1),
        fields: [
          { target: "#title", pointer: "/title" },
          { target: "div[contenteditable=true]", pointer: "/body" },
        ],
      },
    },
  });
  const title = {
    target: "#title",
    pointer: "/title",
    before: ['button:text-is("English"):visible'],
  };
  const first = await f.exec(f.task, "browser_fill_from_file", {
    pageId,
    ...f.files[0],
    fields: [title],
  });
  assert.equal(first.status, "completed", JSON.stringify(first));
  const migrated = f.store.get("tasks", f.task.id).reviewedPublicationDrafts[
    key
  ];
  assert.equal(
    migrated.fields.filter((field) => field.target === "#title").length,
    1,
  );
  assert.equal(
    migrated.fields.find((field) => field.target === "#title").path,
    f.files[0].path,
  );
  assert.equal(migrated.fields.filter((field) => field.legacy).length, 1);
  const blocked = await f.exec(f.task, "browser_publish_reviewed", {
    pageId,
    slug: "seven-files",
    target: "#publish",
  });
  assert.match(blocked.error, /旧版填表记录.*未重新绑定来源/);
  assert.equal(f.posts.length, 0);
  for (let i = 0; i < f.files.length; i++) {
    const result = await f.exec(f.task, "browser_fill_from_file", {
      pageId,
      ...f.files[i],
      fields: [
        {
          ...title,
          before: [`button:text-is(${JSON.stringify(f.languages[i])}):visible`],
        },
        { target: "div[contenteditable=true]", pointer: "/body" },
      ],
    });
    assert.equal(result.status, "completed", JSON.stringify(result));
  }
  const binding = f.store.get("tasks", f.task.id).reviewedPublicationDrafts[
    key
  ];
  assert.equal(binding.fields.length, 14);
  assert.equal(
    binding.fields.some((field) => field.legacy),
    false,
  );
  assert.equal(f.store.all("contentReviews").length, reviewCount);
  const published = await f.exec(f.task, "browser_publish_reviewed", {
    pageId,
    slug: "seven-files",
    target: "#publish",
  });
  assert.equal(published.status, "completed", JSON.stringify(published));
  assert.equal(f.posts.length, 1);
});

test("a shared editor cannot silently replace another edition when a batch omits its tab", async (t) => {
  const f = await editor(t),
    pageId = f.opened.pageId;
  const key = JSON.stringify([f.origin, "seven-files"]);
  const original = structuredClone(
    f.store.get("tasks", f.task.id).reviewedPublicationDrafts[key],
  );
  // All existing fields are scoped. A new unscoped call must not use whichever
  // language happens to be visible, even if no unscoped key exists yet.
  const result = await f.exec(f.task, "browser_fill_from_file", {
    pageId,
    ...f.files[1],
    fields: [
      { target: "#title", pointer: "/title" },
      { target: "div[contenteditable=true]", pointer: "/body" },
    ],
  });
  assert.match(result.error, /共享编辑框.*整批尚未填写/);
  assert.deepEqual(
    f.store.get("tasks", f.task.id).reviewedPublicationDrafts[key],
    original,
  );
  const observed = await f.exec(f.task, "browser_read", { pageId });
  assert.equal(
    observed.inputs.find((x) => x.id === "title").value,
    "Reviewed title 6",
  );
  assert.equal(f.posts.length, 0);
  assert.equal(f.store.all("approvals").length, 0);
});

test("old shared-body corruption is repaired from the same approved editions and publishes once without another review", async (t) => {
  const f = await editor(t),
    pageId = f.opened.pageId;
  const key = JSON.stringify([f.origin, "seven-files"]);
  const original = structuredClone(
    f.store.get("tasks", f.task.id).reviewedPublicationDrafts[key],
  );
  const reviews = f.store.all("contentReviews").length;
  // Reproduce the real persisted record: zh and zh-hant title fields survived,
  // but their shared unscoped body key retained only zh-hant's source.
  const broken = {
    ...original,
    fields: original.fields
      .filter(
        (field) =>
          !(field.path === f.files[1].path && field.pointer === "/body"),
      )
      .map((field) =>
        [f.files[1].path, f.files[2].path].includes(field.path)
          ? {
              ...field,
              before: [],
              ...(field.pointer === "/title"
                ? {
                    target: `#title[data-language="${field.path === f.files[1].path ? 1 : 2}"]`,
                  }
                : {}),
            }
          : field,
      ),
  };
  f.store.patch("tasks", f.task.id, {
    reviewedPublicationDrafts: { [key]: broken },
  });
  const publish = { pageId, slug: "seven-files", target: "#publish" };
  const blocked = await f.exec(f.task, "browser_publish_reviewed", publish);
  assert.match(blocked.error, /缺少正文绑定.*lang-1.json.*\/body/);
  assert.equal(f.posts.length, 0);
  // Refill only each missing/ambiguous body. Same-edition title siblings can
  // then reuse this observed tab; no content changes or review are needed.
  for (const index of [1, 2]) {
    const filled = await f.exec(f.task, "browser_fill_from_file", {
      pageId,
      ...f.files[index],
      fields: [
        {
          target: "div[contenteditable=true]",
          pointer: "/body",
          before: [
            `button:text-is(${JSON.stringify(f.languages[index])}):visible`,
          ],
        },
      ],
    });
    assert.equal(filled.status, "completed", JSON.stringify(filled));
  }
  const repaired = f.store.get("tasks", f.task.id).reviewedPublicationDrafts[
    key
  ];
  assert.equal(repaired.fields.length, 14);
  assert.equal(
    repaired.fields.filter((field) => field.pointer === "/body").length,
    7,
  );
  assert.equal(
    repaired.fields.filter(
      (field) => field.pointer === "/body" && !field.before.length,
    ).length,
    0,
  );
  const published = await f.exec(f.task, "browser_publish_reviewed", publish);
  assert.equal(published.status, "completed", JSON.stringify(published));
  assert.equal(f.posts.length, 1);
  for (let i = 0; i < 7; i++)
    assert.deepEqual(
      { ...f.posts[0][i], body: f.posts[0][i].body.replace(/\n{3,}/g, "\n\n") },
      {
        title: `Reviewed title ${i}`,
        body: `Approved body ${i}\n\nParagraph two ${i}`,
      },
    );
  const receipts = Object.values(
    f.store.get("tasks", f.task.id).publicationSubmissions,
  );
  assert.equal(receipts[0].reviewedFiles.length, 7);
  assert.deepEqual(
    new Set(receipts[0].reviewedFiles.map((file) => file.sha256)),
    new Set(f.files.map((file) => file.sha256)),
  );
  const again = await f.exec(f.task, "browser_publish_reviewed", publish);
  assert.equal(again.completedActions, 0, JSON.stringify(again));
  assert.equal(f.posts.length, 1);
  assert.equal(f.store.all("contentReviews").length, reviews);
  assert.equal(f.store.all("approvals").length, 0);
});

test("same-file language branches require separate tabs and a scoped repair keeps other editions intact", () => {
  const binding = {
    path: "draft.json",
    sha256: "reviewed",
    fields: [
      {
        target: "#body",
        pointer: "/zh/body",
        before: [],
        path: "draft.json",
        sha256: "reviewed",
      },
    ],
  };
  const args = {
    path: "draft.json",
    sha256: "reviewed",
    fields: [{ target: "#body", pointer: "/zh-hant/body" }],
  };
  assert.throws(
    () => assertUnambiguousReviewedFields(binding, args),
    (error) => error.noEffect === true && /语种页签/.test(error.message),
  );
  args.fields[0].before = ["#traditional-tab"];
  assert.doesNotThrow(() => assertUnambiguousReviewedFields(binding, args));
  const added = mergeReviewedFields(binding, args);
  assert.equal(added.fields.length, 2);
  const repaired = mergeReviewedFields(added, {
    ...args,
    fields: [
      { target: "#body", pointer: "/zh/body", before: ["#simplified-tab"] },
    ],
  });
  assert.equal(repaired.fields.length, 2);
  assert.equal(
    repaired.fields.filter((field) => field.before.length === 0).length,
    0,
  );
  assert.deepEqual(
    repaired.fields.find((field) => field.pointer === "/zh-hant/body").before,
    ["#traditional-tab"],
  );
  assert.throws(
    () =>
      assertUnambiguousReviewedFields(repaired, {
        ...args,
        fields: [
          {
            target: "#body",
            pointer: "/zh/body",
            before: ["#traditional-tab"],
          },
        ],
      }),
    (error) => error.noEffect === true && /与另一语种重复/.test(error.message),
  );
  assert.doesNotThrow(() =>
    assertUnambiguousReviewedFields(repaired, {
      ...args,
      path: "byte-identical-copy.json",
      fields: [
        {
          target: "#body",
          pointer: "/zh/body",
          before: ["#simplified-tab"],
        },
      ],
    }),
  );
});

test("tabbed publication rejects a changed first-language field, missing pointers and changed files before dispatch", async (t) => {
  const f = await editor(t),
    pageId = f.opened.pageId;
  f.runtime.saveBot({ id: f.bot.id, permissions: { files: false } });
  const denied = await f.exec(f.task, "browser_publish_reviewed", {
    pageId,
    slug: "seven-files",
    target: "#publish",
  });
  assert.match(denied.error, /文件权限/);
  assert.equal(f.posts.length, 0);
  f.runtime.saveBot({
    id: f.bot.id,
    permissions: { files: true },
    accessMode: "read_only",
  });
  const readOnly = await f.exec(f.task, "browser_publish_reviewed", {
    pageId,
    slug: "seven-files",
    target: "#publish",
  });
  assert.match(readOnly.error, /只读/);
  assert.equal(f.posts.length, 0);
  f.runtime.saveBot({ id: f.bot.id, accessMode: "full" });
  await f.exec(f.task, "browser_action", {
    pageId,
    actions: [{ kind: "click", target: "#tamper", value: "" }],
  });
  const wrong = await f.exec(f.task, "browser_publish_reviewed", {
    pageId,
    slug: "seven-files",
    target: "#publish",
  });
  assert.match(wrong.error, /lang-0.json.*不一致/);
  assert.equal(f.posts.length, 0);
  const missing = await f.exec(f.task, "browser_fill_from_file", {
    pageId,
    ...f.files[0],
    fields: [
      { target: "#title", pointer: "/title" },
      { target: "#title", pointer: "/nonexistent" },
    ],
  });
  assert.match(missing.error, /实际可用字段/);
  const snapshot = await f.exec(f.task, "browser_read", { pageId });
  assert.equal(
    snapshot.inputs.find((x) => x.id === "title").value,
    "Unreviewed",
  );
  writeFileSync(path.join(f.runtime.workspace, f.files[0].path), "{}");
  const changed = await f.exec(f.task, "browser_publish_reviewed", {
    pageId,
    slug: "seven-files",
    target: "#publish",
  });
  assert.match(changed.error, /已变更/);
  assert.equal(f.posts.length, 0);
});

test("long obsolete action snapshots are compacted but explicitly paged browser evidence remains", () => {
  const old = (name) => ({
    role: "tool",
    _contextId: 1,
    _toolName: name,
    content: JSON.stringify({
      pageId: "p",
      url: "https://example.com/edit",
      inputs: [{}],
      inputCount: 1,
      notices: [],
      nextOffset: 18000,
      textPreview: "old form",
    }),
  });
  const latest = { ...old("browser_action"), _contextId: 2 };
  for (const name of ["browser_action", "browser_read"]) {
    const earlier = old(name),
      view = currentBrowserViews([earlier, latest]).get(earlier);
    assert.equal(
      JSON.parse(view.content).textPreview,
      name === "browser_read" ? "old form" : undefined,
    );
  }
});

test("asynchronous browser recovery is awaited and failed recovery never certifies an unknown write", async (t) => {
  const f = controlFixture(t),
    task = f.root();
  const tool = f.runtime.tools.get("browser_action");
  const args = {
    pageId: "closed",
    actions: [{ kind: "click", target: "#publish", value: "" }],
  };
  const save = (key) =>
    f.store.saveCall({
      id: `${task.id}:${key}`,
      taskId: task.id,
      name: tool.name,
      args,
      effect: true,
      status: "started",
    });
  save("async-recovered");
  tool.recover = async () => {
    await Promise.resolve();
    return {
      recovered: true,
      completedActions: 1,
      writeObservation: { state: "responded" },
    };
  };
  const recovered = await f.exec(task, tool.name, args, "async-recovered");
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.writeObservation.state, "responded");
  save("async-unknown");
  tool.recover = async () => {
    throw new Error("page is closed");
  };
  await assert.rejects(
    f.exec(task, tool.name, args, "async-unknown"),
    (e) => e.status === "needs_attention",
  );
  assert.equal(f.store.call(`${task.id}:async-unknown`).status, "started");
});

test("file-backed browser actions respect a Bot's other task site claim", async (t) => {
  const f = await editor(t);
  const other = f.root(),
    draft = await write(f, other, "other.json", { title: "Another task" });
  const opened = await f.exec(other, "browser_open", { url: f.origin });
  const args = {
    pageId: opened.pageId,
    path: draft.path,
    sha256: draft.sha256,
    fields: [{ target: "#title", pointer: "/title" }],
  };
  await assert.rejects(
    f.exec(other, "browser_fill_from_file", args),
    (e) => e.status === "waiting_lock",
  );
  f.store.patch("tasks", f.task.id, { status: "paused", pauseReason: "user" });
  const result = await f.exec(other, "browser_fill_from_file", args);
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(f.store.get("tasks", f.task.id).status, "paused");
  assert.equal(f.posts.length, 0);
});
