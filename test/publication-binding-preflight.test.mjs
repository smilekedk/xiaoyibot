import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { controlFixture } from "./control-fixture.mjs";

test("a multilingual batch missing its first tab is rejected before any field write, then the same review can publish once", async (t) => {
  const posts = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === "/publish") {
      let text = "";
      for await (const chunk of req) text += chunk;
      posts.push(JSON.parse(text));
      res.setHeader("content-type", "application/json");
      return res.end('{"published":true}');
    }
    res.setHeader("content-type", "text/html;charset=utf-8");
    res.end(
      `<!doctype html><input name="slug" value="tabs-preflight"><button id="en" onclick="tab('en')">English</button><button id="fr" onclick="tab('fr')">Français</button><input id="title"><textarea id="body"></textarea><button id="publish" onclick="publish()">Publish article</button><p role="status" id="status"></p><script>let active='en';const data={en:{title:'Original English',body:'Original English body'},fr:{title:'Original French',body:'Original French body'}};function tab(lang){active=lang;document.querySelector('#title').value=data[lang].title;document.querySelector('#body').value=data[lang].body;}document.querySelector('#title').oninput=e=>data[active].title=e.target.value;document.querySelector('#body').oninput=e=>data[active].body=e.target.value;async function publish(){await fetch('/publish',{method:'POST',body:JSON.stringify(data)});document.querySelector('#status').textContent='Published';}tab('en');</script>`,
    );
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", {
    allowLocalNetwork: true,
    operationPolicy: "workspace_auto",
  });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  const task = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: origin,
    goal: "Publish one bilingual article",
  });
  const manuscript = {
    slug: "tabs-preflight",
    en: { title: "Reviewed English", body: "Approved English body" },
    fr: { title: "Reviewed French", body: "Approved French body" },
  };
  const file = await f.exec(task, "file_write", {
    path: "draft.json",
    expectedHash: "",
    content: JSON.stringify(manuscript),
  });
  const reviewer = f.runtime.saveBot({ name: "Independent reviewer" });
  f.runtime.saveBot({ id: f.bot.id, reviewerId: reviewer.id });
  const review = await f.exec(task, "request_content_review", {
    files: [{ path: file.path, sha256: file.sha256 }],
    criteria: "Both languages",
  });
  await f.exec(f.store.get("tasks", review.taskId), "submit_content_review", {
    files: [{ path: file.path, sha256: file.sha256 }],
    summary: "Both final versions checked",
    findings: [],
  });
  f.store.patch("tasks", review.taskId, { status: "completed" });
  const opened = await f.exec(task, "browser_open", { url: origin });
  const args = {
    pageId: opened.pageId,
    path: file.path,
    sha256: file.sha256,
    fields: [
      { target: "#title", pointer: "/en/title" },
      { target: "#body", pointer: "/en/body" },
      { target: "#title", pointer: "/fr/title", before: ["#fr"] },
      { target: "#body", pointer: "/fr/body" },
    ],
  };
  const blocked = await f.exec(task, "browser_fill_from_file", args);
  assert.match(blocked.error || "", /共享编辑框.*整批尚未填写/);
  const observed = await f.exec(task, "browser_read", {
    pageId: opened.pageId,
  });
  assert.equal(
    observed.inputs.find((i) => i.id === "title").value,
    "Original English",
  );
  assert.equal(
    observed.inputs.find((i) => i.id === "body").value,
    "Original English body",
  );
  assert.deepEqual(
    f.store.get("tasks", task.id).reviewedPublicationDrafts || {},
    {},
  );
  assert.equal(posts.length, 0);
  args.fields[0].before = ["#en"];
  const filled = await f.exec(task, "browser_fill_from_file", args);
  assert.equal(filled.status, "completed", JSON.stringify(filled));
  const published = await f.exec(task, "browser_publish_reviewed", {
    pageId: opened.pageId,
    slug: manuscript.slug,
    target: "#publish",
  });
  assert.equal(published.status, "completed", JSON.stringify(published));
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0], { en: manuscript.en, fr: manuscript.fr });
  assert.equal(f.store.all("contentReviews").length, 1);
  assert.equal(f.store.all("approvals").length, 0);
});
