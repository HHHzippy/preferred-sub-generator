import test from "node:test";
import assert from "node:assert/strict";
import { selectVerifiedNodes } from "../src/api/node-filter.js";
import { readMinGapMs, shouldSkipRun, DEFAULT_MIN_GAP_MIN, runChinaProbe } from "../scripts/china-probe.js";

const node = (address, source = "edge") => ({ address, port: 443, source });

test("同档打平时按国内成功率决胜，不再按池顺序", () => {
  const nodes = [node("1.1.1.1"), node("2.2.2.2")];
  const scores = new Map([
    ["1.1.1.1", { rtt: 108, rank: 100, successRate: 0.6, samples: 3 }],
    ["2.2.2.2", { rtt: 100, rank: 100, successRate: 1, samples: 3 }],
  ]);
  const out = selectVerifiedNodes(nodes, scores, { minNodes: 0 });
  assert.deepEqual(out.map((n) => n.address), ["2.2.2.2", "1.1.1.1"]);
});

test("成功率相同比样本数，再比实测 RTT", () => {
  const nodes = [node("1.1.1.1"), node("2.2.2.2"), node("3.3.3.3")];
  const scores = new Map([
    ["1.1.1.1", { rtt: 100, rank: 100, successRate: 1, samples: 1 }],
    ["2.2.2.2", { rtt: 104, rank: 100, successRate: 1, samples: 4 }],
    ["3.3.3.3", { rtt: 95, rank: 100, successRate: 1, samples: 4 }],
  ]);
  const out = selectVerifiedNodes(nodes, scores, { minNodes: 0 });
  assert.deepEqual(out.map((n) => n.address), ["3.3.3.3", "2.2.2.2", "1.1.1.1"]);
});

test("快照兜底（stale）排在所有新鲜实测之后", () => {
  const nodes = [node("4.4.4.4"), node("6.6.6.6")];
  const scores = new Map([
    ["4.4.4.4", { rtt: 170, rank: 220, stale: true, samples: 1 }],
    ["6.6.6.6", { rtt: 300, rank: 300, successRate: 1, samples: 2 }],
  ]);
  const out = selectVerifiedNodes(nodes, scores, { minNodes: 0 });
  assert.deepEqual(out.map((n) => n.address), ["6.6.6.6", "4.4.4.4"]);
});

test("反代加分不变：140ms 反代仍排在 105ms 官方前", () => {
  const nodes = [node("1.1.1.1"), node("9.9.9.9", "relay-us-fofa")];
  const scores = new Map([
    ["1.1.1.1", { rtt: 105, rank: 100, successRate: 1, samples: 1 }],
    ["9.9.9.9", { rtt: 140, rank: 140, successRate: 1, samples: 1 }],
  ]);
  const out = selectVerifiedNodes(nodes, scores, { minNodes: 0 });
  assert.equal(out[0].address, "9.9.9.9");
});

test("探测间隔：默认 100 分钟，0 关闭，非法值回默认", () => {
  assert.equal(readMinGapMs({}), DEFAULT_MIN_GAP_MIN * 60000);
  assert.equal(readMinGapMs({ CN_PROBE_MIN_GAP_MIN: "0" }), 0);
  assert.equal(readMinGapMs({ CN_PROBE_MIN_GAP_MIN: "abc" }), DEFAULT_MIN_GAP_MIN * 60000);
  assert.equal(readMinGapMs({ CN_PROBE_MIN_GAP_MIN: "45" }), 45 * 60000);
});

test("shouldSkipRun：距上一轮不足间隔才跳过", () => {
  const now = new Date("2026-12-07T12:00:00Z");
  const gap = 100 * 60000;
  assert.equal(shouldSkipRun({ lastRunAt: "2026-12-07T11:00:00Z" }, now, gap), true);
  assert.equal(shouldSkipRun({ lastRunAt: "2026-12-07T10:00:00Z" }, now, gap), false);
  assert.equal(shouldSkipRun({}, now, gap), false);
  assert.equal(shouldSkipRun({ lastRunAt: "2026-12-07T11:00:00Z" }, now, 0), false);
  // 时钟回拨（lastRunAt 在未来）不跳过
  assert.equal(shouldSkipRun({ lastRunAt: "2026-12-07T13:00:00Z" }, now, gap), false);
});

test("runChinaProbe 间隔内直接返回，不调用 Globalping、不写 KV", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET" });
    if (String(url).includes("CN_PROBE_STATE")) return new Response(JSON.stringify({ lastRunAt: "2026-12-07T11:30:00Z" }), { status: 200 });
    return new Response("", { status: 404 });
  };
  const result = await runChinaProbe({
    kv: { accountId: "a", namespaceId: "n", apiToken: "t" },
    fetchImpl,
    now: new Date("2026-12-07T12:00:00Z"),
    minGapMs: 100 * 60000,
  });
  assert.equal(result.skipped, true);
  assert.ok(calls.every((c) => !c.url.includes("globalping")));
  assert.ok(calls.every((c) => c.method === "GET"));
});
