import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync } from "node:fs";
import path from "node:path";
import { complete, ModelError, modelRetryDelay } from "../server/model.mjs";
import { controlFixture } from "./control-fixture.mjs";

async function endpoint(t, respond) {
  let count = 0;
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) {
      /* consume the local fixture request */
    }
    respond(res, ++count);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    count: () => count,
  };
}
function disconnect(res) {
  res.writeHead(200, { "content-type": "application/json" });
  res.flushHeaders();
  res.write(
    '{"usage":{"prompt_tokens":999999},"choices":[{"message":{"tool_calls":[',
  );
  setTimeout(() => res.destroy(), 25);
}
const fixtureBot = (url) => ({
  provider: "custom",
  baseUrl: url,
  model: "fixture",
});
const prompt = [{ role: "user", content: "local regression fixture" }];

test("body disconnect is a bounded retry without partial usage or tool execution", async (t) => {
  const e = await endpoint(t, disconnect);
  let usage = 0;
  let failure;
  await assert.rejects(
    () =>
      complete(
        fixtureBot(e.url),
        prompt,
        [],
        "fixture",
        undefined,
        () => usage++,
      ),
    (error) => {
      failure = error;
      return (
        error instanceof ModelError &&
        error.retryable &&
        error.responseInterrupted
      );
    },
  );
  assert.equal(usage, 0);
  assert.equal(e.count(), 1);
  assert.equal(modelRetryDelay(failure, 0), 2000);
  assert.equal(modelRetryDelay(failure, 2), 8000);
  assert.equal(modelRetryDelay(failure, 3), null);
});

test("invalid JSON and invalid response shape fail clearly without automatic retry", async (t) => {
  for (const content of ['{"secret":"not echoed"', "null", "[]"]) {
    const e = await endpoint(t, (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(content);
    });
    await assert.rejects(
      () => complete(fixtureBot(e.url), prompt, [], "fixture"),
      (error) =>
        error instanceof ModelError &&
        error.retryable === false &&
        !error.message.includes("not echoed"),
    );
  }
});

test("user abort while receiving the body stays aborted and is not retried", async (t) => {
  const controller = new AbortController();
  const e = await endpoint(t, (res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.flushHeaders();
    res.write('{"choices":[');
    setTimeout(() => controller.abort(), 25);
  });
  await assert.rejects(
    () => complete(fixtureBot(e.url), prompt, [], "fixture", controller.signal),
    (error) => error.name === "AbortError" && !error.retryable,
  );
  assert.equal(e.count(), 1);
});

test("response-body recovery survives restart without replaying a committed write", async (t) => {
  const e = await endpoint(t, (res, n) => {
    if (n === 2) return disconnect(res);
    res.writeHead(200, { "content-type": "application/json" });
    const message =
      n === 1
        ? {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "once",
                type: "function",
                function: {
                  name: "file_write",
                  arguments: JSON.stringify({
                    path: "once.txt",
                    expectedHash: "",
                    content: "once",
                  }),
                },
              },
            ],
          }
        : { role: "assistant", content: "Finished" };
    res.end(
      JSON.stringify({
        choices: [{ message, finish_reason: n === 1 ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 11, completion_tokens: 7 },
      }),
    );
  });
  const f = controlFixture(t, {
    complete: (bot, messages, tools, _key, signal, onUsage) =>
      complete(
        { ...bot, ...fixtureBot(e.url) },
        messages,
        tools,
        "fixture",
        signal,
        onUsage,
      ),
  });
  f.runtime.saveBot({
    id: f.bot.id,
    ...fixtureBot(e.url),
    apiKey: "local-fixture-key",
    modelRouting: "fixed",
  });
  const task = f.root();
  await f.runtime.run(task.id, new AbortController().signal);
  assert.equal(
    f.store.get("tasks", task.id).status,
    "queued",
    f.store.get("tasks", task.id).error,
  );
  assert.equal(
    f.store.calls(task.id).filter((c) => c.name === "file_write").length,
    1,
  );
  assert(existsSync(path.join(f.runtime.workspace, "once.txt")));
  const issues = f.store
    .all("runtimeIssues")
    .filter((i) => i.title === "模型响应接收中断");
  assert.equal(issues.length, 1);
  assert.equal(issues[0].category, "external");
  await f.restart();
  await f.runtime.run(task.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", task.id).status, "completed");
  assert.equal(
    f.store.calls(task.id).filter((c) => c.name === "file_write").length,
    1,
  );
  assert.equal(e.count(), 3);
  assert.deepEqual(f.store.get("tasks", task.id).usage, {
    input: 22,
    output: 14,
  });
});
