import test from "node:test";
import assert from "node:assert/strict";
import { clickFailedBeforeDispatch } from "../server/browser-preflight.mjs";

const log =
  "elementHandle.click: Timeout 15000ms exceeded.\nCall log:\n  - attempting click action\n    - waiting for element to be visible, enabled and stable\n    - element is visible, enabled and stable\n    - scrolling into view if needed\n    - done scrolling\n";
const timeout = (message) =>
  Object.assign(new Error(message), { name: "TimeoutError" });
test("the observed pre-input geometry timeout can return an unexecuted action receipt", () => {
  assert.equal(clickFailedBeforeDispatch(timeout(log)), true);
  assert.equal(
    clickFailedBeforeDispatch(
      timeout(
        log.replaceAll("  -", "\x1b[2m  -").replaceAll("\n", "\x1b[22m\n"),
      ),
    ),
    true,
  );
});
test("dispatched, retried, unknown and shortened timeouts remain uncertain and cannot be replayed", () => {
  for (const message of [
    log + "  - performing click action\n",
    log + "  - click action done\n",
    log + "  - retrying click action\n  - done scrolling\n",
    log.replace("attempting click action", "… attempting click action"),
    log.replace("elementHandle.click", "locator.fill"),
    "Timeout without a complete local call log",
    log.replace("Call log:", "page text:"),
  ])
    assert.equal(clickFailedBeforeDispatch(timeout(message)), false, message);
  assert.equal(clickFailedBeforeDispatch(new Error(log)), false);
});
