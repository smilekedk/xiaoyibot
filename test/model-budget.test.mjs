import test from "node:test";
import assert from "node:assert/strict";
import {
  ModelBudget,
  storedModelBudget,
  completeWithinBudget,
} from "../server/model-budget.mjs";
import { modelRequestBody } from "../server/model.mjs";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync } from "node:fs";
import path from "node:path";
import { Store } from "../server/store.mjs";

const bot = {
  model: "fixture",
  provider: "custom",
  baseUrl: "http://127.0.0.1:1/v1",
  outputMode: "custom",
  maxOutputTokens: 50000,
};
const messages = [{ role: "user", content: "Budget test 中文 日本語" }];
test("parallel model calls reserve both input and capped output before dispatch and unknown requests remain charged across restart", () => {
  let snapshot;
  const b = new ModelBudget(190000, {
    persist: (s) => {
      snapshot = structuredClone(s);
    },
  });
  const one = b.reserve("one", bot, messages, []);
  const two = b.reserve("two", bot, messages, []);
  assert(one.allowed && two.allowed);
  assert(
    one.reservation.input >=
      Buffer.byteLength(JSON.stringify(modelRequestBody(bot, messages, []))),
  );
  const three = b.reserve("three", bot, messages, []);
  assert(three.allowed);
  assert(three.bot._requestOutputTokens < bot.maxOutputTokens);
  assert.equal(
    modelRequestBody(three.bot, messages, []).max_tokens,
    three.reservation.output,
  );
  assert.equal(
    bot.maxOutputTokens,
    50000,
    "the user's setting stays unchanged",
  );
  assert.equal(b.reserve("four", bot, messages, []).allowed, false);
  assert(snapshot.pending.reduce((n, r) => n + r.total, 0) <= 190000);
  const recovered = new ModelBudget(190000, { snapshot });
  assert.equal(
    recovered.reserve("after-restart", bot, messages, []).allowed,
    false,
  );
  recovered.report("one", { prompt_tokens: 2000, completion_tokens: 1000 });
  recovered.report("one", { prompt_tokens: 2000, completion_tokens: 1000 });
  assert.equal(recovered.used, 3000);
  assert.equal(
    recovered.pending.size,
    2,
    "unreported requests are not refunded",
  );
  assert(recovered.reserve("next", bot, messages, []).allowed);
  assert.throws(() => new ModelBudget(300000, { snapshot }), /reset/);
});
test(
  "bounded HTTP requests queue behind live reservations and dispatch only after usage frees capacity",
  { timeout: 15000 },
  async (t) => {
    const requests = [];
    let resolveBody;
    const bodyReceived = new Promise((resolve) => {
      resolveBody = resolve;
    });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const server = http.createServer(async (req, res) => {
      let text = "";
      for await (const chunk of req) text += chunk;
      requests.push(JSON.parse(text));
      resolveBody();
      await gate;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: { role: "assistant", content: "ok" },
            },
          ],
          usage: { prompt_tokens: 2000, completion_tokens: 1000 },
        }),
      );
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      release();
      server.closeAllConnections();
      server.close();
    });
    const budget = new ModelBudget(30000);
    const localBot = {
      ...bot,
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    };
    const args = {
      bot: localBot,
      messages,
      tools: [],
      signal: new AbortController().signal,
    };
    let charged = 0;
    const first = completeWithinBudget(budget, {
      ...args,
      id: "first",
      onUsage: (u) => {
        charged += u.prompt_tokens + u.completion_tokens;
      },
    });
    await bodyReceived;
    assert(requests[0].max_tokens < bot.maxOutputTokens);
    assert.equal(requests[0].max_tokens, budget.pending.get("first").output);
    let waiting;
    const queued = new Promise((resolve) => {
      waiting = resolve;
    });
    const second = completeWithinBudget(budget, {
      ...args,
      id: "second",
      onWaiting: waiting,
    });
    await queued;
    assert.equal(requests.length, 1);
    assert.equal(budget.pending.has("second"), false);
    release();
    assert.equal((await first).content, "ok");
    assert.equal((await second).content, "ok");
    assert.equal(requests.length, 2);
    assert.equal(charged, 3000);
    assert.equal(budget.used, 6000);
    assert.equal(budget.pending.size, 0);
  },
);

test(
  "cancelling admission wait does not send a POST, cancel its peer or release unknown reservations",
  { timeout: 15000 },
  async (t) => {
    let posts = 0,
      arrive,
      release;
    const arrived = new Promise((r) => {
      arrive = r;
    });
    const gate = new Promise((r) => {
      release = r;
    });
    const server = http.createServer(async (req, res) => {
      for await (const chunk of req) void chunk;
      posts++;
      arrive();
      await gate;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: { role: "assistant", content: "ok" },
            },
          ],
          usage: { prompt_tokens: 2000, completion_tokens: 1000 },
        }),
      );
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => {
      release();
      server.closeAllConnections();
      server.close();
    });
    const budget = new ModelBudget(30000);
    const localBot = {
      ...bot,
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    };
    const first = completeWithinBudget(budget, {
      id: "first",
      bot: localBot,
      messages,
      tools: [],
    });
    await arrived;
    const controller = new AbortController();
    let waiting;
    const queued = new Promise((r) => {
      waiting = r;
    });
    const second = completeWithinBudget(budget, {
      id: "cancelled",
      bot: localBot,
      messages,
      tools: [],
      signal: controller.signal,
      onWaiting: waiting,
    });
    await queued;
    const rejected = assert.rejects(second, /test deadline/);
    controller.abort(new Error("test deadline"));
    await rejected;
    assert.equal(posts, 1);
    assert.equal(budget.pending.has("first"), true);
    assert.equal(budget.pending.has("cancelled"), false);
    release();
    await first;
    assert.equal(posts, 1);
    const unknown = new ModelBudget(30000);
    unknown.reserve("old-unknown", localBot, messages, []);
    await assert.rejects(
      completeWithinBudget(unknown, {
        id: "new",
        bot: localBot,
        messages,
        tools: [],
      }),
      /blocked/,
    );
    assert.equal(unknown.pending.size, 1);
    assert.equal(posts, 1);
  },
);
test(
  "a failed live request wakes queued admission without refunding unknown usage or resending",
  { timeout: 15000 },
  async (t) => {
    let release,
      waiting,
      arrived,
      posts = 0;
    const gate = new Promise((r) => {
      release = r;
    });
    const received = new Promise((r) => {
      arrived = r;
    });
    const queued = new Promise((r) => {
      waiting = r;
    });
    const server = http.createServer(async (req, res) => {
      for await (const chunk of req) void chunk;
      posts++;
      arrived();
      await gate;
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ error: { message: "fixture failure without usage" } }),
      );
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => {
      release();
      server.closeAllConnections();
      server.close();
    });
    const budget = new ModelBudget(30000);
    const args = {
      bot: { ...bot, baseUrl: `http://127.0.0.1:${server.address().port}/v1` },
      messages,
      tools: [],
    };
    const first = completeWithinBudget(budget, { ...args, id: "failed-peer" });
    const firstRejected = assert.rejects(first, /500/);
    await received;
    const reserved = budget.snapshot().pending;
    const second = completeWithinBudget(budget, {
      ...args,
      id: "queued",
      onWaiting: waiting,
    });
    const secondRejected = assert.rejects(
      second,
      (error) => error.budgetReason === "insufficient_request_reserve",
    );
    await queued;
    release();
    await Promise.all([firstRejected, secondRejected]);
    assert.equal(posts, 1);
    assert.deepEqual(budget.snapshot().pending, reserved);
    assert.equal(budget.used, 0, "reported usage is unknown, not zero-cost");
  },
);

test("corrupt saved budgets and invalid output caps cannot release already-held tokens", () => {
  const snapshot = {
    limit: 30000,
    used: 0,
    pending: [],
    reported: [],
    fault: null,
  };
  assert.throws(
    () => new ModelBudget(30000, { snapshot: { ...snapshot, used: -1 } }),
    /Invalid/,
  );
  assert.throws(
    () =>
      new ModelBudget(30000, {
        snapshot: {
          ...snapshot,
          pending: [{ id: "one", input: 1, output: 2, total: -1 }],
        },
      }),
    /Invalid/,
  );
  const saved = {
    ...snapshot,
    pending: [{ id: "one", input: 10000, output: 20000, total: 30000 }],
  };
  assert.equal(
    new ModelBudget(30000, { snapshot: saved, reportedTokens: 1000 }).reserve(
      "two",
      bot,
      messages,
      [],
    ).allowed,
    false,
  );
  assert.throws(
    () =>
      new ModelBudget(30000).reserve(
        "bad",
        { ...bot, _requestOutputTokens: 0 },
        messages,
        [],
      ),
    /Invalid/,
  );
});
test("insufficient reserve never permits a request; bad usage faults further calls rather than freeing the allowance", () => {
  const b = new ModelBudget(30000);
  assert.equal(
    b.reserve("huge", bot, [{ role: "user", content: "文".repeat(30000) }], [])
      .allowed,
    false,
  );
  const one = b.reserve("one", bot, messages, []);
  assert(one.allowed);
  assert.throws(
    () => b.report("one", { prompt_tokens: 30000, completion_tokens: 5000 }),
    /exceeded/,
  );
  assert.equal(b.reserve("after-overrun", bot, messages, []).allowed, false);
  const missing = new ModelBudget(30000);
  missing.reserve("missing", bot, messages, []);
  assert.throws(() => missing.report("missing", {}), /reconciled/);
  assert.equal(missing.pending.size, 1);
  assert.equal(
    missing.reserve("after-missing", bot, messages, []).allowed,
    false,
  );
});
test("failing to persist a reservation prevents dispatch and the reservation stays held", () => {
  const b = new ModelBudget(100000, {
    persist: () => {
      throw Error("disk failure");
    },
  });
  assert.throws(() => b.reserve("one", bot, messages, []), /disk failure/);
  assert(b.pending.has("one"));
  assert.equal(b.reserve("one", bot, messages, []).allowed, false);
  assert.equal(b.reserve("another", bot, messages, []).allowed, false);
});

test("a successful HTTP response without usage cannot release its reservation or start another paid request", async (t) => {
  let requests = 0;
  const server = http.createServer(async (req, res) => {
    for await (const chunk of req) {
      void chunk;
    }
    requests++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: "stop",
            message: { role: "assistant", content: "missing usage" },
          },
        ],
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const budget = new ModelBudget(100000);
  const args = {
    bot: { ...bot, baseUrl: `http://127.0.0.1:${server.address().port}/v1` },
    messages,
    tools: [],
  };
  await assert.rejects(
    completeWithinBudget(budget, { ...args, id: "unreported" }),
    /reconciled/,
  );
  assert(budget.pending.has("unreported"));
  await assert.rejects(
    completeWithinBudget(budget, { ...args, id: "second" }),
    /blocked/,
  );
  assert.equal(requests, 1);
});

test("SQLite ledger commits reservations while a history reader holds a snapshot, and preserves unknown usage after reopening", (t) => {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/budget-wal-"));
  let store = new Store(directory);
  const reader = new DatabaseSync(path.join(directory, "xiaoyi.sqlite"), {
    readOnly: true,
  });
  t.after(() => {
    reader.close();
    store.close();
  });
  const budget = storedModelBudget(store, "run", 2106000);
  budget.reserve("unknown", bot, messages, []);
  reader.exec("BEGIN");
  const read = () =>
    JSON.parse(
      reader
        .prepare(
          "SELECT body FROM records WHERE kind='modelBudgets' AND id='run'",
        )
        .get().body,
    );
  assert.equal(read().revision, 1);
  for (let i = 0; i < 40; i++) {
    assert(budget.reserve(`call-${i}`, bot, messages, []).allowed);
    budget.report(`call-${i}`, { prompt_tokens: 1200, completion_tokens: 300 });
    assert.equal(
      read().revision,
      1,
      "the independent history read stays consistent",
    );
  }
  reader.exec("COMMIT");
  assert.equal(read().revision, 81);
  assert.equal(read().budget.used, 60000);
  store.close();
  store = new Store(directory);
  const restored = storedModelBudget(store, "run", 2106000, {
    reportedTokens: 61000,
  });
  assert.equal(restored.used, 61000);
  assert(restored.pending.has("unknown"));
  assert(restored.reserve("next", bot, messages, []).allowed);
  assert.equal(read().budget.used, 61000);
  assert.throws(() => storedModelBudget(store, "run", 3000000), /reset/);
});

test("a stale restored ledger cannot overwrite another instance's reservation", (t) => {
  mkdirSync("test-output", { recursive: true });
  const store = new Store(
    mkdtempSync(path.resolve("test-output/budget-stale-")),
  );
  t.after(() => store.close());
  const first = storedModelBudget(store, "same-run", 100000);
  const stale = storedModelBudget(store, "same-run", 100000);
  assert(first.reserve("one", bot, messages, []).allowed);
  assert.throws(
    () => stale.reserve("two", bot, messages, []),
    /another instance/,
  );
  assert.deepEqual(
    store.get("modelBudgets", "same-run").budget.pending.map((r) => r.id),
    ["one"],
  );
  assert.equal(stale.reserve("three", bot, messages, []).allowed, false);
});

test("a database commit failure prevents the actual HTTP POST and preserves the diagnostic cause", async (t) => {
  mkdirSync("test-output", { recursive: true });
  const store = new Store(
    mkdtempSync(path.resolve("test-output/budget-commit-")),
  );
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests++;
    res.end("unexpected");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    store.close();
  });
  const budget = storedModelBudget(store, "failed-run", 100000);
  const transaction = store.transaction.bind(store);
  store.transaction = (fn) =>
    transaction(() => {
      fn();
      throw Object.assign(new Error("fixture disk write failure"), {
        code: "SQLITE_IOERR",
      });
    });
  await assert.rejects(
    completeWithinBudget(budget, {
      id: "never-sent",
      bot: { ...bot, baseUrl: `http://127.0.0.1:${server.address().port}/v1` },
      messages,
      tools: [],
    }),
    (error) =>
      error.budgetReason === "budget_persistence_failed" &&
      error.cause.code === "SQLITE_IOERR",
  );
  assert.equal(requests, 0);
  assert.equal(
    store.get("modelBudgets", "failed-run"),
    null,
    "failed transaction rolled back",
  );
  assert.equal(budget.reserve("retry", bot, messages, []).allowed, false);
});
