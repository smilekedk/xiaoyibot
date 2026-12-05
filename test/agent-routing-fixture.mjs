import http from "node:http";
import assert from "node:assert/strict";
import { agentCall } from "./agent-model-fixture.mjs";
import { evidenceMessages } from "./model-evidence.mjs";

export const ROUTING_SUMMARY =
  "写作和审核已使用不同的模型完成，主 Bot 已核对并汇总。";
export async function routingProvider() {
  const calls = [];
  let articlePath;
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const kind = req.url.split("/")[1];
      calls.push({ kind, body, authorization: req.headers.authorization });
      assert.equal(
        req.headers.authorization,
        `Bearer routing-${kind}-fixture-key`,
      );
      assert.equal(body.model, `routing-${kind}-model`);
      assert.ok(!JSON.stringify(body).includes("fixture-key"));
      if (kind !== "owner") assert.equal(body.owner_only, undefined);
      const results = evidenceMessages(body.messages)
        .filter((m) => m.role === "tool")
        .map((m) => JSON.parse(m.content));
      const agentId = body.messages
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .join("\n")
        .match(/你是临时 Agent (agent_[\w-]+)/)?.[1];
      let message;
      if (kind === "writer") {
        assert.ok(agentId);
        articlePath = `agents/${agentId}/article.md`;
        message = results.length
          ? { role: "assistant", content: `写作完成，文件：${articlePath}` }
          : agentCall("file_write", {
              path: articlePath,
              content: "写作产物：A well-sourced article about tea culture.",
              expectedHash: "",
            });
      } else if (kind === "reviewer") {
        assert.ok(agentId);
        if (results.length)
          assert.match(results.at(-1).content, /A well-sourced article/);
        message = results.length
          ? {
              role: "assistant",
              content: `已读取 ${articlePath} 并完成独立文字核查。`,
            }
          : agentCall("file_read", { path: articlePath });
      } else {
        const catalog = results.find((r) => r.models);
        const children = results.filter((r) => r.agentId);
        const deliveries = results.filter(Array.isArray).flat();
        if (!catalog) message = agentCall("list_agent_models", {});
        else if (!children.length)
          message = agentCall(
            "spawn_agent",
            {
              name: "临时写作者",
              role: "英文写作",
              task: "写一段英文文章，保存为独立文件并回传路径。",
              modelProfileId: catalog.models.find((m) =>
                m.purpose.includes("英文写作"),
              ).id,
              modelReason: "此配置标注为英文写作，适合本次撰稿。",
            },
            "writer",
          );
        else if (!deliveries.length)
          message = agentCall("wait_for_tasks", {
            taskIds: [children[0].taskId],
          });
        else if (children.length === 1)
          message = agentCall(
            "spawn_agent",
            {
              name: "临时核查员",
              role: "事实审核",
              task: `读取文件：${articlePath}，独立核查文字内容后交回结论。`,
              modelProfileId: catalog.models.find((m) =>
                m.purpose.includes("事实审核"),
              ).id,
              modelReason: "采用与写作不同的模型，按事实审核用途核查稿件。",
            },
            "reviewer",
          );
        else
          message = {
            role: "assistant",
            content: deliveries.length < 2 ? "不应提前交付" : ROUTING_SUMMARY,
          };
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      );
    } catch (error) {
      res.writeHead(500);
      res.end(JSON.stringify({ error: error.message }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

export function configureRouting(runtime, base) {
  const owner = runtime.saveBot({
    id: runtime.store.all("bots")[0].id,
    provider: "custom",
    baseUrl: `${base}/owner`,
    model: "routing-owner-model",
    apiKey: "routing-owner-fixture-key",
    extraBody: { owner_only: true },
  });
  for (const kind of ["writer", "reviewer"]) {
    runtime.store.put("modelConnections", {
      id: `routing-${kind}`,
      name: kind === "writer" ? "写作 API" : "审核 API",
      provider: "custom",
      baseUrl: `${base}/${kind}`,
      defaultModel: `routing-${kind}-model`,
    });
    runtime.vault.set(`model:routing-${kind}`, `routing-${kind}-fixture-key`);
    runtime.modelConnections.saveAgentModel({
      connectionId: `routing-${kind}`,
      model: `routing-${kind}-model`,
      purpose: kind === "writer" ? "英文写作、长文润色" : "事实审核、逻辑核查",
      enabled: true,
    });
  }
  return owner;
}
