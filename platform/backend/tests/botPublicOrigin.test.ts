/**
 * BOTUNIFY-01: BOT_PUBLIC_ORIGIN (where the Bot-origin enrollment page lives)
 * may be plain HTTP only on a loopback host, so local operation works; any
 * other host must be HTTPS. Malformed values fail startup.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseBotPublicOrigin } from "../src/config";

test("unset is not configured", () => {
  assert.equal(parseBotPublicOrigin(undefined), "");
  assert.equal(parseBotPublicOrigin("  "), "");
});

test("https anywhere; http only for localhost, 127.0.0.1 and ::1", () => {
  assert.equal(parseBotPublicOrigin("https://bot.example.com"), "https://bot.example.com");
  assert.equal(parseBotPublicOrigin("https://bot.example.com/"), "https://bot.example.com");
  assert.equal(parseBotPublicOrigin("http://localhost:5180"), "http://localhost:5180");
  assert.equal(parseBotPublicOrigin("http://127.0.0.1:5180"), "http://127.0.0.1:5180");
  assert.equal(parseBotPublicOrigin("http://[::1]:5180"), "http://[::1]:5180");
  for (const bad of ["http://bot.example.com", "http://localhost.evil.test", "http://127.0.0.2:5180",
    "http://192.168.1.10:5180", "ftp://localhost", "https://u:p@bot.example.com", "https://bot.example.com/enroll",
    "https://bot.example.com?x=1", "https://bot.example.com#f", "not a url"]) {
    assert.throws(() => parseBotPublicOrigin(bad), /BOT_PUBLIC_ORIGIN/, bad);
  }
});
