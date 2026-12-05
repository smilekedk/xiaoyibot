import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { controlFixture } from "./control-fixture.mjs";
import { chromium } from "playwright";
import { publicationWidgetState } from "../server/publication-address.mjs";

test("custom field state ignores rotating URLs, generated IDs and media-picker overlays, but detects a changed selection", async (t) => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(
    '<form><img id="logo" src="https://site.test/logo.png"><fieldset id="auto-1"><legend>Cover</legend><img id="cover" src="https://site.test/cover.png?signature=1"><dialog open><img id="picker" src="https://site.test/pick.png"></dialog></fieldset><button id="publish">Publish</button></form>',
  );
  const target = page.locator("#publish"),
    first = await publicationWidgetState(target);
  await page.evaluate(() => {
    document.querySelector("#logo").src = "https://site.test/logo2.png";
    document.querySelector("#cover").src =
      "https://site.test/cover.png?signature=2";
    document.querySelector("fieldset").id = "auto-2";
    document.querySelector("#picker").src = "https://site.test/pick2.png";
  });
  assert.equal(await publicationWidgetState(target), first);
  await page
    .locator("#cover")
    .evaluate((e) => (e.src = "https://site.test/other.png"));
  assert.notEqual(await publicationWidgetState(target), first);
  const second = await publicationWidgetState(target);
  await page
    .locator("#cover")
    .evaluate((e) => (e.src = "https://site.test/other.png?id=different"));
  assert.notEqual(
    await publicationWidgetState(target),
    second,
    "semantic query parameters are part of the selected asset identity",
  );
  await page
    .locator("fieldset")
    .evaluate((e) => e.setAttribute("data-xiaoyi-private", ""));
  assert.equal(await publicationWidgetState(target), null);
});

async function fixture(t, uncertain = false, imageField = false) {
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const reviewer = f.runtime.saveBot({ name: "Independent reviewer" });
  f.runtime.saveBot({
    id: f.bot.id,
    reviewerId: reviewer.id,
    permissions: { browser: "auto" },
  });
  const counts = { attempts: 0, publications: 0 };
  const site = http.createServer(async (req, res) => {
    if (req.method === "POST") {
      counts.attempts++;
      let text = "";
      for await (const chunk of req) text += chunk;
      if (uncertain) {
        req.socket.destroy();
        return;
      }
      if (!JSON.parse(text).ja.checked) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "请检查日语译文并勾选确认" }));
        return;
      }
      counts.publications++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<form><input name="slug" value="one-article">
      <button type="button" id="ja" onclick="tab('ja')">日本語</button>
      <button type="button" id="es" onclick="tab('es')">Español</button>
      <section id="panel"></section>
      <button type="button" id="publish" onclick="fetch(location.href,{method:'POST',body:JSON.stringify(state)})">发布</button></form>
      <script>
      const state={ja:{body:'',checked:false},es:{body:'',checked:true}};
      function tab(lang){document.querySelector('#panel').innerHTML='<textarea id="body" name="body"></textarea>'+(${imageField} ? '<fieldset id="cover"><legend>Cover</legend><span id="preview"></span><button type="button" id="translation-check">Choose existing cover</button></fieldset>' : '<input id="translation-check" type="checkbox">')+'<input id="react-generated-'+Math.random()+'" value="">';
        const b=document.querySelector('#body'),c=document.querySelector('#translation-check');
        b.value=state[lang].body;
        b.oninput=()=>state[lang].body=b.value;
        if(${imageField}){const show=()=>document.querySelector('#preview').innerHTML=state[lang].checked?'<img src="/verified-cover.png">':'';c.onclick=()=>{state[lang].checked=true;show()};show()}
        else{c.checked=state[lang].checked;c.onchange=()=>state[lang].checked=c.checked;}}
      tab('ja');</script>`);
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => site.close(resolve)));
  const base = `http://127.0.0.1:${site.address().port}`;
  const task = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: base,
    goal: "Publish one independently reviewed article",
  });
  const file = await f.exec(task, "file_write", {
    path: "article.json",
    expectedHash: "",
    content: JSON.stringify({
      slug: "one-article",
      ja: { body: "最終の日本語本文。" },
      es: { body: "Texto final aprobado." },
    }),
  });
  const files = [{ path: file.path, sha256: file.sha256 }];
  const request = await f.exec(task, "request_content_review", {
    files,
    criteria: "审核终稿",
  });
  const verdict = await f.exec(
    f.store.get("tasks", request.taskId),
    "submit_content_review",
    { files, findings: [], summary: "全部核验通过" },
  );
  assert.equal(verdict.verdict, "pass");
  f.store.patch("tasks", request.taskId, { status: "completed" });
  const open = async () =>
    (await f.exec(task, "browser_open", { url: base + "/edit/12345678" }))
      .pageId;
  const pageId = await open();
  const fill = await f.exec(task, "browser_fill_from_file", {
    pageId,
    ...files[0],
    fields: [
      { target: "#body", pointer: "/ja/body", before: ["#ja"] },
      { target: "#body", pointer: "/es/body", before: ["#es"] },
    ],
  });
  assert.equal(fill.status, "completed", JSON.stringify(fill));
  const publish = () =>
    f.exec(task, "browser_publish_reviewed", {
      pageId,
      slug: "one-article",
      target: "#publish",
    });
  const correct = () =>
    f.exec(task, "browser_action", {
      pageId,
      actions: [
        { kind: "click", target: "#ja", value: "" },
        {
          kind: imageField ? "click" : "check",
          target: "#translation-check",
          value: "",
        },
        { kind: "click", target: "#es", value: "" },
      ],
    });
  return { ...f, task, counts, pageId, publish, correct, open };
}

test("a corrected checkbox on an unmounted reviewed language permits one retry after explicit rejection and never republishes", async (t) => {
  const f = await fixture(t);
  const first = await f.publish();
  assert.equal(
    first.writeObservation.state,
    "http_error",
    JSON.stringify(first),
  );
  assert.equal(f.counts.attempts, 1);
  assert.equal(
    first.writeObservation.addressDiscovery,
    undefined,
    "an explicitly rejected form must not instruct public-address discovery",
  );
  const same = await f.publish();
  assert.equal(same.writeObservation.state, "unchanged_rejected_form");
  assert.equal(same.writeObservation.submissionSent, false);
  assert.equal(f.counts.attempts, 1);
  assert.equal((await f.correct()).status, "completed");
  const corrected = await f.publish();
  assert.equal(
    corrected.writeObservation.state,
    "responded",
    JSON.stringify(corrected),
  );
  assert.equal(f.counts.attempts, 2);
  assert.equal(f.counts.publications, 1);
  assert.equal((await f.publish()).writeObservation.state, "already_submitted");
  await f.restart();
  const next = await f.open();
  const replay = await f.exec(f.task, "browser_publish_reviewed", {
    pageId: next,
    slug: "one-article",
    target: "#publish",
  });
  assert.equal(replay.writeObservation.state, "already_submitted");
  assert.deepEqual(f.counts, { attempts: 2, publications: 1 });
  assert.equal(f.store.all("contentReviews").length, 1);
  assert.equal(f.store.all("approvals").length, 0);
});

test("correcting an image-only field in an unmounted language permits one rejected retry", async (t) => {
  const f = await fixture(t, false, true);
  assert.equal((await f.publish()).writeObservation.state, "http_error");
  assert.equal(
    (await f.publish()).writeObservation.state,
    "unchanged_rejected_form",
  );
  await f.correct();
  assert.equal((await f.publish()).writeObservation.state, "responded");
  assert.equal((await f.publish()).writeObservation.state, "already_submitted");
  assert.deepEqual(f.counts, { attempts: 2, publications: 1 });
});

test("a changed image-only field never releases an uncertain publication", async (t) => {
  const f = await fixture(t, true, true);
  assert.equal((await f.publish()).writeObservation.state, "network_error");
  const attempts = f.counts.attempts;
  await f.correct();
  assert.equal((await f.publish()).writeObservation.state, "already_submitted");
  assert.deepEqual(f.counts, { attempts, publications: 0 });
});

test("changing an unmounted checkbox cannot release an uncertain publication", async (t) => {
  const f = await fixture(t, true);
  const first = await f.publish();
  assert.equal(
    first.writeObservation.state,
    "network_error",
    JSON.stringify(first),
  );
  // Chromium can retry a disconnected socket before receiving any response.
  // After the one browser action returns uncertainty, no later tool may send
  // another request, regardless of a corrected field.
  const attempts = f.counts.attempts;
  assert.ok(attempts >= 1);
  await f.correct();
  assert.equal((await f.publish()).writeObservation.state, "already_submitted");
  assert.deepEqual(f.counts, { attempts, publications: 0 });
});
