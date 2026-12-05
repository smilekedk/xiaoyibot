import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { writeFileSync } from "node:fs";
import { controlFixture } from "./control-fixture.mjs";
import { hash } from "../server/runtime.mjs";
import { complete } from "../server/model.mjs";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC1sAAAAASUVORK5CYII=",
  "base64",
);
const write = (f, t, p, c, h = "") =>
  f.exec(t, "file_write", {
    path: p,
    content: JSON.stringify(c),
    expectedHash: h,
  });
async function site(t, handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  return `http://127.0.0.1:${server.address().port}`;
}
function imageArtifact(f, task) {
  writeFileSync(path.join(f.runtime.workspace, "cover.png"), png);
  return f.store.put("artifacts", {
    id: "cover",
    path: "cover.png",
    name: "cover",
    workspace: f.runtime.workspace,
    taskId: task.id,
    botId: task.botId,
    sha256: hash(png),
    size: png.length,
    createdAt: new Date().toISOString(),
  });
}
test("a handoff pause remains actionable after consumption and restart, with full original material available", async (t) => {
  const f = controlFixture(t),
    root = f.root(),
    worker = f.runtime.saveBot({ name: "research" });
  const child = f.runtime.enqueue({
    botId: worker.id,
    parentId: root.id,
    source: "delegation",
    goal: "Research",
  });
  const material = "已核实事实及可靠来源。".repeat(2000);
  f.runtime.deliveries.save(child, material);
  f.store.patch("tasks", child.id, {
    status: "paused",
    pauseReason: "handoff",
  });
  for (let i = 0; i < 2; i++) {
    const result = await f.exec(root, "wait_for_tasks", {
      taskIds: [child.id],
    });
    assert.equal(result[0].requiresCoordinatorAction, true);
    assert.match(result[0].note, /不会自行恢复/);
    if (!i) await f.restart();
  }
  const page = f.runtime.agents.readResult(
    { taskId: child.id, offset: 8000, limit: 500 },
    root,
  );
  assert.equal(page.content, material.slice(8000, 8500));
  assert.equal(page.partial, true);
  assert.equal(page.nextOffset, 8500);
  assert.throws(
    () => f.runtime.agents.readResult({ taskId: child.id }, f.root()),
    /当前任务/,
  );
  f.store.patch("tasks", child.id, { pauseReason: "user" });
  await f.exec(root, "wait_for_tasks", { taskIds: [child.id] });
  await assert.rejects(
    f.exec(root, "wait_for_tasks", { taskIds: [child.id] }),
    (e) => e.status === "waiting_children",
  );
  assert.equal(f.store.get("tasks", child.id).status, "paused");
});
test("versioned review requests deduplicate independently of call IDs and cannot erase prior blocking findings", async (t) => {
  const f = controlFixture(t),
    reviewer = f.runtime.saveBot({ name: "Independent reviewer" });
  f.runtime.saveBot({ id: f.bot.id, reviewerId: reviewer.id });
  const root = f.root();
  let artifact = await write(f, root, "article.json", { title: "Wrong date" });
  const args = {
    files: [{ path: artifact.path, sha256: artifact.sha256 }],
    criteria: "Check factual dates, wording suggestions optional",
  };
  const a = await f.exec(root, "request_content_review", args);
  assert.ok(a.taskId, JSON.stringify(a));
  assert.equal(
    (await f.exec(root, "request_content_review", args)).taskId,
    a.taskId,
  );
  assert.match(
    (
      await f.exec(root, "submit_content_review", {
        files: args.files,
        summary: "Pending independent review",
        findings: [],
      })
    ).error,
    /request_content_review/,
  );
  const reviewerTask = f.store.get("tasks", a.taskId);
  const review = await f.exec(reviewerTask, "submit_content_review", {
    files: args.files,
    summary: "Fix date",
    findings: [
      {
        id: "date",
        level: "blocking",
        observed: "Wrong date",
        evidence: "document title",
        requestedChange: "Correct date",
      },
    ],
  });
  assert.equal(review.independent, true);
  assert.equal(review.verdict, "changes_requested");
  const duplicate = await f.exec(reviewerTask, "submit_content_review", {
    files: args.files,
    summary: "forget old issue",
    findings: [],
  });
  assert.equal(duplicate.id, review.id);
  assert.equal(duplicate.verdict, "changes_requested");
  artifact = await write(
    f,
    root,
    "article.json",
    { title: "Correct date" },
    artifact.sha256,
  );
  const follow = {
    ...args,
    files: [{ path: artifact.path, sha256: artifact.sha256 }],
    previousReviewId: review.id,
  };
  const b = await f.exec(root, "request_content_review", follow);
  assert.notEqual(b.taskId, a.taskId);
  const child = f.store.get("tasks", b.taskId);
  assert.match(
    (
      await f.exec(child, "submit_content_review", {
        files: follow.files,
        summary: "pass",
        findings: [],
      })
    ).error,
    /date/,
  );
  assert.match(
    (
      await f.exec(child, "submit_content_review", {
        files: follow.files,
        previousReviewId: "fake",
        summary: "pass",
        findings: [],
      })
    ).error,
    /绑定/,
  );
  const passed = await f.exec(child, "submit_content_review", {
    files: follow.files,
    summary: "Corrected",
    findings: [
      {
        id: "style",
        level: "optional",
        observed: "Could be shorter",
        evidence: "title",
        requestedChange: "Optional",
      },
    ],
    resolutions: [{ id: "date", evidence: "New title corrected" }],
  });
  assert.equal(passed.verdict, "pass");
  assert.equal(passed.previousReviewId, review.id);
  assert.equal(
    (await f.exec(root, "request_content_review", follow)).review.id,
    passed.id,
  );
  assert.match(
    (await f.exec(f.root(), "request_content_review", follow)).error,
    /本任务链/,
  );
});
test("file-backed form fill preserves exact text, one approval, and rejects changed versions", async (t) => {
  const base = await site(t, (_req, res) => {
    res.setHeader("content-type", "text/html;charset=utf-8");
    res.end(
      '<textarea id="body" name="body"></textarea><textarea id="sources" name="sources"></textarea>',
    );
  });
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const root = f.root(),
    draft = {
      body: "大げさなほど丁重に。\n准确原文，不要改写。",
      sources: ["https://one.example", "https://two.example"],
      invalid: ["one", { url: "two" }],
    },
    a = await write(f, root, "drafts/draft.json", draft);
  const page = await f.exec(root, "browser_open", { url: base });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "ask" } });
  const args = {
    pageId: page.pageId,
    path: "./" + a.path.replaceAll("\\", "/"),
    sha256: a.sha256,
    fields: [
      { target: "#body", pointer: "/body" },
      { target: "#sources", pointer: "/sources" },
    ],
  };
  await assert.rejects(
    f.exec(root, "browser_fill_from_file", args, "fill"),
    (e) => e.status === "waiting_approval",
  );
  const approval = f.store.all("approvals").find((a) => a.status === "pending");
  f.runtime.answer(approval.id, true);
  const result = await f.exec(root, "browser_fill_from_file", args, "fill");
  assert.equal(result.completedActions, 2, JSON.stringify(result));
  assert.equal(f.store.all("approvals").length, 1);
  const read = await f.exec(root, "browser_read", {
    pageId: page.pageId,
    fields: ["body"],
  });
  assert.ok(JSON.stringify(read).includes("丁重"), JSON.stringify(read));
  const sourceRead = await f.exec(root, "browser_read", {
    pageId: page.pageId,
    fields: ["sources"],
  });
  assert.ok(
    JSON.stringify(sourceRead).includes(
      "https://one.example\\nhttps://two.example",
    ),
    JSON.stringify(sourceRead),
  );
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  await f.exec(root, "browser_action", {
    pageId: page.pageId,
    actions: [{ kind: "fill", target: "#body", value: "Keep unchanged" }],
  });
  const invalid = await f.exec(root, "browser_fill_from_file", {
    ...args,
    fields: [
      { target: "#body", pointer: "/body" },
      { target: "#sources", pointer: "/invalid" },
    ],
  });
  assert.ok(invalid.error);
  const unchanged = await f.exec(root, "browser_read", {
    pageId: page.pageId,
    fields: ["body"],
  });
  assert.ok(
    JSON.stringify(unchanged).includes("Keep unchanged"),
    JSON.stringify(unchanged),
  );
  f.runtime.saveBot({ id: f.bot.id, accessMode: "read_only" });
  assert.match(
    (await f.exec(root, "browser_fill_from_file", args)).error,
    /只读/,
  );
  f.runtime.saveBot({ id: f.bot.id, accessMode: "full" });
  writeFileSync(
    path.join(f.runtime.workspace, a.path),
    JSON.stringify({ body: "changed" }),
  );
  assert.match(
    (await f.exec(root, "browser_fill_from_file", args)).error,
    /版本已变化/,
  );
});
test("file fill switches async language panels in one authorized batch, recovers without replay and rejects changed hashes before clicks", async (t) => {
  const events = [];
  const langs = ["en", "zh", "ja"];
  const base = await site(t, async (req, res) => {
    if (req.url.startsWith("/tab/")) {
      await new Promise((r) => setTimeout(r, 220));
      return res.end("ready");
    }
    if (req.url.startsWith("/event/")) {
      events.push(req.url);
      return res.end("ok");
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<body>${langs.map((lang) => `<button id="${lang}-tab" type="button" onclick="show('${lang}')">${lang}</button><section id="${lang}" hidden>${Array.from({ length: 6 }, (_, i) => `<textarea id="${lang}-${i}" name="${lang}-${i}"></textarea>`).join("")}</section>`).join("")}<textarea id="hidden" hidden></textarea><script>
      async function show(lang){await fetch('/tab/'+lang);for(const s of document.querySelectorAll('section'))s.hidden=s.id!==lang;fetch('/event/tab-'+lang);}
      document.addEventListener('input',e=>fetch('/event/input-'+e.target.id));
    </script></body>`);
  });
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const root = f.root();
  const draft = Object.fromEntries(
    langs.map((lang) => [
      lang,
      Array.from({ length: 6 }, (_, i) => `${lang} exact ${i} 本文。`),
    ]),
  );
  const artifact = await write(f, root, "batch.json", draft);
  const page = await f.exec(root, "browser_open", { url: base });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "ask" } });
  const fields = langs.flatMap((lang) =>
    draft[lang].map((_, i) => ({
      target: `#${lang}-${i}`,
      pointer: `/${lang}/${i}`,
      ...(i === 0 ? { before: [`#${lang}-tab`] } : {}),
    })),
  );
  const args = {
    pageId: page.pageId,
    path: artifact.path,
    sha256: artifact.sha256,
    fields: [...fields, { target: "#hidden", pointer: "/en/0" }],
  };
  await assert.rejects(
    f.exec(root, "browser_fill_from_file", args, "batch-fill"),
    (e) => e.status === "waiting_approval",
  );
  const approval = f.store.all("approvals").find((a) => a.status === "pending");
  assert.equal(approval.name, "browser_action");
  assert.equal(
    approval.args.actions.filter((a) => a.kind === "click").length,
    3,
  );
  assert.equal(events.length, 0);
  f.runtime.answer(approval.id, true);
  const result = await f.exec(
    root,
    "browser_fill_from_file",
    args,
    "batch-fill",
  );
  assert.equal(result.status, "partial", JSON.stringify(result));
  assert.equal(result.completedActions, 21);
  assert.equal(result.notExecuted.length, 1);
  assert.equal(result.notExecuted[0].target, "#hidden");
  const seen = await f.exec(root, "browser_read", {
    pageId: page.pageId,
    fields: langs.flatMap((lang) => draft[lang].map((_, i) => `${lang}-${i}`)),
  });
  assert.equal(seen.inputs.length, 18);
  for (const lang of langs)
    for (let i = 0; i < 6; i++)
      assert.equal(
        seen.inputs.find((n) => n.id === `${lang}-${i}`).value,
        draft[lang][i],
      );
  assert.equal(events.filter((e) => e.includes("input-")).length, 18);
  const eventCount = events.length;
  // A resumed call returns its recorded prefix, not a second set of inputs.
  await f.exec(root, "browser_fill_from_file", args, "batch-fill");
  assert.equal(events.length, eventCount);
  assert.equal(f.store.all("approvals").length, 1);
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  const stale = await f.exec(root, "browser_fill_from_file", {
    ...args,
    sha256: "0".repeat(64),
  });
  assert.match(stale.error, /版本已变化/);
  assert.equal(events.length, eventCount);
  f.runtime.saveBot({ id: f.bot.id, accessMode: "read_only" });
  assert.match(
    (await f.exec(root, "browser_fill_from_file", args)).error,
    /只读/,
  );
  assert.equal(events.length, eventCount);
});

test("public verification compares ordered approved text and exact cover, batches shared images, and rejects unrelated artifacts", async (t) => {
  let imageRequests = 0,
    wrong = false,
    wrongAlt = false,
    missingNote = false,
    reversed = false;
  let base;
  base = await site(t, (req, res) => {
    if (req.url === "/cover.png") {
      imageRequests++;
      res.setHeader("content-type", "image/png");
      return res.end(wrong ? Buffer.from("wrong") : png);
    }
    if (req.url === "/sitemap.xml") {
      res.setHeader("content-type", "text/xml");
      return res.end(
        `<urlset>${["en", "zh", "ja"].map((lang) => `<url><loc>${base}/${lang}</loc></url>`).join("")}</urlset>`,
      );
    }
    res.setHeader("content-type", "text/html;charset=utf-8");
    res.end(
      `<html><head><link rel="canonical" href="${base}${req.url}"></head><body><h1>A verified story</h1><article>${missingNote ? "" : "<aside>A source note.</aside>"}${reversed ? "<p>大げさなほど丁重に。</p><p>First verified fact.</p>" : "<p>First verified fact.</p><p>大げさなほど丁重に。</p>"}<img id="cover" src="/cover.png" alt="${wrongAlt ? "An old unrelated cover" : "A new verified cover"}"></article><aside><img src="/old.png"></aside></body></html>`,
    );
  });
  const f = controlFixture(t);
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const root = f.root(),
    a = await write(f, root, "article.json", {
      title: "A verified story",
      alt: "A new verified cover",
      paragraphs: ["First verified fact.", "大げさなほど丁重に。"],
      note: "A source note.",
    }),
    img = imageArtifact(f, root);
  const args = {
    pages: ["en", "zh", "ja"].map((lang) => ({
      url: base + "/" + lang,
      path: a.path,
      sha256: a.sha256,
      contentSelector: "article",
      titlePointer: "/title",
      contentPointers: ["/paragraphs", "/note"],
      imageSelector: "#cover",
      altPointer: "/alt",
    })),
    image: { path: img.path, sha256: img.sha256 },
    sitemapUrl: base + "/sitemap.xml",
  };
  let result = await f.exec(root, "web_verify_publication", args);
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.equal(imageRequests, 1);
  assert.equal(f.store.all("approvals").length, 0);
  missingNote = true;
  assert.equal(
    (await f.exec(root, "web_verify_publication", args)).pages[0].missing[0]
      .pointer,
    "/note",
  );
  missingNote = false;
  reversed = true;
  assert.equal(
    (await f.exec(root, "web_verify_publication", args)).passed,
    false,
  );
  reversed = false;
  wrongAlt = true;
  result = await f.exec(root, "web_verify_publication", args);
  assert.equal(result.passed, false);
  assert.equal(result.pages[0].cover.altMatches, false);
  wrongAlt = false;
  wrong = true;
  result = await f.exec(root, "web_verify_publication", args);
  assert.equal(result.passed, false);
  assert.equal(result.pages[0].cover.matches, false);
  assert.match(
    (await f.exec(f.root(), "web_verify_publication", args)).error,
    /本任务链/,
  );
  f.store.patch("settings", "global", { operationPolicy: "ask_all" });
  await assert.rejects(
    f.exec(root, "web_verify_publication", args),
    (e) => e.status === "waiting_approval",
  );
});
test("publication source links match visible labels and hrefs without requiring visible URLs, and wrong or missing links fail", async (t) => {
  let base,
    mode = "correct";
  base = await site(t, (req, res) => {
    if (req.url === "/cover.png") {
      res.setHeader("content-type", "image/png");
      return res.end(png);
    }
    const link = `<a href="${mode === "wrong-url" ? "/wrong" : "/source"}">${mode === "wrong-title" ? "Unrelated source" : "Verified source ↗"}</a>`;
    res.setHeader("content-type", "text/html;charset=utf-8");
    res.end(
      `<html><head><link rel="canonical" href="${base}/article"></head><body><h1>Story</h1><main>Approved body<img id="cover" src="/cover.png">${mode === "outside" ? "" : link}</main>${mode === "outside" ? link : ""}</body></html>`,
    );
  });
  const f = controlFixture(t),
    root = f.root();
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const a = await write(f, root, "links-draft.json", {
    title: "Story",
    body: "Approved body",
    sources: [`Verified source | ${base}/source`],
    malformed: ["label without address"],
  });
  const args = {
    pages: [
      {
        url: base + "/article",
        path: a.path,
        sha256: a.sha256,
        contentSelector: "main",
        titlePointer: "/title",
        contentPointers: ["/body"],
        linkPointers: ["/sources"],
        imageSelector: "#cover",
      },
    ],
    image: { url: base + "/cover.png" },
  };
  let result = await f.exec(root, "web_verify_publication", args);
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.equal(result.pages[0].links[0].matched, true);
  for (mode of ["wrong-url", "wrong-title", "outside"]) {
    result = await f.exec(root, "web_verify_publication", args);
    assert.equal(result.passed, false, mode);
    assert.equal(result.pages[0].links[0].matched, false, mode);
  }
  mode = "correct";
  result = await f.exec(root, "web_verify_publication", {
    ...args,
    pages: [{ ...args.pages[0], linkPointers: ["/malformed"] }],
  });
  assert.equal(result.passed, false);
  assert.match(result.pages[0].error, /无效/);
  assert.equal(f.store.all("approvals").length, 0);
});

test("an existing remote cover is verified without downloads or approvals, but a different URL and a changed historical hash fail", async (t) => {
  let base,
    actualImage = "/cover.png",
    imageRequests = 0;
  base = await site(t, (req, res) => {
    if (req.url.endsWith(".png")) {
      imageRequests++;
      res.setHeader("content-type", "image/png");
      return res.end(png);
    }
    res.setHeader("content-type", "text/html;charset=utf-8");
    res.end(
      `<html><head><link rel="canonical" href="${base}/article"></head><body><h1>Verified</h1><main>Approved text<img id="cover" src="${actualImage}" alt="Approved cover"></main></body></html>`,
    );
  });
  const f = controlFixture(t),
    root = f.root();
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const draft = await write(f, root, "draft.json", {
    title: "Verified",
    body: "Approved text",
    alt: "Approved cover",
  });
  const args = {
    pages: [
      {
        url: base + "/article",
        path: draft.path,
        sha256: draft.sha256,
        contentSelector: "main",
        titlePointer: "/title",
        contentPointers: ["/body"],
        imageSelector: "#cover",
        altPointer: "/alt",
      },
    ],
    image: { url: base + "/cover.png" },
  };
  let result = await f.exec(root, "web_verify_publication", args);
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.equal(imageRequests, 1);
  assert.equal(result.imageReference.historicalHashProvided, false);
  assert.equal(result.imageReference.mode, "retained_url");
  assert.equal(f.store.all("approvals").length, 0);
  assert.equal(f.store.all("artifacts").length, 1);
  actualImage = "/old.png";
  result = await f.exec(root, "web_verify_publication", args);
  assert.equal(result.passed, false);
  assert.equal(result.pages[0].cover.matches, false);
  actualImage = "/cover.png";
  result = await f.exec(root, "web_verify_publication", {
    ...args,
    image: { ...args.image, sha256: hash(png) },
  });
  assert.equal(result.passed, true);
  assert.equal(result.imageReference.historicalHashProvided, true);
  assert.match(
    (
      await f.exec(root, "web_verify_publication", {
        ...args,
        image: { ...args.image, sha256: "0".repeat(64) },
      })
    ).error,
    /sha256 不一致/,
  );
  assert.match(
    (
      await f.exec(root, "web_verify_publication", {
        ...args,
        image: { ...args.image, path: "wrong.png" },
      })
    ).error,
    /不能同时/,
  );
  f.store.patch("settings", "global", { allowLocalNetwork: false });
  assert.ok((await f.exec(root, "web_verify_publication", args)).error);
});

test("transient empty model responses retry the model request without replaying a completed file write", async (t) => {
  let count = 0;
  const base = await site(t, async (req, res) => {
    for await (const _ of req) {
    }
    res.setHeader("content-type", "application/json");
    const message =
      ++count === 1
        ? {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "write_once",
                type: "function",
                function: {
                  name: "file_write",
                  arguments: JSON.stringify({
                    path: "once.txt",
                    content: "exact content",
                    expectedHash: "",
                  }),
                },
              },
            ],
          }
        : count === 2
          ? { role: "assistant", content: null }
          : { role: "assistant", content: "File delivered, complete." };
    res.end(
      JSON.stringify({
        choices: [
          {
            message,
            finish_reason: message.tool_calls ? "tool_calls" : "stop",
          },
        ],
      }),
    );
  });
  const f = controlFixture(t, { complete });
  f.runtime.saveBot({
    id: f.bot.id,
    provider: "custom",
    baseUrl: base,
    model: "local-test",
    apiKey: "fixture-test-key",
  });
  const root = f.root();
  await f.runtime.run(root.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", root.id).status, "queued");
  assert.equal(f.store.get("tasks", root.id).retries, 1);
  await f.runtime.run(root.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", root.id).status, "completed");
  assert.equal(count, 3);
  assert.equal(
    f.store.calls(root.id).filter((c) => c.name === "file_write").length,
    1,
  );
});
test("file selection is not upload; confirmed hash selects the new image rather than an old similarly named option", async (t) => {
  let uploads = 0;
  const base = await site(t, async (req, res) => {
    if (req.url === "/upload") {
      for await (const _ of req) {
      }
      uploads++;
      res.writeHead(201, { "content-type": "application/json" });
      return res.end(JSON.stringify({ url: "/images/new.png" }));
    }
    res.setHeader("content-type", "text/html;charset=utf-8");
    res.end(
      `<input type="file" id="file"><button id="send">Upload</button><select name="cover"><option value="/images/old.png">result-1.png</option></select><script>document.querySelector('#send').onclick=async()=>{const data=new FormData();data.append('file',document.querySelector('#file').files[0]);const response=await fetch('/upload',{method:'POST',body:data});const result=await response.json();document.querySelector('select').add(new Option('result-1.png',result.url));};</script>`,
    );
  });
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  const root = f.root(),
    img = imageArtifact(f, root),
    page = await f.exec(root, "browser_open", { url: base });
  const selected = await f.exec(root, "browser_action", {
    pageId: page.pageId,
    actions: [{ kind: "upload", target: "#file", value: img.path }],
  });
  assert.equal(selected.uploads[0].status, "selected");
  assert.equal(uploads, 0);
  const select = { pageId: page.pageId, target: "select", sha256: img.sha256 };
  assert.match(
    (await f.exec(root, "browser_select_uploaded_image", select)).error,
    /成功回执/,
  );
  const sent = await f.exec(root, "browser_action", {
    pageId: page.pageId,
    actions: [{ kind: "click", target: "#send", value: "" }],
  });
  assert.equal(sent.uploads[0].status, "confirmed");
  assert.equal(uploads, 1);
  const matched = await f.exec(root, "browser_select_uploaded_image", select);
  assert.equal(matched.completedActions, 1, JSON.stringify(matched));
  const actual = await f.exec(root, "browser_read", {
    pageId: page.pageId,
    fields: ["cover"],
  });
  assert.equal(actual.inputs[0].value, "/images/new.png");
  const duplicate = await f.exec(root, "browser_action", {
    pageId: page.pageId,
    actions: [
      { kind: "upload", target: "#file", value: img.path },
      { kind: "click", target: "#send", value: "" },
    ],
  });
  assert.equal(duplicate.completedActions, 0);
  assert.equal(uploads, 1);
  assert.equal(f.store.all("approvals").length, 0);
});
test("live coordination state changes without invalidating the stable initial model prompt", async (t) => {
  const inputs = [];
  const f = controlFixture(t, {
    complete: async (_bot, messages) => {
      inputs.push(messages);
      return { role: "assistant", content: "Done" };
    },
  });
  const root = f.root();
  await f.runtime.run(root.id, new AbortController().signal);
  f.store.patch("tasks", root.id, {
    status: "queued",
    result: null,
    steps: 17,
  });
  await f.runtime.run(root.id, new AbortController().signal);
  assert.equal(inputs[0][0].content, inputs[1][0].content);
  assert.notEqual(
    inputs[0].findLast((m) => m.role === "system").content,
    inputs[1].findLast((m) => m.role === "system").content,
  );
});
test(
  "Windows terminal returns UTF-8 errors and does not report failed PowerShell commands as success",
  { skip: process.platform !== "win32" },
  async (t) => {
    const f = controlFixture(t);
    f.runtime.saveBot({ id: f.bot.id, permissions: { shell: "auto" } });
    const result = await f.exec(f.root(), "terminal_run", {
      command:
        "Write-Output '中文'; Write-Error '核验失败'; Write-Output 'should not execute'",
    });
    assert.equal(result.exitCode, 1, JSON.stringify(result));
    assert.match(result.stdout, /中文/);
    assert.match(result.stderr, /核验失败/);
    assert.ok(!result.stdout.includes("should not execute"));
  },
);

test("an independent reviewer cannot finish with a chat-only pass or loop indefinitely without a formal verdict", async (t) => {
  const f = controlFixture(t, {
    complete: async () => ({ role: "assistant", content: "Looks good, pass." }),
  });
  const reviewer = f.runtime.saveBot({ name: "independent" });
  f.runtime.saveBot({ id: f.bot.id, reviewerId: reviewer.id });
  const root = f.root(),
    draft = await write(f, root, "review-me.json", { title: "Review" });
  const request = await f.exec(root, "request_content_review", {
    files: [{ path: draft.path, sha256: draft.sha256 }],
    criteria: "Verify facts",
  });
  await f.runtime.run(request.taskId, new AbortController().signal);
  const task = f.store.get("tasks", request.taskId);
  assert.equal(task.status, "failed");
  assert.equal(task.missingReviewAttempts, 2);
  assert.match(task.error, /未提交版本化结论/);
  assert.equal(f.store.all("contentReviews").length, 0);
});
