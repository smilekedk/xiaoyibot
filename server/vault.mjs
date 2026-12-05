import { spawnSync } from "node:child_process";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  renameSync,
  unlinkSync,
  openSync,
  closeSync,
  fsyncSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Store } from "./store.mjs";
import path from "node:path";
import {
  randomBytes,
  createCipheriv,
  createDecipheriv,
  createHash,
} from "node:crypto";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
function syncDirectory(file) {
  if (process.platform === "win32") return;
  const fd = openSync(path.dirname(file), "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function atomicFile(file, contents) {
  const temporary = file + "." + randomBytes(12).toString("hex") + ".tmp";
  try {
    writeFileSync(temporary, contents, {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
    renameSync(temporary, file);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

// Credentials never enter bot instructions, model messages, or public API responses.
export class Vault {
  constructor(directory, { masterKey } = {}) {
    if (masterKey !== undefined && !/^[a-fA-F0-9]{64}$/.test(masterKey))
      throw new Error("凭据加密主密钥格式无效。");
    this.masterKey = masterKey ? Buffer.from(masterKey, "hex") : null;
    this.file = path.join(directory, "credentials.json");
    this.directory = directory;
    this.pendingFile = this.file + ".pending";
    const dbPath = path.join(directory, "xiaoyi.sqlite");
    let expected;
    if (existsSync(dbPath)) {
      this.databaseFile = dbPath;
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = db
          .prepare(
            "SELECT body FROM records WHERE kind='vaultState' AND id='commit'",
          )
          .get();
        if (row) expected = JSON.parse(row.body).sha256;
      } finally {
        db.close();
      }
    }
    this.committedDigest = expected;
    const pending =
      expected && existsSync(this.pendingFile)
        ? readFileSync(this.pendingFile)
        : null;
    this.pendingCommitted = Boolean(pending && digest(pending) === expected);
    const bytes = this.pendingCommitted
      ? pending
      : existsSync(this.file)
        ? readFileSync(this.file)
        : null;
    try {
      if (expected && (!bytes || digest(bytes) !== expected)) throw new Error();
      this.values = bytes ? JSON.parse(bytes.toString("utf8")) : {};
      if (
        !this.values ||
        Array.isArray(this.values) ||
        typeof this.values !== "object" ||
        Object.values(this.values).some((value) => typeof value !== "string")
      )
        throw new Error();
    } catch {
      throw new Error(
        "凭据文件损坏或与已提交配置不一致。请从同一次完整数据备份恢复数据库和凭据文件。",
      );
    }
    this.cache = new Map();
    this.transient = new Set();
    if (masterKey) this.transient.add(masterKey);
  }
  attachStore(store) {
    this.store = store;
    store.vault = this;
  }
  protect(input, decrypt = false) {
    if (process.platform === "win32" && !this.masterKey) {
      const verb = decrypt ? "Unprotect" : "Protect";
      const script = `Add-Type -AssemblyName System.Security; $data=[Convert]::FromBase64String([Console]::In.ReadToEnd()); $result=[Security.Cryptography.ProtectedData]::${verb}($data,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($result))`;
      const result = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        {
          input: Buffer.from(input).toString("base64"),
          encoding: "utf8",
          windowsHide: true,
          timeout: 15_000,
        },
      );
      if (result.status !== 0)
        throw new Error("Windows 凭据加密不可用，未保存 API Key");
      return Buffer.from(result.stdout.trim(), "base64");
    }
    // Development fallback; filesystem permissions are the boundary on non-Windows.
    const keyFile = path.join(this.directory, ".vault-key");
    if (!this.masterKey && !existsSync(keyFile)) {
      if (decrypt) throw new Error("找不到现有凭据的加密密钥。");
      writeFileSync(keyFile, randomBytes(32), {
        mode: 0o600,
        flag: "wx",
        flush: true,
      });
    }
    const key = this.masterKey || readFileSync(keyFile);
    if (decrypt) {
      const decipher = createDecipheriv(
        "aes-256-gcm",
        key,
        input.subarray(0, 12),
      );
      decipher.setAuthTag(input.subarray(12, 28));
      return Buffer.concat([
        decipher.update(input.subarray(28)),
        decipher.final(),
      ]);
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([cipher.update(input), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
  }
  // Save a complete, flushed ciphertext file before SQLite commits its digest.
  // A crash on either side of COMMIT is resolved by that digest on startup.
  prepareCommit() {
    if (!this.before) return;
    const image = JSON.stringify(this.values);
    atomicFile(this.pendingFile, image);
    syncDirectory(this.pendingFile);
    this.store.put("vaultState", { id: "commit", sha256: digest(image) });
  }
  finishCommit() {
    if (!this.before) return;
    this.committedDigest = digest(JSON.stringify(this.values));
    this.before = null;
    this.pendingCommitted = true;
    try {
      this.promote();
    } catch {
      // SQLite and the flushed pending image are already the committed pair.
      // A locked destination can be promoted on the next write or restart.
    }
  }
  promote() {
    if (this.pendingCommitted) {
      renameSync(this.pendingFile, this.file);
      this.pendingCommitted = false;
      syncDirectory(this.file);
    }
  }
  rollback() {
    if (!this.before) return;
    this.values = this.before.values;
    this.cache = this.before.cache;
    this.before = null;
    // Uncommitted ciphertext has no accepting database digest.
    try {
      if (existsSync(this.pendingFile)) unlinkSync(this.pendingFile);
    } catch {}
  }
  change(next, cache) {
    if (!this.store && this.databaseFile) {
      const scoped = new Store(this.directory);
      this.attachStore(scoped);
      try {
        return scoped.transaction(() => this.change(next, cache));
      } finally {
        this.store = null;
        scoped.close();
      }
    }
    if (this.store && !this.store.db.isTransaction)
      return this.store.transaction(() => this.change(next, cache));
    if (
      !this.before &&
      this.store &&
      this.store.get("vaultState", "commit")?.sha256 !== this.committedDigest
    )
      throw new Error("凭据已由其他进程更新，请重新打开连接后重试。");
    if (!this.before) this.promote();
    if (this.store) this.before ??= { values: this.values, cache: this.cache };
    else atomicFile(this.file, JSON.stringify(next));
    this.values = next;
    this.cache = cache;
  }
  set(key, secret) {
    if (!secret) return this.forgetKeys((candidate) => candidate === key);
    const next = {
      ...this.values,
      [key]: this.protect(Buffer.from(secret, "utf8")).toString("base64"),
    };
    this.change(next, new Map(this.cache).set(key, secret));
  }
  has(key) {
    return Boolean(this.values[key]);
  }
  forgetKeys(matches) {
    const keys = Object.keys(this.values).filter(matches);
    if (!keys.length) return;
    const next = { ...this.values };
    for (const key of keys) delete next[key];
    const cache = new Map(this.cache);
    for (const key of keys) cache.delete(key);
    this.change(next, cache);
  }
  get(key) {
    if (!this.values[key]) return "";
    if (!this.cache.has(key))
      this.cache.set(
        key,
        this.protect(Buffer.from(this.values[key], "base64"), true).toString(
          "utf8",
        ),
      );
    return this.cache.get(key);
  }
  rememberTransient(secret) {
    if (typeof secret === "string" && secret) this.transient.add(secret);
  }
  redact(value, { preserveMetadata = true } = {}) {
    const stored = Object.keys(this.values)
      .map((key) => this.get(key))
      .filter(Boolean);
    const secrets = [...this.transient, ...stored].sort(
      (a, b) => b.length - a.length,
    );
    // Browser storage values can be large. Encode each secret once per
    // redaction, rather than once for every string in a model/log envelope.
    // Keep both ordering rules and discard the derived strings after the call.
    const variants = new Map();
    const forms = (secret) => {
      if (!variants.has(secret))
        variants.set(
          secret,
          new Set([
            secret,
            JSON.stringify(secret).slice(1, -1),
            encodeURIComponent(secret),
          ]),
        );
      return variants.get(secret);
    };
    const clean = (text, values = secrets) => {
      for (const secret of values)
        for (const variant of forms(secret))
          text = text.split(variant).join("[REDACTED]");
      return text;
    };
    const encode = (input) =>
      JSON.stringify(input, (key, item) => {
        if (typeof item !== "string") return item;
        // These are public control values, not credential destinations. Short
        // passwords such as "123" must not corrupt opaque IDs or message roles.
        const reference =
          /^(id|.*Id|tool_call_id|\d+)$/.test(key) &&
          /^(?:(credential|approval|question):)?(bot_|agent_|am_|page_|task_|group_|model_|legacy_|artifact_|upload_|media_|memory_|skill_|schedule_|xy_|[0-9a-f]{8}-)/i.test(
            item,
          );
        const role =
          key === "role" &&
          ["system", "user", "assistant", "tool"].includes(item);
        const type =
          key === "type" &&
          [
            "function",
            "text",
            "image_url",
            "action",
            "question",
            "credential",
          ].includes(item);
        const status =
          key === "status" &&
          [
            "pending",
            "filling",
            "approved",
            "rejected",
            "expired",
            "cancelled",
            "queued",
            "running",
            "paused",
            "failed",
            "completed",
            "active",
            "releasing",
            "released",
            "waiting_user",
            "waiting_approval",
            "waiting_children",
            "waiting_lock",
            "needs_attention",
            "started",
            "done",
            "ready",
            "partial",
            "empty",
            "error",
            "unsupported",
            "blocked",
            "submitting",
            "downloading",
            "download_error",
            "unknown",
            "stopped",
          ].includes(item);
        const configuration = [
          "provider",
          "model",
          "defaultModel",
          "baseUrl",
          "workspace",
          "dataDirectory",
        ].includes(key);
        if (
          preserveMetadata &&
          (reference || role || type || status || configuration)
        )
          return clean(item, stored);
        if (key === "arguments") {
          try {
            return encode(JSON.parse(item));
          } catch {}
        }
        return clean(item);
      });
    if (typeof value !== "string") return encode(value);
    if (/^\s*[\[{]/.test(value))
      try {
        return encode(JSON.parse(value));
      } catch {}
    return clean(value);
  }
}
