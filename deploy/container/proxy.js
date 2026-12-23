#!/usr/bin/env node
// The only way out of the container of Exodia. It opens encrypted connections (CONNECT) to the hosts
// in ALLOWED_HOSTS and to nothing else. It cannot see what goes through them.
//   ALLOWED_HOSTS   "api.example.com other.example.com:8443"   exact names, port 443 unless given
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const connectTimeoutMs = 15000;
const entryPattern = /^([a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::([0-9]{1,5}))?$/;

/** "Host" and "host:443" are the same entry. Wildcards and addresses with a path are errors, not guesses. */
export function parseAllowedHosts(text = "") {
  const entries = `${text}`.toLowerCase().split(/[\s,]+/).filter(Boolean);
  if (entries.length === 0) {
    throw new Error("ALLOWED_HOSTS is empty: nothing would be reachable");
  }
  return new Set(
    entries.map((entry) => {
      const [, host, port = "443"] = entryPattern.exec(entry) ?? [];
      if (!host) {
        throw new Error(`ALLOWED_HOSTS: "${entry}" is not a host name; wildcards are not supported`);
      }
      return `${host}:${port}`;
    })
  );
}

/** One line per decision, on standard output: the list of what was refused is worth reading. */
export function createProxy({ allowed, log = console.log }) {
  const answer = (decision, target) =>
    log(JSON.stringify({ ts: new Date().toISOString(), decision, target: `${target}`.slice(0, 200) }));

  // Everything that is not CONNECT: a plain http request is never passed on.
  const server = http.createServer((request, response) => {
    answer("refused", `${request.method} ${request.url}`);
    response.writeHead(403, { "content-type": "text/plain", connection: "close" }).end("only CONNECT to allowed hosts\n");
  });

  server.on("connect", (request, client, head) => {
    client.on("error", () => client.destroy());
    const target = `${request.url}`.toLowerCase();
    if (!allowed.has(target)) {
      answer("refused", target);
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }

    const separator = target.lastIndexOf(":");
    const upstream = net.connect({ host: target.slice(0, separator), port: Number(target.slice(separator + 1)) });
    let open = false;
    upstream.setTimeout(connectTimeoutMs, () => upstream.destroy(new Error("no answer")));
    upstream.on("connect", () => {
      open = true;
      upstream.setTimeout(0);
      answer("opened", target);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    upstream.on("error", (error) => {
      answer(`failed: ${error.code ?? error.message}`, target);
      if (open) {
        client.destroy();
      } else {
        client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      }
    });
    upstream.on("close", () => client.destroySoon());
    client.on("close", () => upstream.destroy());
  });
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const allowed = parseAllowedHosts(process.env.ALLOWED_HOSTS);
  createProxy({ allowed }).listen(3128, () => console.log(`allowed: ${[...allowed].join(" ")}`));
}
