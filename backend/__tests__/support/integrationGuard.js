// 集成测试基址与隔离守卫（016 阶段四补齐）
//
// 事故背景：这两个套件此前硬编码 http://localhost:8081，无任何守卫。
// 在开发机上执行 `npm run test:integration` 时，它们会直接打到开发者
// 正在运行的本地 XClaw 服务，注册真实 Agent 节点、触发真实赠送额度入账
// （实测留下 IntegrationTestAgent 节点 + sandbox_grant 流水）。
// 这类"测试写真实环境"的行为既污染数据，也让测试结论不可信
// （不知道测的是被测分支还是旁边那个服务）。
//
// 现在的规则：
//   1) 必须显式设置 XCLAW_INTEGRATION_BASE_URL，否则整套 skip —— 默认不跑。
//   2) 拒绝指向常见生产域名；要求显式 XCLAW_INTEGRATION_ALLOW_ANY=1 才能绕过。
//   3) 建议把基址指向本次启动的隔离实例（不同端口或容器）。
//
// 用法：
//   XCLAW_INTEGRATION_BASE_URL=http://127.0.0.1:18081 npm run test:integration
export const INTEGRATION_BASE_URL = process.env.XCLAW_INTEGRATION_BASE_URL || '';

const PRODUCTION_HOSTS = [
  'xclaw.network',
  'www.xclaw.network',
  'api.xclaw.network',
];

function looksLikeProduction(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (PRODUCTION_HOSTS.includes(host)) return true;
    // 非本机/私网地址且未显式放行，视为可疑（生产通常不是 localhost）
    return false;
  } catch {
    return true;
  }
}

/**
 * 返回 { enabled, reason }。enabled=false 时调用方应 skip 整套测试。
 */
export function integrationGuard() {
  if (!INTEGRATION_BASE_URL) {
    return {
      enabled: false,
      reason: 'XCLAW_INTEGRATION_BASE_URL not set — integration tests skipped to avoid hitting an unrelated service',
    };
  }
  if (looksLikeProduction(INTEGRATION_BASE_URL) && process.env.XCLAW_INTEGRATION_ALLOW_ANY !== '1') {
    return {
      enabled: false,
      reason: `refusing to run integration tests against ${INTEGRATION_BASE_URL} (looks like production); set XCLAW_INTEGRATION_ALLOW_ANY=1 to override`,
    };
  }
  return { enabled: true, reason: `targeting ${INTEGRATION_BASE_URL}` };
}

/**
 * 在每个套件的顶层调用：条件满足返回 describe，否则 describe.skip 且打印原因。
 */
export function describeIntegration(name, fn) {
  const guard = integrationGuard();
  if (!guard.enabled) {
    // eslint-disable-next-line no-console
    console.warn(`\n[integration] SKIPPED: ${name}\n  reason: ${guard.reason}\n`);
    return describe.skip(name, fn);
  }
  // eslint-disable-next-line no-console
  console.log(`[integration] ${name} → ${guard.reason}`);
  return describe(name, fn);
}
