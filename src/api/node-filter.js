const MAX_COLO_FILTER = 10;

export function parseColoFilter(value, request) {
  const requested = String(value || "")
    .split(",")
    .map((item) => item.trim().toUpperCase())
    .filter(Boolean)
    .slice(0, MAX_COLO_FILTER);
  if (requested.length === 0) return { requested: [], colos: [] };

  const colos = new Set();
  for (const item of requested) {
    if (item === "AUTO") {
      const own = String(request?.cf?.colo || "").trim().toUpperCase();
      if (own) colos.add(own);
      continue;
    }
    colos.add(item);
  }
  return { requested, colos: [...colos] };
}

function nodeColos(node) {
  return [node?.userColo, node?.colo]
    .filter(Boolean)
    .map((item) => String(item).trim().toUpperCase());
}

export function filterNodesByColo(nodes, colos) {
  const list = Array.isArray(nodes) ? nodes : [];
  if (!Array.isArray(colos) || colos.length === 0) {
    return { nodes: list, filtered: false, matched: false, fallback: false, matchedCount: list.length };
  }

  const wanted = new Set(colos);
  const matched = list.filter((node) => nodeColos(node).some((colo) => wanted.has(colo)));
  if (matched.length === 0) {
    return { nodes: list, filtered: true, matched: false, fallback: true, matchedCount: 0 };
  }
  return { nodes: matched, filtered: true, matched: true, fallback: false, matchedCount: matched.length };
}

// P2-11（2026-10-12 重设计，已删除）：多维加权评分公式
// score = (wS·带宽 + wC·落点加成 + 0.1) / (1 + wR·延迟 + wJ·抖动)
// 删除原因：公式试图用"美国扫描机的数据"回答"哪个节点对 Leo 最快"，
// 这是 demo 数据冒充真实信号（Karpathy：对 demo 免疫）。
// 唯一真实信号是 Leo 本机的实测（probe-ips.js → ip-feedback）。
// 新模型：实测 ok 的按实测 RTT 排序；没测过的只保证"活着"，不排名。
// 5 个 SUB_SCORE_W_* 权重旋钮一并删除（DHH：偏好设置是逃避艰难决定）。

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

// 排序：新鲜实测在前，快照兜底（stale）一律排在新鲜实测之后；
// 同类里按稳定排序分（RTT 分桶 + 远端机房/失败率加罚 − 反代加分）升序。
// 分数打平时（同一个 20ms 档）依次比国内成功率、样本数、实测 RTT，最后才保持池顺序（美国延迟）。
function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
function byRank(a, b) {
  const sa = a.score?.stale ? 1 : 0;
  const sb = b.score?.stale ? 1 : 0;
  if (sa !== sb) return sa - sb;
  const ra = Number(a.score?.rank) - (a.bonus || 0);
  const rb = Number(b.score?.rank) - (b.bonus || 0);
  if (Number.isFinite(ra) && Number.isFinite(rb)) {
    if (ra !== rb) return ra - rb;
    const okA = num(a.score?.successRate);
    const okB = num(b.score?.successRate);
    if (okA !== null && okB !== null && okA !== okB) return okB - okA;
    const nA = num(a.score?.samples);
    const nB = num(b.score?.samples);
    if (nA !== null && nB !== null && nA !== nB) return nB - nA;
    if (a.rtt !== b.rtt) return a.rtt - b.rtt;
    return 0;
  }
  return (a.rtt - (a.bonus || 0)) - (b.rtt - (b.bonus || 0));
}

// 实测 RTT 淘汰门槛：超过这个值的节点对 Leo 的线路基本不可用。
// 这是约束（ToiCF：每个关键数字都要能说出为什么），不是偏好。
const DEFAULT_RTT_DROP_MS = 1000;

export function readRttDropMs(env = {}) {
  const n = Number(env.SUB_RTT_DROP_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_RTT_DROP_MS;
}

function resolveRttDropMs(options = {}) {
  if (options.rttDropMs != null && Number.isFinite(Number(options.rttDropMs)) && Number(options.rttDropMs) > 0) {
    return Number(options.rttDropMs);
  }
  return readRttDropMs(options.env || {});
}

// 一条实测记录算"可用"的唯一标准：没判死、RTT 有限、没超过淘汰门槛
export function isMeasuredOk(score, rttDropMs) {
  if (!score || score.unreachable || score.unproven) return false;
  const rtt = Number(score?.rtt);
  return Number.isFinite(rtt) && rtt > 0 && rtt <= rttDropMs;
}

export function decorateMeasured(node, score) {
  const rtt = Number(score?.rtt);
  if (!score || score.unreachable || !Number.isFinite(rtt)) return node;
  return {
    ...node,
    userRtt: round(rtt, 1),
    userColo: score.colo || undefined,
    userRegion: score.region || undefined,
    userSpeed: score.speed != null && Number.isFinite(Number(score.speed)) ? round(Number(score.speed), 2) : undefined,
    userSamples: Number.isFinite(Number(score.samples)) ? Number(score.samples) : undefined,
  };
}

// 两池模型（2026-10-12）：
// 池 A：Leo 实测 ok 的节点，按实测 RTT 升序——这是唯一真实信号，快者先。
// 池 B：其余过审节点（6 小时内验证活着），保持池顺序——不假装知道快慢。
// 实测判死的直接剔除；若全部判死则保留原列表（订阅不断流）。
export function orderNodesByMeasurement(nodes, scores, options = {}) {
  const list = Array.isArray(nodes) ? nodes : [];
  const rttDropMs = resolveRttDropMs(options);

  const alive = list.filter((node) => scores?.get(node?.address)?.unreachable !== true);
  const base = alive.length > 0 ? alive : list;

  const measured = [];
  const rest = [];
  base.forEach((node) => {
    const score = scores?.get(node?.address);
    if (isMeasuredOk(score, rttDropMs)) {
      measured.push({ node, score, rtt: Number(score.rtt) });
    } else {
      rest.push(node);
    }
  });

  // 实测 RTT 升序；RTT 相同保持原序（稳定）
  measured.sort(byRank);

  return [
    ...measured.map(({ node, score }) => decorateMeasured(node, score)),
    ...rest,
  ];
}

// 旧名保留为别名，测试与外部调用过渡用（下个版本删除）
export const rankNodesByScore = orderNodesByMeasurement;

// 抽样权重：有 Leo 实测的 3，没测过的 1。
// 实测只抬高被抽中的概率，不决定入选资格——加权参考，不是排行榜。
export function sampleWeight(score, rttDropMs) {
  return isMeasuredOk(score, rttDropMs) ? 3 : 1;
}

export function sampleNodes(nodes, { limit, scores, random = Math.random, rttDropMs, env } = {}) {
  const list = Array.isArray(nodes) ? nodes : [];
  const dropMs = rttDropMs ?? readRttDropMs(env || {});

  // 与排序模式相同口径：本地实测判死的剔除；若全部判死则保留全量，避免订阅被清空
  let base = list;
  if (scores && scores.size > 0) {
    const filtered = list.filter((node) => scores.get(node?.address)?.unreachable !== true);
    if (filtered.length > 0) base = filtered;
  }

  const cap = Number.isFinite(Number(limit)) && Number(limit) > 0
    ? Math.min(Number(limit), base.length)
    : base.length;

  // Efraimidis–Spirakis 加权不放回抽样：key = random^(1/weight)，权重越高越容易排前面
  const keyed = base.map((node) => {
    const score = scores?.get(node?.address);
    const weight = sampleWeight(score, dropMs);
    const draw = Number(random());
    const safe = Number.isFinite(draw) ? Math.min(Math.max(draw, Number.EPSILON), 1 - Number.EPSILON) : 0.5;
    return { node: decorateMeasured(node, score), key: safe ** (1 / weight) };
  });

  keyed.sort((a, b) => b.key - a.key);
  return keyed.slice(0, cap).map((entry) => entry.node);
}

export function preferredPort(node, portOrder) {
  const ports = Array.isArray(node?.ports)
    ? node.ports.map(Number).filter((port) => Number.isFinite(port) && port > 0)
    : [];
  // P1-3: 默认 443 优先；SUB_PREFERRED_PORTS 覆盖时按给定顺序选
  const order = Array.isArray(portOrder) && portOrder.length > 0 ? portOrder : [443];
  for (const preferred of order) {
    if (ports.includes(preferred)) return preferred;
  }
  if (node?.port != null && Number.isFinite(Number(node.port))) return Number(node.port);
  return ports[0] ?? null;
}

export function withPreferredPort(node, portOrder) {
  const port = preferredPort(node, portOrder);
  return port == null ? node : { ...node, port };
}

// 国内视角稳定输出（2026-10-12，对齐 cmliu 的"固定名单"思路）：
// 1. 国内本机实测 ok 的节点，按实测 RTT 升序——唯一真实信号；
// 2. 手动置顶节点（sources/edge/manual.txt，你自己确认能用的 IP/域名）；
// 3. 前两类不足 minNodes 时，才用过审池按固定顺序补齐（确定性，不随机）。
// 每次拉取结果相同，edgetunnel 不会每次换一批没验证过的 IP。
const DEFAULT_MIN_NODES = 10;
const PINNED_SOURCES = new Set(["edge-manual", "pinned"]);

// 反代 IP（relay-* / cmliu 源）国内实测通过时排序加分：联通 5G 上官方 104 段常不通，
// 美国反代出口跟着反代走（实测落洛杉矶），对 AI 站更稳。SUB_RELAY_BONUS_MS=0 关掉。
const DEFAULT_RELAY_BONUS_MS = 60;
const MAX_RELAY_BONUS_MS = 200;
export function readRelayBonusMs(env = {}) {
  const raw = env.SUB_RELAY_BONUS_MS;
  if (raw === undefined || raw === null || String(raw).trim() === "") return DEFAULT_RELAY_BONUS_MS;
  const n = Number(raw);
  // 负数/非法 → 60，上限 200，静默回落（Worker 端不打日志，避免刷日志）。
  if (!Number.isFinite(n) || n < 0) return DEFAULT_RELAY_BONUS_MS;
  return Math.min(n, MAX_RELAY_BONUS_MS);
}
export function isRelayNode(node) {
  return /^(cmliu|relay-)/.test(String(node?.source || ""));
}

export function readMinNodes(env = {}) {
  const n = Number(env.SUB_MIN_NODES);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_MIN_NODES;
}

// 单个落地机房最多占名单的比例（默认 0.6）。0 = 不限，1 = 等于不限。
// 为什么需要：实测 `/sub` 50 个节点里 44 个都是 HKG —— 排序没错（香港确实快），
// 但全押一个机房等于把一个可用性问题换成一个可用性灾难：HKG 拥塞时整个订阅一起废。
// 0.6 的意思是「最快的那个机房最多占 6 成，剩下 4 成给次快的其它机房」——
// 既不打乱速度排序（前 30 个还是全 HKG），又留了退路。
const DEFAULT_COLO_MAX_SHARE = 0.6;

export function readColoMaxShare(env = {}) {
  const raw = env.SUB_COLO_MAX_SHARE;
  if (raw === undefined || raw === null || String(raw).trim() === "") return DEFAULT_COLO_MAX_SHARE;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_COLO_MAX_SHARE;
  return Math.min(n, 1);
}

// 打散用的机房码：优先国内实测拿到的 userColo（真实入口），
// 没有就用美国初筛的 colo —— 它对「你从国内会落到哪」不准（见 utils/colo.js 注释），
// 但用来判断「这两个 IP 是不是同一台边缘」足够，比把未实测节点全当成「无机房」好。
export function nodeColoCode(node) {
  return String(node?.userColo || node?.colo || "").trim().toUpperCase();
}

// 按落地机房配额挑：rank 升序扫，每个 colo 最多 ceil(cap * share) 个。
// 规则（顺序很重要）：
//   1) 按配额挑，排在前面的先占位；超额的同机房节点进 overflow（不入选）
//   2) overflow 里的节点可以「换」成 fallback 里其它机房的节点——只做等量替换，
//      不新增、不插队，所以手动置顶/实测排序不会被打乱
//   3) fallback 也换完了还有空位，才用 overflow 补回（宁可集中，也不给空订阅）
// 早先版本把「补 overflow」放在「换 fallback」之前，结果 44 个 HKG 一补就补回去，等于没打散。
export function diversifyByColo(nodes, { cap, share, coloOf = nodeColoCode, fallback = [] } = {}) {
  const list = Array.isArray(nodes) ? nodes : [];
  const limit = Number.isFinite(Number(cap)) && Number(cap) > 0 ? Math.min(Number(cap), list.length) : list.length;
  const ratio = Number.isFinite(Number(share)) && Number(share) >= 0 ? Math.min(Number(share), 1) : DEFAULT_COLO_MAX_SHARE;
  if (limit === 0) return [];
  if (ratio === 0) return list.slice(0, limit);

  const perColoCap = Math.max(1, Math.ceil(limit * ratio));
  const used = new Map();
  const out = [];          // 保留原顺序的槽位
  const overflow = [];     // { node, index } 超额，可被替换
  const have = new Set();
  const coloOfNode = (n) => String(coloOf(n) || "").trim().toUpperCase();

  list.forEach((node, index) => {
    if (index >= limit && out.length >= limit) return;
    const code = coloOfNode(node);
    if (code && (used.get(code) || 0) >= perColoCap) {
      overflow.push({ node, index });
      return;
    }
    if (code) used.set(code, (used.get(code) || 0) + 1);
    out.push({ node, index });
    have.add(node.address);
  });

  // 2) 等量替换：ovflow 换来 fallback 里「配额没满的其它机房」
  if (overflow.length > 0) {
    const pool = (Array.isArray(fallback) ? fallback : []).filter((n) => n && !have.has(n.address) && coloOfNode(n));
    let p = 0;
    for (const slot of overflow) {
      if (p >= pool.length) break;
      // 找一个配额没满的机房
      let pick = null;
      for (let i = p; i < pool.length; i++) {
        const cand = pool[i];
        const code = coloOfNode(cand);
        if ((used.get(code) || 0) >= perColoCap) continue;
        pick = cand;
        pool.splice(i, 1); // 用掉就从候选里移除
        p = 0;
        break;
      }
      if (!pick) break;
      const code = coloOfNode(pick);
      used.set(code, (used.get(code) || 0) + 1);
      have.add(pick.address);
      // 就地替换，保持原位置（排序语义不变）
      const at = out.findIndex((o) => o.index === slot.index);
      if (at >= 0) out[at] = { node: pick, index: slot.index };
      else out.push({ node: pick, index: slot.index });
    }
  }

  // 3) 还有空位就用 overflow 补回（同机房多出来的，仍然是最快的那批实测节点）
  if (out.length < limit) {
    for (const slot of overflow) {
      if (out.length >= limit) break;
      if (have.has(slot.node.address)) continue;
      out.push(slot);
      have.add(slot.node.address);
    }
  }

  // 4) 最后才用未实测节点补（换不来多样性宁可少给，也不拿未知质量凑数）
  if (out.length < limit) {
    for (const node of Array.isArray(fallback) ? fallback : []) {
      if (out.length >= limit) break;
      if (!node || have.has(node.address)) continue;
      out.push({ node, index: list.length + out.length });
      have.add(node.address);
    }
  }

  // 按原 index 排序 = 回到 rank 序 / 置顶优先级
  return out.sort((a, b) => a.index - b.index).slice(0, limit).map((o) => o.node);
}

export function coloHistogram(nodes, coloOf = (n) => n?.userColo) {
  const out = {};
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const code = String(coloOf(node) || "").trim().toUpperCase() || "?";
    out[code] = (out[code] || 0) + 1;
  }
  return out;
}

export function selectVerifiedNodes(nodes, scores, { limit, minNodes, env = {}, rttDropMs, fill = true } = {}) {
  const list = Array.isArray(nodes) ? nodes : [];
  const dropMs = rttDropMs ?? readRttDropMs(env);
  const floor = minNodes ?? readMinNodes(env);
  const cap = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : list.length;

  const isDead = (node) => scores?.get(node?.address)?.unreachable === true;
  const relayBonus = readRelayBonusMs(env);
  const measured = [];
  const pinned = [];
  const rest = [];
  for (const node of list) {
    if (isDead(node)) continue;
    const score = scores?.get(node?.address);
    if (isMeasuredOk(score, dropMs)) measured.push({ node, rtt: Number(score.rtt), score, bonus: isRelayNode(node) ? relayBonus : 0 });
    else if (PINNED_SOURCES.has(node?.source)) pinned.push(node);
    else rest.push(node);
  }
  measured.sort(byRank);

  const verified = [...measured.map(({ node, score }) => decorateMeasured(node, score)), ...pinned];
  // fill=false（开了落地白名单）：没实测过的节点证明不了落地，不拿来补位
  const filler = fill && verified.length < floor ? rest.slice(0, floor - verified.length) : [];
  let result = [...verified, ...filler];
  // 全部被判死时保留原列表，订阅不断流（开了白名单也一样：稳定优先，空订阅比落地不符更糟；
  // 实际很少走到这里，前面有落地合格的国内快照兜底）
  if (result.length === 0) result = list.slice();
  // 按落地机房打散，避免 50 个节点全落在同一个 colo（SUB_COLO_MAX_SHARE=0 关闭）。
  // fallback 传「整池没实测的节点」，配额满时可以掺进来保证机房多样性。
  const fallback = rest.length > 0 ? rest.slice() : list.slice();
  // 由 colo 打散决定「谁入选」，但顺序仍须满足原语义：实测 ok 的一律排在未实测之前。
  // 打散会把 fallback 的未实测节点插到 overflow 的原位置（可能落在实测节点前面），
  // 这里再做一次稳定分区，把未实测的挪到后面，两组内部各自保持 rank 顺序。
  const picked = diversifyByColo(result, { cap, share: readColoMaxShare(env), fallback });
  const measuredSet = new Set(measured.map((m) => m.node.address));
  const isMeasured = (n) => measuredSet.has(n.address) || (n.userRtt != null && Number.isFinite(Number(n.userRtt)));
  return [...picked.filter(isMeasured), ...picked.filter((n) => !isMeasured(n))].slice(0, cap);
}
