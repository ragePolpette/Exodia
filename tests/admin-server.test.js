import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";

import { createAdminServer } from "../src/serve/admin-server.js";

const token = "test-admin-key";

async function start(t, { state = "idle", adminToken = token, conflict = false } = {}) {
  const actions = [];
  const act = (name) => () => {
    actions.push(name);
    return conflict ? false : undefined;
  };
  const errors = [];
  const server = createAdminServer({
    token: adminToken,
    onError: (error) => errors.push(error.message),
    control: {
      health: () => ({ status: "ok", server: "exodia", version: "1", state, dryRun: true }),
      status: () => {
        throw new Error("details that must stay here");
      },
      items: () => ({ items: [] }),
      runs: (limit) => ({ runs: [], limit }),
      pause: act("pause"),
      resume: act("resume"),
      cycle: act("cycle"),
      shutdown: act("shutdown")
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = server.address();

  const request = (method, path, headers = {}) =>
    new Promise((resolve, reject) => {
      http
        .request({ host: "127.0.0.1", port, method, path, headers }, async (response) => {
          let body = "";
          for await (const chunk of response) {
            body += chunk;
          }
          resolve({ status: response.statusCode, headers: response.headers, body: JSON.parse(body) });
        })
        .on("error", reject)
        .end();
    });
  return { actions, errors, request, admin: (method, path) => request(method, path, { authorization: `Bearer ${token}` }) };
}

test("health is public, everything under /admin needs the key", async (t) => {
  const { request, admin, actions } = await start(t);

  const health = await request("GET", "/health");
  assert.deepEqual(health.body, { status: "ok", server: "exodia", version: "1", state: "idle", dryRun: true });
  assert.equal(health.headers["access-control-allow-origin"], undefined);
  assert.equal(health.headers["cache-control"], "no-store");

  for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: token }]) {
    const refused = await request("POST", "/admin/shutdown", headers);
    assert.deepEqual([refused.status, refused.body.error.code], [401, "unauthorized"]);
  }
  assert.equal((await request("GET", "/admin/unknown")).status, 401, "an unknown path is not revealed without the key");
  assert.deepEqual(actions, []);

  assert.equal((await admin("GET", "/admin/unknown")).body.error.code, "not_found");
  assert.equal((await admin("GET", "/admin/cycle")).status, 405);
  assert.equal((await request("POST", "/health")).status, 405);
  assert.equal((await request("GET", "/")).status, 404);
  assert.equal((await admin("GET", "/admin/runs?limit=5")).body.limit, 5);
  assert.equal((await admin("GET", "/admin/runs?limit=9999")).body.limit, 100);
  assert.equal((await admin("GET", "/admin/runs?limit=-1")).status, 400);
});

test("without a configured key the admin interface is off", async (t) => {
  const { request } = await start(t, { adminToken: "" });
  for (const headers of [{}, { authorization: "Bearer " }, { authorization: "Bearer undefined" }]) {
    const refused = await request("GET", "/admin/items", headers);
    assert.deepEqual([refused.status, refused.body.error.code], [403, "admin_disabled"]);
  }
});

test("a foreign Host header is refused, also on /health", async (t) => {
  const { request } = await start(t);
  for (const host of ["evil.example", "127.0.0.1.evil.example", "localhost.evil.example:8786"]) {
    const refused = await request("GET", "/health", { host });
    assert.deepEqual([refused.status, refused.body.error.code], [403, "invalid_host"]);
  }
  for (const host of ["localhost:8786", "127.0.0.1", "[::1]:8786"]) {
    assert.equal((await request("GET", "/health", { host })).status, 200);
  }
});

test("actions answer 202 with the state, or 409 when they conflict with it", async (t) => {
  const accepted = await start(t, { state: "running" });
  for (const action of ["pause", "resume", "cycle", "shutdown"]) {
    const answer = await accepted.admin("POST", `/admin/${action}`);
    assert.deepEqual([answer.status, answer.body], [202, { ok: true, state: "running" }]);
  }
  assert.deepEqual(accepted.actions, ["pause", "resume", "cycle", "shutdown"]);

  const refused = await (await start(t, { conflict: true })).admin("POST", "/admin/cycle");
  assert.deepEqual([refused.status, refused.body.error.code], [409, "conflict"]);
});

test("an unexpected error keeps its details out of the answer", async (t) => {
  const { admin, errors } = await start(t);
  const answer = await admin("GET", "/admin/status");
  assert.equal(answer.status, 500);
  assert.doesNotMatch(JSON.stringify(answer.body), /details/);
  assert.deepEqual(errors, ["details that must stay here"]);
});
