// Human-only view of the actual task page, never a model tool or an artifact.
// Capture does not navigate, click, reload, grant permission or resume a task.
export function installBrowserPreview(runtime, pages) {
  const pending = new WeakMap();
  runtime.browserPreviewBlocked = () =>
    runtime.store
      .all("approvals")
      .some(
        (a) =>
          a.type === "credential" && ["pending", "filling"].includes(a.status),
      );
  runtime.browserPreview = async (pageId, taskId) => {
    const entry = pages.get(pageId);
    const valid = () => {
      const task = runtime.store.get("tasks", taskId);
      const bot = entry && runtime.getBot(entry.botId);
      if (
        runtime.closed ||
        !entry ||
        entry.page.isClosed() ||
        entry.taskId !== taskId ||
        task?.botId !== entry.botId ||
        !bot ||
        bot.permissions.browser === "deny"
      )
        throw new Error("网页已关闭或不属于所选任务，请重新选择。");
      if (runtime.browserPreviewBlocked())
        throw new Error("正在安全输入登录信息，预览暂时隐藏。");
    };
    valid();
    const page = entry.page;
    if (pending.has(page)) return pending.get(page);
    const capture = (async () => {
      const url = page.url();
      const title = await page.title();
      // The model's stricter post-login image protection remains unchanged.
      // This authenticated user endpoint masks private fields in every frame.
      const bytes = await page.screenshot({
        type: "jpeg",
        quality: 65,
        timeout: 5000,
        mask: page
          .frames()
          .map((frame) =>
            frame.locator('input[type="password"], [data-xiaoyi-private]'),
          ),
        maskColor: "#dce2e7",
      });
      valid();
      if (page.url() !== url) throw new Error("网页正在切换，稍后更新预览。");
      return {
        pageId,
        taskId,
        botId: entry.botId,
        url,
        title,
        capturedAt: new Date().toISOString(),
        image: `data:image/jpeg;base64,${bytes.toString("base64")}`,
      };
    })();
    pending.set(page, capture);
    try {
      return await capture;
    } finally {
      if (pending.get(page) === capture) pending.delete(page);
    }
  };
}
