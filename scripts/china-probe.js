#!/usr/bin/env node
// 国内视角自动实测（无需手机）：借 Globalping（jsDelivr 开源全球探针网络）在中国大陆
// 电信 / 联通 / 移动三网家宽与机房探针上，对过审池 IP 做 TCP 443 握手测量。
// 结果写入 KV 键 CN_PROBE_FEEDBACK，订阅排序与手机 probe-ips.js 回传的数据合并使用。
//
// 默认（CN_PROBE_MODE=http）每个 IP 都发 HTTPS GET /cdn-cgi/trace（SNI = 你的节点域名），
// 能拿到 Cloudflare trace 才算 ok，同时记下国内入口实际落到的机房（colo）。
// 配 SUB_LANDING=US 时，落地不在白名单的一律判不可用（想要美国出口给 AI 用就开这个）。
// CN_PROBE_MODE=ping 退回老的 TCP 握手测法（测不到 SNI 阻断和落地机房）。
import { installFetchTimeout } from "./lib/fetch-timeout.js";
import { applyInstanceConfig } from "./lib/instance-config.js";
import { readKvValue, writeKvValue } from "./lib/kv.js";
import { buildVerifiedSnapshot, CN_COMMUNITY_KEY, CN_VERIFIED_KEY, mergeSnapshot } from "../src/api/cn-verified.js";
import { adaptBudget, API_BASE, cnLocations, EXPECTED_ISPS, gpHeaders, ispFromNetwork, ispFromProbe, readRemainingCredits } from "./lib/globalping.js";
import { NON_TLS_PORTS } from "../src/utils/ports.js";
import { httpResultToCheck } from "./china-host-check.js";
import { relayCheckHost } from "./lib/node-host.js";
import { isAllowedLanding, resolveLanding } from "../src/utils/landing.js";

// relayCheckHost 的实现在 ./lib/node-host.js，这里继续对外 export，
// 旧引用（measurementBody 默认参数等）不断。
export { relayCheckHost };

export function probeMode(env = process.env) {
  return String(env.CN_PROBE_MODE || "").trim().toLowerCase() === "ping" ? "ping" : "http";
}

export const CN_PROBE_KEY = "CN_PROBE_FEEDBACK";
const STATE_KEY = "CN_PROBE_STATE";
const API = `${API_BASE}/measurements`;
// 三网各取家宽探针，按 ASN 定位（见 lib/globalping.js）；移动给了 9808 + 56041 两个候选
export const ISP_LOCATIONS = cnLocations();
const KEEP_MS = 3 * 24 * 3600 * 1000;
const MAX_ENTRIES = 3000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 兼容旧调用：传字符串按网络名判断，传探针对象先按 ASN 判断
export function ispLabel(networkOrProbe) {
  if (networkOrProbe && typeof networkOrProbe === "object") return ispFromProbe(networkOrProbe);
  return ispFromNetwork(networkOrProbe);
}

// 一个探针结果 -> 一条反馈；丢包超过 1/3 或没回包都算失败
export function resultToEntry(target, result, at, { landing = null } = {}) {
  if (target.relay || target.https) return relayResultToEntry(target, result, at, { landing });
  const stats = result?.result?.stats;
  const status = result?.result?.status;
  const total = Number(stats?.total) || 0;
  const rcv = Number(stats?.rcv) || 0;
  const ok = status === "finished" && total > 0 && rcv / total >= 2 / 3 && Number.isFinite(Number(stats?.avg));
  return {
    at,
    address: target.address,
    port: target.port,
    colo: "",
    region: `CN-${ispLabel(result?.probe || {})}`,
    rtt: ok ? Math.round(Number(stats.avg) * 10) / 10 : null,
    speed: null,
    // 记录探针来源（ASN + 城市），便于区分同一运营商的不同探针
    clientHash: `globalping:${result?.probe?.asn || "?"}:${result?.probe?.city || "?"}`,
    ok,
  };
}

// HTTPS 组合测结果 -> 实测记录。RTT 取 TCP 建连耗时，和 TCP ping 口径一致
export function relayResultToEntry(target, result, at, { landing = null } = {}) {
  const check = httpResultToCheck(result);
  // Globalping 自己的探针超时，不是目标的问题，不记
  if (check.ignore) return null;
  const reachable = Boolean(check.ok) && Number.isFinite(check.tcp);
  const offLanding = reachable && !isAllowedLanding(check.colo, landing);
  const ok = reachable && !offLanding;
  return {
    at,
    address: target.address,
    port: target.port,
    colo: check.colo || "",
    region: `CN-${ispLabel(result?.probe || {})}`,
    rtt: ok ? Math.round(check.tcp * 10) / 10 : null,
    speed: null,
    clientHash: `globalping-https:${result?.probe?.asn || "?"}:${result?.probe?.city || "?"}`,
    ok,
    ...(offLanding ? { offLanding: true } : {}),
  };
}

// locations 可以是位置数组，也可以是上一次测量的 id（Globalping 会复用同一批探针）
// 反代 IP 只 TCP ping 通不够：端口开着但转发不到 Cloudflare 的机器很常见。
// 对它们改发 HTTPS GET /cdn-cgi/trace（request.host 同时用作 SNI），拿到 Cloudflare 的 trace 才算 ok。
// 额度和 ping 一样，每个探针 1 次。
export function measurementBody(target, locations, relayHost = relayCheckHost()) {
  if (target.relay || target.https) {
    return {
      type: "http",
      target: target.address,
      measurementOptions: { protocol: "HTTPS", port: target.port, request: { host: relayHost, path: "/cdn-cgi/trace", method: "GET" } },
      locations,
    };
  }
  return {
    type: "ping",
    target: target.address,
    measurementOptions: { protocol: "TCP", port: target.port, packets: 3 },
    locations,
  };
}

async function createMeasurement(target, { fetchImpl, token, locations = ISP_LOCATIONS }) {
  const response = await fetchImpl(API, {
    method: "POST",
    headers: gpHeaders(token, true),
    body: JSON.stringify(measurementBody(target, locations)),
  });
  if (response.status === 429) return { rateLimited: true };
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.id) return { error: `${response.status} ${data?.error?.message || ""}`.trim(), status: response.status };
  return { id: data.id, probesCount: Number(data.probesCount) || 0 };
}

async function waitMeasurement(id, { fetchImpl, timeoutMs = 30000 }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(1500);
    const response = await fetchImpl(`${API}/${id}`, { headers: gpHeaders("") });
    const data = await response.json().catch(() => ({}));
    if (data.status && data.status !== "in-progress") return data;
  }
  return null;
}

// /24 网段统计：近 3 天在该网段测过几个不同 IP、几个通过（开了落地白名单时，落地不符算不通）
export function subnetKey(address) {
  const m = /^(\d+\.\d+\.\d+)\.\d+$/.exec(String(address || ""));
  return m ? m[1] : null;
}

export function subnetStats(entries, now = Date.now()) {
  const since = new Date(now - KEEP_MS).toISOString();
  const tested = new Map();
  const ok = new Map();
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!String(e?.clientHash || "").startsWith("globalping")) continue;
    // KV 里的记录两轮之间可能已过期，只统计近 3 天的
    if (typeof e?.at !== "string" || e.at < since) continue;
    const key = subnetKey(e?.address);
    if (!key) continue;
    (tested.get(key) || tested.set(key, new Set()).get(key)).add(e.address);
    if (e.ok) (ok.get(key) || ok.set(key, new Set()).get(key)).add(e.address);
  }
  const out = new Map();
  for (const [key, set] of tested) out.set(key, { tested: set.size, ok: ok.get(key)?.size || 0 });
  return out;
}

// 死网段：测过至少 DEAD_MIN_TESTED 个不同 IP、一个都没通过
const DEAD_MIN_TESTED = 3;
// 每轮仍留一点额度给死网段（线路会变），也给好网段里没测过的 IP 一个固定份额
const DEAD_EXPLORE_SHARE = 0.1;
const GOOD_SUBNET_SHARE = 1 / 3;
// 美国反代池（relay-* 源，已在美国过 trace）里没测过的，每轮固定给这么多额度，
// 免得它们排在 300 个官方 IP 后面要轮好几天才轮到
const RELAY_US_SHARE = 0.4;

// 选目标：手动置顶 + 上次国内 ok 的（保持新鲜）优先；再给「有 IP 通过的 /24」里没测过的 IP 一份额度；
// 其余按游标轮转，死网段只留少量探索额度，省下的额度给别的网段，保证整池定期都被测到
export function pickTargets(pool, previousEntries, cursor, budget, { skipPorts = NON_TLS_PORTS, mode = "ping", now = Date.now() } = {}) {
  const okBefore = new Set(previousEntries.filter((e) => e.ok).map((e) => e.address));
  const testedBefore = new Set(previousEntries.map((e) => e.address));
  const stats = subnetStats(previousEntries, now);
  const isDead = (address) => {
    const st = stats.get(subnetKey(address));
    return Boolean(st) && st.tested >= DEAD_MIN_TESTED && st.ok === 0;
  };
  const isGood = (address) => (stats.get(subnetKey(address))?.ok || 0) > 0;
  const seen = new Set();
  const out = [];
  const push = (node) => {
    if (out.length >= budget || seen.has(node.address)) return false;
    seen.add(node.address);
    // 反代 IP（待验证池）要多验一层：TCP 通不等于能到 CF，见 createMeasurement
    out.push({ address: node.address, port: Number(node.port) || 443, ...(node.pendingCn ? { relay: true } : {}), ...(mode === "http" && !node.pendingCn ? { https: true } : {}) });
    return true;
  };
  // 只测 IP；非 TLS 端口（80/8080…）进不了 TLS 订阅，测了白耗额度
  const badPorts = new Set(skipPorts);
  const ipOnly = pool.filter((n) => /^[0-9a-fA-F:.]+$/.test(String(n?.address || "")) && !badPorts.has(Number(n?.port) || 443));
  ipOnly.filter((n) => n.source === "edge-manual").forEach(push);
  const keepFresh = Math.floor(budget / 3);
  ipOnly.filter((n) => okBefore.has(n.address)).slice(0, keepFresh).forEach(push);
  const relayCap = out.length + Math.floor(budget * RELAY_US_SHARE);
  for (const node of ipOnly) {
    if (out.length >= relayCap) break;
    if (node.pendingCn && String(node.source || "").startsWith("relay-") && !testedBefore.has(node.address) && !isDead(node.address)) push(node);
  }
  const goodCap = out.length + Math.floor(budget * GOOD_SUBNET_SHARE);
  for (const node of ipOnly) {
    if (out.length >= goodCap) break;
    if (isGood(node.address) && !testedBefore.has(node.address)) push(node);
  }
  const start = ipOnly.length ? cursor % ipOnly.length : 0;
  const rotated = [...ipOnly.slice(start), ...ipOnly.slice(0, start)];
  let deadLeft = Math.max(1, Math.floor(budget * DEAD_EXPLORE_SHARE));
  // 游标推进到本轮最后一个测到的位置之后：扫完整池没填满预算（比如全是死网段）时，
  // 下轮也会从新位置开始，不会反复测排在最前面的同一个 IP
  let lastPicked = -1;
  for (let i = 0; i < rotated.length; i++) {
    if (out.length >= budget) break;
    const node = rotated[i];
    if (isDead(node.address) && !seen.has(node.address)) {
      if (deadLeft <= 0) continue;
      if (push(node)) { deadLeft -= 1; lastPicked = i; }
      continue;
    }
    if (push(node)) lastPicked = i;
  }
  const advanced = lastPicked >= 0 ? lastPicked + 1 : rotated.length;
  return { targets: out, nextCursor: ipOnly.length ? (start + advanced) % ipOnly.length : 0 };
}

export function mergeEntries(previous, fresh, now = Date.now()) {
  const since = new Date(now - KEEP_MS).toISOString();
  return [...fresh, ...previous].filter((e) => typeof e?.at === "string" && e.at >= since).slice(0, MAX_ENTRIES);
}

// 社区实测池：从别人公开的 /cn-verified 拉国内已验证 IP。
// 用途一：放进本轮待测池优先验证；用途二：存成 CN_COMMUNITY，订阅在自己实测不足时兜底。
export async function fetchCommunityPool(url, { fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  if (!url) return null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const response = await fetchImpl(url, { signal: controller.signal, headers: { "User-Agent": "preferred-sub-generator" } });
    clearTimeout(timer);
    if (!response.ok) return null;
    const data = await response.json();
    if (!data || !Array.isArray(data.all)) return null;
    const clean = (list) => (Array.isArray(list) ? list : [])
      .filter((item) => /^[0-9.]+$/.test(String(item?.address || "")) && Number.isFinite(Number(item?.rtt)))
      .slice(0, 50)
      .map((item) => ({ address: item.address, port: Number(item.port) || 443, rtt: Number(item.rtt), colo: String(item.colo || "").slice(0, 4), successRate: item.successRate ?? null }));
    return { updatedAt: data.updatedAt || null, source: url, all: clean(data.all), CT: clean(data.CT), CU: clean(data.CU), CM: clean(data.CM) };
  } catch {
    return null;
  }
}

// 用全部国内实测重算快照，够用才覆盖（scripts/china-host-check.js 也调用）
// 落地白名单变了（比如刚开 SUB_LANDING=US），旧快照是按旧规则选的，不能再拿来兜底
export function landingKey(landing) {
  return landing ? [...landing].sort((a, b) => a.localeCompare(b)).join(",") : "";
}

export async function refreshSnapshot({ kv, fetchImpl, entries, pool, now = Date.now(), landing = null }) {
  const raw = await readKvValue({ ...kv, key: CN_VERIFIED_KEY, fetchImpl });
  let previous = null;
  try { previous = raw ? JSON.parse(raw) : null; } catch { previous = null; }
  const key = landingKey(landing);
  if (previous && (previous.landing || "") !== key) {
    console.log("落地白名单变了，丢弃旧快照");
    previous = null;
  }
  const snapshot = { ...mergeSnapshot(previous, buildVerifiedSnapshot(entries, pool, { now })), landing: key };
  await writeKvValue({ ...kv, key: CN_VERIFIED_KEY, value: JSON.stringify(snapshot), fetchImpl });
  return snapshot;
}

// 手机实测（cf-termux-pick 的 best-ips.json）：真实用户线路，和 Globalping 家宽探针一起参与三网排序。
// 只收出口在国内、认出了运营商的结果；开着 VPN 跑的（egress_cn=false）测的是代理线路，丢掉。
const PHONE_KEEP_MS = 3 * 24 * 3600 * 1000;

function phoneTime(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  // Python 的 %z 是 +0800，JS 要 +08:00；没带时区的按北京时间
  const fixed = text.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  const ts = Date.parse(/[zZ]|[+-]\d{2}:\d{2}$/.test(fixed) ? fixed : `${fixed}+08:00`);
  return Number.isFinite(ts) ? new Date(ts).toISOString() : null;
}

export function phoneResultsToEntries(data, now = Date.now()) {
  if (!data || typeof data !== "object" || !Array.isArray(data.ips)) return [];
  // 只收 v3.4+ 明确判断过出口在国内的结果；老版本没有这个字段，可能是开着 VPN 跑的
  if (data.egress_cn !== true) return [];
  const topCarrier = String(data.carrier || "").toUpperCase();
  const network = ["wifi", "cellular"].includes(data.network_type) ? data.network_type : "unknown";
  const egress = String(data.egress_hash || "").slice(0, 12);
  const since = now - PHONE_KEEP_MS;
  const out = [];
  for (const item of data.ips) {
    const address = String(item?.ip || "");
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(address)) continue;
    const carrier = String(item?.carrier || topCarrier).toUpperCase();
    if (!["CT", "CU", "CM"].includes(carrier)) continue;
    const rtt = Number(item?.latency_ms);
    if (!Number.isFinite(rtt) || rtt <= 0) continue;
    const at = phoneTime(item?.measured_at || data.updated);
    if (!at || Date.parse(at) < since || Date.parse(at) > now + 3600000) continue;
    out.push({
      at,
      address,
      port: Number(item?.port) || 443,
      colo: /^[A-Z]{3}$/.test(String(item?.colo || "")) ? item.colo : "",
      region: `CN-${carrier}`,
      rtt: Math.round(rtt * 10) / 10,
      speed: null,
      clientHash: `phone:${network}:${egress}`.slice(0, 32),
      ok: true,
    });
  }
  return out;
}

export async function fetchPhoneEntries(url, { fetchImpl = fetch, now = Date.now() } = {}) {
  if (!url) return [];
  try {
    const response = await fetchImpl(url, { headers: { "User-Agent": "preferred-sub-generator" } });
    if (!response.ok) return [];
    return phoneResultsToEntries(await response.json(), now);
  } catch {
    return [];
  }
}

// 同一次手机实测会被每轮重复拉到，按（地址, 时间, 来源）去重
export function dedupePhoneEntries(previous, phone) {
  const key = (e) => `${e.address}|${e.at}|${e.clientHash}`;
  const seen = new Set(previous.filter((e) => String(e?.clientHash || "").startsWith("phone:")).map(key));
  return phone.filter((e) => !seen.has(key(e)));
}

// 开了落地白名单后，老的 TCP ping 记录（没有机房信息、证明不了落地）不再参与排序，一次性清掉；
// 手机实测带了 colo 的按白名单过滤，没带的同样证明不了落地
export function dropUnprovenLanding(entries, landing) {
  if (!landing) return entries;
  return entries.filter((e) => {
    const tag = String(e?.clientHash || "");
    if (tag.startsWith("globalping:")) return false;
    if (tag.startsWith("phone:") && e.ok) return isAllowedLanding(e.colo, landing);
    return true;
  });
}

// GitHub 的定时任务高峰期常被丢弃：cron 写每 2 小时，实际每天只跑 3 次左右（2026-12 实测）。
// 改成每小时触发一次、由这里判断离上一轮够不够久，丢掉一次也只晚 1 小时。
// 手动触发（workflow_dispatch）不受限制。CN_PROBE_MIN_GAP_MIN=0 关闭。
export const DEFAULT_MIN_GAP_MIN = 100;
export function readMinGapMs(env = process.env) {
  const raw = env.CN_PROBE_MIN_GAP_MIN;
  if (raw === undefined || raw === null || String(raw).trim() === "") return DEFAULT_MIN_GAP_MIN * 60000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n * 60000 : DEFAULT_MIN_GAP_MIN * 60000;
}
export function shouldSkipRun(state, now, minGapMs) {
  if (!(minGapMs > 0)) return false;
  const last = Date.parse(state?.lastRunAt || "");
  if (!Number.isFinite(last)) return false;
  const gap = now.getTime() - last;
  return gap >= 0 && gap < minGapMs;
}

export async function runChinaProbe({ kv, fetchImpl = fetch, token = "", budget = 60, concurrency = 4, now = new Date(), communityUrl = "", publicVerified = false, defaultIsp = "", phoneUrl = "", mode = "http", landing = null, minGapMs = 0 }) {
  const read = async (key) => {
    const raw = await readKvValue({ ...kv, key, fetchImpl });
    try { return raw ? JSON.parse(raw) : null; } catch { return null; }
  };
  const state = (await read(STATE_KEY)) || {};
  if (shouldSkipRun(state, now, minGapMs)) {
    console.log(`上一轮 ${state.lastRunAt} 距今不足 ${Math.round(minGapMs / 60000)} 分钟，本次跳过`);
    return { skipped: true, tested: 0, results: 0, ok: 0, rateLimited: false, verified: null, perIsp: { CT: 0, CU: 0, CM: 0 }, missingIsp: [] };
  }
  const community = await fetchCommunityPool(communityUrl, { fetchImpl });
  if (community) {
    await writeKvValue({ ...kv, key: CN_COMMUNITY_KEY, value: JSON.stringify(community), fetchImpl });
    console.log(`社区实测池 ${community.all.length} 个（${communityUrl}）`);
  }
  const pool = [
    ...((await read("BEST_IPS")) || []),
    ...((await read("CN_PENDING_IPS")) || []),
    // 社区验证过的 IP 当作手动置顶优先测，测通了才算自己的
    ...(community?.all || []).map((item) => ({ address: item.address, port: item.port, source: "edge-manual" })),
  ];
  const previous = (await read(CN_PROBE_KEY)) || [];
  // 先查剩余额度再定本轮测多少个（匿名额度按出口 IP 共享，GitHub runner 上常被别人用掉）
  const remaining = await readRemainingCredits({ fetchImpl, token });
  const effectiveBudget = adaptBudget(budget, remaining, { perTarget: ISP_LOCATIONS.length });
  if (remaining !== null) console.log(`Globalping 剩余额度 ${remaining}，本轮预算 ${effectiveBudget}/${budget}`);
  const { targets, nextCursor } = pickTargets(pool, previous, Number(state.cursor) || 0, effectiveBudget, { mode, now: now.getTime() });
  console.log(`池 ${pool.length} 个，本轮国内三网实测 ${targets.length} 个（${mode === "http" ? "HTTPS trace" : "TCP ping"}${landing ? `，落地限 ${[...landing].length} 个机房` : ""}）`);

  const fresh = [];
  let rateLimited = false;
  let index = 0;
  const at = now.toISOString();
  // 同一轮固定用同一批探针：第一次拿到的测量 id 作为后续测量的 locations，
  // 否则 A 在广州测、B 在南京测，RTT 没法比较。探针掉线（422）时退回按 ASN 重新选。
  //
  // 2026-12-13 修：原来要求 probesCount >= ISP_LOCATIONS.length，但移动 9808 经常匹配不到，
  // 三网实测 probesCount 恒为 2 → sticky 永远不赋值 → 每条测量重新随机选探针。
  // 改成「按运营商去重后够 EXPECTED_ISPS 家就算够」——少一网也比每轮乱换探针好。
  let sticky = null;
  let stickyIsps = new Set();
  let missingLogged = false;
  async function worker() {
    while (index < targets.length && !rateLimited) {
      const target = targets[index++];
      let created = await createMeasurement(target, { fetchImpl, token, locations: sticky || ISP_LOCATIONS });
      if (!created.id && sticky && created.status === 422) {
        sticky = null;
        created = await createMeasurement(target, { fetchImpl, token });
      }
      if (created.rateLimited) { rateLimited = true; break; }
      if (!created.id) { console.log(`  ${target.address} 创建失败 ${created.error}`); continue; }
      if (!sticky) {
        // 只认真正拿到结果的运营商，别把「请求里写了 3 个」当成「测到了 3 网」
        stickyIsps = new Set();
        const result = await waitMeasurement(created.id, { fetchImpl });
        if (result) {
          for (const probeResult of result.results || []) {
            stickyIsps.add(ispLabel(probeResult?.probe || {}));
            const entry = resultToEntry(target, probeResult, at, { landing });
            if (entry) fresh.push(entry);
          }
          // 至少两网才有跨运营商比较的意义；一网也粘住（延迟仍可比），但会在下面报缺口
          if (stickyIsps.size >= 2) sticky = created.id;
          if (stickyIsps.size < EXPECTED_ISPS && !missingLogged) {
            missingLogged = true;
            const got = [...stickyIsps].filter((x) => x !== "CN").join("/") || "无";
            const miss = ["CT", "CU", "CM"].filter((x) => !stickyIsps.has(x));
            console.log(`探针缺口：只测到 ${got}（缺 ${miss.join("/")}），本轮按 ${stickyIsps.size} 网降级运行`);
          }
        }
        continue;
      }
      const result = await waitMeasurement(created.id, { fetchImpl });
      if (!result) continue;
      for (const probeResult of result.results || []) {
        const entry = resultToEntry(target, probeResult, at, { landing });
        if (entry) fresh.push(entry);
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  if (rateLimited) console.log("Globalping 额度用完，本轮提前结束（已测结果照常写入）");

  const okCount = fresh.filter((e) => e.ok).length;
  const offCount = fresh.filter((e) => e.offLanding).length;
  console.log(`得到 ${fresh.length} 条三网结果，可用 ${okCount}${landing ? `，落地不符 ${offCount}` : ""}`);
  // 清掉老版本脚本回传的手机记录（没有出口哈希，无法确认是不是开着 VPN 测的）
  const kept = dropUnprovenLanding(previous.filter((e) => !/^phone:[^:]*:$/.test(String(e?.clientHash || ""))), landing);
  if (kept.length !== previous.length) console.log(`清除 ${previous.length - kept.length} 条老记录（老版本手机 / 证明不了落地）`);
  const phone = dedupePhoneEntries(kept, dropUnprovenLanding(await fetchPhoneEntries(phoneUrl, { fetchImpl, now: now.getTime() }), landing));
  if (phoneUrl) console.log(`手机实测新增 ${phone.length} 条`);
  let verified = null;
  if (fresh.length > 0 || phone.length > 0 || kept.length !== previous.length) {
    const merged = mergeEntries(kept, [...fresh, ...phone], now.getTime());
    await writeKvValue({ ...kv, key: CN_PROBE_KEY, value: JSON.stringify(merged), fetchImpl });
    const snapshot = await refreshSnapshot({ kv, fetchImpl, entries: merged, pool, now: now.getTime(), landing });
    verified = { all: snapshot.all.length, CT: snapshot.CT.length, CU: snapshot.CU.length, CM: snapshot.CM.length };
    console.log(`国内已验证快照：综合 ${verified.all} / 电信 ${verified.CT} / 联通 ${verified.CU} / 移动 ${verified.CM}`);
  }
  const counts = { CT: 0, CU: 0, CM: 0 };
  for (const e of fresh) {
    const m = /^CN-(CT|CU|CM)$/.exec(String(e?.region || ""));
    if (m) counts[m[1]] += 1;
  }
  const missing = ["CT", "CU", "CM"].filter((k) => counts[k] === 0);
  if (missing.length) console.log(`本轮结果缺口：${missing.join("/")} 没有拿到任何探针结果`);
  const nextState = {
    publicVerified,
    defaultIsp: ["CT", "CU", "CM"].includes(String(defaultIsp).toUpperCase()) ? String(defaultIsp).toUpperCase() : null,
    cursor: nextCursor,
    lastRunAt: at,
    tested: targets.length,
    results: fresh.length,
    ok: okCount,
    rateLimited,
    mode,
    landing: landing ? [...landing] : null,
    offLanding: offCount,
    verified: verified ?? state.verified ?? null,
    community: community ? community.all.length : null,
    // 本轮按运营商的结果条数 / 缺了哪一网 / 实际粘住的探针来自哪几网
    perIsp: counts,
    missingIsp: missing,
    probeIsp: [...stickyIsps].filter((x) => x !== "CN"),
  };
  await writeKvValue({ ...kv, key: STATE_KEY, value: JSON.stringify(nextState), fetchImpl });
  return { tested: targets.length, results: fresh.length, ok: okCount, rateLimited, verified, perIsp: counts, missingIsp: missing };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  installFetchTimeout();
  applyInstanceConfig();
  const kv = {
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    namespaceId: process.env.CLOUDFLARE_NAMESPACE_ID,
    apiToken: process.env.CLOUDFLARE_API_TOKEN,
  };
  const token = process.env.GLOBALPING_TOKEN || "";
  // 匿名额度 250 次/小时（按出口 IP，GitHub runner 上与他人共享），强烈建议配 GLOBALPING_TOKEN
  // 有 token 时 500 次/小时，与 China Host Check 共用；每个目标 3 次，默认 120 个目标留出余量
  const budget = Number(process.env.CN_PROBE_BUDGET) || (token ? 120 : 60);
  // 社区实测池默认关闭；填 COMMUNITY_POOL_URL（如 https://sub.example.com/cn-verified）才拉取
  const communityUrl = process.env.COMMUNITY_POOL_URL || "";
  // PUBLIC_CN_VERIFIED=1：公开 /cn-verified，把你的国内已验证 IP 分享给复刻者（只有 IP、延迟、机房，不含域名）
  const publicVerified = process.env.PUBLIC_CN_VERIFIED === "1";
  // SUB_DEFAULT_ISP=CT|CU|CM：edgetunnel 拉订阅时默认按这个运营商排序（它的 sub:// 带不了 ?isp=）
  const defaultIsp = process.env.SUB_DEFAULT_ISP || "";
  // 手机实测结果（cf-termux-pick 的 best-ips.json 的 raw 地址），不填就不收
  const phoneUrl = process.env.PHONE_RESULTS_URL || "";
  // CN_PROBE_MODE=ping 退回 TCP 握手；SUB_LANDING=US 只要落美国机房的节点
  const mode = probeMode();
  const landing = resolveLanding(process.env);
  // 只有定时触发才看间隔；手动触发总是跑
  const minGapMs = process.env.GITHUB_EVENT_NAME === "schedule" ? readMinGapMs() : 0;
  runChinaProbe({ kv, token, budget, communityUrl, publicVerified, defaultIsp, phoneUrl, mode, landing, minGapMs }).catch((error) => {
    console.error(`失败: ${error.message}`);
    process.exitCode = 1;
  });
}
