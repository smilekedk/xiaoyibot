import path from "node:path";
import {
  promises as fs,
  lstatSync,
  realpathSync,
  unlinkSync,
  readdirSync,
} from "node:fs";
import { randomUUID } from "node:crypto";

const DAY = 86400000;
const rules = {
  snapshots: {
    folder: "artifact-cache",
    match: /^(?:[a-f0-9]{64}|[a-f0-9-]{36}\.pending)$/i,
    label: "未引用的成果缓存",
  },
  backups: {
    folder: "maintenance-backups",
    match:
      /^[0-9TZ.-]+-[a-f0-9-]{36}-(clear_tasks|delete_bot|delete_group|delete_workspace)\.sqlite$/i,
    label: "旧清理备份",
  },
  logs: {
    folder: "logs",
    match: /^runtime-issues-\d{13}-[a-f0-9-]{36}\.jsonl$/i,
    label: "归档问题日志",
  },
};
const stamp = (s) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;

export class StorageMaintenance {
  constructor(runtime) {
    this.runtime = runtime;
    this.store = runtime.store;
    this.root = realpathSync(this.store.directory);
    this.plans = new Map();
  }
  directory(folder) {
    if (realpathSync(this.store.directory) !== this.root)
      throw new Error("数据目录已变化，请重新打开工作台。");
    const target = path.join(this.root, folder);
    try {
      const stat = lstatSync(target);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        realpathSync(target) !== target
      )
        throw new Error("清理目录是链接或已变化，已停止操作。");
      return target;
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
  }
  references() {
    const rows = this.store.db
      .prepare(
        `SELECT json_extract(body,'$.sha256') AS sha FROM records WHERE kind IN ('artifacts','uploads')
      UNION SELECT json_extract(a.value,'$.sha256') AS sha FROM task_summaries s,json_each(s.body,'$.inputArtifacts') a`,
      )
      .all();
    return new Set(rows.map((r) => String(r.sha || "").toLowerCase()));
  }
  documents() {
    return this.store.db
      .prepare(
        `SELECT id,length(CAST(body AS BLOB)) AS bytes,
      json_extract(body,'$.updatedAt') AS updated,COALESCE(json_extract(body,'$.lastUsedAt'),json_extract(body,'$.updatedAt')) AS used
      FROM records WHERE kind='documentTexts'`,
      )
      .all();
  }
  async preview({ days = 30, backups = false } = {}) {
    if (![7, 30, 90].includes(days) || typeof backups !== "boolean")
      throw new Error("请选择 7、30 或 90 天的清理范围。");
    const cutoff = Date.now() - days * DAY,
      refs = this.references(),
      files = [],
      groups = [];
    for (const [category, rule] of Object.entries(rules)) {
      const directory = this.directory(rule.folder);
      const items = [];
      const names = directory
        ? (await fs.readdir(directory)).filter((n) => rule.match.test(n))
        : [];
      for (let i = 0; i < names.length; i += 32) {
        const batch = await Promise.all(
          names.slice(i, i + 32).map(async (name) => {
            try {
              const stat = await fs.lstat(path.join(directory, name));
              return stat.isFile() && !stat.isSymbolicLink()
                ? {
                    category,
                    name,
                    bytes: stat.size,
                    mtime: stat.mtimeMs,
                    stamp: stamp(stat),
                  }
                : null;
            } catch (e) {
              if (e.code === "ENOENT") return null;
              throw e;
            }
          }),
        );
        items.push(...batch.filter(Boolean));
      }
      items.sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
      const eligible = items.filter((item, index) => {
        if (item.mtime >= cutoff) return false;
        if (category === "backups") return backups && index >= 3;
        return (
          category !== "snapshots" ||
          (!refs.has(item.name.toLowerCase()) &&
            (!item.name.endsWith(".pending") || item.mtime < Date.now() - DAY))
        );
      });
      files.push(...eligible);
      groups.push({
        category,
        label: rule.label,
        count: items.length,
        bytes: items.reduce((n, f) => n + f.bytes, 0),
        eligibleCount: eligible.length,
        eligibleBytes: eligible.reduce((n, f) => n + f.bytes, 0),
      });
    }
    const documents = this.documents();
    const docs = documents.filter(
      (d) => Number.isFinite(Date.parse(d.used)) && Date.parse(d.used) < cutoff,
    );
    groups.push({
      category: "documents",
      label: "文档解析缓存",
      count: documents.length,
      bytes: documents.reduce((n, d) => n + d.bytes, 0),
      eligibleCount: docs.length,
      eligibleBytes: docs.reduce((n, d) => n + d.bytes, 0),
    });
    const token = randomUUID();
    for (const [key, plan] of this.plans)
      if (Date.now() - plan.at > 300000) this.plans.delete(key);
    if (this.plans.size >= 8) this.plans.delete(this.plans.keys().next().value);
    this.plans.set(token, { files, docs, days, backups, at: Date.now() });
    return {
      token,
      days,
      backups,
      groups,
      filesBytes: files.reduce((n, f) => n + f.bytes, 0),
      databaseReusableBytes: docs.reduce((n, d) => n + d.bytes, 0),
      note: "只清理超过所选天数的应用缓存与归档。保留被引用的成果快照、至少最新 3 份清理备份、当前问题日志、原文件及所有聊天和任务记录。解析缓存可重新生成；数据库空间会留作复用，文件大小不会立即缩小。",
    };
  }
  idle() {
    const r = this.runtime;
    if (
      r.maintenanceBusy ||
      r.active.size ||
      r.media?.inflight?.size ||
      r.documents?.jobs?.size ||
      r.documents?.active ||
      r.uploads?.processing?.size ||
      r.uploads?.busy?.size ||
      r.botWorkspaces?.changing?.size ||
      r.workspaceChanging ||
      r.hasSensitiveInput()
    )
      throw new Error(
        "当前有任务、文件处理或安全表单正在使用数据，请空闲后重新预览再清理。",
      );
  }
  validateFile(item) {
    const rule = rules[item.category];
    if (
      !rule ||
      !rule.match.test(item.name) ||
      path.basename(item.name) !== item.name
    )
      throw new Error("清理文件范围无效。");
    const directory = this.directory(rule.folder);
    if (!directory) throw new Error("文件已变化，请重新预览。");
    const file = path.join(directory, item.name),
      stat = lstatSync(file);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      realpathSync(file) !== file ||
      stamp(stat) !== item.stamp
    )
      throw new Error("缓存或备份已变化，请重新预览。");
    return file;
  }
  async execute({ token } = {}) {
    const plan = this.plans.get(token);
    if (!plan || Date.now() - plan.at > 300000)
      throw new Error("清理预览已过期，请重新预览。");
    this.idle();
    this.runtime.maintenanceBusy = true;
    try {
      if (plan.files.some((f) => f.category === "backups")) {
        const dir = this.directory(rules.backups.folder);
        const latest = dir
          ? readdirSync(dir)
              .filter((n) => rules.backups.match.test(n))
              .map((name) => ({ name, stat: lstatSync(path.join(dir, name)) }))
              .filter((f) => f.stat.isFile() && !f.stat.isSymbolicLink())
              .sort(
                (a, b) =>
                  b.stat.mtimeMs - a.stat.mtimeMs ||
                  a.name.localeCompare(b.name),
              )
              .slice(0, 3)
              .map((f) => f.name)
          : [];
        if (
          plan.files.some(
            (f) => f.category === "backups" && latest.includes(f.name),
          )
        )
          throw new Error(
            "备份数量或时间已变化，请重新预览；会保留最新 3 份。",
          );
      }
      const refs = this.references();
      for (const file of plan.files) {
        this.validateFile(file);
        if (file.category === "snapshots" && refs.has(file.name.toLowerCase()))
          throw new Error("成果缓存已被引用，请重新预览。");
      }
      const docs = new Map(this.documents().map((d) => [d.id, d]));
      for (const item of plan.docs)
        if (JSON.stringify(docs.get(item.id)) !== JSON.stringify(item))
          throw new Error("文档缓存最近被使用，请重新预览。");
      this.plans.delete(token);
      let deletedFiles = 0,
        freedBytes = 0;
      const failures = [];
      for (const item of plan.files) {
        try {
          unlinkSync(this.validateFile(item));
          deletedFiles++;
          freedBytes += item.bytes;
        } catch {
          failures.push({ category: item.category, name: item.name });
        }
      }
      let deletedDocumentCaches = 0;
      try {
        this.store.transaction(() => {
          for (const item of plan.docs)
            this.store.delete("documentTexts", item.id);
        });
        deletedDocumentCaches = plan.docs.length;
      } catch {
        failures.push({
          category: "documents",
          name: "文档解析缓存（数据库写入失败，已保留）",
        });
      }
      try {
        this.runtime.record("storage_cleanup", null, {
          deletedFiles,
          freedBytes,
          deletedDocumentCaches,
          failures: failures.length,
        });
      } catch {
        /* Cleanup receipts must not turn completed deletions into an opaque error. */
      }
      return {
        deletedFiles,
        freedBytes,
        deletedDocumentCaches,
        databaseReusableBytes: deletedDocumentCaches
          ? plan.docs.reduce((n, d) => n + d.bytes, 0)
          : 0,
        failures,
      };
    } finally {
      this.runtime.maintenanceBusy = false;
      this.runtime.changed();
    }
  }
}
