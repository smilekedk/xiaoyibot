// This is a bounded wait for a loading shell, not networkidle (analytics or
// streaming connections can remain open forever). It never clicks a control.
export async function waitForBrowserContent(page) {
  try {
    await page.waitForFunction(
      () => {
        const overlay = [
          ...document.querySelectorAll(
            "dialog[open],[role=dialog],[aria-modal=true],[role=menu],.popup__content,[popover]:popover-open",
          ),
        ]
          .filter(
            (n) =>
              n.getClientRects().length &&
              (!n.checkVisibility ||
                n.checkVisibility({ visibilityProperty: true })),
          )
          .at(-1);
        // XML/XHTML and an in-progress document replacement need not have an
        // HTML body. Query the actual document root, not an assumed body.
        const scope = overlay || document.body || document.documentElement;
        if (!scope) return false;
        const text = (scope.innerText || scope.textContent || "").trim();
        // An empty document can intentionally start a download. Waiting for
        // text here can deadlock its navigation with download authorization.
        // SSR can already contain the whole article form while hydration
        // still disables every editable field. Text alone is not readiness.
        // Observe only; never enable a control or wait for global networkidle.
        const fields = [
          ...scope.querySelectorAll(
            "input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]),textarea,select,[contenteditable=true]",
          ),
        ].filter(
          (node) =>
            !node.readOnly &&
            node.getAttribute("aria-readonly") !== "true" &&
            !node.closest("[data-xiaoyi-private]") &&
            node.getClientRects().length &&
            (!node.checkVisibility ||
              node.checkVisibility({ visibilityProperty: true })),
        );
        // A live search/filter outside the editor must not make a disabled
        // editor appear ready. Inspect each form independently, not a global
        // count where one unrelated enabled field masks hydration.
        const groups = new Map();
        for (const node of fields) {
          const scope =
            node.closest("form,[role=form]") ||
            overlay ||
            document.body ||
            document.documentElement;
          if (!groups.has(scope)) groups.set(scope, []);
          groups.get(scope).push(node);
        }
        if (
          [...groups.values()].some((group) => {
            const textFields = group.filter((node) =>
              node.matches(
                "textarea,[contenteditable=true],input:not([type]),input[type=text],input[type=email],input[type=url],input[type=password],input[type=search]",
              ),
            );
            const relevant = textFields.length ? textFields : group;
            return (
              relevant.length &&
              relevant.every(
                (node) =>
                  node.matches(":disabled") ||
                  node.getAttribute("aria-disabled") === "true",
              )
            );
          })
        )
          return false;
        if (!text) return !overlay;
        return (
          text.length > 160 ||
          !/^(?:(?:loading|please wait)\b|(?:正在|加载中|载入中|请稍候|请稍等))[^\n]*$/i.test(
            text,
          )
        );
      },
      null,
      { timeout: 5000, polling: 100 },
    );
    return true;
  } catch (error) {
    if (error.name !== "TimeoutError") throw error;
    return false;
  }
}

// Runs inside the page. Visibility is operational information, not permission.
export function observeBrowserPage({
  offset = 0,
  inputOffset = 0,
  elementOffset = 0,
  includeElements = false,
  controlsOnly = false,
  fields,
} = {}) {
  const isTabControl = (e) =>
    e.matches('[role="tab"]') ||
    (e.tagName === "BUTTON" &&
      e.matches('[class*="tab-button" i],[class*="tabButton"]') &&
      Boolean(e.closest('[class*="tabs" i]')));
  const selectorFor = (e) => {
    if (e.id) {
      const candidate = `#${CSS.escape(e.id)}`;
      if (document.querySelectorAll(candidate).length === 1) return candidate;
    }
    const tag = e.tagName.toLowerCase();
    if (e.matches('input[type="file"]')) {
      const candidate = 'input[type="file"]';
      if (document.querySelectorAll(candidate).length === 1) return candidate;
    }
    for (const name of [
      "id",
      "name",
      "data-action",
      "data-testid",
      "data-id",
      "data-key",
      "aria-label",
      "href",
    ]) {
      const value = e.getAttribute(name);
      if (!value) continue;
      const candidate = `${tag}[${name}=${JSON.stringify(value)}]`;
      try {
        if (document.querySelectorAll(candidate).length === 1) return candidate;
        const className = e.getAttribute("class");
        if (className && className.length < 160) {
          const scoped = `${candidate}[class=${JSON.stringify(className)}]`;
          if (document.querySelectorAll(scoped).length === 1) return scoped;
        }
      } catch {}
    }
    // :text-is does not match a button whose label is in a child span. Use
    // :has-text only when the same case-insensitive substring rule has one
    // visible DOM match; otherwise retain the unique structural selector.
    const text = (e.textContent || "").replace(/\s+/g, " ").trim();
    if (
      tag === "button" &&
      text &&
      text.length <= 100 &&
      // Validation counts and busy/status badges can change immediately after
      // filling. A tab or counter-bearing button needs a structural selector,
      // not a selector tied to its current display text. No click is inferred.
      !isTabControl(e) &&
      !e.querySelector(
        'small,output,[role="status"],[data-count],[class*="badge" i]',
      ) &&
      ![...e.children].some((child) =>
        /^\s*\d{1,5}\s*$/.test(child.textContent || ""),
      ) &&
      !e.querySelector("input,textarea,[data-xiaoyi-private]")
    ) {
      const matches = [...document.querySelectorAll("button")].filter(
        (n) =>
          n.getClientRects().length &&
          (n.textContent || "")
            .replace(/\s+/g, " ")
            .trim()
            .toLowerCase()
            .includes(text.toLowerCase()),
      );
      if (matches.length === 1 && matches[0] === e)
        return `button:has-text(${JSON.stringify(text)}):visible`;
    }
    let node = e,
      selector = "",
      shortest = "";
    while (node && node.nodeType === 1) {
      if (node !== e) {
        const anchor = node.id
          ? `#${CSS.escape(node.id)}`
          : ["data-testid", "data-id", "data-key"]
              .map(
                (key) =>
                  node.getAttribute(key) &&
                  `${node.tagName.toLowerCase()}[${key}=${JSON.stringify(node.getAttribute(key))}]`,
              )
              .filter(Boolean)
              .find(
                (candidate) =>
                  document.querySelectorAll(candidate).length === 1,
              );
        if (anchor) {
          if (document.querySelectorAll(anchor).length === 1) {
            const scoped = anchor + " > " + selector;
            if (!shortest || scoped.length < shortest.length) {
              const matches = document.querySelectorAll(scoped);
              if (matches.length === 1 && matches[0] === e) shortest = scoped;
            }
          }
        }
      }
      const tag = node.tagName.toLowerCase();
      const peers = node.parentElement
        ? [...node.parentElement.children].filter(
            (n) => n.tagName === node.tagName,
          )
        : [node];
      const piece =
        tag +
        (peers.length > 1 ? `:nth-of-type(${peers.indexOf(node) + 1})` : "");
      selector = piece + (selector ? " > " + selector : "");
      // Drop unrelated editor ancestry only after proving that the suffix
      // selects this exact observed node. No guessed fields or injected IDs.
      if (!shortest) {
        const matches = document.querySelectorAll(selector);
        if (matches.length === 1 && matches[0] === e) shortest = selector;
      }
      node = node.parentElement;
    }
    return shortest || null;
  };
  const fieldContainer = (e) => e.closest('[id^="field-"],[data-field-name]');
  const fieldNames = (e) => {
    if (
      e.id &&
      e.parentElement?.classList.contains("array-field__draggable-rows")
    )
      return [e.id];
    const container = fieldContainer(e);
    return [
      e.name,
      e.id,
      container?.id,
      container?.getAttribute("data-field-name"),
      container?.id?.startsWith("field-") ? container.id.slice(6) : null,
    ].filter(Boolean);
  };
  const safeText = (node, fieldContext = false) => {
    if (
      !node ||
      node.closest("[data-xiaoyi-private]") ||
      node.querySelector("[data-xiaoyi-private],input[type=password]")
    )
      return "";
    const copy = node.cloneNode(true);
    copy
      .querySelectorAll("input,textarea,select,[contenteditable],small")
      .forEach((n) => n.remove());
    if (fieldContext === true)
      copy
        .querySelectorAll(
          '[aria-live]:not([aria-live="off"]),[role="status"],[role="log"],[role="listbox"],[role="option"]',
        )
        .forEach((n) => n.remove());
    return (copy.textContent || "").replace(/\s+/g, " ").trim();
  };
  const describe = (e) => {
    const labelled = (e.getAttribute("aria-labelledby") || "")
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => safeText(document.getElementById(id)))
      .join(" ");
    const labels = [...(e.labels || [])]
      .map((label) => safeText(label))
      .filter(Boolean)
      .join(" ");
    const description = [
      ...(e.getAttribute("aria-describedby") || "")
        .split(/\s+/)
        .filter(Boolean)
        .map((id) => safeText(document.getElementById(id))),
      ...[...(e.closest("label")?.querySelectorAll("small") || [])].map(
        safeText,
      ),
    ]
      .filter(Boolean)
      .join(" ")
      .slice(0, 500);
    const container = fieldContainer(e);
    const containerLabel =
      container && !labels && !labelled
        ? safeText(container.querySelector("label")) ||
          safeText(
            [...document.querySelectorAll("label[for]")].find(
              (label) =>
                container.id &&
                label.htmlFor === container.id &&
                (container.parentElement?.contains(label) ||
                  document.querySelectorAll(`#${CSS.escape(container.id)}`)
                    .length === 1),
            ),
          )
        : "";
    const label = (
      e.getAttribute("aria-label") ||
      labelled ||
      labels ||
      containerLabel
    ).slice(0, 160);
    const constraints = {};
    for (const [attribute, key] of [
      ["maxlength", "maxLength"],
      ["minlength", "minLength"],
    ]) {
      if (e.hasAttribute(attribute) && Number.isInteger(e[key]) && e[key] >= 0)
        constraints[key] = e[key];
    }
    if (e.required || e.getAttribute("aria-required") === "true")
      constraints.required = true;
    const controlled = (e.getAttribute("aria-controls") || "")
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => document.getElementById(id))
      .filter(
        (node) =>
          node &&
          !node.closest("[data-xiaoyi-private]") &&
          node.getClientRects().length,
      );
    const widgetOptions =
      e.getAttribute("role") === "combobox"
        ? controlled
            .flatMap((node) => [...node.querySelectorAll("[role=option]")])
            .filter(
              (node) =>
                !node.closest("[data-xiaoyi-private]") &&
                !node.querySelector(
                  "input[type=password],[data-xiaoyi-private]",
                ) &&
                node.getClientRects().length,
            )
        : [];
    const errors = [
      ...(e.getAttribute("aria-errormessage") || "")
        .split(/\s+/)
        .filter(Boolean)
        .map((id) => document.getElementById(id)),
      ...(container?.querySelectorAll(".field-error,[data-field-error]") || []),
    ]
      .filter((node) => node && node.getClientRects().length)
      .map(safeText)
      .filter(Boolean);
    const style = getComputedStyle(e),
      rect = e.getBoundingClientRect();
    const details = e.closest("details:not([open])");
    const insideClosedDetails =
      details && !details.querySelector(":scope > summary")?.contains(e);
    const visible =
      !insideClosedDetails &&
      style.visibility !== "hidden" &&
      style.visibility !== "collapse" &&
      rect.width > 0 &&
      rect.height > 0 &&
      (!e.checkVisibility || e.checkVisibility({ visibilityProperty: true }));
    const panel = e.closest('[role="tabpanel"]');
    const panelHidden =
      panel &&
      (!panel.getClientRects().length ||
        (panel.checkVisibility &&
          !panel.checkVisibility({ visibilityProperty: true })));
    const toggles = [];
    if (details) {
      const summary = details.querySelector(":scope > summary");
      if (summary)
        toggles.push({
          role: summary.getAttribute("role"),
          tag: "SUMMARY",
          text: summary.innerText.trim().slice(0, 100),
          selector: details.id
            ? `#${CSS.escape(details.id)} > summary`
            : selectorFor(summary),
        });
    }
    if (panelHidden && panel.id) {
      for (const tab of document.querySelectorAll(
        '[role="tab"], [aria-controls]',
      ))
        if (
          (tab.getAttribute("aria-controls") || "")
            .split(/\s+/)
            .includes(panel.id)
        )
          toggles.push({
            role: tab.getAttribute("role") || tab.tagName.toLowerCase(),
            text: (tab.innerText || tab.getAttribute("aria-label") || "")
              .trim()
              .slice(0, 100),
            selector: tab.id ? `#${CSS.escape(tab.id)}` : selectorFor(tab),
          });
    }
    return {
      tag: e.tagName,
      id: e.id,
      name: e.getAttribute("name"),
      type: e.getAttribute("type"),
      role: e.getAttribute("role"),
      ...(e.matches('[contenteditable="true"]')
        ? { contentEditable: true }
        : {}),
      ...(e.closest('form,[role="dialog"]') &&
      !e.closest('nav,[role="navigation"]')
        ? { formControl: true }
        : {}),
      ...(isTabControl(e) ? { tabControl: true } : {}),
      ...(e.closest(
        '[role="toolbar"], [class*="toolbar" i], [data-lexical-editor]',
      ) ||
      (e.matches('button,[role="button"]') &&
        container?.querySelector('[contenteditable="true"]'))
        ? { editorControl: true }
        : {}),
      ...(container
        ? { fieldId: container.id || undefined, fieldNames: fieldNames(e) }
        : {}),
      ...(e.getAttribute("aria-invalid") === "true" ? { invalid: true } : {}),
      ...(errors.length
        ? { validationMessages: [...new Set(errors)].slice(0, 4) }
        : {}),
      ...(label ? { label } : {}),
      ...(container && e.getAttribute("role") === "combobox"
        ? { fieldContext: safeText(container, true).slice(0, 200) }
        : {}),
      ...(description ? { description } : {}),
      ...(Object.keys(constraints).length ? { constraints } : {}),
      selector: selectorFor(e),
      visible,
      disabled: Boolean(
        e.matches(":disabled") || e.getAttribute("aria-disabled") === "true",
      ),
      readOnly: Boolean(e.readOnly),
      ...(e.tagName === "SELECT"
        ? {
            options: [...e.options].slice(0, 100).map((o) => ({
              value: o.value,
              label: o.label,
              selected: o.selected,
              disabled: o.disabled,
            })),
            optionCount: e.options.length,
            ...(e.options.length > 100 ? { optionsTruncated: true } : {}),
          }
        : widgetOptions.length
          ? {
              options: widgetOptions.slice(0, 40).map((option) => ({
                label: safeText(option).slice(0, 160),
                selector: selectorFor(option),
                selected: option.getAttribute("aria-selected") === "true",
                disabled: option.getAttribute("aria-disabled") === "true",
              })),
              optionCount: widgetOptions.length,
              ...(widgetOptions.length > 40 ? { optionsTruncated: true } : {}),
            }
          : {}),
      ...(e.matches('input[type="checkbox"],input[type="radio"]')
        ? {
            checked: e.checked,
            ...(e.indeterminate ? { indeterminate: true } : {}),
          }
        : e.hasAttribute("aria-checked")
          ? {
              checked:
                e.getAttribute("aria-checked") === "mixed"
                  ? "mixed"
                  : e.getAttribute("aria-checked") === "true",
            }
          : {}),
      ...(e.hasAttribute("aria-expanded")
        ? { expanded: e.getAttribute("aria-expanded") }
        : {}),
      ...(e.hasAttribute("aria-selected")
        ? { selected: e.getAttribute("aria-selected") }
        : {}),
      ...(!visible
        ? {
            hiddenReason: details
              ? "折叠区域未展开"
              : panelHidden
                ? "所在标签页未显示"
                : "元素或上级容器隐藏",
            revealControls: toggles,
          }
        : {}),
    };
  };
  // A dialog can cover a geometrically visible background form. Observing
  // its active controls must not advertise the blocked background as usable.
  const overlay = [
    ...document.querySelectorAll(
      "dialog[open],[role=dialog],[aria-modal=true],[role=menu],.popup__content,[popover]:popover-open",
    ),
  ]
    .filter((node) => describe(node).visible)
    .filter((node) => {
      const r = node.getBoundingClientRect();
      const x = Math.max(0, Math.min(innerWidth - 1, r.left + r.width / 2));
      const y = Math.max(0, Math.min(innerHeight - 1, r.top + r.height / 2));
      const top = document.elementFromPoint(x, y);
      return top && node.contains(top);
    })
    .at(-1);
  const inScope = (node) => !overlay || overlay.contains(node);
  const textRoot = overlay || document.body;
  let text = textRoot?.innerText || "";
  if (!textRoot && document.documentElement) {
    // XML nodes do not implement innerText. Remove private subtrees before
    // flattening textContent; replacing their undefined innerText would leak.
    const copy = document.documentElement.cloneNode(true);
    if (!copy.matches("[data-xiaoyi-private]")) {
      copy
        .querySelectorAll(
          "[data-xiaoyi-private],input[type=password],script,style",
        )
        .forEach((node) => node.remove());
      text = copy.textContent || "";
    }
  }
  // Controls in private regions are excluded below; their visible labels or
  // prose must not leak through the separate whole-page text observation.
  for (const privateRegion of document.querySelectorAll(
    "[data-xiaoyi-private]",
  )) {
    const privateText = privateRegion.innerText;
    if (privateText?.trim())
      text = text.replaceAll(privateText, "[私密内容已隐藏]");
  }
  const availableInputs = [
    ...document.querySelectorAll(
      "input:not([type=password]),textarea,select,[contenteditable=true],[role=combobox]:not(input[type=password])",
    ),
  ].filter((e) => !e.closest("[data-xiaoyi-private]") && inScope(e));
  // Count visibility once, without cloning labels or resolving selectors for
  // every input in every nested widget/row.
  const visibleInputs = new Set(
    availableInputs.filter((node) => {
      const rect = node.getBoundingClientRect();
      return (
        rect.width > 0 &&
        rect.height > 0 &&
        (!node.checkVisibility ||
          node.checkVisibility({ visibilityProperty: true }))
      );
    }),
  );
  const availableContainers = [
    ...document.querySelectorAll(
      '[id^="field-"],[data-field-name],.array-field__draggable-rows > [id]',
    ),
  ].filter(
    (node) =>
      !node.matches("input,textarea,select,[contenteditable=true]") &&
      !node.closest("[data-xiaoyi-private]") &&
      !node.querySelector("input[type=password],[data-xiaoyi-private]") &&
      inScope(node),
  );
  // Resolve path aliases only from an actual, unambiguous field container.
  // Exact observed names always win. Never manufacture a CSS selector from
  // the requested path or merge two different controls under the same name.
  const resolvedFields = [];
  const queryAliases = new Map();
  for (const name of fields || []) {
    if (
      [...availableInputs, ...availableContainers].some((node) =>
        fieldNames(node).includes(name),
      )
    )
      continue;
    const candidates = availableContainers.filter(
      (node) =>
        /^field-.+__.+/.test(node.id) &&
        node.id.slice(6).replaceAll("__", ".") === name,
    );
    if (candidates.length !== 1) continue;
    queryAliases.set(name, candidates[0]);
    resolvedFields.push({ requested: name, field: candidates[0].id });
  }
  const matchesField = (node, name) =>
    fieldNames(node).includes(name) ||
    queryAliases.get(name) === node ||
    (queryAliases.has(name) && queryAliases.get(name) === fieldContainer(node));
  const containers =
    fields && !overlay
      ? availableContainers.filter((node) =>
          fields.some((name) => matchesField(node, name)),
        )
      : availableContainers;
  const inputs =
    fields && !overlay
      ? availableInputs.filter(
          (e) =>
            fields.some((name) => matchesField(e, name)) ||
            containers.some((node) => node.contains(e)),
        )
      : availableInputs;
  const elements = includeElements
    ? [
        ...document.querySelectorAll(
          "a,button,input,textarea,select,summary,[role=button],[role=tab],[role=checkbox],[role=radio],[role=switch],[role=combobox],[role=option]",
        ),
      ].filter(
        (e) =>
          !e.closest("[data-xiaoyi-private]") &&
          !e.querySelector("[data-xiaoyi-private],input[type=password]") &&
          !e.matches("input[type=password]") &&
          inScope(e) &&
          (!fields || overlay || containers.some((node) => node.contains(e))),
      )
    : [];
  // A form may contain hundreds of editor buttons and closed portal menus.
  // Expose live navigation/actions separately, before paging that DOM list;
  // otherwise the model has to recover a long archived article just to find
  // a language tab or submit button. These are observations, never actions.
  const controlOwners = new Map();
  const controlRows = new Map();
  const controls = elements
    .filter((e) => !e.matches("input,textarea,select"))
    .map((e) => {
      const control = {
        ...describe(e),
        text: (e.innerText || e.getAttribute("aria-label") || "")
          .trim()
          .slice(0, 100),
        href: e.getAttribute("href"),
      };
      if (!control.text) {
        control.unlabeled = true;
        control.iconNames = [
          ...new Set(
            [...e.querySelectorAll("svg[class]")].flatMap((n) =>
              (n.getAttribute("class") || "")
                .split(/\s+/)
                .filter((c) => /^icon--[a-z0-9-]{1,40}$/i.test(c))
                .map((c) => c.slice(6)),
            ),
          ),
        ].slice(0, 3);
      }
      const row = e.closest("tr,[role=row],li,[role=option]");
      if (
        row &&
        !row.closest("[data-xiaoyi-private]") &&
        !row.querySelector("input[type=password],[data-xiaoyi-private]")
      ) {
        control.rowContext = {
          selector: selectorFor(row),
          text: safeText(row).slice(0, 220),
        };
      }
      controlOwners.set(
        control,
        containers.filter((node) => node.contains(e)).at(-1) ||
          fieldContainer(e),
      );
      controlRows.set(control, e.closest(".array-field__row"));
      return control;
    })
    .filter(
      (e) =>
        e.visible &&
        (e.text ||
          e.role === "tab" ||
          e.tag === "BUTTON" ||
          e.role === "button"),
    );
  const priority = (e) =>
    e.role === "tab" || e.selected !== undefined
      ? 4
      : e.editorControl
        ? 0
        : e.tag === "BUTTON" || e.role === "button"
          ? 3
          : 1;
  controls.sort((a, b) => priority(b) - priority(a));
  // A container is a real field even before an upload or first array row is
  // added. Return its observed actions rather than falsely reporting it absent.
  const widgets = containers
    .map((node) => {
      const info = describe(node);
      const childInputs = availableInputs.filter((e) => node.contains(e));
      const widgetControls = controls
        .filter(
          (control) =>
            controlOwners.get(control) === node && !control.editorControl,
        )
        .sort(
          (a, b) =>
            Number(Boolean(controlRows.get(a))) -
            Number(Boolean(controlRows.get(b))),
        );
      // Array rows can exist before their inputs mount or while collapsed.
      // Count the actual row containers, never a truncated text preview or
      // the number of currently rendered inputs. Nested arrays are separate.
      const arrayRows = node.matches(".array-field")
        ? [...node.querySelectorAll(".array-field__row")].filter(
            (row) =>
              row.closest(".array-field") === node &&
              !row.closest("[data-xiaoyi-private]") &&
              !row.querySelector("[data-xiaoyi-private],input[type=password]"),
          )
        : null;
      return {
        selector: info.selector,
        fieldId: node.id || undefined,
        fieldNames: fieldNames(node),
        label: (
          safeText(node.querySelector("label,.field-label")) ||
          info.label ||
          ""
        ).slice(0, 160),
        visible: info.visible,
        inputCount: childInputs.length,
        visibleInputCount: childInputs.filter((e) => visibleInputs.has(e))
          .length,
        ...(arrayRows
          ? {
              rowCount: arrayRows.length,
              rowCountBasis: "existing_dom_rows",
              rows: arrayRows.slice(0, 12).map((row, index) => ({
                index,
                selector: selectorFor(row),
                ...(row.parentElement?.matches(
                  ".array-field__draggable-rows > [id]",
                )
                  ? { fieldId: row.parentElement.id }
                  : {}),
                inputCount: availableInputs.filter(
                  (e) => row.contains(e) && e.type !== "hidden",
                ).length,
                visibleInputCount: availableInputs.filter(
                  (e) => row.contains(e) && visibleInputs.has(e),
                ).length,
                label: safeText(row.querySelector(".row-label")).slice(0, 80),
                controls: controls
                  .filter(
                    (c) => controlRows.get(c) === row && c.tag === "BUTTON",
                  )
                  .slice(0, 3)
                  .map(
                    ({ selector, text, unlabeled, iconNames, disabled }) => ({
                      selector,
                      text,
                      unlabeled,
                      iconNames,
                      disabled,
                    }),
                  ),
              })),
              ...(arrayRows.length > 12 ? { rowsTruncated: true } : {}),
              rowNote:
                "rowCount 是当前 DOM 中已存在的行数，不是摘要中出现的行数。输入框可能延迟挂载或折叠；不要因输入框少或摘要截断而重复添加行。",
            }
          : {}),
        summary: safeText(node, true).slice(0, 240),
        controls: widgetControls
          .slice(0, 6)
          .map(
            ({
              selector,
              role,
              tag,
              text,
              disabled,
              href,
              unlabeled,
              iconNames,
            }) => ({
              selector,
              role,
              tag,
              text,
              disabled,
              href,
              ...(unlabeled ? { unlabeled: true, iconNames } : {}),
            }),
          ),
        ...(widgetControls.length > 6 ? { controlsTruncated: true } : {}),
      };
    })
    .filter((widget) => fields || widget.visible)
    .sort(
      (a, b) =>
        Number(b.rowCount !== undefined) - Number(a.rowCount !== undefined) ||
        Number(a.inputCount > 0) - Number(b.inputCount > 0),
    );
  // Live regions are often outside the editor, below thousands of characters
  // of article text. Return their visible text separately from body pagination.
  const notices = [
    ...document.querySelectorAll(
      "[role=alert],[role=status],[aria-live=polite],[aria-live=assertive],.Toastify__toast-body,[data-sonner-toast]",
    ),
  ]
    .filter(
      (e) =>
        !e.closest("[data-xiaoyi-private]") &&
        !e.querySelector("[data-xiaoyi-private],input[type=password]") &&
        describe(e).visible,
    )
    .map((e) => safeText(e).slice(0, 1200))
    .filter(Boolean)
    .filter((text, index, all) => all.indexOf(text) === index)
    .slice(-4);
  // Uploads and array fields often have no input at all when empty. Their
  // validation must survive field filtering, body pagination and compaction.
  // These are site observations, never proof that a write did/did not happen.
  const validationErrors = [
    ...document.querySelectorAll(
      '.field-error,[data-field-error],[aria-invalid="true"]',
    ),
  ]
    .filter(
      (node) =>
        !node.closest("[data-xiaoyi-private]") &&
        !node.matches("input[type=password]") &&
        !node.querySelector("[data-xiaoyi-private],input[type=password]") &&
        describe(node).visible,
    )
    .map((node) => {
      const container = fieldContainer(node);
      const info = describe(node);
      const messages = info.validationMessages?.length
        ? info.validationMessages
        : node.matches(".field-error,[data-field-error]")
          ? [safeText(node)]
          : [];
      const message = messages.filter(Boolean).join(" ").slice(0, 400);
      if (!message) return null;
      return {
        fieldId: container?.id || undefined,
        label:
          info.label ||
          (
            (container && safeText(container.querySelector("label"))) ||
            ""
          ).slice(0, 160) ||
          undefined,
        message,
        selector: container ? selectorFor(container) : selectorFor(node),
      };
    })
    .filter(Boolean)
    .filter(
      (error, index, all) =>
        all.findIndex(
          (other) =>
            other.fieldId === error.fieldId &&
            other.selector === error.selector &&
            other.message === error.message,
        ) === index,
    );
  const actualInputOffset =
    fields && inputs.length && inputOffset >= inputs.length ? 0 : inputOffset;
  return {
    url: location.href,
    title: document.title,
    ...(overlay
      ? {
          activeOverlay: {
            selector: overlay.closest("[data-xiaoyi-private]")
              ? undefined
              : selectorFor(overlay),
            label: overlay.closest("[data-xiaoyi-private]")
              ? "安全输入区域"
              : (
                  overlay.getAttribute("aria-label") ||
                  safeText(overlay.querySelector("h1,h2,h3"))
                ).slice(0, 160),
            note: "当前弹层或菜单已打开。先处理其中的按钮、搜索框、选项或关闭它；背景字段暂缓返回，不能重复点击原来的打开按钮。",
          },
          fieldScope: "active_overlay",
        }
      : {}),
    notices,
    ...(validationErrors.length
      ? {
          validationErrors: validationErrors.slice(0, 24),
          validationErrorCount: validationErrors.length,
          ...(validationErrors.length > 24
            ? { validationErrorsTruncated: true }
            : {}),
        }
      : {}),
    ...(widgets.length
      ? {
          widgets: widgets.slice(0, 24),
          widgetCount: widgets.length,
          ...(widgets.length > 24 ? { widgetsTruncated: true } : {}),
        }
      : {}),
    ...(includeElements
      ? {
          controls: controls.slice(0, 60),
          controlCount: controls.length,
          ...(controls.length > 60 ? { controlsTruncated: true } : {}),
        }
      : {}),
    ...(controlsOnly ? { controlsOnly: true } : {}),
    ...(!fields
      ? {
          images: [...document.querySelectorAll("img")]
            .filter((e) => !e.closest("[data-xiaoyi-private]") && inScope(e))
            .slice(0, 12)
            .map((e) => ({
              selector: selectorFor(e),
              src: (e.currentSrc || e.getAttribute("src") || "").slice(0, 2048),
              srcTruncated:
                (e.currentSrc || e.getAttribute("src") || "").length > 2048,
              alt: (e.getAttribute("alt") || "").slice(0, 400),
              visible: describe(e).visible,
            })),
        }
      : {}),
    ...(fields
      ? {
          requestedFields: fields,
          ...(resolvedFields.length && !overlay ? { resolvedFields } : {}),
          ...(!overlay
            ? {
                fieldScope: "requested_fields",
                availableInputCount: availableInputs.length,
                matchedInputCount: inputs.length,
                fieldQueryNote:
                  "inputCount/matchedInputCount 仅是本次字段筛选的命中数，availableInputCount 是当前页面可观察的输入总数。未命中不表示表单消失或页面跳转，也不能据此重建草稿。使用实际返回的 selector；没有 name 的 contentEditable 编辑器不能凭 JSON 字段名猜 DOM 名称。",
                ...(inputs.length === 0 && availableInputs.length
                  ? {
                      fieldQueryCandidates: availableInputs
                        .map(describe)
                        .filter((e) => e.visible)
                        .slice(0, 8)
                        .map((e) => ({
                          selector: e.selector,
                          ...(e.name ? { name: e.name } : {}),
                          ...(e.label ? { label: e.label } : {}),
                          ...(e.contentEditable
                            ? { contentEditable: true }
                            : {}),
                          ...(e.disabled ? { disabled: true } : {}),
                        })),
                      candidateNote:
                        "仅列出最多 8 个当前可见控件供定位，不保证它们对应请求中的字段，不含字段值。切换语言或打开实际媒体编辑框后再查询对应字段。",
                    }
                  : {}),
              }
            : {}),
          ...(overlay ? { deferredFields: fields } : {}),
          missingFields: overlay
            ? []
            : fields.filter(
                (name) =>
                  !inputs.some((e) => matchesField(e, name)) &&
                  !containers.some((node) => matchesField(node, name)),
              ),
        }
      : {}),
    inputCount: inputs.length,
    ...(actualInputOffset !== inputOffset
      ? {
          inputOffset: 0,
          requestedInputOffset: inputOffset,
          inputOffsetNote:
            "筛选字段后，原偏移已超出结果范围；已返回匹配字段的第一页。",
        }
      : {}),
    nextInputOffset:
      actualInputOffset + 60 < inputs.length ? actualInputOffset + 60 : null,
    inputs: inputs.slice(actualInputOffset, actualInputOffset + 60).map((e) =>
      controlsOnly
        ? {
            ...describe(e),
            valuePreview: String(e.value ?? e.innerText ?? "").slice(0, 80),
            valueLength: String(e.value ?? e.innerText ?? "").length,
          }
        : { ...describe(e), value: e.value ?? e.innerText },
    ),
    ...(includeElements && !fields && !controlsOnly
      ? {
          elementCount: elements.length,
          nextElementOffset:
            elementOffset + 120 < elements.length ? elementOffset + 120 : null,
          elements: elements
            .slice(elementOffset, elementOffset + 120)
            .map((e) => ({
              ...describe(e),
              text: (
                e.innerText ||
                e.getAttribute("aria-label") ||
                e.getAttribute("placeholder") ||
                ""
              ).slice(0, 100),
              href: e.getAttribute("href"),
            })),
        }
      : {}),
    ...(!fields && !controlsOnly
      ? {
          text: text.slice(offset, offset + 18000),
          totalCharacters: text.length,
          offset,
          nextOffset: offset + 18000 < text.length ? offset + 18000 : null,
        }
      : {}),
  };
}

// Large editors must retain field state and operation receipts in context;
// a prefix of page prose can hide exactly the controls a Bot needs next.
export function browserContextView(message, limit) {
  if (
    ![
      "browser_open",
      "browser_read",
      "browser_action",
      "browser_fill_from_file",
      "browser_publish_reviewed",
      "browser_select_uploaded_image",
    ].includes(message._toolName)
  )
    return;
  let data;
  try {
    data = JSON.parse(message.content);
  } catch {
    return;
  }
  if (!Array.isArray(data.inputs)) return;
  const view = {
    truncated: true,
    // The executor observed the complete field set even when this wire view
    // must omit fields. Preserve that fact so a later full observation can
    // retire this snapshot; never infer completeness from a partial query.
    ...(data.inputCount > 0 &&
    data.inputs.length === data.inputCount &&
    !data.requestedFields &&
    !data.controlsOnly &&
    data.nextInputOffset == null &&
    !data.omittedFields &&
    !data.observationUnavailable
      ? { completeFieldObservation: true }
      : {}),
    historyRef: `context:${message._contextId}`,
    archiveOffset: 0,
    ...Object.fromEntries(
      [
        "pageId",
        "url",
        "title",
        "status",
        "completedActions",
        "remainingActions",
        "nextActionIndex",
        "observationUnavailable",
        "inputCount",
        "nextInputOffset",
        "requestedInputOffset",
        "inputOffsetNote",
        "elementCount",
        "nextElementOffset",
        "controlCount",
        "controlsTruncated",
        "controlsOnly",
        "fieldScope",
        "availableInputCount",
        "matchedInputCount",
        "widgetCount",
        "widgetsTruncated",
        "offset",
        "nextOffset",
        "fieldsWritten",
        "bindingScope",
        "publicationBindingChanged",
      ]
        .filter((k) => data[k] !== undefined)
        .map((k) => [
          k,
          typeof data[k] === "string"
            ? data[k].slice(0, k === "url" ? 400 : 120)
            : data[k],
        ]),
    ),
    ...(data.error ? { error: String(data.error).slice(0, 400) } : {}),
    ...(data.fieldMismatch ? { fieldMismatch: data.fieldMismatch } : {}),
    ...(data.activeOverlay ? { activeOverlay: data.activeOverlay } : {}),
    ...(data.navigation ? { navigation: data.navigation } : {}),
    ...(Array.isArray(data.notices) ? { notices: data.notices } : {}),
    ...(data.validationErrors?.length
      ? {
          validationErrors: data.validationErrors,
          validationErrorCount:
            data.validationErrorCount ?? data.validationErrors.length,
          ...(data.validationErrorsTruncated
            ? { validationErrorsTruncated: true }
            : {}),
        }
      : {}),
    ...(data.images?.length ? { images: data.images } : {}),
    ...(data.uploads?.length
      ? {
          uploads: data.uploads.slice(-4),
          ...(data.uploads.length > 4 ? { uploadsTruncated: true } : {}),
        }
      : {}),
    // Widget prose and repeated menus must not crowd the editable fields and
    // language tabs out of the bounded observation. Row counts stay exact;
    // omitted rows/controls remain available by the widget's fieldId.
    ...(data.widgets?.length
      ? {
          widgetIndex: data.widgets
            .filter((widget) => widget.visible)
            .slice(0, 24)
            .map((widget) => ({
              field:
                widget.fieldId ||
                widget.fieldNames?.find(Boolean) ||
                widget.selector,
              ...(widget.label ? { label: widget.label.slice(0, 100) } : {}),
              inputCount: widget.inputCount,
              ...(widget.visibleInputCount !== undefined
                ? { visibleInputCount: widget.visibleInputCount }
                : {}),
              // A media picker can contain a selected asset but no input.
              // Keep its actual display state even if detailed widgets below
              // are omitted. Zero inputs is never an empty-value verdict.
              ...(widget.summary && widget.inputCount === 0
                ? { summary: widget.summary.slice(0, 160) }
                : {}),
              ...(widget.rowCount !== undefined
                ? { rowCount: widget.rowCount }
                : {}),
            })),
          ...(data.widgets.filter((widget) => widget.visible).length > 24
            ? { widgetIndexTruncated: true }
            : {}),
          widgets: data.widgets.map((widget) => ({
            ...widget,
            summary: widget.summary?.slice(0, 160),
            ...(widget.controls?.length > 3
              ? {
                  controls: widget.controls.slice(0, 3),
                  controlsTruncated: true,
                }
              : {}),
            ...(widget.rows?.length > 2
              ? { rows: widget.rows.slice(0, 2), rowsTruncated: true }
              : {}),
          })),
        }
      : {}),
    ...(data.writeObservation
      ? { writeObservation: data.writeObservation }
      : {}),
    ...(data.sourceFile ? { sourceFile: data.sourceFile } : {}),
    ...Object.fromEntries(
      ["verifiedFields", "filledFields", "remainingFields"]
        .filter((key) => Array.isArray(data[key]))
        .flatMap((key) => [
          [key, data[key].slice(0, 12)],
          [`${key}Count`, data[key].length],
          ...(data[key].length > 12 ? [[`${key}Truncated`, true]] : []),
        ]),
    ),
    ...(data.imageSha256 ? { imageSha256: data.imageSha256 } : {}),
    ...(data.renderPending
      ? {
          renderPending: true,
          readinessNote:
            "页面加载或字段可用状态尚未确认；disabled 是当前实际状态，不能据此断言编辑锁或已发布。需要时在同一标签页定向观察一次，不要反复重开或用公开页状态判断后台是否可编辑。",
        }
      : {}),
    ...(data.requestedFields
      ? {
          requestedFields: data.requestedFields,
          missingFields: data.missingFields,
          ...(data.resolvedFields
            ? { resolvedFields: data.resolvedFields }
            : {}),
          ...(data.fieldQueryNote
            ? { fieldQueryNote: data.fieldQueryNote }
            : {}),
          ...(data.fieldQueryCandidates
            ? {
                fieldQueryCandidates: data.fieldQueryCandidates,
                candidateNote: data.candidateNote,
              }
            : {}),
          ...(data.deferredFields
            ? { deferredFields: data.deferredFields }
            : {}),
        }
      : {}),
    ...(data.recentWriteRequests?.length
      ? { recentWriteRequests: data.recentWriteRequests }
      : {}),
    ...(data.reusedUploads?.length
      ? {
          reusedUploads: data.reusedUploads,
          uploaded: false,
          note: "相同内容已成功上传，本次未再次上传；使用这些已有地址。",
        }
      : {}),
    instruction:
      "网站校验缺项见 validationErrors/notices，缺封面或来源不等于正文错误，不要重填或重新送审。widgetIndex.summary 是组件实际显示，inputCount=0 只表示没有输入框，不表示未选图片或值为空。可用其中的 field 定向查询；resolvedFields 列明本次按实际字段解析的别名。列表以 widgets.rowCount 为已有行数，visibleInputCount 表示当前可见输入数，折叠不等于缺行。fields 可用 rows[].fieldId 查询单行；unlabeled/iconNames 不是删除或发布的保证。确认复选框以 checked 为准，value=on 不表示已勾选；若编辑后网站取消了确认，先完成相关字段再依据已完成的审核重新确认，不要反复回读正文。使用实际 selector；省略字段不等于不存在。已完成动作不可重放；填写不等于发布。",
    notExecuted: data.notExecuted || [],
    ...(data.completed?.length
      ? {
          completed: data.completed.slice(0, 6),
          ...(data.completed.length > 6
            ? {
                completedTruncated: true,
                completedCount: data.completed.length,
              }
            : {}),
        }
      : {}),
    fields: (data.inputs || []).map((e) => ({
      selector: e.selector || e.name,
      ...(e.name ? { name: e.name } : {}),
      ...(e.type ? { type: e.type } : {}),
      ...(e.contentEditable ? { contentEditable: true } : {}),
      ...(e.tag === "TEXTAREA" ? { multiline: true } : {}),
      ...(e.role ? { role: e.role } : {}),
      ...(e.fieldId ? { fieldId: e.fieldId } : {}),
      ...(e.fieldNames?.length ? { fieldNames: e.fieldNames } : {}),
      ...(e.invalid ? { invalid: true } : {}),
      ...(e.validationMessages?.length
        ? { validationMessages: e.validationMessages }
        : {}),
      ...(e.label ? { label: e.label } : {}),
      ...(e.fieldContext ? { fieldContext: e.fieldContext } : {}),
      // A custom select's input is often only its empty search box. Its
      // displayed selection is state, not redundant help text to discard.
      ...(e.role === "combobox" && e.fieldContext
        ? { selectionText: e.fieldContext.slice(0, 160) }
        : {}),
      ...(e.description ? { description: e.description } : {}),
      ...(e.constraints ? { constraints: e.constraints } : {}),
      visible: e.visible,
      ...(e.disabled ? { disabled: true } : {}),
      ...(e.readOnly ? { readOnly: true } : {}),
      ...(e.checked !== undefined ? { checked: e.checked } : {}),
      ...(e.indeterminate ? { indeterminate: true } : {}),
      ...(e.revealControls?.length ? { revealControls: e.revealControls } : {}),
      ...(e.options
        ? {
            options:
              e.options.length > 12
                ? [
                    ...new Set([
                      ...e.options.filter((o) => o.selected),
                      ...e.options.slice(0, 10),
                    ]),
                  ]
                : e.options,
            optionCount: e.optionCount,
            ...(e.optionsTruncated || e.options.length > 12
              ? { optionsTruncated: true }
              : {}),
          }
        : {}),
      valuePreview: String(e.value ?? e.valuePreview ?? "").slice(0, 100),
      valueLength: e.valueLength ?? String(e.value ?? "").length,
    })),
    controls: (data.controls || data.elements || [])
      .filter(
        (e) => e.visible && !["INPUT", "TEXTAREA", "SELECT"].includes(e.tag),
      )
      .sort(
        (a, b) =>
          (b.role === "tab" || b.tabControl || b.selected !== undefined
            ? 5
            : b.editorControl
              ? 0
              : b.tag === "BUTTON" || b.role === "button"
                ? b.formControl
                  ? 4
                  : 3
                : 1) -
          (a.role === "tab" || a.tabControl || a.selected !== undefined
            ? 5
            : a.editorControl
              ? 0
              : a.tag === "BUTTON" || a.role === "button"
                ? a.formControl
                  ? 4
                  : 3
                : 1),
      )
      .slice(0, 36)
      .map((e) => ({
        selector: e.selector,
        role: e.role || (e.tag === "BUTTON" ? "button" : undefined),
        text: e.text,
        ...(e.fieldId ? { fieldId: e.fieldId } : {}),
        ...(e.fieldNames?.length ? { fieldNames: e.fieldNames } : {}),
        ...(e.label ? { label: e.label } : {}),
        ...(e.rowContext ? { rowContext: e.rowContext } : {}),
        ...(e.unlabeled ? { unlabeled: true, iconNames: e.iconNames } : {}),
        ...(e.href ? { href: e.href } : {}),
        selected: e.selected,
        ...(e.checked !== undefined ? { checked: e.checked } : {}),
        expanded: e.expanded,
        ...(e.disabled ? { disabled: true } : {}),
        ...(e.readOnly ? { readOnly: true } : {}),
      })),
    textPreview: String(data.text || "").slice(0, 600),
  };
  const totalFields = view.fields.length;
  const totalImages = view.images?.length || 0;
  const totalControls =
    data.controlCount ?? data.controls?.length ?? view.controls.length;
  view.omittedFields = 0;
  view.omittedControls = Math.max(0, totalControls - view.controls.length);
  while (JSON.stringify(view).length > limit) {
    if (view.textPreview) view.textPreview = "";
    else if (view.images?.length) {
      view.images.pop();
      view.omittedImages = totalImages - view.images.length;
    } else if (view.uploads?.length > 1) {
      view.uploads.shift();
      view.uploadsTruncated = true;
    } else if (view.widgets?.some((w) => w.rows?.length > 2)) {
      const widget = view.widgets
        .filter((w) => w.rows?.length > 2)
        .sort((a, b) => b.rows.length - a.rows.length)[0];
      widget.rows.pop();
      widget.rowsTruncated = true;
    } else if (view.widgets?.length > 1) {
      // Reduce duplicated widget descriptions before dropping live inputs.
      view.widgets.pop();
      view.widgetsTruncated = true;
    } else if (view.fieldQueryCandidates?.length) {
      view.fieldQueryCandidates.pop();
      view.fieldQueryCandidatesTruncated = true;
    } else if (
      view.fields.some(
        (field) =>
          field.description || field.fieldContext || field.fieldNames?.length,
      )
    ) {
      // Redundant names/help text cost more than the state they describe.
      // Preserve checked/selected state and exact selectors before removing
      // an entire field from a large form.
      for (const field of view.fields) {
        delete field.description;
        delete field.fieldContext;
        delete field.fieldNames;
      }
    } else if (view.fields.some((e) => !e.visible))
      view.fields.splice(
        view.fields.findLastIndex((e) => !e.visible),
        1,
      );
    else if (view.controls.length > 12) view.controls.pop();
    else if (view.widgetIndex?.length > 12) {
      view.widgetIndex.pop();
      view.widgetIndexTruncated = true;
    } else if (view.fields.length > 1) {
      // Keep the actual writing surface even when it appears late in the DOM.
      // Metadata and duplicated labels must not make an editor undiscoverable.
      const expendable = view.fields.findLastIndex(
        (field) =>
          !field.contentEditable &&
          !field.multiline &&
          field.role !== "combobox" &&
          field.checked === undefined &&
          !field.options &&
          !field.constraints?.required &&
          !field.invalid,
      );
      const ordinary = view.fields.findLastIndex(
        (field) =>
          !field.contentEditable &&
          !field.multiline &&
          field.role !== "combobox" &&
          field.checked === undefined &&
          !field.options,
      );
      view.fields.splice(
        expendable >= 0
          ? expendable
          : ordinary >= 0
            ? ordinary
            : view.fields.length - 1,
        1,
      );
    } else if (view.controls.length) view.controls.pop();
    else if (view.fields.length) view.fields.pop();
    else if (view.notExecuted.length) view.notExecuted.pop();
    else if (view.validationErrors?.length > 1) {
      view.validationErrors.pop();
      view.validationErrorsTruncated = true;
    } else if (
      ["verifiedFields", "filledFields", "remainingFields"].some(
        (key) => view[key]?.length > 1,
      )
    ) {
      const key = ["verifiedFields", "filledFields", "remainingFields"].find(
        (key) => view[key]?.length > 1,
      );
      view[key].pop();
      view[`${key}Truncated`] = true;
    } else if (view.fieldMismatch?.relatedFields?.length > 1) {
      view.fieldMismatch.relatedFields.pop();
      view.fieldMismatch.relatedFieldsTruncated = true;
    } else break;
    view.omittedFields = totalFields - view.fields.length;
    view.omittedControls = Math.max(0, totalControls - view.controls.length);
  }
  if (!view.omittedFields) delete view.omittedFields;
  if (!view.omittedControls) delete view.omittedControls;
  return { ...message, content: JSON.stringify(view) };
}

// Runs on the pinned node before dispatch. This records the visible control,
// never its input value or a guessed business outcome.
export function observedActionControl(node) {
  if (
    node.closest('[data-xiaoyi-private],input[type="password"]') ||
    node.querySelector('[data-xiaoyi-private],input[type="password"]')
  )
    return { private: true };
  const text = (element) => {
    if (
      !element ||
      element.closest("[data-xiaoyi-private]") ||
      element.matches("input,textarea,select,[contenteditable]")
    )
      return "";
    const copy = element.cloneNode(true);
    copy
      .querySelectorAll(
        "input,textarea,select,[contenteditable],script,style,[data-xiaoyi-private],[hidden],[aria-hidden=true]",
      )
      .forEach((item) => item.remove());
    return (copy.textContent || "").replace(/\s+/g, " ").trim().slice(0, 160);
  };
  const field = node.closest('[id^="field-"],[data-field-name]');
  const label =
    node.getAttribute("aria-label") ||
    (node.getAttribute("aria-labelledby") || "")
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => text(document.getElementById(id)))
      .join(" ") ||
    [...(node.labels || [])].map(text).filter(Boolean).join(" ");
  return {
    tag: node.tagName.toLowerCase(),
    role:
      node.getAttribute("role") || (node.tagName === "BUTTON" ? "button" : ""),
    text: text(node),
    label: label.slice(0, 160),
    fieldLabel: text(field?.querySelector("label")),
    ...(node.matches("button,input") ? { type: node.type } : {}),
  };
}

// A completed prefix may be returned, never executed again. An in-flight DOM
// action remains uncertain, even if its Playwright promise failed or timed out.
export function browserBatchReceipt(args, progress, error) {
  const completedActions = progress.completedActions || 0;
  return {
    pageId: args.pageId,
    status:
      completedActions === args.actions.length
        ? "completed"
        : completedActions
          ? "partial"
          : "blocked",
    completedActions,
    completed: args.actions.slice(0, completedActions).map((a, index) => ({
      index,
      kind: a.kind,
      target: a.target,
      ...(progress.observedActions?.[index]
        ? { control: progress.observedActions[index] }
        : {}),
    })),
    remainingActions: args.actions.length - completedActions,
    ...(completedActions < args.actions.length
      ? {
          nextActionIndex: completedActions,
          notExecuted: args.actions.slice(completedActions).map((a, i) => ({
            index: completedActions + i,
            kind: a.kind,
            target: a.target,
          })),
        }
      : {}),
    ...(error ? { error } : {}),
    note:
      completedActions === args.actions.length
        ? "本批浏览器动作均已执行，不得重放。completed 列明了实际操作的字段；未列出的字段不能视为已填写。动作完成不等于网站已保存或发布；保存/发布后必须验证实际回执与页面。"
        : "已完成部分不得重放；剩余操作尚未执行。根据当前页面的 visible、disabled 和 revealControls 处理缺口，只提交剩余动作。completed 仅确认浏览器动作完成，不等于网站已保存或发布；保存/发布后必须验证实际回执与页面。",
  };
}
