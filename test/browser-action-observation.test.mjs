import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chromium } from "playwright";
import { controlFixture } from "./control-fixture.mjs";
import {
  observedActionControl,
  browserContextView,
  browserBatchReceipt,
} from "../server/browser-observation.mjs";

test("a failed background POST after editing media retains the actual control instead of suggesting a publication", async (t) => {
  let failed = 0,
    published = 0,
    editClicks = 0;
  const server = http.createServer((req, res) => {
    if (req.url.startsWith("/clicked?")) {
      editClicks = Number(
        new URL(req.url, "http://fixture").searchParams.get("count"),
      );
      return res.end("observed");
    }
    if (req.url === "/preference" && req.method === "POST") {
      failed++;
      return req.socket.destroy();
    }
    if (req.url === "/publish" && req.method === "POST") {
      published++;
      return res.end("published");
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<form><input name="slug" value="trial-story">
      <div id="field-cover"><label>Cover image</label><button type="button" id="edit-cover" aria-label="Edit cover LOCAL_PRIVATE_MARK" onclick="window.editClicks=(window.editClicks||0)+1;fetch('/clicked?count='+window.editClicks);document.querySelector('dialog').showModal();fetch('/preference',{method:'POST'}).catch(()=>{})">Edit artwork</button></div>
      <button type="button" id="publish" onclick="fetch('/publish',{method:'POST'})">Publish</button></form>
      <dialog><p>Image details</p><button id="close" type="button">Close</button></dialog>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  f.runtime.vault.rememberTransient("LOCAL_PRIVATE_MARK");
  const task = f.root();
  const opened = await f.exec(task, "browser_open", {
    url: `http://127.0.0.1:${server.address().port}`,
  });
  const args = {
    pageId: opened.pageId,
    actions: [{ kind: "click", target: "#edit-cover", value: "" }],
  };
  const journals = [];
  const saveCall = f.store.saveCall.bind(f.store);
  f.store.saveCall = (call) => {
    const saved = saveCall(call);
    if (call.browserProgress)
      journals.push(structuredClone(f.store.call(call.id).browserProgress));
    return saved;
  };
  const result = await f.exec(task, "browser_action", args, "cover-edit");
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(result.completed[0].control.fieldLabel, "Cover image");
  assert.equal(result.completed[0].control.text, "Edit artwork");
  assert.equal(result.writeObservation.trigger.recognizedPublication, false);
  assert.equal(
    result.writeObservation.trigger.control.fieldLabel,
    "Cover image",
  );
  assert.equal(result.writeObservation.state, "network_error");
  assert.doesNotMatch(result.error, /发布|publish/i);
  // Chromium may retry a connection reset. That must not be confused with a
  // second dispatched UI action or a publication.
  assert.ok(failed >= 1);
  assert.equal(editClicks, 1);
  assert.equal(published, 0);
  assert.equal(
    Object.keys(f.store.get("tasks", task.id).publicationSubmissions || {})
      .length,
    0,
  );
  assert.doesNotMatch(JSON.stringify(result), /LOCAL_PRIVATE_MARK/);
  assert.ok(journals.length);
  assert.doesNotMatch(JSON.stringify(journals), /LOCAL_PRIVATE_MARK/);
  const restored = browserBatchReceipt(args, journals.at(-1));
  assert.equal(restored.completed[0].control.fieldLabel, "Cover image");
  const compact = JSON.parse(
    browserContextView(
      {
        _toolName: "browser_action",
        _contextId: 1,
        content: JSON.stringify(result),
      },
      5000,
    ).content,
  );
  assert.equal(compact.writeObservation.trigger.recognizedPublication, false);
  assert.equal(
    compact.writeObservation.trigger.control.fieldLabel,
    "Cover image",
  );
});

test("control descriptions exclude editable values, private labels and private subtrees", async (t) => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<label for="field">Public label<span data-xiaoyi-private>PRIVATE_LABEL</span></label><input id="field" value="INPUT_VALUE">
    <div contenteditable="true" id="body">MANUSCRIPT_VALUE</div>
    <div data-xiaoyi-private><button id="private" aria-label="PRIVATE_CONTROL">Secret</button></div>`);
  const field = await page.locator("#field").evaluate(observedActionControl);
  assert.equal(field.label, "Public label");
  assert.doesNotMatch(JSON.stringify(field), /PRIVATE_LABEL|INPUT_VALUE/);
  assert.equal(
    (await page.locator("#body").evaluate(observedActionControl)).text,
    "",
  );
  assert.deepEqual(
    await page.locator("#private").evaluate(observedActionControl),
    { private: true },
  );
});
