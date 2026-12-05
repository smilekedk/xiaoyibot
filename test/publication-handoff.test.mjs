import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { hash } from "../server/runtime.mjs";
import { publicationVerificationHandoff } from "../server/publication-handoff.mjs";
import { controlFixture } from "./control-fixture.mjs";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC1sAAAAASUVORK5CYII=",
  "base64",
);
async function fixture(t) {
  let origin,
    requests = 0,
    editions;
  const server = http.createServer((req, res) => {
    requests++;
    if (req.url === "/cover.png") {
      res.setHeader("content-type", "image/png");
      return res.end(png);
    }
    if (req.url === "/sitemap.xml") {
      res.setHeader("content-type", "text/xml");
      return res.end(
        `<urlset>${(editions || ["en"]).map((l) => `<url><loc>${origin}/${l}/stories/new/</loc></url>`).join("")}</urlset>`,
      );
    }
    res.setHeader("content-type", "text/html;charset=utf-8");
    const language =
      editions?.find((l) => req.url.startsWith(`/${l}/`)) || "en";
    res.end(
      `<html lang="${language}"><head><link rel="canonical" href="${origin}/${language}/stories/new/"></head><body><h1>Current title${editions ? " " + language : ""}</h1><main><p>Current approved body${editions ? " " + language : ""}.</p><img id="cover" src="/cover.png" alt="Current cover${editions ? " " + language : ""}"></main></body></html>`,
    );
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((r) => server.close(r)));
  let models = 0;
  const f = controlFixture(t, {
    complete: async () => {
      models++;
      return { role: "assistant", content: "需要检查差异" };
    },
  });
  f.bot = f.runtime.saveBot({ id: f.bot.id, botKind: "main" });
  await f.runtime.botWorkspaces.setDirectory(
    f.bot.botWorkspaceId,
    path.join(f.directory, "site-work"),
  );
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const enqueue = () =>
    f.runtime.enqueue({
      botId: f.bot.id,
      siteOrigin: origin,
      goal: "选题并发布一篇文章，独立审核最终稿。公开页面核验通过后直接交付链接。",
    });
  const prior = enqueue(),
    task = enqueue();
  const draft = await f.exec(task, "file_write", {
    path: "current.json",
    expectedHash: "",
    content: JSON.stringify({
      slug: "new",
      en: {
        title: "Current title",
        body: "Current approved body.",
        alt: "Current cover",
      },
    }),
  });
  writeFileSync(path.join(task.workspace, "cover.png"), png);
  const image = f.store.put("artifacts", {
    id: "image",
    taskId: task.id,
    botId: task.botId,
    path: "cover.png",
    workspace: task.workspace,
    sha256: hash(png),
  });
  const page = {
    path: "old.json",
    sha256: "old-hash",
    url: origin + "/en/stories/old/",
    titlePointer: "/en/title",
    contentPointers: ["/en/body"],
    altPointer: "/en/alt",
    contentSelector: "main",
    imageSelector: "#cover",
  };
  const oldCall = {
    id: prior.id + ":verified",
    taskId: prior.id,
    name: "web_verify_publication",
    status: "done",
    args: {
      pages: [page],
      image: { path: "old.png", sha256: "old-image" },
      sitemapUrl: origin + "/sitemap.xml",
    },
    result: JSON.stringify({
      passed: true,
      pages: [
        {
          passed: true,
          titleMatches: true,
          cover: { matches: true },
          url: page.url,
        },
      ],
    }),
  };
  f.store.saveCall(oldCall);
  f.store.patch("tasks", prior.id, {
    status: "completed",
    publicationVerification: { passed: true, callId: oldCall.id },
    publicationSubmissions: {
      old: {
        state: "responded",
        origin,
        verificationCallId: oldCall.id,
        verifiedPublicUrls: [page.url],
      },
    },
  });
  const reviewer = f.runtime.saveBot({
    name: "Independent reviewer",
    botKind: "member",
    botWorkspaceId: f.bot.botWorkspaceId,
  });
  const reviewTask = f.runtime.enqueue({
    botId: reviewer.id,
    parentId: task.id,
    goal: "independent review",
    source: "content-review",
  });
  f.store.patch("tasks", reviewTask.id, {
    status: "completed",
    agentResultCollected: true,
  });
  f.store.put("contentReviews", {
    id: "signed",
    taskId: reviewTask.id,
    botId: reviewer.id,
    rootId: task.id,
    independent: true,
    verdict: "pass",
    files: [{ path: draft.path, sha256: draft.sha256 }],
  });
  const published = {
    id: task.id + ":published",
    taskId: task.id,
    name: "browser_action",
    status: "done",
    startedAt: "2026-01-01T00:01:00.000Z",
    finishedAt: "2026-01-01T00:01:01.000Z",
    args: { pageId: "page" },
    result: JSON.stringify({
      status: "completed",
      writeObservation: {
        state: "responded",
        requests: [{ method: "POST", status: 200 }],
      },
    }),
  };
  f.store.saveCall(published);
  f.store.saveCall({
    id: task.id + ":selected",
    taskId: task.id,
    name: "browser_select_uploaded_image",
    status: "done",
    finishedAt: "2026-01-01T00:00:59.000Z",
    args: { pageId: "page", sha256: image.sha256 },
    result: JSON.stringify({ status: "completed", imageSha256: image.sha256 }),
  });
  const uploadId =
    "upload_" + hash(JSON.stringify([task.id, origin, image.sha256]));
  f.store.put("websiteUploads", {
    id: uploadId,
    rootId: task.id,
    taskId: task.id,
    origin,
    sha256: image.sha256,
    confirmedAt: "2026-01-01T00:00:58.000Z",
    url: origin + "/cover.png",
  });
  f.store.patch("tasks", task.id, {
    publicationSubmissions: {
      current: {
        origin,
        slug: "new",
        state: "responded",
        callId: published.id,
        reviewedPath: draft.path,
        reviewedSha256: draft.sha256,
        reviewId: "signed",
      },
    },
    reviewedPublicationDrafts: {
      [JSON.stringify([origin, "new"])]: {
        path: draft.path,
        sha256: draft.sha256,
        fields: ["/en/title", "/en/body", "/en/alt"].map((pointer) => ({
          pointer,
          target: pointer,
        })),
      },
    },
  });
  return Object.assign(f, {
    task,
    prior,
    published,
    draft,
    oldCall,
    origin,
    fresh: () => f.store.get("tasks", task.id),
    models: () => models,
    requests: () => requests,
    setEditions: (value) => {
      editions = value;
    },
    next: () => {
      const current = f.store.get("tasks", task.id);
      return f.runtime.botWorkspaces.runTask(current, () =>
        publicationVerificationHandoff(f.runtime, current),
      );
    },
  });
}

test("a signed publication uses the same site's verified structure but current bytes, discovers its URL and delivers with zero model calls", async (t) => {
  const f = await fixture(t),
    message = f.next();
  assert(message);
  const args = JSON.parse(message.tool_calls[0].function.arguments);
  assert.equal(args.pages[0].url, undefined);
  assert.equal(args.pages[0].path, "current.json");
  assert.equal(args.pages[0].sha256, f.draft.sha256);
  assert.equal(args.image.path, "cover.png");
  assert(!JSON.stringify(args).includes("old"));
  await f.runtime.run(f.task.id, new AbortController().signal);
  assert.equal(f.models(), 0);
  assert.equal(f.fresh().status, "completed");
  assert.equal(f.fresh().publicationVerification.passed, true);
  assert.equal(
    f.fresh().publicationVerification.pages[0].url,
    f.origin + "/en/stories/new/",
  );
  assert(f.requests() >= 3);
  assert.equal(f.next(), undefined);
});

test("native final verification preserves approvals, changed-file checks, single-attempt recovery and workspace isolation", async (t) => {
  const f = await fixture(t);
  f.store.patch("settings", "global", { operationPolicy: "ask_all" });
  const message = f.next();
  assert(message);
  await f.runtime.run(f.task.id, new AbortController().signal);
  assert.equal(f.fresh().status, "waiting_approval");
  assert.equal(f.requests(), 0);
  assert.equal(f.models(), 0);
  assert.equal(f.store.all("approvals").length, 1);
  assert.equal(f.next(), undefined);
  await f.restart();
  assert.equal(publicationVerificationHandoff(f.runtime, f.fresh()), undefined);
  f.store.patch("tasks", f.prior.id, { botWorkspaceId: "other" });
  assert.equal(f.next(), undefined);
});

test("equivalent signed manuscript paths deliver after verification without a model closing turn", async (t) => {
  const f = await fixture(t);
  const alternate =
    process.platform === "win32" ? ".\\current.json" : "./current.json";
  f.store.patch("contentReviews", "signed", {
    files: [{ path: alternate, sha256: f.draft.sha256 }],
  });
  assert(f.next(), "The signature identifies the same workspace file");
  await f.runtime.run(f.task.id, new AbortController().signal);
  assert.equal(
    f.models(),
    0,
    "A path separator/relative spelling must not require a paid closing turn",
  );
  assert.equal(f.fresh().status, "completed");
  assert.equal(f.fresh().publicationVerification.passed, true);
});

test("the same filename or hash in another directory is not the signed publication", async (t) => {
  const f = await fixture(t);
  f.store.patch("contentReviews", "signed", {
    files: [{ path: "other/current.json", sha256: f.draft.sha256 }],
  });
  assert.equal(f.next(), undefined);
  assert.equal(f.requests(), 0);
});

async function multipleEditions(f) {
  const languages = ["en", "zh", "zh-hant", "ja", "fr", "de", "es"];
  f.setEditions(languages);
  const files = [],
    fields = [],
    pages = [];
  for (const language of languages) {
    const file = await f.exec(f.fresh(), "file_write", {
      path: `current-${language}.json`,
      expectedHash: "",
      content: JSON.stringify({
        slug: "new",
        [language]: {
          title: "Current title " + language,
          body: "Current approved body " + language + ".",
          alt: "Current cover " + language,
        },
      }),
    });
    files.push({ path: file.path, sha256: file.sha256, reviewId: "signed" });
    fields.push(
      ...["title", "body"].map((key) => ({
        path: file.path,
        sha256: file.sha256,
        pointer: `/${language}/${key}`,
        target: `#${language}-${key}`,
      })),
    );
    pages.push({
      ...f.oldCall.args.pages[0],
      path: "old-" + language + ".json",
      language,
      url: `${f.origin}/${language}/stories/old/`,
      titlePointer: `/${language}/title`,
      contentPointers: [`/${language}/body`],
      altPointer: `/${language}/alt`,
    });
  }
  const oldResult = {
    passed: true,
    pages: pages.map((p) => ({
      url: p.url,
      passed: true,
      titleMatches: true,
      cover: { matches: true },
    })),
  };
  f.store.saveCall({
    ...f.oldCall,
    args: { ...f.oldCall.args, pages },
    result: JSON.stringify(oldResult),
  });
  const prior = f.store.get("tasks", f.prior.id);
  f.store.patch("tasks", f.prior.id, {
    publicationSubmissions: {
      old: {
        ...prior.publicationSubmissions.old,
        verifiedPublicUrls: pages.map((p) => p.url),
      },
    },
  });
  f.store.patch("contentReviews", "signed", { files });
  const original = f.fresh().publicationSubmissions.current;
  f.store.patch("tasks", f.task.id, {
    publicationSubmissions: {
      current: {
        ...original,
        reviewedPath: files[0].path,
        reviewedSha256: files[0].sha256,
        reviewedFiles: files,
      },
    },
    reviewedPublicationDrafts: {
      [JSON.stringify([f.origin, "new"])]: { ...files[0], fields },
    },
  });
  return { files, fields, languages };
}

test("seven independently signed files after PATCH and a failed background request verify once and deliver without another model turn", async (t) => {
  const f = await fixture(t),
    { files, languages } = await multipleEditions(f);
  const result = {
    status: "completed",
    error: "background connection closed",
    writeObservation: {
      state: "network_error",
      requests: [
        { method: "PATCH", status: 200 },
        { method: "POST", status: "failed" },
      ],
    },
  };
  f.store.saveCall({
    ...f.published,
    name: "browser_publish_reviewed",
    result: JSON.stringify(result),
  });
  f.store.patch("tasks", f.task.id, {
    publicationSubmissions: {
      current: {
        ...f.fresh().publicationSubmissions.current,
        state: "network_error",
      },
    },
  });
  const next = f.next();
  assert.ok(next);
  const args = JSON.parse(next.tool_calls[0].function.arguments);
  assert.deepEqual(
    args.pages.map((p) => p.path),
    files.map((f) => f.path),
  );
  assert.equal(args.pages.length, 7);
  assert(!JSON.stringify(args).includes("old-"));
  await f.runtime.run(f.task.id, new AbortController().signal);
  assert.equal(f.models(), 0);
  assert.equal(f.fresh().status, "completed");
  assert.equal(f.fresh().publicationVerification.passed, true);
  assert.deepEqual(
    f.fresh().publicationVerification.pages.map((p) => p.edition),
    languages,
  );
  assert.equal(
    f.fresh().publicationSubmissions.current.state,
    "network_error",
    "Raw transport evidence remains unchanged",
  );
  assert.equal(
    f.fresh().publicationSubmissions.current.verifiedPublicUrls.length,
    7,
  );
  assert.equal(f.next(), undefined);
  const published = f.store.call(f.published.id);
  assert.deepEqual(
    JSON.parse(published.result),
    result,
    "Read-only proof never replays or rewrites the publishing call",
  );
});

test("multi-file handoff refuses missing signatures, ambiguous ownership, pending writes and a GET-only receipt", async (t) => {
  const f = await fixture(t),
    { files, fields } = await multipleEditions(f);
  f.store.patch("contentReviews", "signed", { files: files.slice(1) });
  assert.equal(f.next(), undefined);
  f.store.patch("contentReviews", "signed", { files });
  const key = JSON.stringify([f.origin, "new"]),
    binding = f.fresh().reviewedPublicationDrafts[key];
  f.store.patch("tasks", f.task.id, {
    reviewedPublicationDrafts: {
      [key]: {
        ...binding,
        fields: [
          ...fields,
          ...fields
            .filter((x) => x.path === files[0].path)
            .map((x) => ({
              ...x,
              path: files[1].path,
              sha256: files[1].sha256,
            })),
        ],
      },
    },
  });
  assert.equal(
    f.next(),
    undefined,
    "Do not guess a language file from its filename/order",
  );
  f.store.patch("tasks", f.task.id, {
    reviewedPublicationDrafts: { [key]: binding },
  });
  for (const requests of [
    [{ method: "GET", status: 200 }],
    [
      { method: "PATCH", status: 200 },
      { method: "POST", status: "pending" },
    ],
    [{ method: "PATCH", status: 200, bodyPending: true }],
  ]) {
    f.store.saveCall({
      ...f.published,
      result: JSON.stringify({
        status: "completed",
        writeObservation: { state: "responded", requests },
      }),
    });
    assert.equal(f.next(), undefined);
  }
  assert.equal(f.requests(), 0);
  assert.equal(f.models(), 0);
});

test("response-body pending after completed HTTP writes verifies seven signed editions once and delivers without another model turn", async (t) => {
  const f = await fixture(t);
  await multipleEditions(f);
  const receipt = {
    status: "completed",
    writeObservation: {
      state: "pending",
      requests: [
        { method: "PATCH", status: 200 },
        { method: "POST", status: 200, bodyPending: true },
      ],
    },
  };
  const committed = {
    ...f.published,
    name: "browser_publish_reviewed",
    result: JSON.stringify(receipt),
  };
  f.store.saveCall(committed);
  f.store.patch("tasks", f.task.id, {
    publicationSubmissions: {
      current: {
        ...f.fresh().publicationSubmissions.current,
        state: "pending",
      },
    },
  });
  assert.ok(
    f.next(),
    "Completed headers allow read-only verification, never another publish",
  );
  await f.runtime.run(f.task.id, new AbortController().signal);
  assert.equal(f.models(), 0);
  assert.equal(f.fresh().status, "completed");
  assert.equal(f.fresh().publicationVerification.pages.length, 7);
  assert.equal(
    f.fresh().publicationSubmissions.current.state,
    "pending",
    "Preserve the original transport evidence",
  );
  assert.equal(f.store.call(committed.id).result, committed.result);
  assert.equal(f.next(), undefined);
});

test("fresh final proof can finish a first-site publication with unread response bodies but not live, foreign or rejected writes", async (t) => {
  const f = await fixture(t);
  await multipleEditions(f);
  const args = JSON.parse(f.next().tool_calls[0].function.arguments);
  // No prior website template is available; the model supplied a real verify
  // request and the native verifier must finish directly from that evidence.
  f.store.patch("tasks", f.prior.id, { publicationVerification: null });
  const result = {
    status: "completed",
    writeObservation: {
      state: "pending",
      requests: [{ method: "PATCH", status: 200, bodyPending: true }],
    },
  };
  const published = { ...f.published, result: JSON.stringify(result) };
  f.store.saveCall(published);
  const submission = {
    ...f.fresh().publicationSubmissions.current,
    state: "pending",
  };
  f.store.patch("tasks", f.task.id, {
    publicationSubmissions: { current: submission },
  });
  const verified = await f.exec(
    f.fresh(),
    "web_verify_publication",
    args,
    "verify-first-site",
  );
  assert.equal(verified.passed, true);
  const assistant = {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: "verify-first-site",
        type: "function",
        function: {
          name: "web_verify_publication",
          arguments: JSON.stringify(args),
        },
      },
    ],
  };
  f.runtime.contexts.append(f.task.id, [
    assistant,
    {
      role: "tool",
      tool_call_id: "verify-first-site",
      _toolName: "web_verify_publication",
      content: JSON.stringify(verified),
    },
  ]);
  const final = () => f.runtime.deliveries.finalToolReply(f.fresh(), assistant);
  assert.match(final(), /文章已发布/);
  for (const patch of [
    { status: "started" },
    { taskId: f.prior.id },
    { name: "http_request" },
    {
      result: JSON.stringify({
        ...result,
        writeObservation: {
          state: "pending",
          requests: [{ method: "PATCH", status: "pending" }],
        },
      }),
    },
    {
      result: JSON.stringify({
        ...result,
        writeObservation: {
          state: "pending",
          requests: [{ method: "GET", status: 200, bodyPending: true }],
        },
      }),
    },
    {
      result: JSON.stringify({
        ...result,
        writeObservation: {
          state: "rejected",
          requests: [{ method: "PATCH", status: 400 }],
        },
      }),
    },
  ]) {
    f.store.saveCall({ ...published, ...patch });
    assert.equal(final(), null, JSON.stringify(patch));
  }
  f.store.saveCall(published);
  assert.match(final(), /文章已发布/);
  assert.equal(f.models(), 0);
});

test("missing, changed or ambiguous publication evidence and user amendments leave the model in control", async (t) => {
  const f = await fixture(t),
    original = { ...structuredClone(f.fresh()), teamInbox: [] };
  for (const patch of [
    { steering: [{ content: "先别结束" }] },
    { teamInbox: ["message"] },
    {
      publicationSubmissions: {
        current: {
          ...original.publicationSubmissions.current,
          state: "pending",
        },
      },
    },
    {
      publicationSubmissions: {
        ...original.publicationSubmissions,
        another: original.publicationSubmissions.current,
      },
    },
    { reviewedPublicationDrafts: {} },
    { goal: original.goal + "然后还要生成报告。" },
  ]) {
    f.store.patch("tasks", f.task.id, { ...original, ...patch });
    assert.equal(f.next(), undefined, JSON.stringify(patch));
  }
  f.store.patch("tasks", f.task.id, original);
  f.store.patch("tasks", f.prior.id, { botWorkspaceId: "other" });
  assert.equal(f.next(), undefined);
  f.store.patch("tasks", f.prior.id, {
    botWorkspaceId: original.botWorkspaceId,
  });
  writeFileSync(path.join(f.task.workspace, "current.json"), "{}");
  const message = f.next();
  assert(message);
  const args = JSON.parse(message.tool_calls[0].function.arguments);
  const result = await f.exec(
    f.fresh(),
    "web_verify_publication",
    args,
    message.tool_calls[0].id,
  );
  assert.equal(result.passed, false);
  assert.match(result.pages[0].error, /版本|变化/);
  assert.equal(f.next(), undefined);
});
