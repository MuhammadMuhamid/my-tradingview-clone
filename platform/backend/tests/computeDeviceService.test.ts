/**
 * OWNER17:CMP-08 — the runner as a service: its service files (rendered, never
 * installed: every command here is a render or a dry run into a temporary
 * HOME), its graceful stop, and the small report it sends.
 *
 * Nothing is installed on this computer and no launchctl/systemctl command is
 * run: `--dry-run` only prints them.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseSample, sampler } from "../src/compute/deviceSample";
import { startDeviceRunner } from "../src/compute/deviceRunner";

const SCRIPT = resolve(__dirname, "../../scripts/compute-device-service.sh");
const BACKEND = resolve(__dirname, "..");
/** A key-shaped fixture (not a real key: no server knows it). */
const FIXTURE_KEY = `tsk_${"F".repeat(43)}`;

/** Review LOW-5: every temporary HOME (each holds a fixture key file) is removed afterwards. */
const homes: string[] = [];
after(() => { for (const dir of homes) rmSync(dir, { recursive: true, force: true }); });

function home(): { dir: string; token: string } {
  const dir = mkdtempSync(join(tmpdir(), "ts-device-service-"));
  homes.push(dir);
  const token = join(dir, "device-token");
  writeFileSync(token, FIXTURE_KEY);
  chmodSync(token, 0o600);
  return { dir, token };
}

const run = (args: string[], env: Record<string, string>) => spawnSync("bash", [SCRIPT, ...args],
  { env: { PATH: process.env.PATH ?? "", NODE_BIN: process.execPath, ...env }, encoding: "utf8" });

test("macOS: the launch agent renders for this checkout — a user agent, the key's path only, graceful stop", () => {
  const h = home();
  const out = run(["render", "--platform", "macos", "--url", "https://trading.example.com", "--token-file", h.token, "--lanes", "3"],
    { HOME: h.dir });
  assert.equal(out.status, 0, out.stderr);
  const plist = out.stdout;
  assert.match(plist, /<key>Label<\/key><string>com\.tradingscene\.compute-device<\/string>/);
  assert.ok(plist.includes(`<string>${process.execPath}</string>`), "the node it was rendered with");
  assert.ok(plist.includes("<string>--no-maglev</string>"), "the Node 26 workaround is kept");
  assert.ok(plist.includes(`<key>WorkingDirectory</key><string>${BACKEND}</string>`), "this checkout, not a personal path");
  assert.ok(plist.includes("<string>src/compute/deviceMain.ts</string>"));
  assert.ok(plist.includes("<key>TRADING_SCENE_URL</key><string>https://trading.example.com</string>"));
  assert.ok(plist.includes(`<key>TRADING_SCENE_DEVICE_TOKEN_FILE</key><string>${h.token}</string>`));
  assert.ok(!plist.includes(FIXTURE_KEY), "never the key itself");
  assert.ok(!/TRADING_SCENE_DEVICE_TOKEN<\/key>/.test(plist), "no key variable at all");
  assert.ok(plist.includes("<key>COMPUTE_DEVICE_LANES</key><string>3</string>"));
  assert.match(plist, /<key>KeepAlive<\/key><dict><key>Crashed<\/key><true\/><\/dict>/, "restarted after a crash only");
  assert.match(plist, /<key>ExitTimeOut<\/key><integer>40<\/integer>/, "room to finish or hand back on stop");
  assert.ok(plist.includes(`${h.dir}/Library/Logs/TradingScene/compute-device.log`));
  assert.ok(!/__[A-Z_]+__/.test(plist), "no placeholder left");
  assert.ok(!/\/Users\/[a-z]+\//.test(plist.replace(h.dir, "").replace(BACKEND, "").replace(process.execPath, "")),
    "no hard-coded personal path from the template");
  // Well-formed XML (plutil is on every Mac; skipped elsewhere).
  if (process.platform === "darwin") {
    const file = join(h.dir, "agent.plist");
    writeFileSync(file, plist);
    execFileSync("plutil", ["-lint", file]);
  }
});

test("Linux/WSL: the systemd user unit renders the same way", () => {
  const h = home();
  const out = run(["render", "--platform", "linux", "--url", "http://127.0.0.1:4000", "--token-file", h.token], { HOME: h.dir });
  assert.equal(out.status, 0, out.stderr);
  const unit = out.stdout;
  assert.ok(unit.includes(`ExecStart="${process.execPath}" --no-maglev --import tsx src/compute/deviceMain.ts`));
  assert.ok(unit.includes(`WorkingDirectory=${BACKEND}`));
  assert.ok(unit.includes('Environment="TRADING_SCENE_URL=http://127.0.0.1:4000"'));
  assert.ok(unit.includes(`Environment="TRADING_SCENE_DEVICE_TOKEN_FILE=${h.token}"`));
  assert.ok(unit.includes('Environment="COMPUTE_DEVICE_LANES=1"'));
  assert.match(unit, /^KillSignal=SIGTERM$/m);
  assert.match(unit, /^TimeoutStopSec=40$/m);
  assert.match(unit, /^Restart=on-abnormal$/m);
  assert.match(unit, /^WantedBy=default\.target$/m, "a user unit, started at login");
  assert.ok(!unit.includes(FIXTURE_KEY));
  assert.ok(!/__[A-Z_]+__/.test(unit));
});

test("install/start/stop/uninstall as a dry run: user-level commands only, nothing written", () => {
  const h = home();
  const mac = run(["install", "--dry-run", "--platform", "macos", "--url", "https://t.example.com", "--token-file", h.token],
    { HOME: h.dir });
  assert.equal(mac.status, 0, mac.stderr);
  assert.ok(mac.stdout.includes(`would write: ${h.dir}/Library/LaunchAgents/com.tradingscene.compute-device.plist`));
  assert.match(mac.stdout, /would run: launchctl bootstrap gui\/\d+ /);
  assert.match(mac.stdout, /Dry run: nothing was written or started\./);
  const linux = run(["install", "--dry-run", "--platform", "linux", "--url", "https://t.example.com", "--token-file", h.token],
    { HOME: h.dir });
  assert.equal(linux.status, 0, linux.stderr);
  assert.ok(linux.stdout.includes(`would write: ${h.dir}/.config/systemd/user/trading-scene-compute-device.service`));
  assert.match(linux.stdout, /would run: systemctl --user enable --now trading-scene-compute-device\.service/);
  for (const [cmd, want] of [["start", /launchctl bootstrap gui\/\d+ /], ["stop", /launchctl bootout gui\/\d+\/com\.tradingscene\.compute-device/],
    ["uninstall", /would remove: .*com\.tradingscene\.compute-device\.plist/]] as const) {
    const r = run([cmd, "--dry-run", "--platform", "macos"], { HOME: h.dir });
    assert.equal(r.status, 0, `${cmd}: ${r.stderr}`);
    assert.match(r.stdout, want);
  }
  const stopLinux = run(["stop", "--dry-run", "--platform", "linux"], { HOME: h.dir });
  assert.match(stopLinux.stdout, /would run: systemctl --user stop trading-scene-compute-device\.service/);
  const all = mac.stdout + linux.stdout;
  assert.ok(!/sudo|\/Library\/LaunchDaemons|systemctl (?!--user)/.test(all), "nothing system-wide");
  assert.deepStrictEqual(readdirSync(h.dir).sort(), ["device-token"], "a dry run writes nothing");
});

test("refusals: a readable key file, a missing one, a plain-http remote address, unsafe characters", () => {
  const h = home();
  chmodSync(h.token, 0o644);
  const open = run(["install", "--dry-run", "--platform", "macos", "--url", "https://t.example.com", "--token-file", h.token], { HOME: h.dir });
  assert.notEqual(open.status, 0);
  assert.match(open.stderr, /readable by others \(mode 644\)\. Run: chmod 600/);
  const missing = run(["install", "--dry-run", "--platform", "macos", "--url", "https://t.example.com", "--token-file", join(h.dir, "nope")], { HOME: h.dir });
  assert.match(missing.stderr, /no key file at/);
  chmodSync(h.token, 0o600);
  const http = run(["render", "--platform", "macos", "--url", "http://192.168.1.5:3000", "--token-file", h.token], { HOME: h.dir });
  assert.match(http.stderr, /must be https, or http on this computer/);
  for (const url of ["https://a.example.com/x&y", "https://a.example.com/x|y", "https://a.example.com/<x>", "https://a.example.com/%x"]) {
    const bad = run(["render", "--platform", "linux", "--url", url, "--token-file", h.token], { HOME: h.dir });
    assert.notEqual(bad.status, 0, url);
    assert.match(bad.stderr, /cannot hold safely/, url);
  }
  const noUrl = run(["render", "--platform", "macos", "--token-file", h.token], { HOME: h.dir });
  assert.match(noUrl.stderr, /--url is required/);
  assert.ok(!existsSync(join(h.dir, "Library")));
});

test("the runner's sample: measured, in range, and what the server accepts", () => {
  const take = sampler();
  const s = take(2, 1);
  assert.ok(s.cpuPct >= 0 && s.cpuPct <= 100);
  assert.ok(s.cores >= 1 && s.memTotalMb >= s.memFreeMb);
  assert.deepStrictEqual([s.lanes, s.busyLanes], [2, 1]);
  assert.deepStrictEqual(parseSample(s), s);
  assert.equal(parseSample({ ...s, cpuPct: -1 }), null);
  assert.equal(parseSample({ ...s, busyLanes: 3 }), null, "more busy lanes than lanes is not a measurement");
  assert.equal(parseSample({ ...s, memFreeMb: s.memTotalMb + 1 }), null);
  assert.equal(parseSample("cpu 50"), null);
  assert.equal(Object.keys(parseSample({ ...s, extra: 1 })!).length, 7, "only the seven figures are kept");
});

test("graceful stop: no new claim, and a run handed over while stopping is handed straight back", async () => {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  let answerClaim: (() => void) | null = null;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as Record<string, unknown>;
      calls.push({ path: req.url ?? "", body });
      const send = (status: number, json: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(json)); };
      if (req.url === "/api/compute/claim") {
        // The Platform is slow to answer this claim; the computer is told to stop meanwhile.
        answerClaim = () => send(200, { job: { id: "00000000-0000-4000-8000-000000000001", attemptId: "00000000-0000-4000-8000-000000000002",
          kind: "native", symbol: "SIMUSDT", timeframe: "1h", input: "{}", inputSha256: "0".repeat(64) } });
        return;
      }
      if (req.url?.endsWith("/release")) return send(200, { released: true });
      send(404, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  const events: string[] = [];
  try {
    const runner = startDeviceRunner({ url: `http://127.0.0.1:${port}`, token: "tsk_test", lanes: 1, pollMs: 20, stopGraceMs: 50,
      log: (event) => events.push(event) });
    while (!answerClaim) await new Promise((r) => setTimeout(r, 5));
    runner.stop();
    (answerClaim as () => void)();
    assert.equal(await runner.done, "stopped");
    const claims = calls.filter((c) => c.path === "/api/compute/claim");
    assert.equal(claims.length, 1, "no claim after stop");
    const report = claims[0]!.body.report as { sample: unknown; runner: string };
    assert.ok(parseSample(report.sample), "the claim carries a valid sample");
    assert.match(report.runner, /^node v\d+/);
    const released = calls.filter((c) => c.path.endsWith("/release"));
    assert.equal(released.length, 1, "the run was handed back, not left to its lease");
    assert.equal(released[0]!.body.attemptId, "00000000-0000-4000-8000-000000000002");
    assert.ok(!calls.some((c) => c.path.endsWith("/result")), "nothing was computed after stop");
    assert.deepStrictEqual(events.filter((e) => e.startsWith("computer ")), ["computer started", "computer stopping", "computer stopped"]);
  } finally {
    server.close();
  }
});

test("the real process: SIGTERM from its service stops it gracefully, hands back what it holds, exits 0", async () => {
  const h = home();
  const calls: string[] = [];
  let answerClaim: (() => void) | null = null;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on("end", () => {
      calls.push(req.url ?? "");
      const send = (status: number, json: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(json)); };
      if (req.url === "/api/compute/claim") {
        answerClaim = () => send(200, { job: { id: "00000000-0000-4000-8000-0000000000a1", attemptId: "00000000-0000-4000-8000-0000000000a2",
          kind: "native", symbol: "SIMUSDT", timeframe: "1h", input: "{}", inputSha256: "0".repeat(64) } });
        return;
      }
      if (req.url?.endsWith("/release")) return send(200, { released: true });
      send(404, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  const { spawn } = await import("node:child_process");
  try {
    const child = spawn(process.execPath, ["--no-maglev", "--import", "tsx", "src/compute/deviceMain.ts"], {
      cwd: BACKEND, stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH ?? "", TRADING_SCENE_URL: `http://127.0.0.1:${port}`,
        TRADING_SCENE_DEVICE_TOKEN_FILE: h.token, COMPUTE_DEVICE_STOP_GRACE_MS: "200" },
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
    const deadline = Date.now() + 30_000;
    let gone = false;
    void exited.then(() => { gone = true; });
    while (!answerClaim && !gone && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    assert.ok(answerClaim, `the runner never asked for work: ${out}`);
    child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 100));
    (answerClaim as () => void)();
    assert.equal(await exited, 0, out);
    assert.deepStrictEqual(calls.filter((c) => c === "/api/compute/claim").length, 1, "no claim after SIGTERM");
    assert.ok(calls.some((c) => c.endsWith("/release")), "what it was given while stopping went back");
    assert.match(out, /"event":"computer stopping"/);
    assert.match(out, /"event":"computer stopped","why":"stopped"/);
    assert.ok(!out.includes(FIXTURE_KEY), "the key is never printed");
  } finally {
    server.close();
  }
});

test("review M1: Linux/WSL (GNU stat) reads the key file's mode correctly, and still refuses a readable one", () => {
  const h = home();
  const realStat = execFileSync("bash", ["-c", "command -v stat"], { encoding: "utf8" }).trim();
  // A GNU-like stat first on PATH: `-c %a FILE` prints the mode; `-f` means --file-system (prints details, fails).
  const bin = join(h.dir, "gnu-bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "stat"), `#!/bin/bash
if [ "$1" = "-c" ] && [ "$2" = "%a" ]; then
  "${realStat}" -c %a "$3" 2>/dev/null || "${realStat}" -f %Lp "$3"; exit $?
fi
if [ "$1" = "-f" ]; then echo "  File: $3"; echo "    ID: 0 Namelen: 255 Type: apfs"; echo "stat: cannot read file system information for '$2'" >&2; exit 1; fi
exec "${realStat}" "$@"
`);
  chmodSync(join(bin, "stat"), 0o755);
  const gnuPath = `${bin}:${process.env.PATH ?? ""}`;
  const ok = run(["install", "--dry-run", "--platform", "linux", "--url", "https://t.example.com", "--token-file", h.token],
    { HOME: h.dir, PATH: gnuPath });
  assert.equal(ok.status, 0, `a chmod 600 key on GNU stat: ${ok.stderr}`);
  assert.match(ok.stdout, /would run: systemctl --user enable --now/);
  chmodSync(h.token, 0o644);
  const open = run(["install", "--dry-run", "--platform", "linux", "--url", "https://t.example.com", "--token-file", h.token],
    { HOME: h.dir, PATH: gnuPath });
  assert.notEqual(open.status, 0);
  assert.match(open.stderr, /readable by others \(mode 644\)\. Run: chmod 600/);
});

test("review LOW-4: a node path and key path with spaces stay one argument in the systemd unit", () => {
  const h = home();
  const spaced = join(h.dir, "My Tools");
  mkdirSync(spaced);
  symlinkSync(process.execPath, join(spaced, "node"));
  const keyDir = join(h.dir, "Key Files");
  mkdirSync(keyDir);
  const key = join(keyDir, "device token");
  writeFileSync(key, FIXTURE_KEY);
  chmodSync(key, 0o600);
  const out = run(["install", "--dry-run", "--platform", "linux", "--url", "https://t.example.com", "--token-file", key],
    { HOME: h.dir, NODE_BIN: join(spaced, "node") });
  assert.equal(out.status, 0, out.stderr);
  assert.ok(out.stdout.includes(`ExecStart="${join(spaced, "node")}" --no-maglev --import tsx src/compute/deviceMain.ts`));
  assert.ok(out.stdout.includes(`Environment="TRADING_SCENE_DEVICE_TOKEN_FILE=${key}"`));
  const plist = run(["render", "--platform", "macos", "--url", "https://t.example.com", "--token-file", key],
    { HOME: h.dir, NODE_BIN: join(spaced, "node") });
  assert.equal(plist.status, 0, plist.stderr);
  assert.ok(plist.stdout.includes(`<string>${join(spaced, "node")}</string>`));
});
