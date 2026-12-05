import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import path from "node:path";
import { Store } from "../server/store.mjs";
import { Runtime } from "../server/runtime.mjs";
import { Vault } from "../server/vault.mjs";
import { deepSeekWeb } from "../server/web-services.mjs";
import { serve } from "../server/http.mjs";

mkdirSync("test-output", { recursive: true });
const modelKey = "fixture-model-key-not-real";
const searchKey = "fixture-search-key-not-real";
function fixture(t) {
  const dir = mkdtempSync(path.resolve("test-output/web-"));
  const store = new Store(dir),
    vault = new Vault(dir);
  const runtime = new Runtime(store, vault, {
    autostart: false,
    workspace: path.join(dir, "workspace"),
  });
  const initial = store.all("bots")[0];
  const bot = runtime.saveBot({
    id: initial.id,
    provider: "qwen",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    webProvider: "deepseek",
    webKeySource: "separate",
    apiKey: modelKey,
    webApiKey: searchKey,
  });
  const task = runtime.enqueue({ botId: bot.id, goal: "检索并核对网络来源" });
  const ctx = { bot, runtime, task, signal: new AbortController().signal };
  const realFetch = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = realFetch;
    await runtime.close();
    store.close();
  });
  let index = 0;
  const run = async (name, args) =>
    JSON.parse(
      await runtime.executeCall(
        store.get("tasks", task.id),
        store.get("bots", bot.id),
        {
          id: `web_${index++}`,
          function: { name, arguments: JSON.stringify(args) },
        },
        ctx.signal,
      ),
    );
  return { dir, store, vault, runtime, bot, task, ctx, run, realFetch };
}
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

test("Qwen bot uses its independent DeepSeek search Key and the documented Search contract", async (t) => {
  const f = fixture(t);
  let seen;
  globalThis.fetch = async (url, init) => {
    seen = { url: String(url), ...init, payload: JSON.parse(init.body) };
    return json({
      results: [
        {
          title: "历史建筑的原始资料",
          url: "https://source.example/article",
          summary: "核对摘要",
          snippet: "片段",
          content: "正文片段",
          date: "2026-10-28T00:00:00Z",
          site_name: "来源站点",
        },
      ],
    });
  };
  const result = await f.run("web_search", {
    query: "历史建筑 after:2020",
    count: 3,
    needContent: true,
  });
  assert.equal(seen.url, "https://api.deepseek.com/v1/tools/search");
  assert.equal(seen.headers.Authorization, `Bearer ${searchKey}`);
  assert.equal(JSON.stringify(seen).includes(modelKey), false);
  assert.deepEqual(seen.payload, {
    query: "历史建筑 after:2020",
    count: 3,
    need_content: true,
  });
  assert.equal(seen.redirect, "manual");
  assert.equal(result.results[0].date, "2026-10-28T00:00:00Z");
  assert.equal(result.provider, "deepseek");
  assert.equal(
    readFileSync(path.join(f.dir, "credentials.json"), "utf8").includes(
      searchKey,
    ),
    false,
  );
});

test("off-topic searches expose no links and replay only the same task's miss", async (t) => {
  const f = fixture(t);
  // No independent search index is allowed by this Bot.
  f.runtime.saveBot({ id: f.bot.id, allowedDomains: ["unrelated.example"] });
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return json({
      results: [
        {
          title: "Windows display settings",
          url: "https://unrelated.example/display",
        },
      ],
    });
  };
  const args = { query: "钗头凤 陆游 年表" };
  const first = await f.run("web_search", args);
  assert.match(first.qualityWarning, /跑题/);
  assert.deepEqual(first.results, []);
  const repeated = await f.run("web_search", args);
  assert.equal(repeated.reused, true);
  assert.equal(requests, 1);
  const other = f.runtime.enqueue({ botId: f.bot.id, goal: "另一项研究" });
  await f.runtime.executeCall(
    other,
    f.bot,
    {
      id: "other-miss",
      function: { name: "web_search", arguments: JSON.stringify(args) },
    },
    new AbortController().signal,
  );
  assert.equal(requests, 2);
});
test("Fetch retains Markdown and saves long source material for reading without another paid fetch", async (t) => {
  const f = fixture(t);
  let request;
  const content = "# 网页正文\n\n" + "原始来源细节。\n".repeat(4000);
  globalThis.fetch = async (url, init) => {
    request = { url: String(url), body: JSON.parse(init.body) };
    return json({ title: "原文", content });
  };
  const result = await f.run("web_read", { url: "https://8.8.8.8/article" });
  assert.equal(request.url, "https://api.deepseek.com/v1/tools/fetch");
  assert.deepEqual(request.body, { url: "https://8.8.8.8/article" });
  assert.equal(result.format, "markdown");
  assert.match(result.text, /^# 网页正文/);
  assert.equal(result.truncated, true);
  assert.equal(
    readFileSync(path.join(f.runtime.workspace, result.fullTextPath), "utf8"),
    content,
  );
  assert.ok(JSON.stringify(result).length < 20000);
});

test("DeepSeek full text remains readable without file permission or another fetch", async (t) => {
  const f = fixture(t);
  f.runtime.saveBot({ id: f.bot.id, permissions: { files: false } });
  const original = "source ".repeat(7000) + "ARCHIVE_FETCH_TAIL";
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return json({ title: "完整原文", content: original });
  };
  const result = await f.run("web_read", { url: "https://8.8.8.8/article" });
  assert.equal(result.truncated, true);
  assert.equal(result.fullTextPath, undefined);
  assert.ok(result.fullTextRef);
  let text = "",
    offset = 0;
  do {
    const page = await f.run("history_read", {
      ref: result.fullTextRef,
      offset,
    });
    text += page.content;
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(text, original);
  assert.equal(requests, 1);
  assert.equal(f.store.all("artifacts").length, 0);
});

test("network permission and URL policy are enforced before DeepSeek requests; search results honor the allowlist", async (t) => {
  const f = fixture(t);
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return json({
      results: [
        {
          title: "allowed",
          url: "https://docs.example.com/a",
          summary: "test reference",
        },
        {
          title: "blocked",
          url: "https://other.example/a",
          summary: "not permitted",
        },
        { title: "private", url: "http://127.0.0.1/private" },
      ],
    });
  };
  f.runtime.saveBot({ id: f.bot.id, permissions: { network: false } });
  assert.match(
    (await f.run("web_search", { query: "test" })).error,
    /没有网络权限/,
  );
  assert.equal(requests, 0);
  f.runtime.saveBot({
    id: f.bot.id,
    permissions: { network: true },
    allowedDomains: ["example.com"],
  });
  assert.match(
    (await f.run("web_read", { url: "https://other.example/a" })).error,
    /授权的域名/,
  );
  assert.equal(requests, 0);
  const result = await f.run("web_search", { query: "test" });
  assert.deepEqual(
    result.results.map((r) => r.title),
    ["allowed"],
  );
  assert.equal(result.excludedByPolicy, 2);
  f.runtime.saveBot({ id: f.bot.id, allowedDomains: [] });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  assert.match(
    (await f.run("web_read", { url: "http://127.0.0.1/private" })).error,
    /仅用于公开网页/,
  );
  assert.equal(requests, 1);
});

test("model Key reuse is restricted to the official DeepSeek origin", async (t) => {
  const f = fixture(t);
  assert.throws(
    () => f.runtime.saveBot({ id: f.bot.id, webKeySource: "model" }),
    /官方模型连接/,
  );
  assert.throws(
    () =>
      f.runtime.saveBot({
        id: f.bot.id,
        provider: "deepseek",
        baseUrl: "https://proxy.example/v1",
        apiKey: "fixture-for-proxy",
        webKeySource: "model",
      }),
    /官方模型连接/,
  );
  const bot = f.runtime.saveBot({
    id: f.bot.id,
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    webKeySource: "model",
    apiKey: modelKey,
  });
  globalThis.fetch = async (_url, init) => {
    assert.equal(init.headers.Authorization, `Bearer ${modelKey}`);
    return json({ results: [] });
  };
  assert.deepEqual(
    (await deepSeekWeb("search", { query: "test" }, { ...f.ctx, bot })).results,
    [],
  );
});

test("missing Key, invalid query, and authentication failures do not trigger silent paid fallback", async (t) => {
  const f = fixture(t);
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return json({ error: { message: searchKey } }, 401);
  };
  assert.match(
    (await f.run("web_search", { query: "字".repeat(129) })).error,
    /128/,
  );
  assert.equal(calls, 0);
  const rejected = await f.run("web_search", { query: "test" });
  assert.match(rejected.error, /401/);
  assert.equal(JSON.stringify(rejected).includes(searchKey), false);
  assert.equal(calls, 1);
  f.runtime.saveBot({ id: f.bot.id, clearWebKey: true });
  assert.match(
    (await f.run("web_search", { query: "test" })).error,
    /填写 DeepSeek/,
  );
  assert.equal(calls, 1);
});

test("transient service errors retry with a bound, while API redirects never carry the Key onward", async (t) => {
  const f = fixture(t);
  let calls = 0;
  const alternateAuth = [];
  globalThis.fetch = async (url, init) => {
    if (new URL(url).hostname !== "api.deepseek.com") {
      alternateAuth.push(new Headers(init.headers).has("Authorization"));
      return json({query:{search:[]}});
    }
    return ++calls < 2 ? json({}, 429) : json({ results: [] });
  };
  assert.equal(
    (await f.run("web_search", { query: "test" })).results.length,
    0,
  );
  assert.equal(calls, 2);
  assert.ok(!alternateAuth.includes(true));
  calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(null, {
      status: 302,
      headers: { location: "https://other.example/collect" },
    });
  };
  assert.match((await f.run("web_search", { query: "redirect" })).error, /302/);
  assert.equal(calls, 1);
});

test("generic authenticated HTTP reads block cross-origin redirects and permit same-origin redirects", async (t) => {
  const f = fixture(t);
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.vault.set("connection:site", searchKey);
  f.store.put("connections", {
    id: "site",
    origin: "https://source.example",
    botIds: [f.bot.id],
    header: "X-Api-Key",
    prefix: "",
  });
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(null, {
      status: 302,
      headers: { location: "https://other.example/collect" },
    });
  };
  const args = {
    url: "https://source.example/start",
    method: "GET",
    body: "",
    connectionId: "site",
  };
  assert.match((await f.run("http_request", args)).error, /阻止转发连接凭据/);
  assert.equal(calls, 1);
  calls = 0;
  globalThis.fetch = async (_url, init) => {
    assert.equal(init.headers["X-Api-Key"], searchKey);
    return ++calls === 1
      ? new Response(null, { status: 302, headers: { location: "/article" } })
      : new Response("article");
  };
  assert.equal((await f.run("http_request", args)).text, "article");
  assert.equal(calls, 2);
});

test("web configuration persists and public state never returns either credential", async (t) => {
  const f = fixture(t),
    server = await serve(f.runtime, { port: 0 });
  t.after(() => server.close());
  const response = await fetch(`${server.url}/api/state`, {
    headers: { Authorization: `Bearer ${server.token}` },
  });
  const text = await response.text();
  assert.equal(text.includes(searchKey), false);
  assert.equal(text.includes(modelKey), false);
  assert.equal(JSON.parse(text).bots[0].hasWebKey, true);
  assert.equal(f.store.get("bots", f.bot.id).webApiKey, undefined);
  const reopened = new Vault(f.dir);
  assert.equal(reopened.get(`web:${f.bot.id}`), searchKey);
});

test("model-driven research executes Search then Fetch and receives source material", async (t) => {
  const f = fixture(t),
    requested = [];
  globalThis.fetch = async (url) => {
    requested.push(String(url));
    return String(url).endsWith("/search")
      ? json({
          results: [
            {
              title: "原始来源",
              url: "https://8.8.8.8/article",
              summary: "需要进一步核对",
            },
          ],
        })
      : json({ title: "原文标题", content: "# 原文\n核对后的来源材料。" });
  };
  const tool = (name, args) => ({
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: name,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });
  f.runtime.complete = async (bot, messages) => {
    assert.equal(bot.provider, "qwen");
    const results = messages.filter((m) => m.role === "tool");
    if (!results.length) return tool("web_search", { query: "资料来源" });
    if (results.length === 1)
      return tool("web_read", {
        url: JSON.parse(results[0].content).results[0].url,
      });
    assert.match(JSON.parse(results[1].content).text, /核对后的来源材料/);
    assert.equal(JSON.stringify(messages).includes(searchKey), false);
    return { role: "assistant", content: "已搜索并读取原始来源。" };
  };
  await f.runtime.run(f.task.id, f.ctx.signal);
  assert.equal(f.store.get("tasks", f.task.id).status, "completed");
  assert.deepEqual(requested, [
    "https://api.deepseek.com/v1/tools/search",
    "https://api.deepseek.com/v1/tools/fetch",
  ]);
});
