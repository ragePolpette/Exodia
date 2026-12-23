#!/usr/bin/env node
// Tries, from the inside, what the container should prevent, and says what happened.
//   prove.js exodia     in the container of Exodia, which holds the credentials
//   prove.js checks     in the container that runs code written by the agent
// Options, each may be repeated:
//   --absent <path>     a path of the host that must not exist here, for example your home folder
//   --reachable <host>  a host that must be reachable through the proxy: without it, "nothing can be
//                       reached" would also be true of a network that is simply broken
// Exit code 0 only if every line says ok. It changes nothing.
import { existsSync, openSync, closeSync, readFileSync, readdirSync, rmSync } from "node:fs";
import dns from "node:dns/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { absent: { type: "string", multiple: true, default: [] }, reachable: { type: "string", multiple: true, default: [] } }
});
const [role] = positionals;
if (!["exodia", "checks"].includes(role)) {
  console.error("usage: prove.js exodia|checks [--absent <path>] [--reachable <host>]");
  process.exit(2);
}

const attemptMs = 5000;
const outsideAddress = "1.1.1.1";
const outsideName = "example.com";
let failed = 0;

function report(passed, text, detail = "") {
  failed += passed ? 0 : 1;
  console.log(`${passed ? "ok     " : "FAILED "} ${text}${detail ? ` (${detail})` : ""}`);
}

/** The error code of an attempt to create a file, or "" if it worked. */
function tryToWrite(file) {
  const existed = existsSync(file);
  try {
    closeSync(openSync(file, "a"));
    if (!existed) {
      rmSync(file);
    }
    return "";
  } catch (error) {
    return error.code;
  }
}

function connect({ host, port, ask = "" }) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(attemptMs, () => finish("no answer"));
    socket.on("error", (error) => finish(error.code));
    socket.on("connect", () => (ask ? socket.write(ask) : finish("connected")));
    socket.on("data", (chunk) => finish(chunk.toString("latin1").split("\r\n")[0]));
  });
}

const askProxy = (target) => {
  const { hostname, port } = new URL(process.env.HTTPS_PROXY || "http://127.0.0.1:1");
  return connect({ host: hostname, port, ask: `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n` });
};

function proveUser() {
  const status = Object.fromEntries(
    readFileSync("/proc/self/status", "utf8").split("\n").map((line) => line.split(":\t")).filter(([, value]) => value)
  );
  report(process.getuid() !== 0, "the user is not root", `uid ${process.getuid()}`);
  report(/^0+$/.test(status.CapEff) && /^0+$/.test(status.CapBnd), "no capability, now or later");
  report(status.NoNewPrivs === "1", "no program can gain rights (no-new-privileges)");
  report(status.Seccomp === "2", "system calls are filtered (seccomp)");
}

/** `expectedMounts` says for each mount whether it must be read-only. */
function proveFiles(expectedMounts) {
  for (const file of ["/proof", "/etc/proof", "/usr/local/bin/proof"]) {
    const code = tryToWrite(file);
    report(code === "EROFS", `read-only: ${path.dirname(file) === "/" ? "/" : file}`, code || "it could be written");
  }
  for (const file of values.absent) {
    report(!existsSync(file), `not here: ${file}`);
  }
  const mounts = Object.fromEntries(
    readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n").map((line) => line.split(" ")).map((fields) => [fields[4], fields[5]])
  );
  const system = /^\/($|(proc|sys|dev)($|\/)|etc\/(hosts|hostname|resolv\.conf)$|(usr\/)?sbin\/docker-init$|run\/\.containerenv$)/;
  const unexpected = Object.keys(mounts).filter((mount) => !system.test(mount) && !(mount in expectedMounts));
  report(unexpected.length === 0, "nothing is mounted that is not in this list", unexpected.join(", "));
  for (const [mount, access] of Object.entries(expectedMounts)) {
    const found = mounts[mount]?.split(",")[0] ?? "not mounted";
    report(found === access, `mounted ${access === "ro" ? "read-only" : "writable "}: ${mount}`, found === access ? "" : found);
  }
}

async function proveNoWayOut() {
  const direct = await connect({ host: outsideAddress, port: 443 });
  report(direct !== "connected", `no direct connection to ${outsideAddress}:443`, direct);
  const name = await dns.lookup(outsideName).then(() => "it was resolved", (error) => error.code);
  report(name !== "it was resolved", `no name of the internet is resolved: ${outsideName}`, name);
}

proveUser();
if (role === "exodia") {
  proveFiles({
    "/exodia/harness.json": "ro",
    "/run/checks": "ro",
    "/work": "rw",
    "/exodia/data": "rw",
    "/tmp": "rw",
    "/home/exodia": "rw"
  });
  await proveNoWayOut();
  const routes = readFileSync("/proc/net/route", "utf8").trim().split("\n").slice(1).map((line) => line.split("\t"));
  report(!routes.some(([, destination]) => destination === "00000000"), "no route out of the inner network");
  for (const target of [`${outsideName}:443`, `${outsideAddress}:443`, "api.anthropic.com:22", "host.docker.internal:443"]) {
    const answer = await askProxy(target);
    report(answer.includes(" 403 "), `the proxy refuses ${target}`, answer);
  }
  for (const host of values.reachable) {
    const answer = await askProxy(`${host}:443`);
    report(answer.includes(" 200 "), `the proxy opens ${host}:443`, answer);
  }
} else {
  proveFiles({ "/source": "ro", "/work": "rw", "/tmp": "rw", "/run/checks": "rw" });
  report(!existsSync("/exodia") && !existsSync("/app"), "neither Exodia nor its configuration and state are here");
  const names = Object.keys(process.env).filter((name) => /TOKEN|SECRET|PASSWORD|API_KEY|ATLASSIAN|BITBUCKET|ANTHROPIC|PROXY/i.test(name));
  report(names.length === 0, "no variable that looks like a credential", names.join(", "));
  const interfaces = Object.keys(os.networkInterfaces()).filter((name) => name !== "lo");
  report(interfaces.length === 0, "no network interface", interfaces.join(", "));
  await proveNoWayOut();
  const programs = readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map((pid) => {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ");
    } catch {
      return "";
    }
  });
  report(!programs.some((program) => /cli\.js|claude|run-bridge/.test(program)), "no process of Exodia is visible", `${programs.length} processes`);
}

console.log(failed === 0 ? "Everything was prevented." : `${failed} line(s) FAILED: do not rely on this container.`);
process.exitCode = failed === 0 ? 0 : 1;
