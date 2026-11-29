// Tests of the pure search functions (task P6). No database.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  candidateCount,
  escapeLike,
  fuseResults,
  partTokens,
  toTsQuery,
  wordTokens,
  MAX_PART_TOKENS,
  MAX_WORD_TOKENS,
} from "../src/search.js";

test("part tokens: the examples of the design", () => {
  assert.deepEqual(partTokens("What size is 20x25x1?"), ["20x25x1"]);
  assert.deepEqual(partTokens("filter AB-1234/5, please"), ["AB-1234/5"]);
  assert.deepEqual(partTokens("version 1.2.3."), ["1.2.3"]);
  assert.deepEqual(partTokens("(20x25x1)"), ["20x25x1"]);
});

test("part tokens: the 3-character minimum and the digit rule", () => {
  assert.deepEqual(partTokens("a 1 12 x9 abc"), []);
  assert.deepEqual(partTokens("123"), ["123"]);
  // Gap G5: a year is a part token.
  assert.deepEqual(partTokens("in 2024"), ["2024"]);
});

test("part tokens: no duplicates, and Unicode letters and digits count", () => {
  assert.deepEqual(partTokens("20x25x1 20x25x1"), ["20x25x1"]);
  assert.deepEqual(partTokens("«Größe-12»"), ["Größe-12"]);
});

test("word tokens: stop words are removed (G6)", () => {
  assert.deepEqual(wordTokens("what is the paint colour of the bedroom"), ["paint", "colour", "bedroom"]);
});

test("word tokens: the apostrophe case", () => {
  assert.deepEqual(wordTokens("What's the size of 20x25x1?"), ["size", "20x25x1"]);
  assert.deepEqual(wordTokens("Bob's"), ["bob"]);
});

test("word tokens and part tokens: the empty case gives no error", () => {
  for (const q of ["", "   ", "?!.", "--- ///"]) {
    assert.deepEqual(wordTokens(q), [], q);
    assert.deepEqual(partTokens(q), [], q);
  }
  assert.deepEqual(wordTokens("the of and"), []);
});

test("word tokens hold only letters and digits", () => {
  for (const w of wordTokens("a&b | c:d ! e'f (g) <h> 'i' \\j")) {
    assert.match(w, /^[\p{L}\p{N}]+$/u);
  }
});

test("toTsQuery joins with OR, and gives null with no word", () => {
  assert.equal(toTsQuery(["paint", "colour"]), "paint | colour");
  assert.equal(toTsQuery([]), null);
});

test("escapeLike escapes %, _ and the backslash", () => {
  assert.equal(escapeLike("50%_off\\x"), "50\\%\\_off\\\\x");
  assert.equal(escapeLike("20x25x1"), "20x25x1");
});

test("fusion: the score is the sum of 1/(60+rank), and a row in both lists goes first", () => {
  // b is rank 2 in the vector list and rank 1 in the text list.
  const order = fuseResults(["a", "b", "c"], [{ id: "b", substring: false }], 10);
  assert.deepEqual(order, ["b", "a", "c"]);
});

test("fusion: a substring match goes before each other row, for all vector ranks", () => {
  const vector = Array.from({ length: 20 }, (_, i) => `v${i}`);
  const order = fuseResults(vector, [{ id: "part", substring: true }, { id: "v0", substring: false }], 5);
  assert.equal(order[0], "part");
  assert.equal(order.length, 5);
});

test("fusion: substring matches keep their text order, and the limit applies", () => {
  const order = fuseResults([], [
    { id: "long", substring: true },
    { id: "short", substring: true },
    { id: "word", substring: false },
  ], 2);
  assert.deepEqual(order, ["long", "short"]);
});

test("fusion: equal scores keep the order of first appearance", () => {
  assert.deepEqual(fuseResults(["x"], [{ id: "y", substring: false }], 10), ["x", "y"]);
});

test("a long query keeps at most 8 part tokens (the longest) and 16 word tokens", () => {
  const parts = Array.from({ length: 20 }, (_, i) => `p${"x".repeat(i)}1`);
  const query = parts.join(" ");
  const kept = partTokens(query);
  assert.equal(kept.length, MAX_PART_TOKENS);
  assert.deepEqual(kept, [...parts].reverse().slice(0, MAX_PART_TOKENS));
  const words = Array.from({ length: 30 }, (_, i) => `word${String.fromCharCode(97 + (i % 26))}${i}`);
  assert.deepEqual(wordTokens(words.join(" ")), words.slice(0, MAX_WORD_TOKENS));
  // An 8192-character query of short numbers stays within the caps.
  const flood = Array.from({ length: 2000 }, (_, i) => String(100 + i)).join(" ").slice(0, 8192);
  assert.ok(partTokens(flood).length <= MAX_PART_TOKENS);
  assert.ok(wordTokens(flood).length <= MAX_WORD_TOKENS);
});

test("candidateCount is max(20, limit)", () => {
  assert.equal(candidateCount(5), 20);
  assert.equal(candidateCount(20), 20);
  assert.equal(candidateCount(50), 50);
});
