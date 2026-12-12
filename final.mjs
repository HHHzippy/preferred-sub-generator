import fs from "node:fs";
const dec = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
const MAP = [["默认", "def"], ["电信", "ct"], ["联通", "cu"], ["移动", "cm"]];
for (const [label, f] of MAP) {
  const t = fs.readFileSync(process.env.TEMP + "/f_" + f + ".txt", "utf8");
  const lines = t.split(/\r?\n/).filter((x) => x.trim());
  const tags = lines.map((l) => dec((l.split("#")[1] || "")));
  const cnt = {};
  let un = 0;
  for (const x of tags) {
    if (x.includes("未实测")) { un++; continue; }
    const k = /香港|HKG/.test(x) ? "HKG" : /新加坡|SIN/.test(x) ? "SIN" : /日本|NRT|东京/.test(x) ? "NRT"
      : /洛杉矶|LAX/.test(x) ? "LAX" : /圣何塞|SJC/.test(x) ? "SJC" : /西雅图|SEA/.test(x) ? "SEA"
      : /首尔|ICN/.test(x) ? "ICN" : /台湾|TPE/.test(x) ? "TPE" : "其它";
    cnt[k] = (cnt[k] || 0) + 1;
  }
  const rtts = tags.map((x) => Number((x.match(/(\d+)ms/) || [])[1])).filter(Number.isFinite);
  const top = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0];
  const share = top ? Math.round((top[1] / lines.length) * 100) : 0;
  console.log(
    label.padEnd(4), "节点", String(lines.length).padStart(2),
    "| 未实测", String(un).padStart(2),
    "| RTT", (rtts.length ? Math.min(...rtts) + "-" + Math.max(...rtts) : "?").padEnd(9),
    "| 单机房占比", (top ? top[0] + " " + share + "%" : "-").padEnd(11),
    "|", JSON.stringify(cnt),
  );
}
