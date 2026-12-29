/**
 * 部署子路径（Vite base）运行时换算。
 *
 * 独立部署时 base 是 "/"；被反代挂到其它站点之下（如 hwte-server 的
 * `/tool/*`）时 base 是 "/tool/"。所有需要拼绝对地址的地方统一走这里，
 * 避免把 "/api/v1"、Cookie 作用域、路由 basename 写死在根路径上。
 */

/** Vite 注入的 base，形如 "/" 或 "/tool/"。 */
const RAW_BASE = import.meta.env.BASE_URL || '/';

/** 去掉尾斜杠的前缀："/" → ""，"/tool/" → "/tool"。 */
export const APP_BASE_PATH = RAW_BASE.replace(/\/+$/, '');

/** React Router 的 basename；根部署时不传（undefined）。 */
export const ROUTER_BASENAME = APP_BASE_PATH || undefined;

/** 拼接部署前缀与 API 路径：apiUrl('/auth/token') → '/tool/api/v1/auth/token'。 */
export function apiUrl(path: string): string {
  const suffix = path.replace(/^\/+/, '');
  const prefix = `${APP_BASE_PATH}/api/v1`;
  return suffix ? `${prefix}/${suffix}` : prefix;
}

/** 同源 WebSocket 地址：协议跟随当前页面（https → wss）。 */
export function wsUrl(path: string): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}${apiUrl(path)}`;
}

/** 前端自用 Cookie 的作用域：根部署 '/'，子路径部署 '/tool'。 */
export function cookiePath(): string {
  return APP_BASE_PATH || '/';
}
