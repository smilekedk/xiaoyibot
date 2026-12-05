import { setTimeout as delay } from "node:timers/promises";
import { publicAddress } from "./publication-address.mjs";

// Report only method, sequence and HTTP status, never URLs, payloads or headers.
// The six most recent same-origin form requests belong to this top-level page.
export function observePageWrites(page) {
  const pending = new WeakMap();
  const pendingReads = new Set();
  const publicEntry = ({ sequence, method, status, finished }) => ({
    sequence,
    method,
    status,
    ...(!finished && typeof status === "number" ? { bodyPending: true } : {}),
  });
  let sequence = 0;
  const recent = [];
  let pageStart = 0;
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      pageStart = sequence;
      pendingReads.clear();
    }
  });
  page.on("request", (request) => {
    const method = request.method();
    try {
      const origin = new URL(page.url()).origin;
      if (
        origin === "null" ||
        request.frame() !== page.mainFrame() ||
        new URL(request.url()).origin !== origin
      )
        return;
      // Track only page-owned data reads, never document downloads, images,
      // sockets or unrelated origins. A hash route may keep the old DOM until
      // its fetch completes, even when no loading label is displayed.
      if (
        method === "GET" &&
        ["fetch", "xhr"].includes(request.resourceType())
      ) {
        pendingReads.add(request);
        return;
      }
      if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) return;
      const entry = {
        sequence: ++sequence,
        method,
        status: "pending",
        finished: false,
      };
      pending.set(request, entry);
      recent.push(entry);
      if (recent.length > 6) recent.shift();
    } catch {
      /* Requests without an attached document are outside this observation. */
    }
  });
  page.on("response", (response) => {
    const entry = pending.get(response.request());
    if (entry) {
      entry.status = response.status();
      entry.response = response;
    }
  });
  page.on("requestfailed", (request) => {
    pendingReads.delete(request);
    const entry = pending.get(request);
    if (entry) {
      entry.status = "failed";
      entry.finished = true;
    }
  });
  page.on("requestfinished", (request) => {
    pendingReads.delete(request);
    const entry = pending.get(request);
    if (entry) entry.finished = true;
  });
  return {
    snapshot: () =>
      recent.filter((e) => e.sequence > pageStart).map(publicEntry),
    async publicationHints(mark, base) {
      const urls = new Set(),
        ids = new Set();
      for (const entry of recent.filter(
        (e) => e.sequence > mark && e.status >= 200 && e.status < 400,
      )) {
        const response = entry.response,
          headers = response.headers();
        const location = publicAddress(headers.location, response.url());
        if (location) urls.add(location);
        const size = Number(headers["content-length"]);
        if (
          !entry.finished ||
          !(size > 0 && size <= 64_000) ||
          !/application\/json/i.test(headers["content-type"] || "") ||
          headers["content-encoding"]
        )
          continue;
        try {
          const body = await response.json();
          for (const item of [
            body,
            body?.article,
            body?.data,
            body?.data?.article,
          ]) {
            const url = publicAddress(
              item?.publicUrl ||
                item?.public_url ||
                item?.permalink ||
                item?.publishedUrl,
              base,
            );
            if (url) urls.add(url);
            const id = item?.articleId ?? item?.storyId ?? item?.id;
            if (
              ["string", "number"].includes(typeof id) &&
              /^[\w-]{1,90}$/.test(String(id))
            )
              ids.add(String(id));
          }
        } catch {}
      }
      return {
        publicUrls: [...urls].slice(0, 8),
        articleIds: [...ids].slice(0, 8),
      };
    },
    mark: () => sequence,
    async settleReads(signal) {
      if (!pendingReads.size) return true;
      const deadline = Date.now() + 5000;
      while (pendingReads.size && Date.now() < deadline) {
        signal?.throwIfAborted();
        await delay(25, undefined, { signal });
      }
      if (pendingReads.size) return false;
      // Let the completed body handler render its controls, without relying
      // on global networkidle (polling and analytics may never settle).
      await delay(100, undefined, { signal });
      return !pendingReads.size;
    },
    async afterClick(mark, signal, publication = false, validationWait = 0) {
      // A CMS can save with PUT, then publish with POST. Give the second
      // request and its DOM notice time to arrive, without waiting for idle
      // across the entire site (analytics and polling may never stop).
      const deadline = Date.now() + 3000;
      let signature = "",
        quietSince = Date.now();
      while (true) {
        signal?.throwIfAborted();
        const writes = recent.filter((entry) => entry.sequence > mark);
        const current = JSON.stringify(writes.map(publicEntry));
        if (current !== signature) {
          signature = current;
          quietSince = Date.now();
        }
        if (
          Date.now() >= deadline ||
          (!writes.some((entry) => !entry.finished) &&
            Date.now() - quietSince >=
              (validationWait ||
                (publication ? 650 : writes.length ? 150 : 100)))
        ) {
          return writes.map(publicEntry);
        }
        await delay(25, undefined, { signal });
      }
    },
  };
}

// Runs in the page. Only a digest leaves the form. Login and file forms are
// deliberately excluded; their contents are not evidence of a validation loop.
export async function formSubmissionKey(element, kind) {
  const form = element.form || element.closest("form");
  if (
    !form ||
    !globalThis.crypto?.subtle ||
    (kind === "click" &&
      !element.matches(
        "button:not([role=tab]),input[type=submit],input[type=image],input[type=button],[role=button]",
      )) ||
    form.closest("[data-xiaoyi-private]") ||
    form.querySelector("[data-xiaoyi-private]") ||
    [...form.elements].some(
      (e) =>
        e.type === "password" ||
        e.type === "file" ||
        e.closest("[data-xiaoyi-private]"),
    )
  )
    return null;
  const controls = [...form.elements];
  const values = controls.map((e) => [
    e.tagName,
    e.name,
    e.type,
    e.disabled,
    e.value,
    e.checked,
    e.multiple && e.selectedOptions
      ? [...e.selectedOptions].map((o) => o.value)
      : null,
  ]);
  const state = JSON.stringify([
    location.href,
    form.id,
    form.action,
    form.method,
    [...document.forms].indexOf(form),
    controls.indexOf(element),
    element.id,
    element.name,
    element.getAttribute("data-action"),
    element.getAttribute("formaction"),
    element.getAttribute("aria-label"),
    element.textContent?.slice(0, 200),
    values,
    [...form.querySelectorAll("[contenteditable=true]")].map(
      (e) => e.innerText,
    ),
  ]);
  if (state.length > 2_000_000) return null;
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(state),
  );
  return Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
