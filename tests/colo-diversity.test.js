import test from "node:test";
import assert from "node:assert/strict";
import { coloHistogram, diversifyByColo, readColoMaxShare, selectVerifiedNodes } from "../src/api/node-filter.js";
import { cnLocations, EXPECTED_ISPS, ISP_ASN_LIST } from "../scripts/lib/globalping.js";

// 造 n 个同一机房的节点，RTT 递增
// measured=false 时模拟「池里没实测的节点」：没有 userColo/userRtt，但仍有美国初筛写下的 colo
const mk = (n, colo, base = 40, measured = true) =>
  Array.from({ length: n }, (_, i) => ({
    address: `10.${colo.length}.${colo.charCodeAt(0)}.${i}`,
    colo,
    userColo: measured ? colo : undefined,
    userRtt: measured ? base + i : undefined,
  }));

const scoresOf = (nodes) =>
  new Map(nodes.map((n) => [n.address, { rtt: n.userRtt, colo: n.userColo, samples: 3 }]));

test("diversifyByColo: 单一机房且无替代候选时保持原样（不给空订阅）", () => {
  const nodes = mk(50, "HKG");
  const out = diversifyByColo(nodes, { cap: 50, share: 0.6 });
  assert.equal(out.length, 50);
  assert.deepEqual(coloHistogram(out), { HKG: 50 });
});

test("diversifyByColo: 配额生效，最多 share 比例落在同一机房", () => {
  const measured = [...mk(44, "HKG", 40), ...mk(3, "SIN", 150), ...mk(3, "LAX", 160)];
  const unmeasured = [...mk(20, "NRT", 0, false), ...mk(20, "ICN", 0, false)];
  const pool = [...measured, ...unmeasured];
  const out = diversifyByColo(measured, { cap: 50, share: 0.6, fallback: unmeasured });
  assert.equal(out.length, 50);
  const hist = coloHistogram(out);
  // 50 * 0.6 = 30
  assert.equal(hist.HKG, 30, `HKG 应被压到 30，实际 ${JSON.stringify(hist)}`);
  assert.ok(Object.keys(hist).length > 2, `应引入更多机房，实际 ${JSON.stringify(hist)}`);
  assert.ok(pool.length >= 50);
});

test("diversifyByColo: 换进来的节点按原位置插入，不打乱 rank 顺序", () => {
  // 前 10 个 HKG（快）+ 后面混杂
  const head = mk(10, "HKG", 30);
  const tail = [...mk(10, "HKG", 200), ...mk(20, "NRT", 0, false)];
  const out = diversifyByColo([...head, ...tail], { cap: 20, share: 0.5, fallback: tail });
  // 前 10 个必须是原来那批快 HKG（RTT 30-39）
  const firstTen = out.slice(0, 10);
  assert.ok(firstTen.every((n) => n.userColo === "HKG" && n.userRtt < 50), "前 10 个应保持最快的那批");
});

test("diversifyByColo: share=0 显式关闭", () => {
  const nodes = [...mk(44, "HKG", 40), ...mk(3, "SIN", 150)];
  const out = diversifyByColo(nodes, { cap: 47, share: 0 });
  assert.deepEqual(coloHistogram(out), { HKG: 44, SIN: 3 });
});

test("readColoMaxShare: 默认 0.6，0 可显式关闭，非法值回落", () => {
  assert.equal(readColoMaxShare({}), 0.6);
  assert.equal(readColoMaxShare({ SUB_COLO_MAX_SHARE: "" }), 0.6);
  assert.equal(readColoMaxShare({ SUB_COLO_MAX_SHARE: "0" }), 0);
  assert.equal(readColoMaxShare({ SUB_COLO_MAX_SHARE: "abc" }), 0.6);
  assert.equal(readColoMaxShare({ SUB_COLO_MAX_SHARE: "2" }), 1);
});

test("coloHistogram: 无 colo 的归到 ?，大小写归一", () => {
  const hist = coloHistogram([{ userColo: "hkg" }, { userColo: "HKG" }, {}]);
  assert.deepEqual(hist, { HKG: 2, "?": 1 });
});

test("selectVerifiedNodes: 端到端——实测的都给、未实测一个不掺", () => {
  const measured = [...mk(44, "HKG", 40), ...mk(3, "SIN", 150), ...mk(3, "LAX", 160)];
  const unmeasured = mk(20, "NRT", 0, false);
  const out = selectVerifiedNodes([...measured, ...unmeasured], scoresOf(measured), { limit: 50, minNodes: 10, env: {} });
  assert.equal(out.length, 50);
  assert.equal(out.filter((n) => n.userRtt == null).length, 0, "不应引入未实测节点");
});

test("selectVerifiedNodes: 候选里只有单一机房时无法打散，保持全量（不给空订阅）", () => {
  const measured = mk(44, "HKG", 40);
  const out = selectVerifiedNodes(measured, scoresOf(measured), { limit: 50, minNodes: 10, env: {} });
  assert.equal(out.length, 44);
  assert.deepEqual(coloHistogram(out), { HKG: 44 });
});

test("selectVerifiedNodes: 有多机房候选时 HKG 被压到 60% 以内", () => {
  // 60 个 HKG + 20 个其它机房，全部有实测 → 配额生效
  const measured = [...mk(60, "HKG", 40), ...mk(10, "SIN", 150), ...mk(10, "LAX", 160)];
  const out = selectVerifiedNodes(measured, scoresOf(measured), { limit: 50, minNodes: 10, env: {} });
  const hist = coloHistogram(out);
  assert.ok(hist.HKG <= 30, `HKG 应 <= 30，实际 ${JSON.stringify(hist)}`);
  assert.ok(Object.keys(hist).length >= 3, `应至少 3 个机房，实际 ${JSON.stringify(hist)}`);
});

test("selectVerifiedNodes: 实测不够时只给实测的，不拿池里的未实测填满 limit", () => {
  // 只有 3 个实测 + 20 个未实测，limit=50 → 最多 3 + floor(10)
  const measured = mk(3, "HKG", 50);
  const unmeasured = mk(20, "NRT", 0, false);
  const out = selectVerifiedNodes([...measured, ...unmeasured], scoresOf(measured), { limit: 50, minNodes: 10, env: {} });
  assert.ok(out.length <= 10, `不该凑满 50，实际 ${out.length}`);
  assert.ok(out.slice(0, 3).every((n) => n.userRtt != null), "实测的必须排最前");
});

// 移动探针：9808 时有时无，必须给备选 ASN
test("cnLocations: 移动给了多个候选 ASN，避免单点失效", () => {
  assert.ok(ISP_ASN_LIST.CM.length >= 2, "移动至少要有 2 个候选 ASN");
  const locs = cnLocations();
  assert.equal(locs.length, ISP_ASN_LIST.CT.length + ISP_ASN_LIST.CU.length + ISP_ASN_LIST.CM.length);
  assert.ok(locs.every((l) => l.country === "CN" && l.tags.includes("eyeball-network")));
  const cmAsns = locs.filter((l) => ISP_ASN_LIST.CM.includes(l.asn)).map((l) => l.asn);
  assert.deepEqual(cmAsns.sort(), [...ISP_ASN_LIST.CM].sort());
  assert.equal(EXPECTED_ISPS, 3);
});
