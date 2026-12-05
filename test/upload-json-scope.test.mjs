import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { controlFixture } from "./control-fixture.mjs";
import { knownUpload, observeUploads } from "../server/upload-receipts.mjs";

test("JSON upload receipts require exact image bytes and an observed same-origin option, never an invented URL", async (t) => {
  const f = controlFixture(t),
    task = f.root(),
    page = new EventEmitter(),
    frame = {};
  let options = [];
  page.mainFrame = () => frame;
  page.url = () => "https://example.com/admin";
  page.evaluate = async () => options;
  const observer = observeUploads(page, f.store, task),
    bytes = Buffer.from("exact image data");
  observer.track(
    { file: "picture.png", bytes, sha256: "image-hash" },
    "https://example.com",
  );
  const request = (
    data,
    response,
    status = 201,
    url = "https://example.com/api/media",
  ) => ({
    frame: () => frame,
    method: () => "POST",
    url: () => url,
    headers: () => ({ "content-type": "application/json" }),
    postDataBuffer: () => Buffer.from(JSON.stringify({ data })),
    response: async () => ({
      status: () => status,
      body: async () => Buffer.from(JSON.stringify(response)),
    }),
  });
  const emit = async (req) => {
    page.emit("request", req);
    page.emit("requestfinished", req);
    await observer.flush();
  };
  const encoded = bytes.toString("base64");
  for (const req of [
    request("different", { filename: "unique.png" }),
    request(encoded, { filename: "unique.png" }, 400),
    request(encoded, { filename: "unique.png", success: false }),
    request(
      encoded,
      { filename: "unique.png" },
      201,
      "https://elsewhere.example/upload",
    ),
  ]) {
    await emit(req);
    assert.equal(f.store.all("websiteUploads").length, 0);
  }
  await emit(request(encoded, { filename: "unique.png" }));
  assert.equal(
    knownUpload(f.store, task, "https://example.com", "image-hash").url,
    null,
  );
  options = [
    "https://elsewhere.example/unique.png",
    "/uploads/other.png",
    "/uploads/unique.png?token=private",
  ];
  await observer.flush();
  assert.equal(
    knownUpload(f.store, task, "https://example.com", "image-hash").url,
    null,
  );
  options.push("/media/unique.png");
  await observer.flush();
  assert.equal(
    knownUpload(f.store, task, "https://example.com", "image-hash").url,
    "https://example.com/media/unique.png",
  );
  assert.equal(
    knownUpload(f.store, f.root(), "https://example.com", "image-hash"),
    null,
  );
});
