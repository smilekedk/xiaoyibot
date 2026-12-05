import { now } from "./store.mjs";
import { Suspend, TERMINAL } from "./runtime.mjs";

// Only the local HTTP handler accepts values. Tool arguments, approvals and
// results contain field references/status, never credentials.
export function installCredentialForms({ runtime, add, getPage, checkUrl }) {
  const bindings = new Map();
  const submitting = new Set();
  let protectedSession = false;
  runtime.on("change", () => {
    for (const [key, binding] of bindings) {
      if (
        ["pending", "filling"].includes(
          runtime.store.get("approvals", key)?.status,
        )
      )
        continue;
      bindings.delete(key);
      void binding.password.dispose().catch(() => {});
      void binding.username?.dispose().catch(() => {});
    }
  });
  const finish = (approval, status) => {
    runtime.store.patch("approvals", approval.id, {
      status,
      resolvedAt: now(),
    });
    const task = runtime.store.get("tasks", approval.taskId);
    if (task && !TERMINAL.includes(task.status) && task.status !== "paused")
      runtime.store.patch("tasks", task.id, { status: "queued" });
    const binding = bindings.get(approval.id);
    bindings.delete(approval.id);
    void binding?.password.dispose().catch(() => {});
    void binding?.username?.dispose().catch(() => {});
    runtime.record("credential_form_resolved", approval.taskId, {
      approvalId: approval.id,
      origin: approval.origin,
      status,
    });
  };
  // Browser handles do not survive an executor restart. Never replay input.
  for (const approval of runtime.store.all("approvals"))
    if (
      approval.type === "credential" &&
      ["pending", "filling"].includes(approval.status)
    )
      finish(approval, "expired");

  runtime.hasSensitiveInput = () =>
    protectedSession ||
    runtime.store
      .all("approvals")
      .some(
        (item) =>
          item.type === "credential" &&
          ["pending", "filling"].includes(item.status),
      );
  runtime.assertImagesAllowed = () => {
    if (runtime.hasSensitiveInput())
      throw new Error(
        "安全输入保护已开启，本次运行暂停图像读取与截图；仍可使用已脱敏的网页文字。",
      );
  };

  const validUrl = async (page, ctx) => {
    const url = await checkUrl(page.url(), ctx);
    if (
      url.protocol !== "https:" &&
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    )
      throw new Error("密码表单仅支持 HTTPS 网站或已获准访问的本机测试页面。");
    return url;
  };
  const fieldsValid = ({ password, username, url }) => {
    const usable = (node) =>
      node instanceof HTMLInputElement &&
      node.isConnected &&
      !node.disabled &&
      !node.readOnly &&
      node.getClientRects().length > 0;
    return (
      location.href === url &&
      usable(password) &&
      password.type === "password" &&
      (!username ||
        (username !== password &&
          usable(username) &&
          ["text", "email", "tel"].includes(username.type))) &&
      (!password.form ||
        new URL(password.form.action || url, url).origin === location.origin) &&
      (!username || username.form === password.form)
    );
  };

  add(
    "browser_request_login",
    "为当前登录页弹出本地安全表单。用户填写账号和密码，执行器直接填入页面，模型只收到完成状态。不会自动点击登录。不得用 ask_user 或聊天收集密码。仅支持当前页面的普通账号输入框及 password 输入框。",
    {
      type: "object",
      additionalProperties: false,
      properties: {
        pageId: {
          type: "string",
          description: "刚读取过的本 Bot 浏览器标签页 ID",
        },
        usernameSelector: {
          type: "string",
          maxLength: 500,
          description: "账号输入框的 CSS 选择器；只需密码时传空字符串",
        },
        passwordSelector: {
          type: "string",
          minLength: 1,
          maxLength: 500,
          description: "type=password 输入框的 CSS 选择器",
        },
        reason: {
          type: "string",
          minLength: 1,
          maxLength: 500,
          description: "向用户说明为何需要登录，不包含任何凭据",
        },
      },
      required: ["pageId", "usernameSelector", "passwordSelector", "reason"],
    },
    async (args, ctx) => {
      const key = `credential:${ctx.callId}`;
      const prior = runtime.store.get("approvals", key);
      if (prior && prior.status !== "pending")
        return {
          filled: prior.status === "approved",
          status: prior.status,
          note:
            prior.status === "approved"
              ? "安全表单已填写，未自动提交。请读取页面并按原权限流程继续；不要请求或读取密码。"
              : "未填写凭据。旧表单不可重放；需要时重新读取页面并请求新表单。",
        };
      if (prior) throw new Suspend("waiting_user");
      const page = getPage(args.pageId, ctx);
      const url = await validUrl(page, ctx);
      let password, username;
      try {
        const passwordLocator = page.locator(args.passwordSelector);
        if ((await passwordLocator.count()) !== 1) throw new Error();
        password = await passwordLocator.elementHandle();
        if (args.usernameSelector) {
          const usernameLocator = page.locator(args.usernameSelector);
          if ((await usernameLocator.count()) !== 1) throw new Error();
          username = await usernameLocator.elementHandle();
        }
        if (
          !(await page.evaluate(fieldsValid, {
            password,
            username: username || null,
            url: url.href,
          }))
        )
          throw new Error();
      } catch {
        await password?.dispose().catch(() => {});
        await username?.dispose().catch(() => {});
        throw new Error(
          "登录输入框不可用或表单目标不匹配，请重新读取页面。安全表单只接受同一页面、同一来源的可编辑账号和密码框。",
        );
      }
      bindings.set(key, { page, password, username, url: url.href });
      runtime.store.put("approvals", {
        id: key,
        type: "credential",
        taskId: ctx.task.id,
        botId: ctx.bot.id,
        pageId: args.pageId,
        origin: url.origin,
        url: url.href,
        usernameRequired: Boolean(username),
        reason: args.reason,
        status: "pending",
        createdAt: now(),
      });
      runtime.changed();
      throw new Suspend("waiting_user");
    },
    {
      available: (bot) =>
        bot.permissions.browser !== "deny" && bot.permissions.network,
    },
  );

  runtime.submitCredential = async ({ id, values, cancelled = false }) => {
    const approval = runtime.store.get("approvals", id);
    if (
      !approval ||
      approval.type !== "credential" ||
      approval.status !== "pending"
    )
      throw new Error("安全输入请求已处理或已失效。");
    if (submitting.has(id)) throw new Error("此表单正在处理，请勿重复提交。");
    if (cancelled) {
      finish(approval, "rejected");
      return { ok: true, cancelled: true };
    }
    const task = runtime.store.get("tasks", approval.taskId);
    if (!task || task.status !== "waiting_user" || task.steering.length)
      throw new Error("任务已暂停、取消或更新，请先处理任务状态。");
    if (
      !values ||
      typeof values.password !== "string" ||
      !values.password ||
      values.password.length > 4096 ||
      (approval.usernameRequired &&
        (typeof values.username !== "string" ||
          !values.username ||
          values.username.length > 1000))
    )
      throw new Error("请填写有效的账号和密码。");
    const binding = bindings.get(id);
    if (!binding) {
      finish(approval, "expired");
      throw new Error("浏览器已重启，请让 Bot 重新打开页面并发起表单。");
    }
    const resource = `site:${approval.origin}`;
    if (!runtime.store.lock(resource, task.id, 30000))
      throw new Error("其他任务正在操作此网站，请稍后提交。");
    submitting.add(id);
    try {
      const bot = runtime.getBot(approval.botId);
      if (!bot) throw new Error();
      const ctx = { runtime, task, bot };
      const page = getPage(approval.pageId, ctx);
      const url = await validUrl(page, ctx);
      if (
        page !== binding.page ||
        url.href !== binding.url ||
        !(await page.evaluate(fieldsValid, {
          password: binding.password,
          username: binding.username || null,
          url: binding.url,
        }))
      )
        throw new Error();
      const freshTask = runtime.store.get("tasks", task.id);
      if (
        freshTask.status !== "waiting_user" ||
        freshTask.steering.length ||
        runtime.store.get("approvals", id).status !== "pending"
      )
        throw new Error();

      // Register before any page event can echo values. This memory-only list
      // also redacts browser results, errors, outbound model messages and logs.
      runtime.vault.rememberTransient(values.password);
      if (approval.usernameRequired)
        runtime.vault.rememberTransient(values.username);
      protectedSession = true;
      runtime.store.patch("approvals", id, { status: "filling" });
      await page.evaluate(
        ({ password, username, url, values }) => {
          const usable = (node) =>
            node instanceof HTMLInputElement &&
            node.isConnected &&
            !node.disabled &&
            !node.readOnly &&
            node.getClientRects().length > 0;
          const valid = () =>
            location.href === url &&
            usable(password) &&
            password.type === "password" &&
            (!password.form ||
              new URL(password.form.action || url, url).origin ===
                location.origin) &&
            (!username ||
              (usable(username) &&
                ["text", "email", "tel"].includes(username.type) &&
                username.form === password.form));
          if (!valid()) throw new Error("stale");
          const fill = (node, value) => {
            Object.getOwnPropertyDescriptor(
              HTMLInputElement.prototype,
              "value",
            ).set.call(node, value);
            node.setAttribute("data-xiaoyi-private", "true");
            node.dispatchEvent(new Event("input", { bubbles: true }));
            node.dispatchEvent(new Event("change", { bubbles: true }));
          };
          if (username) fill(username, values.username);
          if (!valid()) throw new Error("stale");
          fill(password, values.password);
        },
        {
          password: binding.password,
          username: binding.username || null,
          url: binding.url,
          values: { username: values.username, password: values.password },
        },
      );
      finish(approval, "approved");
      try {
        runtime.websites.register(runtime.store.get("approvals", approval.id));
        runtime.selectWebsiteLoginContext?.(
          task.id,
          approval.pageId,
          approval.origin,
        );
        await runtime.persistBrowserState?.(task.id);
      } catch {
        runtime.record("website_login_save_failed", task.id, {
          note: "安全表单已填写，本任务可继续；网站复用资料未能保存。",
        });
      }
      return { ok: true, filled: true };
    } catch {
      // Never return Playwright exception text: it may include submitted values.
      const current = runtime.store.get("approvals", id);
      if (["pending", "filling"].includes(current?.status))
        finish(approval, "expired");
      throw new Error(
        "安全填写未完成：页面、权限或任务状态已变化。请检查页面，并让 Bot 重新发起表单；不要将密码发到聊天。",
      );
    } finally {
      submitting.delete(id);
      runtime.store.unlock(resource, task.id);
    }
  };
}
