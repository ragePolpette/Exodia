import test from "node:test";
import assert from "node:assert/strict";

import { parseWindowsShimTarget, resolveClaudeCodeLauncher } from "../src/agent-runtime/claude-code-launcher.js";

const npmDirectory = "C:\\Users\\dev\\AppData\\Roaming\\npm";
const modernShim = (target) =>
  [
    "@ECHO off",
    "SETLOCAL",
    "CALL :find_dp0",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    ")",
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*`
  ].join("\r\n");

function fakeFileSystem(files) {
  const entries = new Map(Object.entries(files).map(([name, content]) => [name.toLowerCase(), content]));
  return {
    existsSync: (name) => entries.has(name.toLowerCase()),
    readFileSync: (name) => entries.get(name.toLowerCase())
  };
}

function resolveOnWindows(files, overrides = {}) {
  return resolveClaudeCodeLauncher({
    command: "claude",
    env: { Path: `C:\\Windows;${npmDirectory};C:\\Users\\dev\\.local\\bin` },
    platform: "win32",
    nodePath: "C:\\node\\node.exe",
    fileSystem: fakeFileSystem(files),
    ...overrides
  });
}

test("on Windows claude.exe wins over an npm shim found earlier on PATH", () => {
  const launcher = resolveOnWindows({
    [`${npmDirectory}\\claude.cmd`]: modernShim("node_modules\\@anthropic-ai\\claude-code\\cli.js"),
    [`${npmDirectory}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`]: "",
    "C:\\Users\\dev\\.local\\bin\\claude.exe": ""
  });
  assert.deepEqual(launcher, { command: "C:\\Users\\dev\\.local\\bin\\claude.exe", prefixArgs: [] });
});

test("on Windows the npm shim resolves to its real target, never to the .cmd itself", () => {
  const script = `${npmDirectory}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`;
  assert.deepEqual(
    resolveOnWindows({
      [`${npmDirectory}\\claude.cmd`]: modernShim("node_modules\\@anthropic-ai\\claude-code\\cli.js"),
      [script]: ""
    }),
    { command: "C:\\node\\node.exe", prefixArgs: [script] }
  );

  const binary = `${npmDirectory}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
  assert.deepEqual(
    resolveOnWindows({
      [`${npmDirectory}\\claude.cmd`]: '@"%~dp0\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*',
      [binary]: ""
    }),
    { command: binary, prefixArgs: [] }
  );
});

test("a shim with an unknown layout falls back to the package location or fails with a fix", () => {
  const binary = `${npmDirectory}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
  assert.equal(
    resolveOnWindows({ [`${npmDirectory}\\claude.cmd`]: "@echo custom", [binary]: "" }).command,
    binary
  );
  assert.throws(
    () => resolveOnWindows({ [`${npmDirectory}\\claude.cmd`]: "@echo custom" }),
    /full path of claude\.exe/
  );
});

test("an explicit .cmd path is resolved like the one on PATH", () => {
  const binary = `${npmDirectory}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
  const files = { [`${npmDirectory}\\claude.cmd`]: "@echo custom", [binary]: "" };
  assert.equal(resolveOnWindows(files, { command: `${npmDirectory}\\claude.cmd` }).command, binary);
});

test("shim parsing picks the forwarded program, not the node lookup", () => {
  assert.equal(parseWindowsShimTarget(modernShim("node_modules\\x\\cli.js")), "node_modules\\x\\cli.js");
  assert.equal(parseWindowsShimTarget("nothing here"), "");
});

test("on POSIX the command comes from absolute PATH entries only", () => {
  const options = { env: { PATH: ".:bin:/usr/local/bin" }, platform: "linux", nodePath: "/usr/bin/node" };
  assert.deepEqual(
    resolveClaudeCodeLauncher({ ...options, fileSystem: fakeFileSystem({ "claude": "", "bin/claude": "", "/usr/local/bin/claude": "" }) }),
    { command: "/usr/local/bin/claude", prefixArgs: [] }
  );
  assert.throws(
    () => resolveClaudeCodeLauncher({ ...options, fileSystem: fakeFileSystem({ "claude": "", "bin/claude": "" }) }),
    /not found on PATH/
  );
});

test("relative and missing command paths are refused; scripts run through node", () => {
  const options = { platform: "linux", nodePath: "/usr/bin/node", fileSystem: fakeFileSystem({ "/opt/claude.mjs": "" }) };
  assert.throws(() => resolveClaudeCodeLauncher({ ...options, command: "./claude" }), /absolute path/);
  assert.throws(() => resolveClaudeCodeLauncher({ ...options, command: "/opt/missing" }), /does not exist/);
  assert.deepEqual(resolveClaudeCodeLauncher({ ...options, command: "/opt/claude.mjs" }), {
    command: "/usr/bin/node",
    prefixArgs: ["/opt/claude.mjs"]
  });
});
