import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { commands, parseArguments } from "../src/cli/parse-arguments.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function cli(...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [path.join(root, "src", "cli.js"), ...args], { cwd: root, windowsHide: true }, (error, stdout, stderr) =>
      resolve({ code: error?.code ?? 0, stdout, stderr })
    );
  });
}

for (const [args, message] of [
  [["exceute"], /unknown command "exceute"; did you mean "execute"\?/],
  [["frobnicate"], /unknown command "frobnicate"\. /],
  [["cycle", "--dryrun"], /unknown option "--dryrun"; did you mean "--dry-run"\?/],
  [["cycle", "--dry-run=no"], /--dry-run takes no value/],
  [["cycle", "--config"], /--config needs a value/],
  [["cycle", "--config", "--dry-run"], /--config needs a value/],
  [["cycle", "--dry-run", "--real-run"], /--dry-run and --real-run exclude each other/],
  [["cycle", "now"], /unexpected argument "now"/],
  [["schedule-run", "--dry-run"], /schedule-run does not use --dry-run/],
  [["run", "--report", "finl"], /did you mean "final"\?/],
  [["monitor", "--limit", "many"], /whole number/],
  [["--dry-run"], /a command is missing/]
]) {
  test(`"${args.join(" ")}" is refused`, () => {
    assert.throws(() => parseArguments(args), message);
  });
}

test("every command takes --config behind it, as the container adds it, and the last one counts", () => {
  for (const command of Object.keys(commands)) {
    assert.equal(parseArguments([command, "--config", "a.json", "--config", "/exodia/harness.json"]).configPath, "/exodia/harness.json");
  }
  assert.equal(parseArguments(["cycle", "--config=a=b.json"]).configPath, "a=b.json");
});

test("a mistake on the command line exits with 2 and starts nothing", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "exodia-cli-"));
  const configPath = path.join(directory, "harness.json");
  await writeFile(configPath, await readFile(path.join(root, "config", "harness.config.example.json"), "utf8"));
  const { code, stdout, stderr } = await cli("run", "--config", configPath, "--dryrun");
  assert.equal(code, 2);
  assert.equal(stdout, "");
  assert.match(stderr, /^unknown option "--dryrun"; did you mean "--dry-run"\?.*\n$/);
  assert.equal(existsSync(path.join(directory, "data")), false);
});

test("help and version need no configuration", async () => {
  const [help, bare, version] = await Promise.all([cli("--help"), cli(), cli("--version")]);
  assert.equal(help.code, 0);
  assert.equal(bare.code, 0);
  assert.equal(bare.stdout, help.stdout);
  for (const command of Object.keys(commands)) {
    assert.match(help.stdout, new RegExp(`^  ${command} `, "m"));
  }
  assert.equal(version.stdout.trim(), JSON.parse(await readFile(path.join(root, "package.json"), "utf8")).version);
});

test("what a person can put right is said on one line, without a stack", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "exodia-cli-"));
  const broken = path.join(directory, "broken.json");
  await writeFile(broken, '{\n  "mode": \n}\n');
  for (const [file, message] of [[path.join(directory, "missing.json"), /does not exist/], [broken, /is not valid JSON/]]) {
    const { code, stderr } = await cli("doctor", "--config", file);
    assert.equal(code, 1);
    assert.match(stderr, message);
    assert.equal(stderr.trim().split("\n").length, 1, stderr);
  }
});
