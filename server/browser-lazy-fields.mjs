// Some form builders mount nested controls only when their containing field
// enters the viewport. A missing input is not necessarily a collapsed tab.
// Scroll only an existing, visible field container; never click, invent a
// value, switch a tab, or treat mounting as proof of the field's contents.
export async function mountBrowserField(page, target, signal) {
  signal?.throwIfAborted();
  const match = /^#([A-Za-z][A-Za-z0-9_-]*)$/.exec(target);
  if (!match) return false;
  const targetId = match[1],
    url = page.url();
  const anchor = await page.evaluate((id) => {
    if (document.getElementById(id)) return null;
    const visible = (node) =>
      !node.closest("[hidden],[inert],[data-xiaoyi-private]") &&
      !node.querySelector("[data-xiaoyi-private],input[type=password]") &&
      node.getClientRects().length &&
      getComputedStyle(node).visibility === "visible" &&
      (!node.checkVisibility ||
        node.checkVisibility({ visibilityProperty: true }));
    // Hierarchical IDs are matched only against containers present on this
    // exact page. The separator prevents #foo from matching #foobar__title.
    return (
      [...document.querySelectorAll("[id]")]
        .filter(
          (node) =>
            id.startsWith(node.id + "__") &&
            !node.matches("input,textarea,select,button,a") &&
            document.querySelectorAll("#" + CSS.escape(node.id)).length === 1 &&
            visible(node),
        )
        .sort((a, b) => b.id.length - a.id.length)[0]?.id || null
    );
  }, targetId);
  if (!anchor) return false;
  signal?.throwIfAborted();
  if (page.url() !== url) throw new Error("页面已切换，尚未操作该字段。");
  try {
    await page
      .locator(`[id=${JSON.stringify(anchor)}]`)
      .scrollIntoViewIfNeeded({ timeout: 2000 });
    await page
      .locator(`[id=${JSON.stringify(targetId)}]`)
      .waitFor({ state: "attached", timeout: 2000 });
  } catch (error) {
    if (error.name !== "TimeoutError") throw error;
  }
  signal?.throwIfAborted();
  if (page.url() !== url) throw new Error("页面已切换，尚未操作该字段。");
  return (await page.locator(`[id=${JSON.stringify(targetId)}]`).count()) === 1;
}
