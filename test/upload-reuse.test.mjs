import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { writeFileSync } from "node:fs";
import { controlFixture } from "./control-fixture.mjs";

test("real multipart upload is confirmed once; renamed identical image reuses its URL without another approval or request", async (t) => {
  let uploads = 0;
  const web = http.createServer(async (req, res) => {
    if (req.url === "/upload") {
      for await (const part of req) {
      }
      uploads++;
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ image: { url: "/uploads/one.png" } }));
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<input id="file" type="file"><select name="cover"><option value="">请选择</option></select><script>
      document.querySelector('#file').onchange=async e=>{const data=new FormData();data.append('file',e.target.files[0]);const r=await fetch('/upload',{method:'POST',body:data});const image=(await r.json()).image;const option=new Option('new cover',image.url);document.querySelector('select').add(option)};
    </script>`);
  });
  await new Promise((r) => web.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => web.close(r)));
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "ask" } });
  const task = f.root();
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC1sAAAAASUVORK5CYII=",
    "base64",
  );
  writeFileSync(path.join(f.runtime.workspace, "first.png"), png);
  writeFileSync(path.join(f.runtime.workspace, "renamed.png"), png);
  const opened = await f.exec(task, "browser_open", {
    url: `http://127.0.0.1:${web.address().port}`,
  });
  const args = {
    pageId: opened.pageId,
    actions: [{ kind: "upload", target: "#file", value: "first.png" }],
  };
  await assert.rejects(
    f.exec(task, "browser_action", args, "first-upload"),
    (e) => e.status === "waiting_approval",
  );
  const approval = f.store.all("approvals").find((a) => a.status === "pending");
  f.runtime.answer(approval.id, true);
  const first = await f.exec(task, "browser_action", args, "first-upload");
  assert.equal(first.completedActions, 1, JSON.stringify(first));
  const read = await f.exec(task, "browser_read", {
    pageId: opened.pageId,
    fields: ["cover"],
  });
  assert.ok(
    read.inputs[0].options.some(
      (o) => o.value === "/uploads/one.png" && o.label === "new cover",
    ),
  );
  const second = await f.exec(
    task,
    "browser_action",
    {
      pageId: opened.pageId,
      actions: [{ kind: "upload", target: "#file", value: "renamed.png" }],
    },
    "second-upload",
  );
  assert.equal(second.uploaded, false, JSON.stringify(second));
  assert.match(second.reusedUploads[0].url, /\/uploads\/one.png$/);
  assert.equal(uploads, 1);
  assert.equal(f.store.all("approvals").length, 1);
});

test("JSON image uploads resolve returned filenames from actual website options and skip the whole duplicate submit batch", async (t) => {
  let uploads = 0,
    unrelated = 0;
  const web = http.createServer(async (req, res) => {
    if (req.url === "/upload") {
      let body = "";
      for await (const b of req) body += b;
      const input = JSON.parse(body);
      assert.ok(input.data);
      uploads++;
      res.writeHead(201, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          filename: "actual.png",
          bytes: Buffer.from(input.data, "base64").length,
        }),
      );
    }
    if (req.url === "/other") {
      unrelated++;
      return res.end("ok");
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<input id="file" type="file"><button id="send">上传图片</button>
      <button id="other" onclick="fetch('/other',{method:'POST'})">其他操作</button>
      <select name="cover"><option value="">无</option></select><script>
      document.querySelector('#send').onclick=async()=>{const file=document.querySelector('#file').files[0];
      const data=await new Promise(resolve=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.readAsDataURL(file)});
      const r=await fetch('/upload',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:file.name,data})});
      const result=await r.json();document.querySelector('select').add(new Option('cover','/public-images/'+result.filename));};</script>`);
  });
  await new Promise((r) => web.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => web.close(r)));
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "ask" } });
  const task = f.root(),
    png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC1sAAAAASUVORK5CYII=",
      "base64",
    );
  writeFileSync(path.join(f.runtime.workspace, "image.png"), png);
  const opened = await f.exec(task, "browser_open", {
    url: `http://127.0.0.1:${web.address().port}`,
  });
  const args = {
    pageId: opened.pageId,
    actions: [
      { kind: "upload", target: "#file", value: "image.png" },
      { kind: "click", target: "#send", value: "" },
    ],
  };
  await assert.rejects(
    f.exec(task, "browser_action", args, "json-upload"),
    (e) => e.status === "waiting_approval",
  );
  f.runtime.answer(
    f.store.all("approvals").find((a) => a.status === "pending").id,
    true,
  );
  const first = await f.exec(task, "browser_action", args, "json-upload");
  assert.equal(first.completedActions, 2, JSON.stringify(first));
  const second = await f.exec(
    task,
    "browser_action",
    {
      ...args,
      actions: [
        ...args.actions,
        { kind: "click", target: "#other", value: "" },
      ],
    },
    "json-duplicate",
  );
  assert.equal(second.status, "not_executed");
  assert.equal(second.completedActions, 0);
  assert.match(second.reusedUploads[0].url, /\/public-images\/actual.png$/);
  assert.equal(uploads, 1);
  assert.equal(unrelated, 0);
  assert.equal(f.store.all("approvals").length, 1);
});
