/**
 * What may never leave this installation inside a setting or result: key
 * names that look like a credential or an account/installation id, and text
 * that carries a credential whatever it is called. Pure (no database, no
 * config), so both the research-file export (`researchFile.ts`) and the MCP
 * server process (`src/mcp`, R23 S6) apply the SAME rules.
 *
 * Moved verbatim from `researchFile.ts`, which re-exports what it exported.
 */

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Key names that look like a credential. Left out of an export; refused in a
 * file. (`auth` but not `author`; never bare `seed`, which a search records.)
 */
export const SECRET_KEY = /(secret|token|passw|passphrase|api_?key|access_?key|private_?key|credential|cookie|e_?mail|bot_?uuid|webhook|bearer|auth(?!or)|signature|mnemonic|seed_?phrase)/i;
/** This installation's own ids and account identities. */
export const IDENTITY_KEY = /^(user_?id|owner|owner_?user_?id|owner_?id|account_?id|device_?id|device_?name|device_?grant|script_?id|backtest_?id|config_?id|run_?id|optimization_?run_?id|stress_?run_?id|compute_?device_?id|published_?by|created_?by)$/i;

/**
 * Review M3: text that carries a credential whatever it is called — a URL with
 * a user:password, a URL whose query passes a token or key, a known webhook
 * address (Slack, Discord, Telegram bot, Zapier, IFTTT, Teams), or a token
 * with a well-known prefix. Searched anywhere in the text (a comment too).
 */
const CREDENTIAL_TEXT: readonly [RegExp, string][] = [
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:"'<>]+:[^\s/@"'<>]+@/i, "a link with a user name and password"],
  [/[?&#](?:token|access_?token|refresh_?token|key|api_?key|apikey|secret|client_?secret|sig|signature|auth|password|passwd|pwd|pass)=[^&\s"'#<>]{8,}/i,
    "a link whose query carries a token or key"],
  [/hooks\.slack\.com\/(?:services|workflows|triggers)\/|discord(?:app)?\.com\/api\/webhooks\/|api\.telegram\.org\/bot\d+:|hooks\.zapier\.com\/hooks\/catch\/|maker\.ifttt\.com\/trigger\/[^\s"']*\/with\/key\/|webhook\.office\.com\/|outlook\.office\.com\/webhook\//i,
    "a private webhook address"],
  [/\b(?:sk_live_|rk_live_|xox[abprs]-|ghp_|gho_|ghs_|github_pat_)[A-Za-z0-9_-]{8,}|\bsk-[A-Za-z0-9_-]{20,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{30,}|\b\d{6,}:[A-Za-z0-9_-]{30,}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
    "an access token"],
];
export function credentialInText(text: string): string | null {
  for (const [re, what] of CREDENTIAL_TEXT) if (re.test(text)) return what;
  return null;
}

/** A string value that carries a credential, anywhere inside it (nested values included). */
export function holdsCredential(v: unknown): boolean {
  const stack = [v];
  let n = 0;
  while (stack.length > 0 && n++ < 100_000) {
    const x = stack.pop();
    if (typeof x === "string") { if (credentialInText(x)) return true; continue; }
    if (x !== null && typeof x === "object") {
      for (const [k, c] of Object.entries(x as Record<string, unknown>)) {
        if (!Array.isArray(x) && (SECRET_KEY.test(k) || IDENTITY_KEY.test(k))) return true;
        stack.push(c);
      }
    }
  }
  return false;
}

/**
 * Settings with every credential-named key, and every value that carries a
 * credential, left out (export side: params, baseParams, Pine strategy
 * settings). Returns the names that were dropped.
 */
export function withoutSecretKeys(params: unknown): { value: Record<string, unknown>; dropped: string[] } {
  const dropped: string[] = [];
  const value: Record<string, unknown> = {};
  if (isRecord(params)) {
    for (const [k, v] of Object.entries(params)) {
      if (SECRET_KEY.test(k) || IDENTITY_KEY.test(k) || holdsCredential(v)) dropped.push(k); else value[k] = v;
    }
  }
  return { value, dropped };
}

/**
 * R26 review F4(b): recipe results carry settings as `inputs` objects (search rows, fold `rules[]`): every
 * setting named like a credential is left out, at any depth. Used by the REST route and the MCP tool alike.
 */
export function withoutSecretInputs(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutSecretInputs);
  if (!v || typeof v !== "object") return v;
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) =>
    [k, k === "inputs" && isRecord(x) ? withoutSecretKeys(x).value : withoutSecretInputs(x)]));
}
