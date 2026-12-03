// 共用测试 helper：buildUpdatePayload 场景对进程环境变量的隔离。
// 显式给出预期结果所需的 CN_PENDING_MAX / ALLOW_RELAY，跑完在 finally 里
// 恢复原值（含原值未设置时删除）。否则以 CN_PENDING_MAX=0 或 ALLOW_RELAY=0
// 启动 npm test 时，断言会被外层环境带偏。
// （ALLOW_RELAY=0 时所有远程源只保留 CF 官方段，CSV 里的非官方 IP 会被剔掉，
// 这是生产既定行为。）
import { buildUpdatePayload } from "../../scripts/update-kv.js";

export async function runPayloadWithEnv(payloadOptions, { pendingMax = "500", allowRelay = "1" } = {}) {
  const prevPendingMax = process.env.CN_PENDING_MAX;
  const prevAllowRelay = process.env.ALLOW_RELAY;
  try {
    process.env.CN_PENDING_MAX = pendingMax;
    process.env.ALLOW_RELAY = allowRelay;
    return await buildUpdatePayload(payloadOptions);
  } finally {
    if (prevPendingMax === undefined) delete process.env.CN_PENDING_MAX;
    else process.env.CN_PENDING_MAX = prevPendingMax;
    if (prevAllowRelay === undefined) delete process.env.ALLOW_RELAY;
    else process.env.ALLOW_RELAY = prevAllowRelay;
  }
}
