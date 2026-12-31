// Plays mcp-remote when nobody is signed in, with the messages of version 0.19.0.
// Usage: fake-mcp-remote.mjs <log file> <no-device-grant|device-grant|silent> mcp-remote@<version> <url> [flags]
import { appendFileSync } from "node:fs";

const [logFile, mode, ...args] = process.argv.slice(2);
appendFileSync(logFile, `${JSON.stringify(args)}\n`);
if (mode !== "silent") {
  if (!args.includes("--device-code")) {
    console.error("[1] \nPlease authorize this client by visiting:\nhttps://auth.example.invalid/authorize?client_id=1\n");
  } else if (mode === "device-grant") {
    console.error("[1] To authorize this client, visit:\n[1]   https://auth.example.invalid/activate\n[1] Waiting for approval...");
  } else {
    console.error("[1] Fatal error: Error: --device-code was passed but the authorization server does not offer the device grant.");
    process.exit(1);
  }
}
setInterval(() => {}, 1000);
