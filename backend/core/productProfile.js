// 产品面开关
//
// XClaw 正在从 v3「Agent 网络平台」收窄为 V5「跨组织委托记录系统」。
// PRODUCT_PROFILE=v5（默认）只暴露委托/回执/对账 + 网关执行边界 + 试点演示；
// 旧的市场、社交、联邦、支付、声誉等路由用 PRODUCT_PROFILE=legacy 才能访问。
// 不删除公开 API 的历史实现，只做默认隔离。

export const PRODUCT_PROFILES = Object.freeze(['v5', 'legacy']);

export function normalizeProductProfile(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  return raw === 'legacy' ? 'legacy' : 'v5';
}

export function getProductProfile() {
  return normalizeProductProfile(process.env.PRODUCT_PROFILE);
}

export function isV5Profile() {
  return getProductProfile() === 'v5';
}

// V5 产品面允许的路由前缀（按路径段匹配，避免 /v1/agents 误匹配 /v1/agents-xxx）
export const V5_ALLOWED_PREFIXES = Object.freeze([
  '/health',
  '/metrics',
  '/v1/gateway',
  '/v1/pilot',
  '/v1/delegations',
  '/v1/statements',
  '/v1/auth',
  '/v1/admin',
]);

export function isPathAllowedInV5(pathname) {
  const path = String(pathname || '/');
  return V5_ALLOWED_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

export function isLegacyPathInV5(pathname) {
  return !isPathAllowedInV5(pathname);
}

// Express 中间件：V5 下对 legacy 路由返回 404，避免旧面被误挂/误卖。
export function productProfileGuard(req, res, next) {
  if (!isV5Profile()) return next();
  if (isPathAllowedInV5(req.path)) return next();
  return res.status(404).json({
    success: false,
    error: 'Not found',
    code: 'LEGACY_DISABLED',
    path: req.path,
    hint: '当前为 V5 产品面；旧网络能力需以 PRODUCT_PROFILE=legacy 运行',
  });
}
