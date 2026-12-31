#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { handleBridgeRequest, McpToolError, parseServerRegistryToml } from "./bridge-core.js";
import { bridgeCredentialVariables, createBridgeEnv, hideBridgeCredentials, hideSecretsInAnswer, takeBridgeCredentials } from "../security/bridge-credentials.js";
import { listCredentialVariables } from "./tool-call.js";
import { McpUnavailableError } from "./service-outage.js";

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

/** Git, its hooks and local servers are started from here: they must not inherit any credential. */
async function takeRegistryCredentials(registryFile) {
  const registry = parseServerRegistryToml(await readFile(registryFile, "utf8"));
  takeBridgeCredentials(process.env, [
    ...bridgeCredentialVariables,
    ...Object.values(registry).flatMap(listCredentialVariables)
  ]);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  await takeRegistryCredentials(options.registryFile);
  const request = await readJsonFromStdin();
  const response = await handleBridgeRequest({
    ...options,
    request,
    processEnv: createBridgeEnv()
  });
  // Then the end, at once: a request the server never answered would keep the process alive.
  process.stdout.write(hideSecretsInAnswer(JSON.stringify(response)), () => process.exit(0));
}

function describeError(error) {
  if (error instanceof McpToolError) {
    return { type: "tool", code: error.code, message: error.message };
  }

  if (error instanceof McpUnavailableError) {
    return { type: "unavailable", code: error.code, message: error.message };
  }

  const cause = error?.cause?.code ? ` (${error.cause.code})` : "";
  const code = /^GIT_/.test(error?.code) ? error.code : "";
  return { type: "bridge", code, message: `${error?.message ?? error}${cause}` };
}

main().catch((error) => {
  // One JSON line: the calling process rebuilds the error from it, so a tool failure keeps its code.
  process.stderr.write(`${hideBridgeCredentials(JSON.stringify({ error: describeError(error) }))}\n`, () => process.exit(1));
});
