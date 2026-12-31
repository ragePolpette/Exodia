import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";

const loopbackNames = new Set(["127.0.0.1", "localhost", "[::1]"]);
const requestTimeoutMs = 10000;

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function digest(value) {
  return createHash("sha256").update(value).digest();
}

function assertAuthorized(request, token) {
  if (!token) {
    throw new HttpError(403, "admin_disabled", "EXODIA_ADMIN_TOKEN is not set");
  }
  // Digests have the same length, so the comparison leaks neither content nor length.
  if (!timingSafeEqual(digest(request.headers.authorization ?? ""), digest(`Bearer ${token}`))) {
    throw new HttpError(401, "unauthorized", "Unauthorized");
  }
}

// A page in a browser can reach loopback under a name of its own (DNS rebinding).
function assertLocalHost(request) {
  const host = `${request.headers.host ?? ""}`.toLowerCase().replace(/:\d+$/, "");
  if (!loopbackNames.has(host)) {
    throw new HttpError(403, "invalid_host", "Invalid host");
  }
}

function send(response, status, body) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    connection: "close"
  });
  response.end(JSON.stringify(body));
}

function readLimit(url) {
  const limit = Number(url.searchParams.get("limit") ?? 20);
  if (!Number.isInteger(limit) || limit < 1) {
    throw new HttpError(400, "invalid_limit", "limit must be a positive whole number");
  }
  return Math.min(limit, 100);
}

/**
 * The loopback HTTP interface. `control` provides health(), status(), items(), runs(limit) and the
 * actions pause(), resume(), cycle() and shutdown(), which return false when they conflict with
 * the current state.
 */
export function createAdminServer({ control, token, onError = () => {} }) {
  const reads = {
    "/admin/status": () => control.status(),
    "/admin/items": () => control.items(),
    "/admin/runs": (url) => control.runs(readLimit(url))
  };
  const actions = {
    "/admin/pause": () => control.pause(),
    "/admin/resume": () => control.resume(),
    "/admin/cycle": () => control.cycle(),
    "/admin/shutdown": () => control.shutdown()
  };

  async function handle(request, response) {
    assertLocalHost(request);
    const url = new URL(request.url, "http://127.0.0.1");
    const isPublic = url.pathname === "/health";
    if (!isPublic && !url.pathname.startsWith("/admin/")) {
      throw new HttpError(404, "not_found", "Not found");
    }
    if (!isPublic) {
      assertAuthorized(request, token);
    }

    const action = Object.hasOwn(actions, url.pathname) ? actions[url.pathname] : null;
    const read = Object.hasOwn(reads, url.pathname) ? reads[url.pathname] : isPublic ? () => control.health() : null;
    if (!action && !read) {
      throw new HttpError(404, "not_found", "Not found");
    }
    if (request.method !== (action ? "POST" : "GET")) {
      throw new HttpError(405, "method_not_allowed", "Method not allowed");
    }

    if (read) {
      send(response, 200, await read(url));
      return;
    }
    if ((await action()) === false) {
      throw new HttpError(409, "conflict", `Not possible while Exodia is ${control.health().state}`);
    }
    send(response, 202, { ok: true, state: control.health().state });
  }

  const server = http.createServer((request, response) => {
    // Nothing here reads a body.
    request.resume();
    handle(request, response).catch((error) => {
      if (!(error instanceof HttpError)) {
        onError(error);
      }
      const known = error instanceof HttpError ? error : new HttpError(500, "internal_error", "Internal error");
      send(response, known.status, { error: { code: known.code, message: known.message } });
    });
  });
  server.requestTimeout = requestTimeoutMs;
  server.headersTimeout = requestTimeoutMs;
  return server;
}
