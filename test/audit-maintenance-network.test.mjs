import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import { serve } from "../server/http.mjs";
import { webhookKeyId } from "../server/schedule-events.mjs";

async function httpFixture(t) {
  const f = controlFixture(t);
  const server = await serve(f.runtime, { port: 0 });
  t.after(() => server.close());
  f.request = (endpoint, body, method = "POST") =>
    fetch(server.url + "/api/" + endpoint, {
      method,
      headers: {
        Authorization: `Bearer ${server.token}`,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return f;
}

test("deleting a webhook plan clears only its receipts and key, preserving other plans and existing tasks", async (t) => {
  const f = await httpFixture(t);
  for (const id of ["delete-hook", "keep-hook"]) {
    f.store.put("schedules", {
      id,
      botId: f.bot.id,
      kind: "webhook",
      enabled: true,
    });
    f.store.put("scheduleEvents", { id, scheduleId: id, taskId: "historical" });
    f.vault.set(webhookKeyId(id), "isolated-key-" + id);
  }
  const task = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "keep existing work",
    source: "schedule:delete-hook",
  });
  const response = await f.request(
    "schedules/delete-hook",
    undefined,
    "DELETE",
  );
  assert.equal(response.status, 200);
  assert.equal(f.store.get("schedules", "delete-hook"), null);
  assert.equal(f.vault.has(webhookKeyId("delete-hook")), false);
  assert.equal(f.store.get("scheduleEvents", "delete-hook"), null);
  assert.ok(f.store.get("schedules", "keep-hook").enabled);
  assert.ok(f.vault.has(webhookKeyId("keep-hook")));
  assert.ok(f.store.get("scheduleEvents", "keep-hook"));
  assert.equal(f.store.get("tasks", task.id).status, "queued");
});

test("changing a website API origin cannot silently retain the previous site's credential", async (t) => {
  const f = await httpFixture(t);
  const original = {
    id: "site-key",
    origin: "https://original.example",
    name: "Original",
    botIds: [f.bot.id],
  };
  const oldSecret = "isolated-original-secret",
    newSecret = "isolated-replacement-secret";
  assert.equal(
    (await f.request("connections", { ...original, secret: oldSecret })).status,
    200,
  );
  assert.equal(
    (await f.request("connections", { ...original, name: "Renamed" })).status,
    200,
  );
  assert.equal(f.vault.get("connection:site-key"), oldSecret);
  const rejected = await f.request("connections", {
    ...original,
    origin: "https://replacement.example",
  });
  assert.equal(rejected.status, 400);
  assert.match((await rejected.json()).error, /密钥/);
  assert.equal(f.store.get("connections", "site-key").origin, original.origin);
  assert.equal(f.vault.get("connection:site-key"), oldSecret);
  const changed = await f.request("connections", {
    ...original,
    origin: "https://replacement.example",
    secret: newSecret,
  });
  assert.equal(changed.status, 200);
  assert.equal(f.vault.get("connection:site-key"), newSecret);
  assert.equal(
    f.store.get("connections", "site-key").origin,
    "https://replacement.example",
  );
});
