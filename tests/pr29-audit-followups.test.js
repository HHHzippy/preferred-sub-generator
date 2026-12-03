import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { collectCandidatesWithHealth, countDroppedIpv6Lines, filterLinesByCountry } from "../scripts/lib/candidates.js";
import { checkCandidates } from "../scripts/lib/check.js";
import { buildUpdatePayload, readPendingMax } from "../scripts/update-kv.js";
import { readRelayBonusMs } from "../src/api/node-filter.js";
import { parseLandingColos } from "../src/utils/landing.js";

// PR #29 Mode 1 审计跟进（F2/F3/U1/U2/U3 + F1 文档）：
// B1 本地源容错、B2 配置校验、B3 国家过滤别名、B4 丢弃 IPv6 计数、B5 探测抛错容错。

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), "psg-audit-"));
}

test("B1：一个好文件 + 一个截断 .gz → 好文件候选保留，skippedFiles 有 1 条", async () => {
  const dir = await makeTempDir();
  await fs.writeFile(path.join(dir, "good.txt"), "1.1.1.1\n2.2.2.2\n");
  // 截断的 gzip：有魔数但内容不完整，gunzipSync 必抛错
  await fs.writeFile(path.join(dir, "bad.csv.gz"), Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xde, 0xad]));
  const { candidates, sourceHealth } = await collectCandidatesWithHealth({
    remoteSources: [{ name: "local-mixed", dir, type: "scrape" }],
  });
  assert.deepEqual(candidates.map((c) => c.address).sort(), ["1.1.1.1", "2.2.2.2"]);
  const health = sourceHealth.find((item) => item.name === "local-mixed");
  assert.equal(health.ok, true);
  assert.equal(health.skippedFiles.length, 1);
  assert.equal(health.skippedFiles[0].file, "bad.csv.gz");
  assert.match(health.skippedFiles[0].error, /./);
  await fs.rm(dir, { recursive: true, force: true });
});

test("B1：目录缺失 / 空目录 → ok:false", async () => {
  const missing = await collectCandidatesWithHealth({
    remoteSources: [{ name: "local-missing", dir: path.join(os.tmpdir(), "psg-no-such-dir-xyz"), type: "scrape" }],
  });
  const missingHealth = missing.sourceHealth.find((item) => item.name === "local-missing");
  assert.equal(missingHealth.ok, false);
  assert.match(missingHealth.error, /dir missing/);

  const emptyDir = await makeTempDir();
  const empty = await collectCandidatesWithHealth({
    remoteSources: [{ name: "local-empty", dir: emptyDir, type: "scrape" }],
  });
  const emptyHealth = empty.sourceHealth.find((item) => item.name === "local-empty");
  assert.equal(emptyHealth.ok, false);
  assert.match(emptyHealth.error, /dir empty/);
  await fs.rm(emptyDir, { recursive: true, force: true });
});

test("B1：全部文件都坏 → ok:false（不静默返回空源）", async () => {
  const dir = await makeTempDir();
  await fs.writeFile(path.join(dir, "bad.csv.gz"), Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad]));
  const { sourceHealth } = await collectCandidatesWithHealth({
    remoteSources: [{ name: "local-all-bad", dir, type: "scrape" }],
  });
  const health = sourceHealth.find((item) => item.name === "local-all-bad");
  assert.equal(health.ok, false);
  assert.match(health.error, /all local files failed/);
  await fs.rm(dir, { recursive: true, force: true });
});

test("B2：readPendingMax 校验 CN_PENDING_MAX", () => {
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...args) => { warns.push(args.join(" ")); };
  try {
    assert.equal(readPendingMax({}), 500);
    assert.equal(readPendingMax({ CN_PENDING_MAX: "" }), 500);
    assert.equal(readPendingMax({ CN_PENDING_MAX: "300" }), 300);
    assert.equal(readPendingMax({ CN_PENDING_MAX: "5000" }), 2000);
    assert.equal(readPendingMax({ CN_PENDING_MAX: "0" }), 0);
    assert.equal(readPendingMax({ CN_PENDING_MAX: "-5" }), 500);
    assert.equal(readPendingMax({ CN_PENDING_MAX: "abc" }), 500);
    assert.equal(readPendingMax({ CN_PENDING_MAX: "1.5" }), 500);
    assert.equal(warns.length, 3); // 只有 -5 / abc / 1.5 各 warn 一行
  } finally {
    console.warn = origWarn;
  }
});

test("B2：CN_PENDING_MAX=0 → 待验证池为空；=3 → 池只留 3 条", async () => {
  const prev = process.env.CN_PENDING_MAX;
  const run = async () => buildUpdatePayload({
    nodeConfig: { sni: "example.com", host: "example.com", security: "tls" },
    manualText: Array.from({ length: 25 }, (_, i) => `1.1.1.${i + 1}`).join("\n"),
    remoteSources: [{ name: "cmliu-test", url: "https://cmliu.example/list" }],
    fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => "9.9.9.1\n9.9.9.2\n9.9.9.3\n9.9.9.4\n9.9.9.5" }),
    landing: parseLandingColos("US"),
    checkOne: async () => null, // 美国初筛全灭：cmliu 源本就直接进待验证池
    downloadSpeedImpl: async () => null,
  });
  try {
    process.env.CN_PENDING_MAX = "0";
    const closed = await run();
    assert.deepEqual(JSON.parse(closed.CN_PENDING_IPS), []);

    process.env.CN_PENDING_MAX = "3";
    const capped = await run();
    assert.equal(JSON.parse(capped.CN_PENDING_IPS).length, 3);
  } finally {
    if (prev === undefined) delete process.env.CN_PENDING_MAX;
    else process.env.CN_PENDING_MAX = prev;
  }
});

test("B2：readRelayBonusMs 上限 200，负数/非法 → 60", () => {
  assert.equal(readRelayBonusMs({ SUB_RELAY_BONUS_MS: "100000" }), 200);
  assert.equal(readRelayBonusMs({ SUB_RELAY_BONUS_MS: "-5" }), 60);
  assert.equal(readRelayBonusMs({ SUB_RELAY_BONUS_MS: "abc" }), 60);
  assert.equal(readRelayBonusMs({ SUB_RELAY_BONUS_MS: "0" }), 0);
  assert.equal(readRelayBonusMs({}), 60);
});

test("B3：filterLinesByCountry 认 #USA、#美国、#US，不误收 #AUS", () => {
  const text = [
    "1.1.1.1:443#US",
    "2.2.2.2:443#USA",
    "3.3.3.3:443#美国",
    "4.4.4.4:443#UNITED STATES",
    "5.5.5.5:443#AUS",
    "6.6.6.6:443#JP",
    "7.7.7.7:443",
  ].join("\n");
  assert.equal(
    filterLinesByCountry(text, "US"),
    "1.1.1.1:443#US\n2.2.2.2:443#USA\n3.3.3.3:443#美国\n4.4.4.4:443#UNITED STATES",
  );
  // 其他国家码保持原逻辑
  assert.equal(filterLinesByCountry(text, "JP"), "6.6.6.6:443#JP");
});

test("B4：parseScrape 丢弃的 IPv6 行数计入该源 health（droppedIpv6），收录逻辑不变", async () => {
  assert.equal(countDroppedIpv6Lines("1.1.1.1\n2001:db8::1\n2.2.2.2\n2606:4700:4700::1111\n"), 2);
  assert.equal(countDroppedIpv6Lines("1.1.1.1\n2.2.2.2\n"), 0);
  const { candidates, sourceHealth } = await collectCandidatesWithHealth({
    remoteSources: [{ name: "scrape-v6", url: "https://s.example/list", type: "scrape" }],
    fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => "1.1.1.1\n2001:db8::1\n2.2.2.2\n2606:4700:4700::1111\n" }),
  });
  assert.deepEqual(candidates.map((c) => c.address), ["1.1.1.1", "2.2.2.2"]);
  const health = sourceHealth.find((item) => item.name === "scrape-v6");
  assert.equal(health.droppedIpv6, 2);
});

test("B5：checkOne 抛错 → checkCandidates 正常返回，其余结果不丢", async () => {
  const result = await checkCandidates(
    [
      { address: "1.1.1.1", port: 443 },
      { address: "2.2.2.2", port: 443 },
      { address: "3.3.3.3", port: 443 },
    ],
    [443],
    {
      checkOne: async (address) => {
        if (address === "2.2.2.2") throw new Error("boom");
        return { latency: 10, colo: "", edgeVerified: false };
      },
    },
  );
  assert.deepEqual(result.map((item) => item.address).sort(), ["1.1.1.1", "3.3.3.3"]);
  assert.equal(result.unreachable, 1);
});

test("B7 回归：美国死的 relay 不进 pending（F1 未定前行为不变）", async () => {
  const payload = await buildUpdatePayload({
    nodeConfig: { sni: "example.com", host: "example.com", security: "tls" },
    manualText: Array.from({ length: 25 }, (_, i) => `1.1.1.${i + 1}`).join("\n"),
    remoteSources: [{ name: "relay-us-zip", url: "https://zip.example/all.txt", relay: true, country: "US", ports: [443] }],
    fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => "9.9.9.1:443#US\n9.9.9.2:443#US\n9.9.9.3:443#US" }),
    landing: parseLandingColos("US"),
    checkOne: async (address) => {
      if (address === "9.9.9.2") return null; // 死的
      if (address === "9.9.9.3") return { latency: 10, colo: "HKG", edgeVerified: true }; // 落地不符
      return { latency: 20, colo: "LAX", edgeVerified: true };
    },
    downloadSpeedImpl: async () => null,
  });
  const pending = JSON.parse(payload.CN_PENDING_IPS);
  assert.deepEqual(pending.map((n) => n.address), ["9.9.9.1"]);
});
