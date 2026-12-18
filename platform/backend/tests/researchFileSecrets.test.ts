/**
 * OWNER17:SHARE-01 review M3 / L1: what the research file treats as a
 * credential. Each shape below is one the independent review probed.
 * FIXTURES ONLY: every "secret" here is made up for the test.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { credentialInText, secretLikeLines } from "../src/research/researchFile";

const line = (code: string): number[] => secretLikeLines(code);

test("credential links and tokens are caught anywhere, comments and URLs included (M3a)", () => {
  assert.deepEqual(line('webhook = "https://hooks.slack.com/services/T0/B0/abcdefghijklmnopqrstuvwx"'), [1], "Slack webhook");
  assert.deepEqual(line('url = input.string("https://x.net/hook?token=abcdefghijklmnop1234")'), [1], "query token");
  assert.deepEqual(line('k = "sk_live_51Habcdefghijklmnop"'), [1], "unnamed key with a known prefix");
  assert.deepEqual(line('t = "123456789:AAHabcdefghijklmnopqrstuvwxyz012345"'), [1], "Telegram bot token");
  assert.deepEqual(line("// alert to https://discord.com/api/webhooks/123/abcdefghijkl"), [1], "a webhook in a comment");
  assert.deepEqual(line('u = "https://bob:hunter22@example.net/feed"'), [1], "user:password in a link");
  assert.equal(credentialInText("https://maker.ifttt.com/trigger/buy/with/key/abcdefghij123"), "a private webhook address");
  assert.equal(credentialInText("https://x.net/a?apikey=abcdefgh1234"), "a link whose query carries a token or key");
});

test("a key-shaped value given to a secret-named identifier or input is caught; placeholders are not", () => {
  assert.deepEqual(line('string ALERT_SECRET = input.string("q7Hk2Lm9Pz4Rt8Vw1Xy5Bn3Cd6Fg0Js2", "secret")'), [1]);
  assert.deepEqual(line('botId = input.string("a1b2c3d4-e5f6-4711-8899-aabbccddeeff", "[Custom bot] bot_uuid")'), [1], "secret-named title");
  assert.deepEqual(line('string ALERT_SECRET = input.string("REPLACE_ME", "secret")'), []);
  assert.deepEqual(line('if ALERT_SECRET == "REPLACE_ME" or str.length(ALERT_SECRET) < 32'), []);
});

test("words that only mention a secret are not refused (L1 false positives)", () => {
  assert.deepEqual(line('alert("webhook_long_entry_signal_v2")'), [], "an alert id");
  assert.deepEqual(line('tokenSym = input.symbol("BINANCE:BTCUSDT.P")'), [], "a ticker input");
  assert.deepEqual(line('secretSauce = input.string("ExponentialMovingAverage")'), [], "a plain word");
  assert.deepEqual(line('// 1) 3Commas → copy webhook + JSON "secret" + "bot_uuid".'), [], "instructions in a comment");
  assert.deepEqual(line('plot(close, title = "https://www.tradingview.com/script/abc123")'), [], "an ordinary link");
  assert.equal(credentialInText("Backtest · MA + R:R · BTCUSDT 1h · 2026-01-01 to 2026-06-01"), null);
});
