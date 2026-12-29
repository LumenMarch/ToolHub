import { fileURLToPath, URL } from 'node:url';
import { defineConfig, type ProxyOptions } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

/**
 * 归一化部署子路径（构建期由 VITE_BASE_PATH 决定）：
 * - 留空或 "/" → 根部署，base 为 "/"（独立部署的默认行为）
 * - "tool" / "/tool" / "/tool/" → 子路径部署，base 为 "/tool/"
 */
function normalizeBasePath(raw: string | undefined): string {
  const value = (raw ?? '').trim();
  if (!value || value === '/') return '/';
  const trimmed = value.replace(/^\/+/, '').replace(/\/+$/, '');
  return trimmed ? `/${trimmed}/` : '/';
}

const base = normalizeBasePath(process.env.VITE_BASE_PATH);
const API_TARGET = 'http://localhost:8000';

// 开发代理：根部署直接转发 /api/v1；子路径部署的请求带前缀，
// 需要先剥掉前缀再打后端（与 Caddy handle_path /tool/* 的行为一致）。
const devProxy: Record<string, ProxyOptions> =
  base === '/'
    ? { '/api/v1': { target: API_TARGET, changeOrigin: true, ws: true } }
    : {
        [`${base}api/v1`]: {
          target: API_TARGET,
          changeOrigin: true,
          ws: true,
          rewrite: (path) => path.slice(base.length - 1),
        },
      };

// https://vite.dev/config/
export default defineConfig({
  base,
  plugins: [
    react(),
    tailwindcss(),
  ],
  resolve: {
    alias: {
      // ESM 下不用 __dirname，用 import.meta.url 解析（package.json 为 type: module）
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    allowedHosts: [
      "tool.sabervibe.com",
    ],
    proxy: devProxy,
  },
})
