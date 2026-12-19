import assert from "node:assert/strict";
import test from "node:test";
import { requestTimeout } from "../src/request-timeout.ts";

test("a timeout cancels only its own request and a retry can use the same view", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const view = new AbortController();
  const first = requestTimeout(5000, view.signal);
  t.mock.timers.tick(4999);
  assert.equal(first.signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(first.signal.aborted, true);
  assert.equal(view.signal.aborted, false);
  first.dispose();
  const retry = requestTimeout(5000, view.signal);
  assert.equal(retry.signal.aborted, false);
  view.abort();
  assert.equal(retry.signal.aborted, true);
  retry.dispose();
  const late = requestTimeout(5000, view.signal);
  assert.equal(late.signal.aborted, true);
  late.dispose();
});

test("completed requests release their timers and cancellation listeners", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const view = new AbortController();
  const completed = requestTimeout(30_000, view.signal);
  completed.dispose();
  view.abort();
  t.mock.timers.tick(30_000);
  assert.equal(completed.signal.aborted, false);
});
