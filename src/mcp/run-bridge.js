#!/usr/bin/env node

import path from "node:path";
import process from "node:process";

import { handleBridgeRequest, McpToolError } from "./bridge-core.js";

function readJsonFromStdin() {
  return new Promise((resolve, reject) => {
    let buffer = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buffer += chunk;
    });
    process.stdin.on("end", () => {
      try {
        resolve(JSON.parse(buffer));
      } catch (error) {
        reject(error);
      }
    });
    process.stdin.on("error", reject);
  });
}

function parseArgs(argv) {
  const options = {
    registryFile: path.resolve(process.cwd(), "config", "codex.mcp.reference.toml")
  };

  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--registry" && argv[index + 1]) {
      options.registryFile = path.resolve(process.cwd(), argv[index + 1]);
      index += 1;
    }
  }

  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const request = await readJsonFromStdin();
  const response = await handleBridgeRequest({
    ...options,
    request
  });
  process.stdout.write(JSON.stringify(response));
}

function describeError(error) {
  if (error instanceof McpToolError) {
    return { type: "tool", code: error.code, message: error.message };
  }

  const cause = error?.cause?.code ? ` (${error.cause.code})` : "";
  const code = /^GIT_/.test(error?.code) ? error.code : "";
  return { type: "bridge", code, message: `${error?.message ?? error}${cause}` };
}

main().catch((error) => {
  // One JSON line: the calling process rebuilds the error from it, so a tool failure keeps its code.
  process.stderr.write(`${JSON.stringify({ error: describeError(error) })}\n`);
  process.exitCode = 1;
});
