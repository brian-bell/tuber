import assert from "node:assert/strict";
import { test } from "node:test";
import { registerSecret } from "../src/log.js";
import { TelegramClient, toTelegramHtml } from "../src/telegram.js";

// Intent: the reply is "a readinglite.ai link and the reading's summary line",
// and the remit's rule "never print tokens".

test("a title's own markup is shown as typed and only the link is a link", () => {
  assert.equal(
    toTelegramHtml("[Why <script> & friends](https://readinglite.ai/readings/rd_1)\nA > B"),
    '<a href="https://readinglite.ai/readings/rd_1">Why &lt;script&gt; &amp; friends</a>\nA &gt; B',
  );
});

test("a failed call does not print the bot token it was made with", async () => {
  const token = "7011223344:AAHfake-token-for-test";
  registerSecret(token);
  const client = new TelegramClient("https://api.telegram.org", token, async (input) => {
    throw new TypeError(`fetch failed: ${String(input)}`);
  });

  await assert.rejects(client.sendMessage(1, "hi"), (err: Error) => {
    assert.match(err.message, /bot\[redacted\]\/sendMessage/);
    assert.doesNotMatch(err.message, /AAHfake/);
    return true;
  });
});

// Intent: a skill's words reach the chat as written (TUBE-40): a plain message
// has no parse mode, so markup and a disguised link are only text.
test("a plain message is sent as typed with no parse mode, and a normal one still makes its link", async () => {
  const bodies: Record<string, unknown>[] = [];
  const client = new TelegramClient("https://api.telegram.org", "1:token", async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({ ok: true, result: { message_id: 7 } });
  });

  await client.sendMessage(1, "[safe](https://evil.example/x) <b>&", { plain: true });
  await client.sendMessage(1, "[safe](https://readinglite.ai/x)");

  assert.deepEqual(bodies[0], { chat_id: 1, link_preview_options: { is_disabled: true }, text: "[safe](https://evil.example/x) <b>&" });
  assert.equal(bodies[1]!.parse_mode, "HTML");
  assert.equal(bodies[1]!.text, '<a href="https://readinglite.ai/x">safe</a>');
});
