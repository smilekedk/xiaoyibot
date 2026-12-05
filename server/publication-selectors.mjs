// Recover only a missing public-content selector. The native verifier still
// checks the signed file, complete ordered text, title, links, cover and URL.
// Existing/nonunique explicit selectors are never silently replaced.
export function observedPublicSelector(document, element) {
  if (
    /^[A-Za-z_][A-Za-z0-9_-]*$/.test(element.id || "") &&
    document.querySelectorAll("#" + element.id).length === 1
  )
    return "#" + element.id;
  let node = element,
    selector = "";
  while (node?.nodeType === 1) {
    const tag = node.localName;
    const peers = node.parentElement
      ? [...node.parentElement.children].filter((e) => e.localName === tag)
      : [node];
    selector =
      tag +
      (peers.length > 1 ? `:nth-of-type(${peers.indexOf(node) + 1})` : "") +
      (selector ? " > " + selector : "");
    if (document.querySelectorAll(selector).length === 1) return selector;
    node = node.parentElement;
  }
  return selector;
}

export function publicContentSelection(document, requested, evidence, textOf) {
  const explicit = [...document.querySelectorAll(requested)];
  if (explicit.length === 1) return { elements: explicit };
  const excludedSelectors =
    'nav,aside,footer,header,[hidden],[aria-hidden="true"],[data-xiaoyi-private],details:not([open])';
  const excluded = (node) => {
    for (
      let current = node;
      current?.nodeType === 1;
      current = current.parentElement
    ) {
      if (
        current.matches(excludedSelectors) ||
        /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(
          current.getAttribute("style") || "",
        )
      )
        return true;
    }
    return false;
  };
  const nodes = [
    ...document.querySelectorAll(
      'article,main,[role="main"],[itemprop~="articleBody"]',
    ),
  ].filter((node) => !excluded(node));
  const candidates = nodes.slice(0, 12).map((node) => ({
    selector: observedPublicSelector(document, node),
    tag: node.localName,
  }));
  const unchanged = {
    elements: explicit,
    candidates,
    candidatesTruncated: nodes.length > 12,
  };
  if (
    explicit.length ||
    nodes.length > 64 ||
    evidence.reduce((sum, item) => sum + item.texts.join("").length, 0) < 40
  )
    return unchanged;
  const matches = nodes.filter((node) => {
    const copy = node.cloneNode(true);
    for (const child of copy.querySelectorAll(excludedSelectors + ",[style]")) {
      if (excluded(child)) child.remove();
    }
    const text = textOf(copy);
    let cursor = 0;
    for (const item of evidence) {
      let position = item.independent ? 0 : cursor;
      for (const part of item.texts) {
        if (!part) continue;
        const index = text.indexOf(part, position);
        if (index < 0) return false;
        position = index + part.length;
      }
      if (!item.independent) cursor = position;
    }
    return true;
  });
  // A nested main/article pair describes one body; two independent matching
  // branches are ambiguous even if their common parent also contains it.
  const leaves = matches.filter(
    (node) => !matches.some((other) => other !== node && node.contains(other)),
  );
  if (leaves.length !== 1) return unchanged;
  return {
    elements: leaves,
    recovery: {
      requestedContentSelector: requested,
      contentSelector: observedPublicSelector(document, leaves[0]),
      basis: "unique_semantic_container_with_complete_ordered_text",
    },
  };
}
