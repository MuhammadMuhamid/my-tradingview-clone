/** Owner decision item 9: the operator's way to free an address nobody ever proved they own. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { argsOf, releaseRefusal } from "../src/scripts/releaseUnverifiedEmail";

const base = { id: "11111111-1111-4111-8111-111111111111", emailVerified: false, googleLinked: false, githubLinked: false,
  twoFactorEnabled: false, role: "user" as const };

test("an unverified registration with no identity, no two-factor and not the owner may be released", () => {
  assert.equal(releaseRefusal(base), null);
});
test("anything someone has proven is never released", () => {
  assert.match(releaseRefusal({ ...base, emailVerified: true })!, /verified/);
  assert.match(releaseRefusal({ ...base, googleLinked: true })!, /linked/);
  assert.match(releaseRefusal({ ...base, githubLinked: true })!, /linked/);
  assert.match(releaseRefusal({ ...base, twoFactorEnabled: true })!, /two-factor/);
  assert.match(releaseRefusal({ ...base, role: "admin" })!, /owner/);
});
test("exactly one address; deletion only with an explicit --yes", () => {
  assert.deepEqual(argsOf(["--", "a@example.test"]), { email: "a@example.test", yes: false });
  assert.deepEqual(argsOf(["a@example.test", "--yes"]), { email: "a@example.test", yes: true });
  assert.equal(argsOf([]), null);
  assert.equal(argsOf(["--yes"]), null);
  assert.equal(argsOf(["a@example.test", "b@example.test"]), null);
  assert.equal(argsOf(["not-an-email"]), null);
});
