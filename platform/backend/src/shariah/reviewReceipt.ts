import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { config } from "../config";

// Auth-disabled local installations have no session signing key. Receipts there
// require a new preview after restart, rather than being publicly forgeable.
const localKey = randomBytes(32);
const TTL_MS = 30 * 60 * 1000;

function mac(operator: string, document: unknown, expires: number): Buffer {
  return createHmac("sha256", config.sessionSecret || localKey)
    .update(JSON.stringify(["shariah:legacy-preview:v1", operator, expires, document])).digest();
}

export function issueReviewReceipt(operator: string, document: unknown): string {
  const expires = Date.now() + TTL_MS;
  return `${expires}.${mac(operator, document, expires).toString("hex")}`;
}

export function matchesReviewReceipt(receipt: unknown, operator: string, document: unknown): boolean {
  if (typeof receipt !== "string") return false;
  const match = /^(\d{13})\.([a-f0-9]{64})$/.exec(receipt);
  if (!match) return false;
  const expires = Number(match[1]);
  return expires >= Date.now() && timingSafeEqual(Buffer.from(match[2]!, "hex"), mac(operator, document, expires));
}

/** When the preview behind a (matching) receipt was issued, in epoch ms. */
export function reviewReceiptIssuedAt(receipt: string): number {
  return Number(receipt.slice(0, 13)) - TTL_MS;
}
