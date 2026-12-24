import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { GmailClient } from "../src/gmail.js";
import { GoogleAuth, signIn } from "../src/google.js";

// Intent: the agent's spec, "Gmail API with gmail.modify ... your sign-in" and
// "Remove INBOX and UNREAD", with one Google sign-in that also covers the
// YouTube playlist (youtube.force-ssl) and the morning digest's two read-only calendar permissions (calendar.events.readonly and
// calendar.calendarlist.readonly).

const SCOPES =
  "https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/youtube.force-ssl https://www.googleapis.com/auth/calendar.events.readonly https://www.googleapis.com/auth/calendar.calendarlist.readonly";
const client = { clientId: "123-abc.apps.googleusercontent.com", clientSecret: "GOCSPX-test-000000" };

// Signs in as a browser on another computer does: by pasting the address it ended on.
async function pasted(granted: string) {
  const input = new PassThrough();
  const prompt = new PassThrough();
  const forms: URLSearchParams[] = [];
  let shown = "";
  let asked: URL | undefined;
  prompt.on("data", (chunk) => {
    shown += chunk;
    const address = /https:\/\/accounts\.google\.com\S+/.exec(shown)?.[0];
    if (address && !asked) {
      asked = new URL(address);
      const back = new URL(asked.searchParams.get("redirect_uri")!);
      back.search = new URLSearchParams({ code: "4/0AfJohXn", state: asked.searchParams.get("state")! }).toString();
      input.write(`${back}\n`);
    }
  });
  const send = (async (_url: string, init: RequestInit) => {
    forms.push(new URLSearchParams(String(init.body)));
    return Response.json({ access_token: "ya29.access", refresh_token: "1//refresh", expires_in: 3599, scope: granted });
  }) as typeof fetch;
  const token = signIn(client, { input, prompt, send });
  return { token, asked: () => asked!, forms, shown: () => shown };
}

test("sign-in asks for both permissions and returns the lasting token without showing it", async () => {
  const { token, asked, forms, shown } = await pasted(SCOPES);

  assert.equal(await token, "1//refresh");
  assert.equal(asked().searchParams.get("scope"), SCOPES);
  assert.equal(asked().searchParams.get("access_type"), "offline");
  assert.equal(forms[0]!.get("code"), "4/0AfJohXn");
  assert.ok(forms[0]!.get("code_verifier"));
  assert.doesNotMatch(shown(), /1\/\/refresh/);
});

test("a sign-in with a permission unticked is refused", async () => {
  const { token } = await pasted("https://www.googleapis.com/auth/gmail.modify");

  await assert.rejects(token, /allow all of them/);
});

// Intent: setup's own words, "Enter skips what you do not have": the sign-in step
// can be left, as the Telegram step can, so the rest of setup still runs.
test("typing s leaves the sign-in without one", async () => {
  const input = new PassThrough();
  const token = signIn(client, { input, prompt: new PassThrough(), send: (async () => Response.error()) as typeof fetch });
  setTimeout(() => input.write("s\n"), 20);

  await assert.rejects(token, /skipped/);
});

function api(answer: (url: URL, init: RequestInit) => Response) {
  const calls: string[] = [];
  const send = (async (url: string, init: RequestInit) => {
    const address = new URL(url);
    calls.push(`${init.method} ${address.pathname}${init.body ? ` ${init.body}` : ""}`);
    if (address.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "ya29.access", expires_in: 3599 });
    return answer(address, init);
  }) as typeof fetch;
  const auth = new GoogleAuth({ ...client, refreshToken: "1//refresh" }, send);
  return { calls, gmail: new GmailClient(auth) };
}

test("archiving takes the inbox and unread labels off and nothing else", async () => {
  const { calls, gmail } = api(() => Response.json({ id: "18f" }));

  await gmail.archive("18f");
  await gmail.archive("190");

  assert.deepEqual(calls.slice(1), [
    'POST /gmail/v1/users/me/messages/18f/modify {"removeLabelIds":["INBOX","UNREAD"]}',
    'POST /gmail/v1/users/me/messages/190/modify {"removeLabelIds":["INBOX","UNREAD"]}',
  ]);
  // One token serves both.
  assert.equal(calls.length, 3);
});

test("a body Gmail leaves out of the message is fetched", async () => {
  const { gmail } = api((url) =>
    url.pathname.endsWith("/attachments/att1")
      ? Response.json({ data: "PHA-SGVsbG88L3A-" })
      : Response.json({ id: "18f", payload: { mimeType: "text/html", body: { attachmentId: "att1", size: 90_000 } } }),
  );

  assert.equal((await gmail.message("18f")).payload!.body!.data, "PHA-SGVsbG88L3A-");
});

test("a lapsed sign-in says how to renew it", async () => {
  const send = (async () => Response.json({ error: "invalid_grant" }, { status: 400 })) as typeof fetch;
  const gmail = new GmailClient(new GoogleAuth({ ...client, refreshToken: "1//old" }, send));

  await assert.rejects(gmail.address(), /the Google sign-in no longer works; run the setup script again/);
});
