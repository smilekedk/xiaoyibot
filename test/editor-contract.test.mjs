import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { controlFixture } from "./control-fixture.mjs";
import { browserContextView } from "../server/browser-observation.mjs";
import { webReadContextView } from "../server/web-read-view.mjs";

test("long web receipts keep decoded body references and lossless continuation through context compaction", (t) => {
  const f = controlFixture(t),
    task = f.root();
  const body = '正文 "引用"\\路径\n'.repeat(2500);
  const seq = f.store.appendContext(task.id, { role: "tool", content: body });
  const data = {
    url: "https://example.test/source",
    status: 403,
    error: "Source returned a limited preview",
    text: body.slice(0, 15000),
    totalCharacters: body.length,
    fullTextRef: `context:${seq}`,
    historyRef: `context:${seq}`,
    nextOffset: 15000,
    contentHash: "body-version",
    links: Array.from({ length: 80 }, (_, i) => ({
      title: "Navigation ".repeat(15),
      url: `https://example.test/${i}`,
    })),
  };
  f.runtime.contexts.append(task.id, [
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "web-call",
          type: "function",
          function: {
            name: "web_read",
            arguments: JSON.stringify({ url: data.url }),
          },
        },
      ],
    },
    {
      role: "tool",
      tool_call_id: "web-call",
      _toolName: "web_read",
      content: JSON.stringify(data),
    },
  ]);
  const messages = f.runtime.contexts.prepare(
    f.store.get("tasks", task.id),
    f.bot,
    "system",
    [],
  );
  const receipt = JSON.parse(messages.find((m) => m.role === "tool").content);
  assert.equal(receipt.fullTextRef, `context:${seq}`);
  assert.equal(receipt.historyRef, receipt.fullTextRef);
  assert.notEqual(receipt.metadataRef, receipt.fullTextRef);
  assert.equal(receipt.status, 403);
  assert.equal(receipt.error, data.error);
  assert.equal(receipt.nextOffset, receipt.text.length);
  assert.ok(receipt.omittedLinks > 0);
  let restored = receipt.text,
    offset = receipt.nextOffset;
  while (offset !== null) {
    const page = f.runtime.contexts.read(
      { ref: receipt.fullTextRef, offset, limit: 7000 },
      task,
    );
    restored += page.content;
    offset = page.nextOffset;
  }
  assert.equal(restored, body);
  assert.throws(
    () => f.runtime.contexts.read({ ref: receipt.fullTextRef }, f.root()),
    /无权/,
  );
});

test("web preview stays bounded with escaped text or oversized metadata without confusing archive offsets", () => {
  const data = {
    text: '"\\\n'.repeat(10000),
    totalCharacters: 30000,
    fullTextRef: "context:1",
    links: [],
    status: 200,
  };
  for (const extra of [{}, { unexpectedMetadata: "x".repeat(10000) }]) {
    const original = {
      _toolName: "web_read",
      _contextId: 2,
      content: JSON.stringify({ ...data, ...extra }),
    };
    const view = webReadContextView(original, 1800),
      result = JSON.parse(view.content);
    assert.ok(view.content.length <= 1800);
    assert.equal(result.fullTextRef, "context:1");
    assert.equal(result.metadataRef, "context:2");
    assert.equal(result.nextOffset, result.text.length);
    assert.equal(result.text, data.text.slice(0, result.text.length));
  }
});

test("raw JSON paging retains every byte without repeating all field statistics", async (t) => {
  const f = controlFixture(t),
    task = f.root();
  const content = JSON.stringify({
    en: { body: "long source ".repeat(2000) },
    ja: { body: "原文".repeat(2000) },
  });
  await f.exec(task, "file_write", {
    path: "long.json",
    content,
    expectedHash: "",
  });
  let offset = 0,
    restored = "",
    pages = 0;
  while (offset !== null) {
    const page = await f.exec(task, "file_read", {
      path: "long.json",
      offset,
      limit: 6000,
    });
    assert.equal(page.json.valid, true);
    if (!pages) assert.ok(page.json.fields.length > 1);
    else {
      assert.equal(page.json.fields, undefined);
      assert.equal(page.json.fieldStatisticsOnFirstPage, true);
    }
    restored += page.content;
    offset = page.nextOffset;
    pages++;
  }
  assert.ok(pages > 2);
  assert.equal(restored, content);
});

test("editor labels and hints survive observation; explicit section validation prevents every batch action", async (t) => {
  let effects = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/effect") {
      effects++;
      return res.end("ok");
    }
    res.setHeader("Content-Type", "text/html;charset=utf-8");
    res.end(`<a href="#same" class="nav-link" onclick="document.title='navigation'">Navigation</a><a href="#same" class="article-title" onclick="document.title='article'">Article</a><button id="tab" onclick="fetch('/effect',{method:'POST'})">English</button>
      <label><span>正文</span><textarea id="body" name="body">KEEP ARTICLE VALUE</textarea><small>用 ## 小标题分节，用空行分段。</small></label>
      <label><span>标题</span><input id="title" name="title" required minlength="2" maxlength="80" aria-describedby="help private-help"></label>
      <small id="help">A clear title</small><small id="private-help" data-xiaoyi-private>PRIVATE SENTINEL</small>
      <label>Login<input type="password" value="PASSWORD SENTINEL"></label>`);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const f = controlFixture(t, { browserHeadless: true }),
    task = f.root();
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  const opened = await f.exec(task, "browser_open", {
    url: `http://127.0.0.1:${server.address().port}/`,
  });
  const body = opened.inputs.find((i) => i.id === "body"),
    title = opened.inputs.find((i) => i.id === "title");
  assert.equal(body.label, "正文");
  assert.match(body.description, /## 小标题分节/);
  assert.equal(title.description, "A clear title");
  assert.deepEqual(title.constraints, {
    maxLength: 80,
    minLength: 2,
    required: true,
  });
  assert.ok(
    !JSON.stringify(
      opened.inputs.map(({ label, description }) => ({ label, description })),
    ).includes("SENTINEL"),
  );
  assert.ok(!body.label.includes("ARTICLE VALUE"));
  const article = opened.elements.find((e) => e.text === "Article");
  const nav = opened.elements.find((e) => e.text === "Navigation");
  assert.notEqual(article.selector, nav.selector);
  const selected = await f.exec(task, "browser_action", {
    pageId: opened.pageId,
    actions: [{ kind: "click", target: article.selector, value: "" }],
  });
  assert.equal(selected.title, "article");
  const compact = JSON.parse(
    browserContextView(
      {
        _toolName: "browser_read",
        _contextId: 7,
        content: JSON.stringify(opened),
      },
      8000,
    ).content,
  );
  assert.deepEqual(
    compact.fields.find((i) => i.selector === "#title").constraints,
    title.constraints,
  );
  assert.match(
    compact.fields.find((i) => i.selector === "#body").description,
    /##/,
  );
  const value =
    "Opening paragraph ".repeat(30) + "\n\n## Heading\n\nVerified text.";
  const artifact = await f.exec(task, "file_write", {
    path: "article.json",
    content: JSON.stringify({ body: value }),
    expectedHash: "",
  });
  const args = {
    pageId: opened.pageId,
    path: artifact.path,
    sha256: artifact.sha256,
    fields: [
      {
        target: "#body",
        pointer: "/body",
        format: "markdown_sections",
        before: ["#tab"],
      },
    ],
  };
  const rejected = await f.exec(task, "browser_fill_from_file", args);
  assert.match(rejected.error, /未以 ##/);
  assert.equal(effects, 0);
  assert.equal(
    (
      await f.exec(task, "browser_read", {
        pageId: opened.pageId,
        fields: ["body"],
      })
    ).inputs[0].value,
    "KEEP ARTICLE VALUE",
  );
  assert.equal(f.store.all("approvals").length, 0);
  // Ordinary Markdown remains valid without this opt-in site-specific contract.
  const ordinary = await f.exec(task, "browser_fill_from_file", {
    ...args,
    fields: [{ target: "#body", pointer: "/body" }],
  });
  assert.equal(ordinary.completedActions, 1);
  assert.equal(
    (
      await f.exec(task, "browser_read", {
        pageId: opened.pageId,
        fields: ["body"],
      })
    ).inputs[0].value,
    value,
  );
  const corrected = await f.exec(task, "file_write", {
    path: artifact.path,
    content: JSON.stringify({ body: "## Opening\n\n" + value }),
    expectedHash: artifact.sha256,
  });
  const passed = await f.exec(task, "browser_fill_from_file", {
    ...args,
    sha256: corrected.sha256,
  });
  assert.equal(passed.completedActions, 2, JSON.stringify(passed));
  assert.equal(effects, 1);
});
