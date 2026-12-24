import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import { publicFetch, publicLookup } from "../src/briefings/transport.js";

// Intent: the captain chose that a model-named feed's connection is bound to verified public addresses at setup and at every recurring read
// through one shared transport (TUBE-188 review round 2, finder-feed-public-transport). The address checked is the address connected to.

const answer = (addresses: { address: string; family: number }[]) => (_host: string, _options: { all: true }, done: (err: null, a: typeof addresses) => void) => done(null, addresses);
const lookedUp = (resolve: ReturnType<typeof answer>, all = true) =>
  new Promise<{ err: unknown; address: unknown }>((done) => publicLookup(resolve as never)("feed.example.net", { all }, (err, address) => done({ err, address })));

test("a name that answers with any private address is refused, even beside a public one (rebinding)", async () => {
  const mixed = await lookedUp(answer([{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.7", family: 4 }]));
  assert.match(String((mixed.err as Error).message), /private or loopback/);
  const loopback = await lookedUp(answer([{ address: "::1", family: 6 }]), false);
  assert.match(String((loopback.err as Error).message), /private or loopback/);
});

test("a name that answers only public addresses connects to what was checked", async () => {
  const one = await lookedUp(answer([{ address: "93.184.216.34", family: 4 }]), false);
  assert.equal(one.err, null);
  assert.equal(one.address, "93.184.216.34");
});

test("the transport makes no connection to a local listener, by name or by literal address", async () => {
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  try {
    await assert.rejects(publicFetch(`https://localhost:${port}/feed`), /private or loopback/);
    await assert.rejects(publicFetch(`https://127.0.0.1:${port}/feed`), /private or loopback/);
    await assert.rejects(publicFetch(`http://example.net/feed`), /only https/);
    assert.equal(connections, 0);
  } finally {
    server.close();
  }
});
