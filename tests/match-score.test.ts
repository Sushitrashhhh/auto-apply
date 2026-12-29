import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseMatchScore } from "../src/lib/outreach-scoring";

describe("parseMatchScore", () => {
  it("preserves valid scores including 0 and 100", () => {
    assert.equal(parseMatchScore(0), 0);
    assert.equal(parseMatchScore("0"), 0);
    assert.equal(parseMatchScore(70), 70);
    assert.equal(parseMatchScore("70"), 70);
    assert.equal(parseMatchScore(100), 100);
    assert.equal(parseMatchScore(73.6), 74);
  });

  it("clamps out-of-range finite scores into [0, 100]", () => {
    assert.equal(parseMatchScore(-5), 0);
    assert.equal(parseMatchScore(120), 100);
    assert.equal(parseMatchScore(150.2), 100);
  });

  it("returns null for missing, empty, or invalid values (never defaults to 70)", () => {
    assert.equal(parseMatchScore(null), null);
    assert.equal(parseMatchScore(undefined), null);
    assert.equal(parseMatchScore(""), null);
    assert.equal(parseMatchScore("   "), null);
    assert.equal(parseMatchScore("invalid"), null);
    assert.equal(parseMatchScore(Number.NaN), null);
    assert.equal(parseMatchScore(Number.POSITIVE_INFINITY), null);
    assert.equal(parseMatchScore(Number.NEGATIVE_INFINITY), null);
    assert.equal(parseMatchScore({ score: 80 }), null);
  });
});
