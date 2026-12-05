import { chromium } from "playwright";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/sidebar-ui-"));
const store = new Store(path.join(directory, "data"));
const runtime = new Runtime(store, new Vault(store.directory), {
  autostart: false,
  workspace: path.join(directory, "workspace"),
});
const definitions = [
  [
    "小易",
    "通用助手",
    "#8b55f6",
    "robot",
    "可以开始了，有新的想法随时告诉我。",
  ],
  [
    "Yi · 英文写作",
    "写作助手（英文）",
    "#13bf78",
    "square",
    "The first draft is ready for your review.",
  ],
  [
    "中文助手",
    "写作助手（中文）",
    "#f52845",
    "droplet",
    "早市的烟火气，可以从一碗热豆浆写起。",
  ],
  [
    "选题助手",
    "选题研究员",
    "#2884f5",
    "spark",
    "找到了 3 个适合网站的新选题。",
  ],
  [
    "翻译助理",
    "翻译助理",
    "#9a6b36",
    "capsule",
    "中英双语版已整理好，保留了原文语气。",
  ],
  [
    "内容审核",
    "事实核对",
    "#f22ba3",
    "clover",
    "已核对引用来源，两处日期需要再确认。",
  ],
  [
    "网站运营",
    "网站管理",
    "#0bb7a7",
    "cloud",
    "栏目分类已经整理，等你确认发布顺序。",
  ],
  [
    "视觉助手",
    "图片与视频",
    "#ff7518",
    "circle",
    "封面方向已准备好，可以继续细化。",
  ],
];
const first = store.all("bots")[0];
const bots = definitions.map(([name, role, color, avatarStyle], i) =>
  runtime.saveBot({
    ...(i === 0 ? { id: first.id } : {}),
    name,
    role,
    color,
    avatarStyle,
  }),
);
for (let i = bots.length - 1; i >= 0; i--)
  store.message(`bot:${bots[i].id}`, "assistant", definitions[i][4], {
    botId: bots[i].id,
  });
const group = runtime.saveGroup({
  name: "网站管理与内容团队",
  members: bots.slice(0, 6).map((b) => b.id),
  leaderId: bots[0].id,
  reviewerId: bots[5].id,
});
store.message(
  `group:${group.id}`,
  "user",
  "选一个适合今天发布的中国生活话题，先给我提纲。",
  {},
);
store.message(
  `group:${group.id}`,
  "assistant",
  "建议从「第一次逛中国早市」开始。选题、英文写作和内容核对会分别交给团队成员。\n\n可以围绕三个部分展开：\n\n1. 早市里能看到什么\n2. 第一次去，怎样点早餐\n3. 地方生活习惯与实用提醒\n\n先完成初稿，再核对来源和表达。",
  { botId: bots[0].id },
);
const server = await serve(runtime, { port: 0 });
let browser;
const errors = [];
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1.5,
  });
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(server.url);
  await page.locator(".conversation-row").first().waitFor();
  assert.equal(await page.locator(".conversation-row").count(), 9);
  assert.match(
    await page.locator(".conversation-row").first().textContent(),
    /网站管理与内容团队/,
  );
  await page.locator(".conversation-row").first().click();
  await page.locator(".message.assistant").waitFor();
  await page.locator(".chat-header").hover();
  await page.screenshot({ path: path.join(directory, "desktop.png") });
  await page
    .locator(".sidebar")
    .screenshot({ path: path.join(directory, "sidebar.png") });
  await page.getByRole("button", { name: "搜索会话", exact: true }).click();
  const search = page.getByRole("textbox", {
    name: "搜索 Bot、群组或最近消息",
    exact: true,
  });
  await search.fill("双语版");
  assert.equal(await page.locator(".conversation-row").count(), 1);
  assert.match(
    await page.locator(".conversation-row").textContent(),
    /翻译助理/,
  );
  await search.fill("不存在的会话");
  await page.getByText("没有找到匹配的会话", { exact: true }).waitFor();
  await search.press("Escape");
  assert.equal(await page.locator(".conversation-row").count(), 9);
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.getByRole("button", { name: "创建群组", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "取消", exact: true })
    .click();
  for (const name of ["任务中心", "记忆", "技能库", "自动化", "设置与连接"])
    await page.getByRole("button", { name, exact: true }).click();
  await page
    .locator(".conversation-row")
    .filter({ hasText: "翻译助理" })
    .click();
  store.message(
    `bot:${bots[1].id}`,
    "assistant",
    "刚刚完成的英文版本，可继续审核。",
    { botId: bots[1].id },
  );
  runtime.changed();
  await page
    .locator(".conversation-row")
    .first()
    .filter({ hasText: "刚刚完成的英文版本" })
    .waitFor();
  assert.match(
    await page.locator(".conversation-row.selected").textContent(),
    /翻译助理/,
  );
  await page.reload();
  await page
    .locator(".conversation-row")
    .first()
    .filter({ hasText: "刚刚完成的英文版本" })
    .waitFor();
  await page.setViewportSize({ width: 1050, height: 720 });
  assert.equal(
    await page
      .locator(".sidebar")
      .evaluate((el) => el.scrollHeight <= el.clientHeight + 1),
    true,
  );
  assert.equal(
    await page
      .locator(".conversation-list")
      .evaluate((el) => el.scrollHeight > el.clientHeight),
    true,
  );
  await page.screenshot({ path: path.join(directory, "compact.png") });
  await page.setViewportSize({ width: 650, height: 800 });
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.getByRole("button", { name: "创建 Bot", exact: true }).waitFor();
  assert.equal(
    await page.locator("body").evaluate((el) => el.scrollWidth <= innerWidth),
    true,
  );
  await page.screenshot({ path: path.join(directory, "narrow.png") });
  assert.deepEqual(errors, []);
  writeFileSync(
    path.join(directory, "result.json"),
    JSON.stringify(
      {
        unifiedConversations: 9,
        realMessagePreviews: true,
        search: true,
        recentOrdering: true,
        preservedSelection: true,
        creationAndManagementEntrypoints: true,
        singleConversationScroller: true,
        responsiveWidths: [1440, 1050, 650],
        errors,
      },
      null,
      2,
    ),
  );
  console.log(
    `Sidebar UI passed: unified list, actual previews, search, recency, stable selection, creation and management access, three viewport sizes. ${directory}`,
  );
} finally {
  await browser?.close();
  await server.close();
  await runtime.close();
  store.close();
}
