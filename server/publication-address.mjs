import { createHash } from "node:crypto";

// Use only public address hints. An address is never proof of publication.
export function publicAddress(value, base) {
  if (typeof value !== "string" || !value.trim() || value.length > 2048)
    return null;
  try {
    const url = new URL(value, base);
    if (
      url.origin === new URL(base).origin &&
      /^https?:$/.test(url.protocol) &&
      !/(?:^|\/)(?:admin|wp-admin|api|login|auth|session|studio(?:-[0-9a-f]{8,})?)(?:\/|$)/i.test(
        url.pathname,
      ) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    )
      return url.href;
  } catch {}
  return null;
}

export function publicationCandidates(requested, addresses) {
  const original = new URL(requested);
  const parts = (url) => url.pathname.split("/").filter(Boolean);
  const path = parts(original),
    slug = path.at(-1);
  if (!slug || original.search || original.hash) return [];
  const language = path
    .slice(0, -1)
    .find((s) => /^[a-z]{2}(?:-[a-z]{2,4})?$/i.test(s));
  return [
    ...new Set(
      addresses.map((s) => publicAddress(s, requested)).filter(Boolean),
    ),
  ].filter((href) => {
    const other = parts(new URL(href));
    return (
      href !== original.href &&
      other.at(-1) === slug &&
      (!language ||
        other
          .slice(0, -1)
          .some((part) => part.toLowerCase() === language.toLowerCase()))
    );
  });
}

export function slugCandidates(base, slug, language, addresses) {
  if (
    typeof slug !== "string" ||
    !/^[\p{L}\p{N}][\p{L}\p{N}._~-]{0,199}$/u.test(slug)
  )
    return [];
  const candidates = [
    ...new Set(addresses.map((s) => publicAddress(s, base)).filter(Boolean)),
  ].filter((href) => {
    try {
      return (
        decodeURIComponent(
          new URL(href).pathname.split("/").filter(Boolean).at(-1),
        ) === slug
      );
    } catch {
      return false;
    }
  });
  if (!language) return candidates;
  const localized = candidates.filter((href) =>
    new URL(href).pathname
      .toLowerCase()
      .split("/")
      .slice(0, -1)
      .includes(language.toLowerCase()),
  );
  // Some sites have no locale prefix for their default edition. The caller
  // still checks the exact approved title, body, cover and canonical.
  return localized.length
    ? localized
    : candidates.filter(
        (href) =>
          !new URL(href).pathname
            .split("/")
            .slice(1, -1)
            .some((part) => /^[a-z]{2}(?:-[a-z0-9]{2,8})?$/i.test(part)),
      );
}

export function previousPublication(records, identity) {
  if (!identity) return null;
  return (
    records[identity.key] ||
    (identity.articleKey &&
      Object.values(records).find(
        (r) => r.articleKey === identity.articleKey && r.state !== "rejected",
      )) ||
    null
  );
}

// A response body can still be streaming after every write has returned its
// HTTP status. This is only permission to obtain/consume fresh read-only proof,
// never proof of publication and never a reason to unlock another submission.
export function publicationBodyPendingOnly(store, taskId, submission) {
  if (submission?.state !== "pending" || !submission.callId) return false;
  const call = store.call(submission.callId);
  if (
    call?.taskId !== taskId ||
    call.status !== "done" ||
    !["browser_action", "browser_publish_reviewed"].includes(call.name)
  )
    return false;
  let result;
  try {
    result =
      typeof call.result === "string" ? JSON.parse(call.result) : call.result;
  } catch {
    return false;
  }
  const observed = result?.writeObservation;
  return Boolean(
    result?.status === "completed" &&
    !result.error &&
    observed?.state === "pending" &&
    observed.submissionSent !== false &&
    Array.isArray(observed.requests) &&
    observed.requests.length &&
    observed.requests.some((r) => r.bodyPending === true) &&
    observed.requests.every(
      (r) => Number.isInteger(r.status) && r.status >= 200 && r.status < 300,
    ) &&
    observed.requests.some((r) => ["POST", "PUT", "PATCH"].includes(r.method)),
  );
}

// Only a newly displayed, explicit refusal with concrete field validation can
// distinguish a client-side rejection from a pending request or confirmation UI.
export function clientPublicationRejection(before, after) {
  if (!Array.isArray(before) || !Array.isArray(after)) return;
  return after.find(
    (n) =>
      typeof n === "string" &&
      !before.includes(n) &&
      /^(?:本次未发布|本次未發佈|发布未成功|未能发布|(?:article |post )?(?:was |is )?not published\b|publication (?:blocked|rejected)\b)/i.test(
        n.trim(),
      ) &&
      /请(?:填写|补充|完善)|必填|不能为空|必須填|\b(?:required|missing field|please (?:fill|complete))\b/i.test(
        n,
      ) &&
      !/排队|待发布|正在发布|稍后自动|\b(?:queued|pending|publishing|retrying)\b/i.test(
        n,
      ),
  );
}

// Older executors recorded an explicit client-side refusal as "unconfirmed".
// Require a before/after pair on the same document and a subsequent observation
// with the SAME positive write sequence. Missing evidence keeps the usual lock.
export function archivedClientRejection(call, recent) {
  const i = recent.findIndex((c) => c.id === call.id);
  if (
    i < 1 ||
    call.name !== "browser_action" ||
    call.status !== "done" ||
    call.args?.actions?.length !== 1 ||
    call.args.actions[0].kind !== "click"
  )
    return false;
  const samePage = (c) =>
    c.status === "done" &&
    c.args?.pageId === call.args.pageId &&
    ["browser_action", "browser_read"].includes(c.name);
  const before = recent.slice(0, i).findLast(samePage),
    next = recent.slice(i + 1).find(samePage);
  if (
    !before ||
    !next ||
    !(Date.parse(next.finishedAt) - Date.parse(call.finishedAt) >= 3000)
  )
    return false;
  try {
    const [prev, cur, later] = [before, call, next].map((c) =>
      JSON.parse(c.result),
    );
    const seq = cur.recentWriteRequests?.at(-1)?.sequence;
    return Boolean(
      seq > 0 &&
      cur.url &&
      prev.url === cur.url &&
      later.url === cur.url &&
      !cur.renderPending &&
      !prev.renderPending &&
      !later.renderPending &&
      prev.recentWriteRequests?.at(-1)?.sequence === seq &&
      later.recentWriteRequests?.at(-1)?.sequence === seq &&
      cur.writeObservation?.state === "unconfirmed" &&
      !cur.writeObservation.requests?.length &&
      clientPublicationRejection(prev.notices, cur.notices),
    );
  } catch {
    return false;
  }
}

export function taskPublicationRecords(store, rootId) {
  const records = { ...store.get("tasks", rootId)?.publicationSubmissions };
  const recovered = [];
  for (const [key, record] of Object.entries(records)) {
    if (
      record.state !== "unconfirmed" ||
      record.validationChecked ||
      !record.callId
    )
      continue;
    const call = store.call(record.callId);
    if (
      call &&
      store.get("tasks", call.taskId)?.rootId === rootId &&
      archivedClientRejection(call, store.recentCalls(call.taskId, 60))
    ) {
      records[key] = {
        ...record,
        state: "rejected",
        reason: "client_validation",
      };
      recovered.push(record.callId);
    }
  }
  if (recovered.length)
    store.transaction(() => {
      store.patch("tasks", rootId, { publicationSubmissions: records });
      store.event("publication_validation_recovered", rootId, {
        calls: recovered,
      });
    });
  return records;
}

export async function publicationIdentityFor(target, kind, options) {
  const value = await target.evaluate(articleVersion, kind, options);
  // Plain HTTP editors can lack WebCrypto. Keep the fallback local to the
  // executor; only the digest may enter a receipt, log or model response.
  if (!value) return null;
  const digest = (input) => createHash("sha256").update(input).digest("hex");
  const widgets = await publicationWidgetState(target);
  return {
    key: digest(
      JSON.stringify([value.key || digest(value.localInput), widgets]),
    ),
    slug: value.slug,
    ...(value.articleIdentity
      ? { articleKey: digest(value.articleIdentity) }
      : {}),
  };
}

// A tabbed editor can unmount a corrected checkbox before the final Publish
// button is inspected. Capture only a digest while each verified panel still
// exists; these observations distinguish corrected, explicitly rejected forms.
// They never unlock a successful, pending or otherwise uncertain publication.
export async function publicationPanelState(target) {
  const value = await target.evaluate((element) => {
    const scope = element.form || element.closest("form") || document;
    if (
      element.closest("[data-xiaoyi-private]") ||
      scope.querySelector("input[type=password],[data-xiaoyi-private]")
    )
      return null;
    const controls = [
      ...scope.querySelectorAll("input,textarea,select,[contenteditable=true]"),
    ]
      .filter(
        (e) =>
          (e.name || e.id) &&
          !["file", "password", "hidden", "submit", "button"].includes(
            e.type,
          ) &&
          !/^(?:publishedAt|updatedAt|revision|_token|csrf_token)$/i.test(
            e.name || e.id,
          ) &&
          !((e.name || e.id) === "status" && (e.readOnly || e.disabled)),
      )
      .map((e) => [
        // An unnamed React control can receive a new generated DOM id on each
        // mount. Ordered values are meaningful here; generated ids are not.
        e.name || "",
        e.tagName,
        e.type || "",
        e.value ?? e.textContent,
        e.checked,
        e.multiple ? [...e.selectedOptions].map((o) => o.value) : null,
      ]);
    const text = JSON.stringify(controls);
    return text.length <= 2000000 ? text : null;
  });
  const widgets = await publicationWidgetState(target);
  return value === null
    ? null
    : createHash("sha256")
        .update(JSON.stringify([value, widgets]))
        .digest("hex");
}

// CMS relationships can be rendered as a selected thumbnail or ARIA widget,
// with no form input. Hash their field-scoped state as well. Ignore overlays,
// icons outside fields, generated DOM IDs and known signing/cache parameters so
// reopening a picker or remounting a tab does not invent a corrected version.
export async function publicationWidgetState(target) {
  const value = await target.evaluate((element) => {
    const scope = element.form || element.closest("form") || document;
    if (
      element.closest("[data-xiaoyi-private]") ||
      scope.querySelector("input[type=password],[data-xiaoyi-private]")
    )
      return null;
    const fields =
      "fieldset,[role=group],[data-field],[data-field-path],.field-type,.form-field";
    const nodes = [
      ...scope.querySelectorAll(
        "img,[role=checkbox],[role=radio],[role=combobox],[role=listbox]",
      ),
    ];
    const values = [];
    for (const node of nodes) {
      const field = node.closest(fields);
      if (
        !field ||
        !scope.contains(field) ||
        node.closest(
          "dialog,[role=dialog],[aria-modal=true],[role=listbox] [role=option]",
        )
      )
        continue;
      const identity =
        field.getAttribute("data-field-path") ||
        field.getAttribute("data-field") ||
        field
          .querySelector("legend,label")
          ?.textContent?.trim()
          .slice(0, 160) ||
        "";
      if (node.tagName === "IMG") {
        let source;
        try {
          const u = new URL(node.getAttribute("src") || "", location.href);
          if (!/^https?:$/.test(u.protocol) || u.username || u.password)
            continue;
          for (const key of [...u.searchParams.keys()])
            if (
              /^(signature|sig|expires|timestamp|cachebuster|cachebust|_ts|x-amz-(signature|credential|date|expires|security-token)|x-goog-(signature|credential|date|expires))$/i.test(
                key,
              )
            )
              u.searchParams.delete(key);
          source = u.origin + u.pathname + u.search;
        } catch {
          continue;
        }
        values.push([
          identity,
          "image",
          source,
          node.getAttribute("alt") || "",
        ]);
      } else
        values.push([
          identity,
          node.getAttribute("role"),
          node.getAttribute("aria-checked"),
          node.getAttribute("aria-valuenow"),
          node.getAttribute("data-value"),
          node.getAttribute("aria-activedescendant")
            ? document
                .getElementById(node.getAttribute("aria-activedescendant"))
                ?.textContent?.trim()
                .slice(0, 200)
            : null,
          node.getAttribute("role") === "combobox"
            ? node.textContent?.trim().slice(0, 200)
            : null,
        ]);
    }
    const result = JSON.stringify(values);
    return result.length <= 200000 ? result : null;
  });
  return value === null
    ? null
    : createHash("sha256").update(value).digest("hex");
}

async function articleVersion(element, kind) {
  const form = element.form || element.closest("form");
  const button =
    kind === "press" &&
    !element.matches("button,input[type=submit],[role=button]")
      ? form?.querySelector(
          "button[type=submit],input[type=submit],button:not([type])",
        )
      : element;
  if (!button) return null;
  const label = [
    button.textContent,
    button.getAttribute("aria-label"),
    button.value,
    button.getAttribute("data-action"),
  ];
  const dialog = button.closest("dialog[open],[role=dialog],[aria-modal=true]");
  const publish = label.some((s) =>
    /^(?:确认|立即)?发布(?:到网站|文章|稿件|(?:(?:全部|所有)|[一二三四五六七八九十\d]+种?)(?:语言|语种)(?:版本)?)?$|^(?:confirm )?publish(?: (?:now|article|story|post|all(?: \d+)? languages))?$/i.test(
      s?.trim(),
    ),
  );
  const question = dialog?.textContent?.slice(0, 400) || "";
  const confirm =
    label.some((s) => /^(?:确认|确定|是|confirm|yes|ok)$/i.test(s?.trim())) &&
    /发布|\bpublish\b/i.test(question) &&
    !/取消发布|撤回|删除|unpublish|delete/i.test(question);
  if (!publish && !confirm) return null;
  const row = button.closest("[data-article-id],[data-story-id],tr");
  const scope = row || form || element.closest("article") || document;
  if (
    element.closest("[data-xiaoyi-private]") ||
    form?.querySelector("input[type=password]")
  )
    return null;
  const fields = [
    ...scope.querySelectorAll(
      "input[name],textarea,select,[contenteditable=true]",
    ),
  ]
    .filter(
      (e) =>
        !e.closest("[data-xiaoyi-private]") &&
        !["file", "password", "hidden", "submit", "button"].includes(e.type),
    )
    .filter(
      (e) =>
        !/^(?:publishedAt|updatedAt|revision|_token|csrf_token)$/i.test(
          e.name,
        ) && !(e.name === "status" && (e.readOnly || e.disabled)),
    )
    .map((e) => [
      e.name || e.id,
      e.value ?? e.textContent,
      e.checked,
      e.multiple ? [...e.selectedOptions].map((o) => o.value) : null,
    ]);
  const id =
    row?.dataset.articleId ||
    row?.dataset.storyId ||
    button.dataset?.id ||
    form?.querySelector('input[name="articleId"],input[name="storyId"]')
      ?.value ||
    "";
  if (row?.matches("tr") && !id && !row.querySelector('input[name="slug"]'))
    return null;
  const route = location.pathname + location.search + location.hash;
  // Without document identity a list's generic Publish button must not block a different article.
  if (!fields.length && !id && !/[0-9a-f]{8}|edit[/#:=][\w-]+/i.test(route))
    return null;
  const stage = dialog ? "confirmation" : "editor";
  const key = JSON.stringify([location.origin, route, id, fields, stage]);
  const slug = fields.find(([name]) => name === "slug")?.[1];
  const safeSlug =
    typeof slug === "string" &&
    /^[\p{L}\p{N}][\p{L}\p{N}._~-]{0,199}$/u.test(slug)
      ? slug
      : null;
  const identity = {
    slug: safeSlug,
    articleIdentity: safeSlug
      ? JSON.stringify([location.origin, id || route, safeSlug, stage])
      : null,
  };
  if (!globalThis.crypto?.subtle) return { ...identity, localInput: key };
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(key),
  );
  return {
    ...identity,
    key: Array.from(new Uint8Array(bytes), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join(""),
  };
}
