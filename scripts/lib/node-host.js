// relay 验证用的 SNI/Host：优先客户端真实发出的 SNI（VLESS_SNI），
// 没配则用 VLESS_HOST，都没配用 speed.cloudflare.com（能回 trace 就说明转发到了 CF）。
// 运行时再读 env，不要在模块顶层快照：instance.json 的值由 applyInstanceConfig()
// 在启动后注入 process.env，调用时读到的才是生效值。
export function relayCheckHost(env = process.env) {
  // 先 trim 再 fallback：空白字符串也是“未配”，不能让它短路掉后面的值。
  const sni = String(env.VLESS_SNI || "").trim();
  if (sni) return sni;
  const host = String(env.VLESS_HOST || "").trim();
  if (host) return host;
  return "speed.cloudflare.com";
}
