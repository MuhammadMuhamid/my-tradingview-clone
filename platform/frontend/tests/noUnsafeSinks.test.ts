/**
 * The frontend's XSS posture rests on having no HTML or script sinks at all —
 * the audit recorded zero `dangerouslySetInnerHTML`, `innerHTML`, `eval` and
 * `new Function` across the tree, and the CSP in `next.config.mjs` documents
 * that as the actual control, because Next's inline bootstrap forces
 * `'unsafe-inline'` on script-src.
 *
 * This test makes that an enforced invariant rather than a snapshot.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const SCAN_DIRS = ["app", "components", "lib", "public"];
const SKIP = new Set(["node_modules", ".next", "tests"]);

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|js|jsx|mjs)$/.test(entry)) out.push(full);
  }
  return out;
}

/**
 * Comments are stripped first. Two files legitimately name `javascript:` in
 * prose — the redirect validator that rejects it and the login page that
 * explains why — and a scanner that cannot tell code from a comment would
 * force those explanations to be deleted.
 */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const FORBIDDEN: { pattern: RegExp; why: string }[] = [
  { pattern: /dangerouslySetInnerHTML/, why: "renders unescaped HTML" },
  { pattern: /\.innerHTML\s*=/, why: "renders unescaped HTML" },
  { pattern: /\.outerHTML\s*=/, why: "renders unescaped HTML" },
  { pattern: /\beval\s*\(/, why: "executes a string as code" },
  { pattern: /new\s+Function\s*\(/, why: "executes a string as code" },
  { pattern: /document\.write\s*\(/, why: "renders unescaped HTML" },
  { pattern: /\bjavascript:/, why: "a script-scheme URL is a script sink" },
];

test("no HTML or script sink exists anywhere in the frontend", () => {
  const files = SCAN_DIRS.flatMap((d) => {
    try { return walk(join(ROOT, d)); } catch { return []; }
  });
  assert.ok(files.length > 20, `expected to scan the tree, found ${files.length} files`);

  const hits: string[] = [];
  for (const file of files) {
    const text = stripComments(readFileSync(file, "utf8"));
    for (const { pattern, why } of FORBIDDEN) {
      if (pattern.test(text)) {
        hits.push(`${file.slice(ROOT.length + 1)} matches ${pattern} — ${why}`);
      }
    }
  }
  assert.deepEqual(hits, []);
});

test("no NEXT_PUBLIC_ variable is introduced — nothing from the server belongs in the bundle", () => {
  const files = SCAN_DIRS.flatMap((d) => {
    try { return walk(join(ROOT, d)); } catch { return []; }
  });
  const hits = files.filter((f) => /NEXT_PUBLIC_/.test(readFileSync(f, "utf8")));
  assert.deepEqual(hits.map((f) => f.slice(ROOT.length + 1)), []);
});

test("only next dev may permit eval(); the production CSP never does", async () => {
  const { contentSecurityPolicy } = await import("../next.config.mjs") as { contentSecurityPolicy: (dev?: boolean) => string };
  const scriptSrc = (csp: string) => csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("script-src")) ?? "";
  assert.equal(scriptSrc(contentSecurityPolicy(false)), "script-src 'self' 'unsafe-inline'");
  assert.ok(scriptSrc(contentSecurityPolicy(true)).includes("'unsafe-eval'"), "React dev needs eval for call stacks");
});

/**
 * R26-C7: an outbound (`target="_blank"`) anchor whose href is data must be
 * scheme-checked in the browser too: `httpHref(...)` or an explicit
 * `/^https?:\/\//` test on the same or previous line. A few hrefs are fixed
 * by this codebase or by the operator's own configuration and are listed here.
 */
const OPERATOR_OR_STATIC_HREFS = new Set([
  "components/research/OptimizeTab.tsx:loaded.controller", // the operator's own Research service URL
  "components/technicals/TechnicalsView.tsx:METHOD.primarySource", // a constant in this file
  "components/shariah/EquityMethodology.tsx:profile.sourceUrl", // a fixed methodology profile
]);

test("every outbound link built from data is scheme-checked in the browser", async () => {
  const { httpHref } = await import("../lib/externalLink");
  assert.equal(httpHref("https://example.com/a?b=1"), "https://example.com/a?b=1");
  assert.equal(httpHref("HTTP://example.com/"), "http://example.com/");
  for (const bad of ["javascript:alert(1)", " javascript:alert(1)", "data:text/html,x", "//evil.test/x",
    "/relative", "vbscript:x", "", null, undefined, "https://", "http:\\\\evil"]) {
    assert.equal(httpHref(bad as string | null | undefined), undefined, String(bad));
  }

  const files = SCAN_DIRS.flatMap((d) => {
    try { return walk(join(ROOT, d)); } catch { return []; }
  }).filter((f) => f.endsWith(".tsx"));
  const hits: string[] = [];
  for (const file of files) {
    const rel = file.slice(ROOT.length + 1);
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!/target="_blank"/.test(line)) return;
      for (const m of line.matchAll(/href=\{([^}]+)\}/g)) {
        const expr = m[1]!.trim();
        if (/^httpHref\(/.test(expr)) continue;
        const guarded = /\^https\??:\\\/\\\//.test(line) || /\^https\??:\\\/\\\//.test(lines[i - 1] ?? "")
          || /\^https\??:\\\/\\\//.test(lines[i - 2] ?? "");
        if (guarded || OPERATOR_OR_STATIC_HREFS.has(`${rel}:${expr}`)) continue;
        hits.push(`${rel}:${i + 1} href={${expr}} opens in a new tab without a scheme check`);
      }
    });
  }
  assert.deepEqual(hits, []);
});
