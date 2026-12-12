# 定时任务

三个 workflow 靠 GitHub Actions 的 `schedule` 跑，cron 全是 UTC。

| Workflow | cron (UTC) | 实际间隔 | 干什么 |
|---|---|---|---|
| `Update Preferred Subscription` | `10 */6 * * *` | 6 小时 | 汇总候选源 → 美国初筛 → 写 KV |
| `China Probe (Globalping)` | `13 * * * *` | 脚本自限约 100 分钟 | Globalping 国内三网 HTTPS 实测 |
| `China Host Check (Globalping)` | `50 1,7,13,19 * * *` | 6 小时 | 域名体检 + IP×域名组合测 |

## 三个必须知道的坑

**1. GitHub 的 schedule 是尽力而为，会丢、会晚。**
文档只承诺 best-effort，高峰期整点前后尤其容易丢。所以 China Probe 的 cron 写每小时 —— 脚本自己有 `CN_PROBE_MIN_GAP_MIN`（默认 100 分钟）闸门兜住频率，丢一次还有下一次顶上。手动触发 `workflow_dispatch` 不走这个闸门。

**2. 仓库不能是 fork。**
公共仓库的 fork，`schedule` 默认关闭；即使手动开了，fork 网络里的调度也被显著降级（实测命中率 0–15%）。本仓库已用 `Settings → General → Danger Zone → Leave fork network` 脱离 fork 网络。**别再 fork 别人的仓库来用**，直接 clone 建独立仓库。

**3. 公共仓库连续 60 天无活动，schedule 会被自动禁用。**
届时 Actions 列表会出现黄色横幅，点 `Enable workflow` 恢复；提一个 commit 也能唤醒。`/api/gh-dispatch` 收到 422 时会先 `PUT .../enable` 再重试，所以这条规则不需要人工干预。

## 两个实测任务不能共用一把锁

`china-probe.yml` 用 `group: preferred-sub-generator-cn-kv`，`china-host.yml` 用 `group: preferred-sub-generator-cn-host` —— **必须是两个不同的组**。

两者写同一批 KV key，但都是 `cancel-in-progress: false`，同组会纯排队：一个卡到 `timeout-minutes: 20`，后面那个就干等，本就稀疏的触发会被进一步推后。分开各跑各的，KV 写入幂等，撞了也没事。

## 外部定时器（Vercel）

GitHub 自己的 cron 实测命中率只有 0–15%，所以另起一条：Vercel 每 2 小时调一次 `/api/gh-dispatch`，由它去给 GitHub 打 `workflow_dispatch`。配置与自检见 [Vercel 外部定时器](./vercel-cron.md)。

## 怎么确认调度还活着

不带 token 就能查：

```bash
curl -s "https://api.github.com/repos/<owner>/<repo>/actions/runs?event=schedule&per_page=5" \
  | grep -E '"created_at"|"name"|"conclusion"'
```

看 `created_at` 的间隔对不对得上 cron。连续几天明显少于预期，就是被降级或禁用了，按上面三条排查。

## 变量

`CN_PROBE_MIN_GAP_MIN`（默认 100，单位分钟）控制 China Probe 的间隔闸门，设 `0` 关闭。其余变量见主 [README](../README.md#配置)。
