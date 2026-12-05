import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";

test("an aborted public read is an execution interruption, not evidence of a broken website", (t) => {
  const f = controlFixture(t);
  const task = f.runtime.enqueue({botId:f.bot.id,goal:"检查站点",siteOrigin:"https://example.test"});
  const call = {id:"cancelled-read",taskId:task.id,name:"web_read",status:"done",args:{url:"https://example.test/sitemap.xml"},result:JSON.stringify({error:"This operation was aborted"})};
  f.store.saveCall(call);
  f.runtime.issues.observe(task, call);
  const issues = f.store.all("runtimeIssues");
  assert.equal(issues.length,1);
  assert.equal(issues[0].category,"workflow");
});
