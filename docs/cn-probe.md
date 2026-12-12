# 国内实测：探针、排序、机房分布

China Probe 借 Globalping 的中国三网家宽探针做 HTTPS `/cdn-cgi/trace` 实测。
这一节记的是**实测里踩过的坑和现在的实际行为**，不是设计意图。

## 探针定位：移动不能只靠 AS9808

`scripts/lib/globalping.js` 里每网给一组候选 ASN：

```js
export const ISP_ASN_LIST = {
  CT: [4134],
  CU: [4837],
  CM: [9808, 56041],   // 9808 时有时无，必须给备选
};
```

**为什么**：AS9808（China Mobile）在 Globalping 探针列表里**有**（柳州、北京各一台，都带 `eyeball-network`），
但按 `{country:"CN", asn:9808, tags:["eyeball-network"]}` 请求时**经常返回 `422 no_probes_found`**——
同一分钟内对着不同 target 反复试都一样，是 Globalping 侧的 location 匹配行为，不是探针下线。

只写 9808 的后果：三网请求静默降级成两网（`probesCount=2`），移动永久拿不到数据，
`CN_VERIFIED.CM` 恒空，`?isp=cm` 只能靠无标记数据凑数。

**现在的实测**（2026-12-13，四个 location 一起发）：

```
probesCount=4 [AS4134(Xi'an), AS4837(Guilin), AS9808(Beijing), AS56041(Beijing)]
probesCount=4 [AS4134(Hangzhou), AS4837(Guilin), AS9808(Beijing), AS56041(Beijing)]
probesCount=4 [AS4134(Dongguan), AS4837(Guilin), AS9808(Beijing), AS56041(Beijing)]
```

连测三轮稳定 4 个探针。多给一个 location 不会让 Globalping 报错——没探针的那个被跳过。

其它可用的移动家宽 ASN（实测）：`24445`、`56040`、`56045`、`56048`。
不可用：`24400`、`56042`、`56044`、`56046`、`56047`（均 `no_probes_found`）。

## 粘性探针：按实际命中数，不是请求数

```js
// 至少两网才有跨运营商比较的意义
if (stickyIsps.size >= 2) sticky = created.id;
```

**为什么不是 `probesCount >= 3`**：少一网时那个条件永不成立 → 每条测量重新随机选探针 →
A 在广州测、B 在南京测，RTT 没法比较。实测同一 IP 同一运营商，三次落在长沙是 324/283/257 ms，
一旦跨到柳州就是 1396 ms，差 4.7 倍。

`stickyIsps` 统计的是**真正拿到结果的运营商**（按 `ispLabel(probe)` 去重），
不是请求里写了几个 location。

## 缺口必须吵

每轮把实际拿到的运营商写进 `CN_PROBE_STATE`：

```json
{ "perIsp": { "CT": 117, "CU": 117, "CM": 117 }, "missingIsp": [], "probeIsp": ["CT","CU","CM"] }
```

`/status` 的 `cnProbe` 直接透出这三个字段。少一网会在 CI 日志里打
`探针缺口：只测到 CT/CU（缺 CM），本轮按 2 网降级运行`，不再静默。

## 排序与机房分布

`rank` 只用国内实测的 RTT（20 ms 分桶）+ 远端机房加罚 + 失败率加罚 + 老化，
美国初筛的延迟**不参与排序**——它测的是「这台机在美国能不能到 CF」，与你在国内用得快不快无关。

### 为什么限制单机房占比

实测发现 `/sub` 的 50 个节点里 44 个落在 HKG。排序本身没错（香港确实最快），
但全押一个机房等于把一个可用性问题换成一个可用性灾难：HKG 拥塞时整个订阅一起废。

`SUB_COLO_MAX_SHARE`（默认 `0.6`）限制单个机房最多占名单的比例：

| 值 | 行为 |
|---|---|
| `0.6`（默认） | 最快的机房最多占 6 成，剩下 4 成给次快的其它机房 |
| `0` 或 `1` | 关闭，回到「谁快给谁」，可能全部同机房 |

打散规则（顺序很重要）：

1. 按配额从候选里挑，排前面的先占位；同机房超额进 overflow
2. overflow 可以**等量换成** fallback 里其它机房 —— 只替换不插队，rank 顺序不变
3. 还不够就用 overflow 补回（同机房实测的次优节点）
4. **不拿未实测节点凑数** —— `limit` 是上限不是指标，实测够几个给几个

实测效果：

| 视图 | 节点 | 未实测 | RTT | 单机房占比 |
|---|---|---|---|---|
| 默认 | 50 | 0 | 90–200 ms | HKG 60% |
| `?isp=ct` | 50 | 0 | 48–168 ms | SIN 60% |
| `?isp=cu` | 50 | 0 | 88–208 ms | LAX 42% |
| `?isp=cm` | 50 | 0 | 32–204 ms | HKG 60% |

### 运营商视图里「无标记数据」的处理

`filterEntriesByIsp` 保留没有 `CN-CT/CU/CM` 标记的记录（反代池、社区池、老数据），
只剔除**明确属于别的运营商**的。原因：直接丢弃会让某些运营商视图凭空变空。

副作用要说清楚：`?isp=cm` 里那些无标记节点**不是移动探针测的**。
要看真正按移动实测排的，看 `CN_VERIFIED.CM`（现在有数据了）。

## 节点名里的机房

`userColo`（国内探针看到的落地机房）优先，没有才用 `colo`（美国初筛看到的）。
Anycast 下这两个经常不一样——美国看到 PDX，国内看到 HKG。名字只用国内的，
因为那才是你实际接入的入口。

## 相关变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `CN_PROBE_BUDGET` | 120（有 token）/ 60 | 每轮测多少个目标 |
| `CN_PROBE_MIN_GAP_MIN` | 100 | 两轮最小间隔（分钟），`0` 关闭 |
| `CN_PROBE_MODE` | `http` | `ping` 退回 TCP 握手（测不到 1034/落地机房） |
| `SUB_COLO_MAX_SHARE` | `0.6` | 单机房占比上限，`0` 关闭 |
| `SUB_RTT_DROP_MS` | `1000` | 超过这个 RTT 判死 |
| `SUB_MIN_NODES` | `10` | 实测不够时最多补这么多未实测节点 |
| `SUB_VERIFIED_DAYS` | `3` | 只用最近几天的实测 |
