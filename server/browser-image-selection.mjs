// Resolve an observed media option against an executor-owned upload receipt.
// Never select by a filename/label alone, guessed media ID, or a container holding
// multiple unrelated thumbnails. The ordinary browser action still authorizes
// and executes the resulting click/check/select.
export async function uploadedImageAction(page, target, expectedUrl, record) {
  const locator = page.locator(target);
  if (
    (await locator.count()) !== 1 ||
    !(await locator.isVisible()) ||
    !(await locator.isEnabled())
  )
    throw new Error(
      "图片选择目标必须是当前唯一、可见且可用的控件；请读取实际媒体库选项，不要重新上传。",
    );
  const observed = await locator.evaluate((node) => {
    if (
      node.closest("[data-xiaoyi-private]") ||
      node.querySelector("[data-xiaoyi-private],input[type=password]")
    )
      return null;
    if (node.tagName === "SELECT")
      return {
        kind: "select",
        options: [...node.options]
          .filter((o) => !o.disabled && !o.parentElement?.disabled)
          .map((o) => ({
            value: o.value,
            label: o.textContent?.trim().replace(/\s+/g, " "),
          })),
      };
    const check = node.matches(
      "input[type=checkbox],input[type=radio],[role=checkbox],[role=radio]",
    );
    const selectable =
      check ||
      node.matches("img,[role=option]") ||
      node.matches("button,a,[role=button]");
    if (!selectable) return null;
    const container = check
      ? node.closest("label,li,tr,[role=row],[role=option],[role=radio]")
      : node;
    if (
      !container ||
      container.closest("[data-xiaoyi-private]") ||
      container.querySelector("[data-xiaoyi-private],input[type=password]")
    )
      return null;
    const visible = (e) => {
      const s = getComputedStyle(e);
      return (
        s.visibility !== "hidden" &&
        s.display !== "none" &&
        e.getClientRects().length > 0
      );
    };
    const images = (
      container.matches("img")
        ? [container]
        : [...container.querySelectorAll("img")]
    ).filter(visible);
    if (
      !images.length &&
      !container.querySelector("img") &&
      node.matches(
        "button,[role=button],input[type=radio],[role=radio],[role=option]",
      )
    ) {
      const row =
        node.closest("tr,li,[role=row],[role=option],[role=radio]") || node;
      if (
        row.closest("[data-xiaoyi-private]") ||
        row.querySelector("[data-xiaoyi-private],input[type=password]")
      )
        return null;
      return {
        kind: check ? "check" : "click",
        textOnly: true,
        recordId:
          row.getAttribute("data-id") || row.getAttribute("data-record-id"),
        label: (check ? container.textContent : node.textContent)
          ?.trim()
          .replace(/\s+/g, " "),
      };
    }
    if (images.length !== 1) return null;
    return {
      kind: check ? "check" : "click",
      sources: [images[0].currentSrc || images[0].src].filter(Boolean),
    };
  });
  const matches = (value) => {
    try {
      const u = new URL(value, page.url());
      return !u.username && !u.password && u.href === expectedUrl;
    } catch {
      return false;
    }
  };
  if (observed?.kind === "select") {
    const option = observed.options.find((o) => matches(o.value));
    if (option) return { kind: "select", target, value: option.value };
    const records =
      record?.id &&
      observed.options.filter(
        (o) =>
          o.value === record.id &&
          record.labels?.some(
            (label) => label.trim().replace(/\s+/g, " ") === o.label,
          ),
      );
    if (records?.length === 1)
      return { kind: "select", target, value: records[0].value };
  } else if (observed?.sources?.some(matches)) {
    return { kind: observed.kind, target, value: "" };
  }
  if (observed?.textOnly) {
    if (
      record?.id &&
      observed.recordId === record.id &&
      record.labels?.some(
        (label) => label.trim().replace(/\s+/g, " ") === observed.label,
      )
    )
      return { kind: observed.kind, target, value: "" };
    if (record?.id && observed.recordId === record.id)
      throw new Error(
        "已确认本任务上传地址对应的媒体记录 ID 与当前行相同，但记录中的显示文字与当前选项不匹配，本次未点击。再次读取相同接口不会补足显示文字证明。请根据当前媒体详情核对准确文件与选择控件，再用普通浏览器动作处理；不要重试同一专用选择、猜图或重复上传。",
      );
    throw new Error(
      "这是只有文字的媒体选项，本次未点击。需要本任务已确认上传地址对应的媒体记录 ID 与显示文字同时匹配；可用已观察的同站点只读媒体接口取得记录。若页面不提供这些信息，请核对媒体详情后用普通浏览器动作处理，不要反复寻找不存在的缩略图或重复上传。",
    );
  }
  throw new Error(
    "这个控件没有显示本次已上传图片的准确地址，或同时包含多张图片；尚未选择。请打开已有媒体库并读取实际图片/选项的 selector，不按名称猜图，不重新上传或新建图片记录。",
  );
}

// Accept a record only when the same JSON object contains both an exact asset
// URL and its ID. An outer page ID, similar filename or neighbouring object is
// not proof. Ambiguous API lists deliberately yield no automatic selection.
export function mediaRecordForUrl(data, expectedUrl) {
  const matches = [];
  let visited = 0,
    truncated = false;
  const visit = (value, depth) => {
    if (!value || typeof value !== "object") return;
    if (depth > 6 || ++visited > 2000) {
      truncated = true;
      return;
    }
    if (value.error || value.success === false) return;
    if (!Array.isArray(value) && !value.error && value.success !== false) {
      const exact = Object.entries(value).some(([key, v]) => {
        if (
          !/^(url|src|path|location|imageUrl|image_url)$/i.test(key) ||
          typeof v !== "string"
        )
          return false;
        try {
          if (!/^https?:\/\//i.test(v) && !v.startsWith("/")) return false;
          const u = new URL(v, new URL(expectedUrl).origin);
          return !u.username && !u.password && u.href === expectedUrl;
        } catch {
          return false;
        }
      });
      const id = value.id ?? value._id ?? value.uuid;
      if (
        exact &&
        (typeof id === "string" || Number.isSafeInteger(id)) &&
        /^[a-zA-Z0-9_-]{1,160}$/.test(String(id))
      ) {
        const labels = Object.entries(value)
          .filter(
            ([k, v]) =>
              /^(alt|title|name|filename|caption)$/i.test(k) &&
              typeof v === "string" &&
              v.trim() &&
              v.length <= 500,
          )
          .map(([, v]) => v.trim());
        matches.push({ id: String(id), labels: [...new Set(labels)] });
      }
    }
    for (const child of Object.values(value)) visit(child, depth + 1);
  };
  visit(data, 0);
  return !truncated && matches.length === 1 ? matches[0] : undefined;
}
