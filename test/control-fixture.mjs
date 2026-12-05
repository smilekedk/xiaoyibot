import { mkdirSync, mkdtempSync } from "node:fs";
import path from "node:path";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";

// Compatibility tests explicitly opt into the protocol of already-persisted
// pre-v2 tasks. New task tests use controlFixture and the real v2 preflight.
export function legacyPublicationFixture(t, options = {}) {
  const f = controlFixture(t, options);
  const bind = () => {
    const enqueue = f.runtime.enqueue.bind(f.runtime);
    f.runtime.enqueue = (args) => {
      const task = enqueue(args);
      return !args.parentId && task.executionVersion === 2
        ? f.store.patch("tasks", task.id, {
            executionVersion: 1,
            workProtocol: undefined,
          })
        : task;
    };
  };
  bind();
  const restart = f.restart;
  f.restart = async () => {
    await restart();
    bind();
  };
  return f;
}
export function controlFixture(t, options = {}) {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/controls-"));
  const store = new Store(path.join(directory, "data")),
    vault = new Vault(store.directory, { masterKey: "38".repeat(32) });
  const f = { directory, store, vault };
  f.runtime = new Runtime(store, vault, {
    autostart: false,
    workspace: path.join(directory, "work"),
    ...options,
  });
  f.bot = store.all("bots")[0];
  f.root = () => f.runtime.enqueue({ botId: f.bot.id, goal: "验证功能与隔离" });
  let seq = 0;
  f.exec = (task, name, args = {}, key = `control-${++seq}`) =>
    f.runtime
      .executeCall(
        store.get("tasks", task.id),
        f.runtime.getBot(task.botId),
        { id: key, function: { name, arguments: JSON.stringify(args) } },
        new AbortController().signal,
      )
      .then(JSON.parse);
  f.restart = async () => {
    await f.runtime.close();
    f.runtime = new Runtime(store, vault, { autostart: false, ...options });
  };
  t.after(async () => {
    await f.runtime.close();
    store.close();
  });
  return f;
}
