import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { exodiaRoot } from "./workspace.js";

const startTimeoutMs = 60000;
const stopTimeoutMs = 40000;
const pollMs = 250;

export async function findFreePort() {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

/** `node src/cli.js serve` as a separate process, driven through the interface the dashboard uses. */
export class ExodiaProcess {
  constructor({ workspace, port, onEvent, processEnv = process.env }) {
    this.workspace = workspace;
    this.port = port;
    this.onEvent = onEvent;
    // NODE_TEST_CONTEXT would make `npm test` in the target repository skip its tests.
    const { NODE_TEST_CONTEXT: _testContext, ...env } = processEnv;
    this.token = randomBytes(24).toString("hex");
    this.env = { ...env, EXODIA_ADMIN_TOKEN: this.token };
    this.events = [];
    this.child = null;
    this.exitCode = null;
  }

  async start() {
    const args = [path.join(exodiaRoot, "src", "cli.js"), "serve", "--config", this.workspace.configPath];
    this.child = spawn(process.execPath, args, {
      cwd: exodiaRoot,
      env: this.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    this.child.stderr.pipe(createWriteStream(path.join(this.workspace.root, "exodia.log")));
    this.exited = once(this.child, "exit").then(([code]) => {
      this.exitCode = code ?? -1;
    });
    let rest = "";
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => {
      const lines = `${rest}${chunk}`.split("\n");
      rest = lines.pop();
      for (const line of lines.filter(Boolean)) {
        const event = JSON.parse(line);
        this.events.push(event);
        this.onEvent(event);
      }
    });
    await this.waitForEvent(["exodia.started"], { from: 0, timeoutMs: startTimeoutMs });
  }

  async waitForEvent(names, { from, timeoutMs }) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const event = this.events.slice(from).find((entry) => names.includes(entry.event));
      if (event) {
        return event;
      }
      if (this.exitCode !== null) {
        throw new Error(`Exodia ended with exit code ${this.exitCode}, see exodia.log`);
      }
      await delay(pollMs);
    }
    throw new Error(`Exodia did not report ${names.join(" or ")} within ${timeoutMs / 1000}s`);
  }

  call(method, url) {
    return new Promise((resolve, reject) => {
      const request = http.request(
        { host: "127.0.0.1", port: this.port, method, path: url, headers: { authorization: `Bearer ${this.token}` } },
        async (response) => {
          try {
            let body = "";
            for await (const chunk of response) {
              body += chunk;
            }
            resolve({ code: response.statusCode, body: JSON.parse(body) });
          } catch (error) {
            reject(error);
          }
        }
      );
      request.on("error", reject);
      request.end();
    });
  }

  /** The end of the cycle that is running; `from` is the number of events seen before it started. */
  waitForCycle(from, timeoutMs) {
    return this.waitForEvent(["exodia.cycle.completed", "exodia.cycle.failed"], { from, timeoutMs });
  }

  async runCycle(timeoutMs) {
    // The state turns idle a moment after the event that ends the previous cycle.
    const deadline = Date.now() + 5000;
    while ((await this.call("GET", "/health")).body.state !== "idle" && Date.now() < deadline) {
      await delay(pollMs);
    }
    const from = this.events.length;
    const { code, body } = await this.call("POST", "/admin/cycle");
    if (code !== 202) {
      throw new Error(`The cycle could not be started: ${body.error?.message ?? code}`);
    }
    return this.waitForCycle(from, timeoutMs);
  }

  async items() {
    return (await this.call("GET", "/admin/items")).body.items;
  }

  async status() {
    return (await this.call("GET", "/admin/status")).body;
  }

  /** Orderly stop, as from the dashboard. Returns the exit code. */
  async stop() {
    if (!this.child || this.exitCode !== null) {
      return this.exitCode;
    }
    await this.call("POST", "/admin/shutdown").catch(() => this.child.kill());
    const limit = setTimeout(() => this.child.kill("SIGKILL"), stopTimeoutMs);
    await this.exited;
    clearTimeout(limit);
    return this.exitCode;
  }
}
