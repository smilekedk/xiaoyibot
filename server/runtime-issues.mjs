import { hash } from "./runtime.mjs";
import { now } from "./store.mjs";
import { readTarget, toolOutcome } from "./read-evidence.mjs";
import { mkdirSync, appendFileSync, statSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { issueCategories } from "../shared/issue-categories.mjs";

function observedCategory(name, observed, site, address) {
  if (/响应超过 \d+ 字节，已停止读取/.test(observed)) return "software";
  if (
    /权限已关闭|未获准|没有网络权限|授权范围|不在此 Bot 授权|工作区外|只能读取本轮|不能跨|用户拒绝|不能访问执行器管理/.test(
      observed,
    )
  )
    return "permission";
  if (
    /SQLITE_(?:CORRUPT|ERROR|MISMATCH)|TypeError:|ReferenceError:/.test(
      observed,
    )
  )
    return "software";
  if (name === "web_search") return "external";
  if (
    /strict mode violation|locator\.|selector|选择器|当前隐藏|仅支持不含账号密码|已暂停或取消|(?:operation|request) was aborted|AbortError/i.test(
      observed,
    )
  )
    return "workflow";
  if (name.startsWith("file_") || name === "history_search") return "workflow";
  if (/^(web_|http_|browser_)/.test(name)) {
    try {
      const origin = new URL(
        address || observed.match(/https?:\/\/[^\s）]+/)?.[0],
      ).origin;
      if (site) return site === origin ? "website" : "external";
    } catch {}
    return "unknown";
  }
  return "workflow";
}

function issueQuery({ taskId, botId, category }) {
  const conditions = ["kind='runtimeIssues'"],
    params = [];
  if (taskId) {
    conditions.push(
      "(json_extract(body,'$.taskId')=? OR json_extract(body,'$.rootId')=?)",
    );
    params.push(taskId, taskId);
  }
  if (botId) {
    conditions.push("json_extract(body,'$.botId')=?");
    params.push(botId);
  }
  if (category) {
    if (!Object.hasOwn(issueCategories, category))
      throw new Error("问题类别无效。");
    conditions.push("json_extract(body,'$.category')=?");
    params.push(category);
  }
  return { where: " FROM records WHERE " + conditions.join(" AND "), params };
}
const issueOrder = " ORDER BY json_extract(body,'$.lastSeenAt') DESC,id DESC";

export class RuntimeIssues {
  constructor(runtime) {
    this.runtime = runtime;
    this.store = runtime.store;
  }
  migrate() {
    const db = this.store.db;
    db.exec(
      "CREATE INDEX IF NOT EXISTS runtime_issue_recent ON records(json_extract(body,'$.lastSeenAt') DESC,id DESC) WHERE kind='runtimeIssues'",
    );
    if (this.store.get("settings", "global")?.issueClassificationVersion === 1)
      return;
    this.store.transaction(() => {
      for (const item of this.store.all("runtimeIssues")) {
        if (item.source !== "runtime") continue;
        const name =
          item.title?.match(/^工具未取得预期结果：([a-z_]+)$/)?.[1] ||
          (item.title === "搜索结果可能与查询无关" ? "web_search" : "");
        if (!name) continue;
        const site = this.store.taskSummary(item.taskId)?.knowledgeContext
          ?.siteOrigin;
        const category = observedCategory(name, item.observed, site);
        if (category !== item.category)
          this.store.patch("runtimeIssues", item.id, { category });
      }
      this.store.patch("settings", "global", { issueClassificationVersion: 1 });
    });
  }
  report(task, input, source = "bot") {
    const requestedRefs = [...new Set(input.evidenceRefs || [])].slice(0, 8);
    // An optional, malformed citation must not erase the Bot's observation.
    // Never resolve or echo it. Well-formed references still undergo the full
    // ownership check below: foreign evidence remains rejected, not ignored.
    const refs = requestedRefs.filter((ref) =>
      /^(?:context:\d+|call:[^:]+:.+|message:.+)$/.test(ref),
    );
    const ignoredEvidenceRefs = requestedRefs.length - refs.length;
    // A failed historical read is itself local evidence. Recording that failure
    // must neither follow its rejected target nor fail the executor a second time.
    for (const ref of refs)
      this.runtime.contexts.read(
        { ref, limit: 1, ...(source === "runtime" ? { view: "receipt" } : {}) },
        task,
      );
    const clean = (value) =>
      this.runtime.vault
        .redact(String(value || ""))
        .replace(/https?:\/\/[^\s<>"']+/g, (raw) => {
          try {
            const url = new URL(raw);
            return `${url.origin}${url.pathname}${url.search ? "（参数省略）" : ""}`;
          } catch {
            return "[网址]";
          }
        });
    const title = clean(input.title).slice(0, 160),
      observed = clean(input.observed).slice(0, 2000);
    if (!title.trim() || !observed.trim())
      throw new Error("请写明问题标题与实际观察，不能只填改进口号。");
    let category = Object.hasOwn(issueCategories, input.category)
      ? input.category
      : "suggestion";
    if (
      category === "website" &&
      /响应超过 \d+ 字节，已停止读取/.test(observed)
    )
      category = "software";
    const key = `issue_${hash({ taskId: task.id, category: source === "runtime" ? input.keyCategory || category : category, source, key: input.key || title }).slice(0, 40)}`;
    const old = this.store.get("runtimeIssues", key);
    const entry = this.store.put("runtimeIssues", {
      id: key,
      taskId: task.id,
      rootId: task.rootId,
      botId: task.botId,
      botName: this.runtime.chatActor(task.botId).name,
      category,
      source,
      title,
      observed,
      expected: clean(input.expected).slice(0, 1000),
      suggestion: clean(input.suggestion).slice(0, 1000),
      evidenceRefs: [...new Set([...(old?.evidenceRefs || []), ...refs])].slice(
        -8,
      ),
      ...(ignoredEvidenceRefs
        ? {
            evidenceWarning: `${ignoredEvidenceRefs} 个格式无效的引用未收录；仅记录问题自述，尚未核实。`,
          }
        : old?.evidenceWarning
          ? { evidenceWarning: old.evidenceWarning }
          : {}),
      verification: source === "runtime" ? "observed" : "unverified",
      count: (old?.count || 0) + 1,
      createdAt: old?.createdAt || now(),
      lastSeenAt: now(),
    });
    // Durable SQLite is the source of truth; a readable JSONL mirror is useful
    // to the user/developer and must never abort the Bot when the disk is full.
    try {
      const directory = path.join(this.store.directory, "logs");
      mkdirSync(directory, { recursive: true });
      const current = path.join(directory, "runtime-issues.jsonl");
      try {
        if (statSync(current).size >= 5_000_000)
          renameSync(
            current,
            path.join(
              directory,
              `runtime-issues-${Date.now()}-${randomUUID()}.jsonl`,
            ),
          );
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      appendFileSync(
        path.join(directory, "runtime-issues.jsonl"),
        JSON.stringify(entry) + "\n",
        "utf8",
      );
    } catch (error) {
      this.runtime.record("issue_log_export_failed", task.id, {
        issueId: key,
        error: error.code || "write failed",
      });
    }
    if (!old)
      this.runtime.record("runtime_issue", task.id, {
        issueId: key,
        name: title,
        result: `${observed}\n建议：${entry.suggestion || "待核查"}`,
        source,
      });
    return {
      issueId: key,
      recorded: true,
      ...(ignoredEvidenceRefs ? { ignoredEvidenceRefs } : {}),
      verification: entry.verification,
      note:
        "已记入运行问题日志；Bot 的原因判断与建议尚待核查，不会改变权限或任务。" +
        (ignoredEvidenceRefs
          ? "格式无效的引用未收录；无需为同一观察再次上报。有实际回执 ref 时可再补充，不要编造 context:任务ID。"
          : ""),
    };
  }
  observe(task, call) {
    if (call.name === "report_runtime_issue") return;
    let result;
    try {
      result = JSON.parse(call.result || "{}");
    } catch {
      return;
    }
    const outcome = toolOutcome(call, result);
    if (
      call.name === "web_verify_publication" &&
      result?.passed === false &&
      result.differences?.length
    ) {
      this.report(
        task,
        {
          key:
            "publication-differences:" +
            hash(
              result.differences.map((d) => [
                d.url,
                d.path,
                d.sha256,
                d.field,
                d.pointer,
              ]),
            ),
          category: "workflow",
          title: "公开页面与审核稿存在差异",
          observed: result.differences
            .map(
              (d) =>
                `${d.url || "sitemap"} · ${d.path || ""} ${d.pointer || ""} · ${d.field}`,
            )
            .join("\n"),
          expected:
            "正文、来源和图片说明应与当前审核稿一致；核验差异不代表已经证明网站有故障。",
          suggestion:
            "按差异修正实际录入或媒体语言绑定，保持审核稿版本；字段不支持时记录具体缺口，不重新发布、重传图片或重复审核相同文稿。",
          evidenceRefs: [`call:${call.id}`],
        },
        "runtime",
      );
      return;
    }
    if (
      (!outcome.error && !result?.qualityWarning) ||
      (call.name === "web_search" && result?.reused)
    )
      return;
    const observed = `${readTarget(call)} ${result?.error || result?.qualityWarning || outcome.reason}`;
    this.report(
      task,
      {
        key: `${call.name}:${readTarget(call)}:${result?.qualityWarning || outcome.status || "error"}`,
        keyCategory: /^(web_|http_|browser_)/.test(call.name)
          ? "website"
          : "workflow",
        category: observedCategory(
          call.name,
          observed,
          task.knowledgeContext?.siteOrigin,
          call.args?.url || result?.url,
        ),
        title: result?.qualityWarning
          ? "搜索结果可能与查询无关"
          : `工具未取得预期结果：${call.name}`,
        observed,
        expected: "获得可核对的有效结果，并继续交付。",
        suggestion:
          "核查原始回执；调整来源或方法，已有可用材料先交付，不反复重试。",
        evidenceRefs: [`call:${call.id}`],
      },
      "runtime",
    );
  }
  list({ offset = 0, limit = 50, ...filters } = {}) {
    const { where, params } = issueQuery(filters);
    offset = Math.max(0, parseInt(offset, 10) || 0);
    limit = Math.max(1, Math.min(100, parseInt(limit, 10) || 50));
    const total = this.store.db
      .prepare("SELECT count(*) AS n" + where)
      .get(...params).n;
    const items = this.store.db
      .prepare("SELECT body" + where + issueOrder + " LIMIT ? OFFSET ?")
      .all(...params, limit, offset)
      .map((r) => JSON.parse(r.body));
    return {
      items,
      total,
      nextOffset: offset + limit < total ? offset + limit : null,
    };
  }
  async *exportAll(filters) {
    const { where, params } = issueQuery(filters);
    // A WAL reader keeps one snapshot while reports continue to arrive on the writer.
    const db = new DatabaseSync(
      path.join(this.store.directory, "xiaoyi.sqlite"),
      { readOnly: true },
    );
    try {
      db.exec("BEGIN");
      const total = db.prepare("SELECT count(*) AS n" + where).get(...params).n;
      yield `{"total":${total},"nextOffset":null,"items":[`;
      let first = true;
      for (const { body } of db
        .prepare("SELECT body" + where + issueOrder)
        .iterate(...params)) {
        yield (first ? "" : ",") + this.runtime.vault.redact(JSON.parse(body));
        first = false;
      }
      yield "]}";
    } finally {
      db.close();
    }
  }
  prompt() {
    return "\n问题日志：所有 Bot 交付前检查本次实际遇到的问题；工具异常、搜索跑题、反复回读、交接失败、不合理授权和网站故障必须用 report_runtime_issue 记录现象、预期、建议和证据。网站问题用 category=website；观察到失败不等于已经证明网站有 Bug，应区分网站缺陷、工具用法错误、外部限制与待核查推测。同一问题只记录一次；没有问题不要虚构，不为写日志重复操作。日志自动保存到本地 logs/runtime-issues.jsonl。不要记录密码、密钥或登录内容；不得据此改程序或绕过审批。\n";
  }
}
