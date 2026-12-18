/**
 * OWNER17 ACCT-C recheck: THE owner account id is a literal both repositories
 * hold — this Platform's ADMIN_USER_ID (users.isInstallationOwner) and the
 * Bot's INSTALLATION_OWNER_ID (its legacy-assignment migration and custody
 * rule). The shared fixture pins it; with TRADING_SCENE_BOT_ROOT set, the two
 * copies must be byte-identical.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ADMIN_USER_ID, isInstallationOwner } from "../src/repositories/users";

const fixturePath = path.join(__dirname, "fixtures", "ownerAccount.v1.json");
const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as { installationOwnerPlatformUserId: string };

test("the Platform's owner account is the shared fixture's, and the only installation owner", async () => {
  assert.equal(ADMIN_USER_ID, fixture.installationOwnerPlatformUserId);
  assert.equal(await isInstallationOwner(fixture.installationOwnerPlatformUserId), true);
  assert.equal(await isInstallationOwner("00000000-0000-4000-8000-0000000000f1"), false);
});

test("the fixture is byte-identical in the Bot repository", (t) => {
  const botRoot = process.env.TRADING_SCENE_BOT_ROOT;
  if (!botRoot) { t.skip("TRADING_SCENE_BOT_ROOT not set"); return; }
  assert.equal(fs.readFileSync(path.join(botRoot, "backend", "tests", "fixtures", "ownerAccount.v1.json"), "utf8"),
    fs.readFileSync(fixturePath, "utf8"));
});
