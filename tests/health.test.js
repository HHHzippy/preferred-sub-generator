import test from "node:test";
import assert from "node:assert/strict";
import { handleHealth } from "../src/api/health.js";

const nodeEnv = {
  VLESS_UUID: "11111111-1111-4111-8111-111111111111",
  VLESS_SNI: "example.com",
  VLESS_HOST: "example.com",
  VLESS_PATH: "/ws",
};

function createEnv(values, extra = {}) {
  return {
    SUB_TOKEN: "secret-token",
    ...nodeEnv,
    ...extra,
    SUB_KV: {
      async get(key) {
        return values[key] || null;
      },
    },
  };
}

test("health returns minimal public ok without config details", async () => {
  const response = await handleHealth(new Request("https://example.com/health"), createEnv({
    BEST_IPS: JSON.stringify([{ address: "1.1.1.1" }]),
  }));
  const parsed = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(parsed, { ok: true });
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(response.headers.get("X-Robots-Tag"), "noindex, nofollow, noarchive, nosnippet, noai, noimageai");
});

test("health returns minimal public failure when required values are missing", async () => {
  const response = await handleHealth(new Request("https://example.com/health"), createEnv({}));
  const parsed = await response.json();

  assert.equal(response.status, 503);
  assert.deepEqual(parsed, { ok: false });
});

test("health full requires admin auth and returns details", async () => {
  const env = createEnv({
    BEST_IPS: JSON.stringify([{ address: "1.1.1.1" }]),
  });
  const denied = await handleHealth(new Request("https://example.com/health/full"), env);
  const allowed = await handleHealth(new Request("https://example.com/health/full", {
    headers: { Authorization: "Bearer secret-token" },
  }), env);
  const parsed = await allowed.json();

  assert.equal(denied.status, 401);
  assert.equal(allowed.status, 200);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.kv, true);
  assert.equal(parsed.configOk, true);
  assert.equal(parsed.bestIpsCount, 1);
});

test("health ok without node config (VLESS_* 已改为可选)", async () => {
  // 架构变更：VLESS_* 不再是必填（首页用户粘贴节点 / edgetunnel 占位模板），
  // 健康只看 IP 池是否有可用数据
  const env = createEnv({ BEST_IPS: JSON.stringify([{ address: "1.1.1.1" }]) }, { VLESS_UUID: "" });
  const response = await handleHealth(new Request("https://example.com/health"), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
});
