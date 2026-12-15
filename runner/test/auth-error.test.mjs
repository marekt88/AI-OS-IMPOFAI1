// node --test runner/test/auth-error.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { findAuthError } from "../core.mjs";

test("findAuthError: only connector errors or a failed result", () => {
  const ok = { is_error: false, result: "hotovo" };
  assert.equal(findAuthError({ toolErrors: [{ tool: "Bash", text: "Exit code 2\n-rw-r--r-- 1 marek marek 401 a.log" }], result: ok }), null);
  assert.equal(findAuthError({ toolErrors: [{ tool: "mcp__kapsa__pm_get_task", text: "HTTP 401" }], result: ok }).tool, "mcp__kapsa__pm_get_task");
  assert.equal(findAuthError({ toolErrors: [], result: { is_error: true, result: "Please run /login" } }).tool, "claude");
  assert.equal(findAuthError({ toolErrors: [], result: null }), null);
});
