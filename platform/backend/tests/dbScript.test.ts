/**
 * OWNER17:WIN-01 — `platform/scripts/db.sh init` must produce a cluster an
 * ordinary user can start on Ubuntu/WSL2 as well as on macOS.
 *
 * Debian/Ubuntu PostgreSQL builds put the Unix socket in /var/run/postgresql,
 * which only the `postgres` group may write: a cluster initialised by a normal
 * user there fails to start unless its config names another socket directory.
 *
 * This is a dry run: initdb/pg_ctl/createdb and `uname` are stand-ins that
 * record what the script asked for, so it runs on any machine with bash. It is
 * NOT a run against a real PostgreSQL on Linux.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const DB_SH = path.resolve(__dirname, "..", "..", "scripts", "db.sh");

function dryRunInit(unameOutput: string): { conf: string; calls: string } {
  const root = mkdtempSync(path.join(os.tmpdir(), "db-sh-"));
  try {
    const scripts = path.join(root, "scripts");
    const fakeBin = path.join(root, "bin");
    mkdirSync(scripts);
    mkdirSync(fakeBin);
    copyFileSync(DB_SH, path.join(scripts, "db.sh"));
    const calls = path.join(root, "calls.log");
    const stub = (name: string, body: string) => {
      const file = path.join(fakeBin, name);
      writeFileSync(file, `#!/bin/sh\n${body}\n`);
      chmodSync(file, 0o755);
    };
    // initdb creates the data directory and an empty config, as the real one does.
    stub("initdb", `echo "initdb LC_ALL=\${LC_ALL-unset} $*" >> "${calls}"; mkdir -p "$2"; : > "$2/postgresql.conf"`);
    stub("pg_ctl", `echo "pg_ctl $*" >> "${calls}"`);
    stub("createdb", `echo "createdb $*" >> "${calls}"`);
    stub("uname", `echo ${unameOutput}`);
    const env: NodeJS.ProcessEnv = { PATH: `${fakeBin}:/usr/bin:/bin`, PG_BIN: fakeBin, HOME: root };
    execFileSync("bash", [path.join(scripts, "db.sh"), "init"], { env, stdio: "pipe" });
    return {
      conf: readFileSync(path.join(root, ".pgdata", "postgresql.conf"), "utf8"),
      calls: readFileSync(calls, "utf8"),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("db.sh init writes a loopback-only cluster config with a user-writable socket directory", { skip: process.platform === "win32" && "needs bash" }, () => {
  for (const system of ["Linux", "Darwin"]) {
    const { conf, calls } = dryRunInit(system);
    assert.match(conf, /^port = 5433$/m, system);
    assert.match(conf, /^listen_addresses = '127\.0\.0\.1'$/m, system);
    assert.match(conf, /^unix_socket_directories = '\/tmp'$/m, `${system}: not /var/run/postgresql`);
    assert.match(calls, /^pg_ctl -D \S+\.pgdata -l \S+ start$/m, system);
    assert.match(calls, /^createdb -h 127\.0\.0\.1 -p 5433 -U platform platform$/m, system);
  }
});

test("db.sh forces LC_ALL=en_US.UTF-8 on macOS only", { skip: process.platform === "win32" && "needs bash" }, () => {
  assert.match(dryRunInit("Darwin").calls, /^initdb LC_ALL=en_US\.UTF-8 /m);
  assert.match(dryRunInit("Linux").calls, /^initdb LC_ALL=unset /m);
});
