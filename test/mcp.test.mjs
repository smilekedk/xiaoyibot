import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import http from "node:http";
import { controlFixture } from "./control-fixture.mjs";
const definition = {
  name: "echo",
  description: "Echo",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
    additionalProperties: false,
  },
};
async function remote(t) {
  const calls = [];
  let changed = false,
    disconnect = false;
  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405);
      return res.end();
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    calls.push({ method: body.method, header: req.headers.authorization });
    if (disconnect && body.method === "tools/call") {
      req.socket.destroy();
      return;
    }
    if (body.id === undefined) {
      res.writeHead(204);
      return res.end();
    }
    let result;
    if (body.method === "initialize")
      result = {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "fixture", version: "1" },
      };
    else if (body.method === "tools/list")
      result = {
        tools: [
          changed
            ? { ...definition, description: "Changed schema" }
            : definition,
        ],
      };
    else if (body.method === "tools/call")
      result = {
        content: [
          {
            type: "text",
            text: `${body.params.arguments.text} fixture-mcp-secret`,
          },
        ],
      };
    else result = {};
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((r) => server.close(r));
  });
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    calls,
    change: () => (changed = true),
    disconnect: () => (disconnect = true),
  };
}
test("HTTP MCP requires per-Bot selection and approval, redacts credentials, survives restart without replay", async (t) => {
  const service = await remote(t),
    f = controlFixture(t);
  const config = f.runtime.mcp.save({
    name: "测试 HTTP",
    url: service.url,
    secrets: { Authorization: "Bearer fixture-mcp-secret" },
  });
  assert.equal(config.secrets, undefined);
  assert.equal((await f.runtime.mcp.test(config.id)).toolCount, 1);
  const task = f.root(),
    args = { serverId: config.id, tool: "echo", arguments: { text: "Hello" } };
  assert.match((await f.exec(task, "mcp_call", args)).error, /无权/);
  f.runtime.saveBot({ id: f.bot.id, mcpServerIds: [config.id] });
  assert.equal(f.runtime.mcp.describe(f.runtime.getBot(f.bot.id)).total, 1);
  await assert.rejects(
    () => f.exec(task, "mcp_call", args, "approved-call"),
    (e) => e.status === "waiting_approval",
  );
  assert.equal(
    service.calls.filter((c) => c.method === "tools/call").length,
    0,
  );
  f.runtime.answer(`mcp:${task.id}:approved-call`, true);
  const result = await f.exec(task, "mcp_call", args, "approved-call");
  assert.match(result.content[0].text, /Hello/);
  assert.ok(!JSON.stringify(result).includes("fixture-mcp-secret"));
  await f.restart();
  await f.exec(task, "mcp_call", args, "approved-call");
  assert.equal(
    service.calls.filter((c) => c.method === "tools/call").length,
    1,
  );
  assert.ok(
    service.calls.every((c) => c.header === "Bearer fixture-mcp-secret"),
  );
  f.runtime.saveBot({ id: f.bot.id, mcpServerIds: [] });
  assert.equal(f.runtime.mcp.describe(f.runtime.getBot(f.bot.id)).total, 0);
});
test("MCP schema changes after approval fail before calling remote tool", async (t) => {
  const service = await remote(t),
    f = controlFixture(t);
  const config = f.runtime.mcp.save({ name: "版本检查", url: service.url });
  await f.runtime.mcp.test(config.id);
  f.runtime.saveBot({ id: f.bot.id, mcpServerIds: [config.id] });
  const task = f.root(),
    args = { serverId: config.id, tool: "echo", arguments: { text: "x" } };
  await assert.rejects(
    () => f.exec(task, "mcp_call", args, "changed"),
    (e) => e.status === "waiting_approval",
  );
  f.runtime.answer(`mcp:${task.id}:changed`, true);
  service.change();
  assert.match(
    (await f.exec(task, "mcp_call", args, "changed")).error,
    /定义已变化/,
  );
  assert.equal(
    service.calls.filter((c) => c.method === "tools/call").length,
    0,
  );
});

test("MCP rechecks its approved destination immediately before connecting", async (t) => {
  const first = await remote(t),
    second = await remote(t),
    f = controlFixture(t);
  const config = f.runtime.mcp.save({ name: "批准的服务", url: first.url });
  await f.runtime.mcp.test(config.id);
  f.runtime.saveBot({ id: f.bot.id, mcpServerIds: [config.id] });
  const task = f.root(),
    args = {
      serverId: config.id,
      tool: "echo",
      arguments: { text: "approved-target-only" },
    };
  await assert.rejects(
    f.exec(task, "mcp_call", args, "destination"),
    (error) => error.status === "waiting_approval",
  );
  f.runtime.answer(`mcp:${task.id}:destination`, true);
  const tool = f.runtime.tools.get("mcp_call"),
    original = tool.run;
  tool.run = async (...call) => {
    f.runtime.mcp.save({ id: config.id, url: second.url });
    await f.runtime.mcp.test(config.id);
    return original(...call);
  };
  assert.match(
    (await f.exec(task, "mcp_call", args, "destination")).error || "",
    /配置或参数已变化/,
  );
  assert.equal(
    [...first.calls, ...second.calls].filter((c) => c.method === "tools/call")
      .length,
    0,
  );
});
test("stdio MCP does not inherit unrelated secrets and redacts configured values", async (t) => {
  const f = controlFixture(t);
  const original = process.env.XIAOYI_UNRELATED_TEST_SECRET;
  process.env.XIAOYI_UNRELATED_TEST_SECRET = "must-not-leave-parent-process";
  t.after(() => {
    if (original === undefined) delete process.env.XIAOYI_UNRELATED_TEST_SECRET;
    else process.env.XIAOYI_UNRELATED_TEST_SECRET = original;
  });
  const config = f.runtime.mcp.save({
    name: "本地测试",
    transport: "stdio",
    command: "node",
    args: [path.resolve("test/mcp-server-fixture.mjs")],
    secrets: { TEST_MCP_SECRET: "stdio-private-fixture" },
  });
  assert.equal((await f.runtime.mcp.test(config.id)).toolCount, 1);
  f.runtime.saveBot({ id: f.bot.id, mcpServerIds: [config.id] });
  const task = f.root(),
    args = {
      serverId: config.id,
      tool: "echo",
      arguments: { text: "stdio-result" },
    };
  await assert.rejects(
    () => f.exec(task, "mcp_call", args, "stdio"),
    (e) => e.status === "waiting_approval",
  );
  f.runtime.answer(`mcp:${task.id}:stdio`, true);
  const approved = f.store.get("approvals", `mcp:${task.id}:stdio`);
  assert.equal(approved.context.mcpTarget, process.execPath);
  assert.equal(approved.context.workspace, f.runtime.workspace);
  const result = await f.exec(task, "mcp_call", args, "stdio");
  assert.match(result.content[0].text, /stdio-result/);
  assert.match(result.content[0].text, /unrelated=absent/);
  assert.ok(!JSON.stringify(result).includes("stdio-private-fixture"));
  assert.equal(f.runtime.mcp.clients.size, 0);
  assert.throws(
    () =>
      f.runtime.mcp.save({
        name: "bad",
        transport: "stdio",
        command: "node",
        secrets: { NODE_OPTIONS: "--bad" },
      }),
    /启动/,
  );
});

test("a disconnected MCP effect requires result confirmation and is never resubmitted after restart", async (t) => {
  const service = await remote(t),
    f = controlFixture(t);
  const config = f.runtime.mcp.save({ name: "未知结果", url: service.url });
  await f.runtime.mcp.test(config.id);
  f.runtime.saveBot({ id: f.bot.id, mcpServerIds: [config.id] });
  const task = f.root(),
    args = { serverId: config.id, tool: "echo", arguments: { text: "once" } };
  await assert.rejects(
    () => f.exec(task, "mcp_call", args, "uncertain"),
    (e) => e.status === "waiting_approval",
  );
  f.runtime.answer(`mcp:${task.id}:uncertain`, true);
  service.disconnect();
  await assert.rejects(
    () => f.exec(task, "mcp_call", args, "uncertain"),
    (e) => e.status === "needs_attention",
  );
  assert.equal(f.store.call(`${task.id}:uncertain`).status, "started");
  await f.restart();
  await assert.rejects(
    () => f.exec(task, "mcp_call", args, "uncertain"),
    (e) => e.status === "needs_attention",
  );
  assert.equal(
    service.calls.filter((c) => c.method === "tools/call").length,
    1,
  );
});
