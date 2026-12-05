import test from "node:test";
import assert from "node:assert/strict";
import {
  sourceQuoteSpan,
  sourceRepairExcerpt,
} from "../server/research-evidence.mjs";

test("real r34 layout differences resolve to original archived spans, never rewritten quotes", () => {
  for (const [source, quote] of [
    [
      "前文。熙寧五年 ，詔發運使薛向曰：「東南之利，舶商居其一。」後文。",
      "熙寧五年，詔發運使薛向曰：「東南之利，舶商居其一。」",
    ],
    [
      "寶慶元年 九月日，朝散大夫提舉福建路市舶趙汝适序。",
      "寶慶元年九月日，朝散大夫提舉福建路市舶趙汝适序。",
    ],
    ["prefix 𠀀\n語 suffix", "𠀀語"],
    ["The workshop\n opened in 1820.", "The workshop opened in 1820."],
  ]) {
    const span = sourceQuoteSpan(source, quote);
    assert.ok(span, quote);
    assert.equal(span.quote, source.slice(span.start, span.end));
    assert.equal(span.match, "layout-whitespace");
  }
});

test("quote matching refuses changed facts, scripts, punctuation, word boundaries and ambiguous layout", () => {
  for (const [source, quote] of [
    ["The rapist was named.", "Therapist was named."],
    ["The total was 10 000.", "The total was 10000."],
    ["The total was 10000.", "The total was 10001."],
    ["泉州例取之，仍以溫州", "泉州例取之。"],
    ["泉州设立市舶司", "泉州設立市舶司"],
    ["彭湖 [ 编辑 ] 島分三十有六", "彭湖 島分三十有六"],
    ["甲 乙。甲\n乙。", "甲乙"],
    ["source", ""],
  ])
    assert.equal(
      sourceQuoteSpan(source, quote),
      null,
      JSON.stringify([source, quote]),
    );
});

test("repair hints retain the actual local excerpt and do not certify a changed quote", () => {
  const body =
    "引文之前。泉州、上海、澉浦、溫州、廣東、杭州、慶元市舶司凡七所，仍以溫州。";
  const quote = "泉州、上海、澉浦、溫州、廣東、杭州、慶元市舶司凡七所。";
  assert.equal(sourceQuoteSpan(body, quote), null);
  const hint = sourceRepairExcerpt(body, quote);
  assert.equal(hint.matchedAnchor, true);
  assert.equal(hint.text, body.slice(hint.start, hint.end));
  assert.ok(hint.text.includes("凡七所，"));
});
