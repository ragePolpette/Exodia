import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import { createProxy, parseAllowedHosts } from "../deploy/container/proxy.js";

async function listen(server, t) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return server.address().port;
}

async function startProxy(t, allowedHosts) {
  const lines = [];
  const proxy = createProxy({ allowed: parseAllowedHosts(allowedHosts), log: (line) => lines.push(JSON.parse(line)) });
  t.after(() => proxy.closeAllConnections());
  return { port: await listen(proxy, t), lines };
}

/** Sends one CONNECT with the first bytes of the conversation, returns everything that comes back. */
async function connect(port, target, payload = "") {
  const socket = net.connect(port, "127.0.0.1");
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n${payload}`);
  let answer = "";
  for await (const chunk of socket) {
    answer += chunk;
    if (payload && answer.endsWith(`echo ${payload}`)) {
      break;
    }
  }
  return answer;
}

test("the list of hosts takes exact names only", () => {
  assert.deepEqual([...parseAllowedHosts("API.example.com, git.example.com:8443")], ["api.example.com:443", "git.example.com:8443"]);
  for (const entry of ["*.example.com", "https://example.com", "example.com/path", ".example.com", ""]) {
    assert.throws(() => parseAllowedHosts(entry), /ALLOWED_HOSTS/, entry);
  }
});

test("an allowed host is connected, in both directions", async (t) => {
  const upstream = net.createServer((socket) => socket.on("error", () => {}).on("data", (chunk) => socket.write(`echo ${chunk}`)));
  const upstreamPort = await listen(upstream, t);
  const { port, lines } = await startProxy(t, `localhost:${upstreamPort}`);

  assert.match(await connect(port, `LOCALHOST:${upstreamPort}`, "hello"), /^HTTP\/1\.1 200 .*\r\n\r\necho hello$/s);
  assert.deepEqual(lines.map(({ decision, target }) => [decision, target]), [["opened", `localhost:${upstreamPort}`]]);
});

test("every other host, port, address and spelling is refused and logged, and nothing is connected", async (t) => {
  let connections = 0;
  const upstreamPort = await listen(net.createServer((socket) => {
    connections += 1;
    socket.destroy();
  }), t);
  const { port, lines } = await startProxy(t, `localhost:${upstreamPort} api.example.com`);
  const targets = [
    `127.0.0.1:${upstreamPort}`,
    `localhost.:${upstreamPort}`,
    `[::1]:${upstreamPort}`,
    `api.example.com:${upstreamPort}`,
    `evil.example.com:443`,
    `api.example.com.evil.example:443`,
    `api.example.com@evil.example:443`,
    "localhost"
  ];

  for (const target of targets) {
    assert.match(await connect(port, target), /^HTTP\/1\.1 (403|400) /, target);
  }
  assert.equal(connections, 0);
  assert.ok(lines.every(({ decision }) => decision === "refused"));
  assert.ok(lines.some(({ target }) => target === "evil.example.com:443"));
});

test("a request without encryption is refused, also to an allowed host", async (t) => {
  let requests = 0;
  const upstreamPort = await listen(http.createServer((_request, response) => {
    requests += 1;
    response.end();
  }), t);
  const { port } = await startProxy(t, `localhost:${upstreamPort}`);

  const request = http.get({ host: "127.0.0.1", port, path: `http://localhost:${upstreamPort}/`, agent: false });
  const [response] = await once(request, "response");
  response.resume();
  assert.equal(response.statusCode, 403);
  assert.equal(requests, 0);
});

test("a host that does not answer is an error for the client and leaves the proxy running", async (t) => {
  const closed = net.createServer();
  const closedPort = await listen(closed, t);
  closed.close();
  const { port } = await startProxy(t, `localhost:${closedPort}`);

  assert.match(await connect(port, `localhost:${closedPort}`), /^HTTP\/1\.1 502 /);
  assert.match(await connect(port, "evil.example.com:443"), /^HTTP\/1\.1 403 /);
});
