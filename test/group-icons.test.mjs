import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, mkdtempSync, existsSync } from "node:fs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { GROUP_ICONS, groupIconPreset } from "../shared/group-icons.mjs";

test("group icons persist independently of Bot avatars and partial changes preserve membership, reviewer and website", async () => {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/group-icons-"));
  let store = new Store(directory),
    runtime = new Runtime(store, new Vault(directory), {
      autostart: false,
      workspace: path.join(directory, "workspace"),
    });
  try {
    const leader = store.all("bots")[0],
      reviewer = runtime.saveBot({ name: "审核员" });
    const bots = store.all("bots");
    const group = runtime.saveGroup({
      name: "网站工作组",
      members: [leader.id, reviewer.id],
      leaderId: leader.id,
      reviewerId: reviewer.id,
      siteOrigin: "https://example.com",
      description: "原有群组要求",
    });
    assert.equal(groupIconPreset(undefined).id, "team");
    for (const icon of GROUP_ICONS) {
      assert.ok(existsSync(path.join("public", icon.src)));
      const changed = runtime.saveGroup({ id: group.id, iconId: icon.id });
      assert.equal(changed.iconId, icon.id);
      assert.deepEqual(changed.members, group.members);
      assert.equal(changed.reviewerId, reviewer.id);
      assert.equal(changed.siteOrigin, group.siteOrigin);
      assert.equal(changed.description, group.description);
    }
    assert.throws(
      () =>
        runtime.saveGroup({
          id: group.id,
          iconId: "https://external.example/icon.png",
        }),
      /有效的群组图标/,
    );
    assert.deepEqual(store.all("bots"), bots);
    await runtime.close();
    store.close();
    store = new Store(directory);
    runtime = new Runtime(store, new Vault(directory), { autostart: false });
    assert.equal(store.get("groups", group.id).iconId, "automation");
    assert.deepEqual(store.all("bots"), bots);
  } finally {
    await runtime.close();
    store.close();
  }
});
