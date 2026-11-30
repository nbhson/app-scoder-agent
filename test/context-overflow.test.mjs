import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { recoverWindowFromOverflow, MAX_CONTEXT_OVERFLOW_RETRIES, OVERFLOW_WINDOW_FACTOR, MIN_OVERFLOW_WINDOW } from "../dist/agent/run-loop.js";

describe("recoverWindowFromOverflow", () => {
  it("75% của prompt bị từ chối, không vượt window hiện tại", () => {
    assert.equal(recoverWindowFromOverflow(40000, 128000), 30000);
  });

  it("không nâng window hiện tại nếu đã nhỏ hơn", () => {
    assert.equal(recoverWindowFromOverflow(40000, 32000), 30000);
    assert.equal(recoverWindowFromOverflow(50000, 32000), 32000);
  });

  it("sàn MIN_OVERFLOW_WINDOW", () => {
    assert.equal(recoverWindowFromOverflow(1000, 128000), 128000); // attempted <= MIN → keep current
    assert.equal(recoverWindowFromOverflow(9000, 128000), 8000);
  });

  it("window=0 → dùng learned", () => {
    assert.equal(recoverWindowFromOverflow(40000, 0), 30000);
  });
});

describe("constants", () => {
  it("OVERFLOW_WINDOW_FACTOR = 0.75", () => assert.equal(OVERFLOW_WINDOW_FACTOR, 0.75));
  it("MAX_CONTEXT_OVERFLOW_RETRIES >= 1", () => assert.ok(MAX_CONTEXT_OVERFLOW_RETRIES >= 1));
  it("MIN_OVERFLOW_WINDOW >= 8000", () => assert.ok(MIN_OVERFLOW_WINDOW >= 8000));
});
