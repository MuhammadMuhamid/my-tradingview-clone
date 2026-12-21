/**
 * Installing the shipped Pine library without overwriting anyone's work.
 *
 * ── What was wrong before ──────────────────────────────────────────────────
 *
 * The old seed was idempotent, and that is exactly what made it destructive:
 * `ON CONFLICT (lower(name)) DO UPDATE SET source = …` meant a user who tuned
 * "Bollinger Bands" lost that work the next time the library was seeded.
 * Silently, with nothing to say it had happened — and now it runs on every
 * boot, so "the next time" is every restart.
 *
 * The rule that replaced it is four lines long and every line of it is a case
 * somebody's work depends on:
 *
 *   absent                                     → install
 *   present, origin 'builtin', source == hash  → update (a version bump)
 *   present, origin 'builtin', source != hash  → SKIP; the user edited it
 *   present, origin 'user'                     → SKIP; it is not ours
 *
 * The full sequence runs against a real PostgreSQL in the mission's validation
 * pass. What runs here without a database is the shape the rule rests on: the
 * migration that stores ownership, the hash that answers "has this changed",
 * and the boot path's refusal to be fatal.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { sourceHash, LIBRARY_VERSION } from "../src/pine/librarySeed";
import { INDICATOR_LIBRARY } from "../src/pine/library";
import { MIHAKRALJ_LIBRARY } from "../src/pine/libraryMihakralj";
import { PineInterpreter } from "../src/pine/interpreter";

const ROOT = path.join(__dirname, "..");
const sql = fs.readFileSync(
  path.join(ROOT, "src", "db", "migrations", "030_pine_library_ownership.sql"), "utf8");
const flat = sql.replace(/\s+/g, " ");

test("every pre-existing script defaults to 'user', which is the safe direction", () => {
  // A row installed before this migration has no recorded owner. Defaulting it
  // to 'builtin' would let the next seed overwrite a script somebody wrote.
  assert.match(flat, /ADD COLUMN IF NOT EXISTS origin\s+text NOT NULL DEFAULT 'user'/);
  assert.match(flat, /CHECK \(origin IN \('user', 'builtin'\)\)/);
});

test("a builtin row must say what it shipped as, or the rule cannot be applied", () => {
  // Without the hash, "has the user edited this" would have to be guessed from
  // a timestamp — and a re-seed would look exactly like an edit.
  assert.match(flat,
    /origin <> 'builtin' OR \(builtin_version IS NOT NULL AND builtin_hash IS NOT NULL\)/);
});

test("the migration adds columns and nothing else", () => {
  const statements = sql.replace(/^\s*--.*$/gm, "");
  for (const forbidden of [/DROP TABLE/i, /DROP COLUMN/i, /DELETE FROM/i, /TRUNCATE/i,
                           /UPDATE pine_scripts SET/i]) {
    assert.doesNotMatch(statements, forbidden, `${forbidden} would not be additive`);
  }
});

test("the hash answers 'is this still what we shipped', and only that", () => {
  const source = "//@version=5\nindicator(\"x\")\nplot(close)";
  assert.equal(sourceHash(source), sourceHash(source), "the same source hashes the same");
  assert.notEqual(sourceHash(source), sourceHash(source + "\n// edit"),
    "a one-comment edit must be visible, because that is an edit");
  // Whitespace is NOT normalised away: a user who reformatted a script has
  // changed it, and silently overwriting their formatting is still overwriting
  // their work.
  assert.notEqual(sourceHash(source), sourceHash(source.replace("\n", "\n\n")));
  // Short enough to store, long enough that a collision is not a real concern
  // for a library of a few dozen scripts.
  assert.equal(sourceHash(source).length, 32);
});

test("the library version is recorded, so a build can say what an install is behind", () => {
  assert.match(LIBRARY_VERSION, /^\d+$/);
  const seed = fs.readFileSync(path.join(ROOT, "src", "pine", "librarySeed.ts"), "utf8");
  assert.match(seed, /builtinVersion: LIBRARY_VERSION/);
});

test("every shipped script compiles, because the picker is not the place to find out", () => {
  // A library entry that does not parse would sit in the browser and fail only
  // when somebody put it on a chart.
  for (const entry of INDICATOR_LIBRARY) {
    const { errors } = PineInterpreter.compile(entry.source);
    assert.equal(errors.length, 0,
      `${entry.name} does not compile: ${errors[0]?.message ?? ""}`);
  }
  assert.ok(INDICATOR_LIBRARY.length > 0);
  const names = INDICATOR_LIBRARY.map((e) => e.name.trim().toLowerCase());
  assert.equal(new Set(names).size, names.length,
    "two entries with one name would fight over the same row forever");
});

/** Source with comments removed — the code, not the prose about the code. */
const codeOf = (file: string): string =>
  fs.readFileSync(path.join(ROOT, ...file.split("/")), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

test("seeding on boot can never stop the backend starting", () => {
  const boot = codeOf("src/index.ts");
  const at = boot.indexOf("await seedIndicatorLibrary(");
  assert.ok(at > 0, "the library must be seeded on boot, not by a step somebody remembers");
  // A library that cannot be installed is a missing convenience; a backend
  // that will not start because of one is an outage.
  const around = boot.slice(Math.max(0, at - 200), at + 900);
  assert.match(around, /try \{/);
  assert.match(around, /catch \(cause\) \{[\s\S]*?app\.log\.error/);
});

test("only the seed may claim a script as the library's", () => {
  const repo = codeOf("src/repositories/pineScripts.ts");
  // `upsertScript` is what a user's save goes through, and it must not set
  // `origin` — otherwise saving under a shipped name would hand the script to
  // the library, and the next seed would overwrite it.
  const userUpsert = repo.slice(repo.indexOf("export async function upsertScript"),
    repo.indexOf("export async function upsertBuiltinScript"));
  assert.doesNotMatch(userUpsert, /origin/,
    "a user's save must never mark a script as the library's");
  assert.match(repo, /origin = 'builtin'/, "and the builtin path must set it explicitly");
});

test("the shipped example strategies are the verified correctness-corpus scripts, byte for byte", () => {
  const corpus = path.join(ROOT, "tests", "pineCorrectness", "scripts");
  const files = fs.readdirSync(corpus).filter((f) => f.endsWith(".pine"));
  const strategies = INDICATOR_LIBRARY.filter((e) => /^\s*strategy\(/m.test(e.source));
  assert.ok(strategies.length >= 6);
  for (const entry of strategies) {
    const match = files.find((f) => fs.readFileSync(path.join(corpus, f), "utf8") === entry.source);
    assert.ok(match, `${entry.name} is not one of the verified corpus scripts`);
  }
});

test("TA-08 — every bundled MIT script compiles, draws finite values on deterministic bars, and carries its licence", () => {
  const n = 600;
  const T0 = Date.UTC(2026, 0, 1);
  const H = 3_600_000;
  const close = Array.from({ length: n }, (_, i) => 100 + 10 * Math.sin(i / 9) + 4 * Math.sin(i / 3.7) + i * 0.02);
  const bars = {
    symbol: "T", interval: "1h" as const, time: close.map((_, i) => T0 + i * H),
    open: close.map((c, i) => (i ? close[i - 1]! : c)), high: close.map((c) => c + 1.2), low: close.map((c) => c - 1.1),
    close, volume: close.map((_, i) => 1000 + 300 * Math.abs(Math.sin(i / 5))),
    closeTime: close.map((_, i) => T0 + (i + 1) * H - 1), length: n,
  };
  assert.equal(MIHAKRALJ_LIBRARY.length, 18);
  for (const entry of MIHAKRALJ_LIBRARY) {
    assert.ok(INDICATOR_LIBRARY.some((e) => e.name === entry.name && e.source === entry.source), `${entry.name} is shipped`);
    // Attribution: upstream file, copyright line and the MIT permission + warranty text travel with the script.
    assert.match(entry.upstream, /^https:\/\/github\.com\/mihakralj\/pinescript\/blob\/[0-9a-f]{40}\/indicators\/.+\.pine$/);
    assert.equal(entry.license, "MIT");
    assert.ok(entry.source.includes(`// Source: ${entry.upstream}`), `${entry.name}: source URL`);
    for (const line of ["// Copyright (c) 2025 Miha Kralj", "// The above copyright notice and this permission notice shall be included in all",
      "// THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR", "// © mihakralj"]) {
      assert.ok(entry.source.includes(line), `${entry.name}: licence text "${line}"`);
    }
    const { errors } = PineInterpreter.compile(entry.source);
    assert.deepEqual(errors, [], `${entry.name} does not compile`);
    const out = new PineInterpreter(entry.source).run({ bars: bars as never, startIdx: 0, endIdx: n - 1 });
    const plots = out.plots.filter((p) => p.data.length === n);
    assert.ok(plots.length > 0, `${entry.name} draws no plot`);
    for (const p of plots) {
      const tail = p.data.slice(-200);
      assert.ok(tail.every((v) => typeof v === "number" && Number.isFinite(v)),
        `${entry.name}:${p.title} has a non-finite value in the last 200 bars`);
    }
  }
});

test("REVIEW-TA-08 L4 — Jurik's names are labelled as Miha Kralj's MIT approximations, in the name and the script", () => {
  const jurik = MIHAKRALJ_LIBRARY.filter((e) => /\/(jma|rsx)\.pine$/.test(e.upstream));
  assert.equal(jurik.length, 2);
  for (const entry of jurik) {
    assert.match(entry.name, /- approximation, MIT mihakralj$/, entry.name);
    assert.ok(entry.source.includes("// Note: an independent approximation of Jurik Research's proprietary indicator"),
      `${entry.name}: the script says it is an approximation`);
  }
  // Nothing else is renamed: every other bundled name is still the script's own indicator() title.
  for (const entry of MIHAKRALJ_LIBRARY.filter((e) => !jurik.includes(e))) {
    assert.ok(entry.source.includes(`indicator("${entry.name}"`), `${entry.name} is not its script's title`);
  }
});

test("R26-D1: every library strategy's strategy() title is its library name; old titles are recorded", async () => {
  const { FORMER_LIBRARY_TITLES } = await import("../src/pine/library");
  const strategies = INDICATOR_LIBRARY.filter((e) => /^\s*strategy\s*\(/m.test(e.source));
  assert.ok(strategies.length >= 13);
  for (const entry of strategies) {
    const title = /^\s*strategy\s*\(\s*"([^"]*)"/m.exec(entry.source)?.[1];
    assert.equal(title, entry.name, `${entry.name}: the picker, the legend and the tester must agree`);
  }
  const names = new Set(INDICATOR_LIBRARY.map((e) => e.name));
  for (const name of Object.keys(FORMER_LIBRARY_TITLES)) assert.ok(names.has(name), `${name} is a library entry`);
  // The browser's copy (frontend/lib/scriptCatalogue.ts) is the same table.
  const fe = fs.readFileSync(path.join(ROOT, "..", "frontend", "lib", "scriptCatalogue.ts"), "utf8");
  for (const [name, old] of Object.entries(FORMER_LIBRARY_TITLES)) {
    assert.ok(fe.includes(`${JSON.stringify(name)}: ${JSON.stringify(old)}`), `frontend mirror lacks ${name}`);
  }
});
