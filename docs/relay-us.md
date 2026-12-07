# 美国反代池

## 为什么需要

联通 5G 等网络下，Cloudflare 官方 104 段经常不通，官方 IP 的出口地区还可能被判成香港。美国反代 IP 的出口跟着反代走（实测落在洛杉矶一带），访问 AI 服务更稳。

## 数据来源

`sources/edge/remote.json` 中的 `relay-us-*` 源：

| 源 | 说明 |
|---|---|
| `relay-us-zip` | `zip.cm.edu.kg/all.txt`，只取 `#US` 标签（`USA`、`美国` 也认）、443 端口 |
| `relay-us-countrymerge` | `countrymerge.pages.dev/all.txt`，同上 |
| `relay-us-nirevil` | NiREvil/vless `country_proxies/US.txt`（`IP 端口` 两列格式） |
| `relay-us-cmliu-dns` | `ProxyIP.US.CMLiussss.net` 的 A 记录（经 dns.google 解析） |
| `relay-us-fofa` | 仓库内 `sources/relay/fofa/` 目录，读取其中全部 `.txt` / `.csv` / `.gz` |
| `relay-us-netlas` | 仓库内 `sources/relay/netlas/` 目录，Netlas（海外测绘平台）导出，格式同上 |
| `relay-us-ipdb` | 仓库内 `sources/relay/ipdb/` 目录，IPDB BestProxy 快照（2026-12-06 版合并去重 729 个，含 #US 5 个 + 自扫美国 6 个），一行一个 IP，默认 443 端口，仓库 Update 按 /cdn-cgi/trace 初筛 + 国内实测自动淘汰 |
| `relay-us-quake` | 仓库内 `sources/relay/quake/` 目录，360 Quake 实测快照（2026-12-06 版去重 8274 个，未实名只能看结果、导出按钮点不了），一行一个 IP，默认 443，仓库 Update 自筛 |
| `relay-us-fission` | [CloudflareCDNFission](https://github.com/LeilaoMi/CloudflareCDNFission) 每天自动采集的 `output/ips.txt`（Netlas 切片 + 同 IP 域名裂变，已剔除官方段），只在本仓库启用 |

所有 `relay-*` 源都会剔除混入的 Cloudflare 官方段 IP，只保留 443 端口的 IPv4。设 Actions 变量 `ALLOW_RELAY=0` 可整体关闭。

## 筛选流程

1. **美国初筛**（Update，每 6 小时）：relay 的美国初筛与国内探针统一按 `VLESS_SNI`（未配则 `VLESS_HOST`，都没有时用 `speed.cloudflare.com`）验证，以该值为 SNI，对每个 IP 的 443 端口请求 `/cdn-cgi/trace`，要求返回 `cf-ray`（说明转发到了 Cloudflare），同时拿到落地机房。落地不在 `SUB_LANDING` 白名单内的丢弃。其余按「西海岸（LAX / SJC / SFO / SEA / PDX）优先，再按延迟」排在待验证池 `CN_PENDING_IPS` 前面（池上限 `CN_PENDING_MAX`，默认 500）。cmliu 等在美国连不上的源不走这步，直接进待验证池。
2. **国内实测**（China Probe，约每 2 小时；每小时触发、按 `CN_PROBE_MIN_GAP_MIN` 跳过）：Globalping 三网探针以 HTTPS 请求 `/cdn-cgi/trace`，拿到 trace 且落地合格才算通过。每轮给没测过的美国反代固定 40% 额度；一个 /24 测过 3 个以上 IP 都不通时自动降额。
3. **进入订阅**：只有国内实测通过的反代 IP 才会进订阅，排序时加 `SUB_RELAY_BONUS_MS`（Pages 环境变量，默认 60ms，上限 200ms）。

## 每月更新 FOFA 数据（手机即可完成）

1. 打开 fofa.info，搜索：

   ```text
   server=="cloudflare" && port=="443" && header="Forbidden" && country=="US" && asn!="13335" && asn!="209242" && asn!="396982" && asn!="132892" && asn!="202623"
   ```

   注意 `header=` 是单等号（包含）。FOFA 的 `==` 是整个字段完全相等，响应头不可能只有 `Forbidden`，写成 `header==` 会一条都查不到。排除的 ASN：13335、209242、132892、202623 为 Cloudflare 自家，396982 为 Google Cloud。

2. 导出 CSV（免费账号每次最多 2990 行，字段不用裁剪）。
3. 手机浏览器打开仓库 → `sources/relay/fofa/` → **Add file → Upload files** → 选择刚导出的文件 → **Commit changes**。
4. 无需去重或改格式：Update 会从文件中提取全部 IP，失效的在美国初筛中自动淘汰。旧文件可删可留。

## Netlas 数据（FOFA 的海外补充）

查询语句（Community 免费版单次最多 200 条，按 IP 段切片导出，例如追加 `AND ip:"64.0.0.0/8"`）：

```text
http.headers.server:"cloudflare" AND port:443 AND http.status_code:403 AND geo.country:US AND host_type:ip AND NOT whois.asn.number:(13335 OR 209242 OR 132892 OR 202623 OR 396982)
```

导出的 IP 列表放进 `sources/relay/netlas/`，其余流程与 FOFA 相同。Netlas 的 ASN 字段是 `whois.asn.number`（写成 `asn:` 不生效）；这段排除若查不到结果，删掉即可，官方段 Update 也会自动剔除。

## Quake 与 IPDB 数据

- **Quake**：查询 `port:443 AND country:"United States" AND service.http.server:"cloudflare" AND NOT asn:13335 AND NOT asn:209242 AND NOT asn:132892 AND NOT asn:202623 AND NOT asn:396982`。未实名账号导不出，只能翻页抄；按城市或 ASN 切片可绕开每查询 10 页上限。结果一行一个 IP 放进 `sources/relay/quake/`。
- **IPDB**：直接下载 ymyuuu/IPDB 的 `BestProxy/proxy.txt`、`bestproxy&country.txt`、`bestproxy.txt`，合并后放进 `sources/relay/ipdb/`。

四个目录（fofa、netlas、quake、ipdb）都按目录读取，新文件以日期命名直接上传，旧文件可删可留。

不更新也能运行：zip、countrymerge、nirevil、cmliu-dns、fission 五个源自动更新，fofa、netlas、quake、ipdb 四个目录只是手动补充。
