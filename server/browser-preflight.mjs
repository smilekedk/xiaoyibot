// Position only: the pinned target still passes visibility, enabled, stability
// and hit-target checks. Trial clicks cannot submit a navigation to wait for.
export async function prepareBrowserClick(element) {
  await element.evaluate((node) =>
    node.scrollIntoView({
      behavior: "instant",
      block: "center",
      inline: "center",
    }),
  );
  await element.click({
    trial: true,
    scroll: "none",
    noWaitAfter: true,
    timeout: 8000,
  });
}
export const pinnedClickOptions = { scroll: "none", noWaitAfter: true };

// Read-only DOM check on the very handle about to receive the input. Native
// labels can forward Playwright fills to their associated editable control.
export async function prepareBrowserFill(element) {
  const unsupported = await element.evaluate((node) => {
    let target = node;
    if (!node.matches("input,textarea,select") && !node.isContentEditable)
      target = node.closest("label")?.control || node;
    if (
      target.disabled ||
      target.readOnly ||
      target.getAttribute("aria-readonly") === "true"
    )
      return "禁用或只读字段";
    if (target.matches("textarea") || target.isContentEditable) return "";
    if (
      target.matches("input") &&
      ![
        "file",
        "button",
        "checkbox",
        "radio",
        "submit",
        "reset",
        "image",
        "hidden",
      ].includes(target.type)
    )
      return "";
    return target.localName === "input"
      ? "input[type=" + target.type + "]"
      : target.localName;
  });
  if (unsupported)
    throw new Error(
      `目标是 ${unsupported}，不能输入文本，本步尚未执行。下拉菜单用 select，选择本次上传的封面用 browser_select_uploaded_image。请根据当前页面修正剩余动作。`,
    );
}

// Only the locally produced, complete Playwright call log can establish that
// dispatch was never reached. Unknown/shortened logs and any retry stay unsafe.
// Never infer this from the website, a changed DOM, or an absent HTTP request.
export function clickFailedBeforeDispatch(error) {
  if (error?.name !== "TimeoutError") return false;
  const text = String(error.message).replace(/\x1b\[[0-9;]*m/g, "");
  return (
    /^elementHandle\.click: Timeout \d+ms exceeded\.\s*Call log:/u.test(text) &&
    (text.match(/attempting click action/g) || []).length === 1 &&
    /- done scrolling\s*$/u.test(text) &&
    !/performing|action done|retrying|\.\.\.|…/u.test(text)
  );
}
