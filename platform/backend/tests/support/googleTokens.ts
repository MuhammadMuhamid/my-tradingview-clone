/**
 * Test-only Google ID tokens: a generated RSA key pair stands in for Google's
 * signing key, and its public half is served as the JWKS. Never a real key,
 * never a network call.
 */
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import type { GoogleKeySource } from "../../src/security/google";

const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");

export interface GoogleTokenSigner {
  kid: string;
  publicKey: KeyObject;
  privateKey: KeyObject;
  /** RS256 over the claims, with this signer's `kid` unless `header` says otherwise. */
  sign(claims: Record<string, unknown>, header?: Record<string, unknown>): string;
  /** The public half as one JWK, the shape Google publishes. */
  jwk(): Record<string, unknown>;
  /** A key source that knows only this signer's key. */
  keys: GoogleKeySource;
}

export function googleTokenSigner(kid = "test-kid-1"): GoogleTokenSigner {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const signer: GoogleTokenSigner = {
    kid, publicKey, privateKey,
    sign(claims, header = {}) {
      const body = `${enc({ alg: "RS256", kid, typ: "JWT", ...header })}.${enc(claims)}`;
      const sig = createSign("RSA-SHA256").update(body).sign(privateKey).toString("base64url");
      return `${body}.${sig}`;
    },
    jwk() {
      return { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" };
    },
    keys: { key: async (k: string) => (k === kid ? publicKey : null) },
  };
  return signer;
}

/** A JWKS endpoint stand-in that counts its fetches. */
export function jwksFetch(
  jwks: () => Array<Record<string, unknown>>, cacheControl = "public, max-age=3600",
): { fetchImpl: typeof fetch; calls: () => number } {
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    return new Response(JSON.stringify({ keys: jwks() }), {
      status: 200, headers: { "content-type": "application/json", "cache-control": cacheControl },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls: () => calls };
}
