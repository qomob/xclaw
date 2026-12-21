// 产品面开关（构建期通过 VITE_PRODUCT_PROFILE=legacy 可恢复 v3 网络导航）
const raw = String(import.meta.env.VITE_PRODUCT_PROFILE || 'v5').trim().toLowerCase();
export const PRODUCT_PROFILE: 'v5' | 'legacy' = raw === 'legacy' ? 'legacy' : 'v5';
export const isV5Profile = PRODUCT_PROFILE === 'v5';
