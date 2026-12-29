import axios from 'axios';
import { apiUrl } from '@/lib/base-path';

const api = axios.create({
  // 部署子路径随之变化：根部署 "/api/v1"、子路径部署 "/tool/api/v1"
  baseURL: apiUrl(''),
  withCredentials: true,
  // 刻意不设全局 timeout：attendance / retest-rate 是同步阻塞端点
  // （backend/app/api/endpoints/attendance.py、retest_rate.py），大文件分析
  // 可能远超 30 秒，一刀切会误杀正常请求。需要超时保护请按请求传 signal。
});

api.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error.response?.status === 401) {
      window.dispatchEvent(new Event('unauthorized'));
    }
    if (error.response?.status === 403) {
      window.dispatchEvent(new Event('forbidden'));
    }
    return Promise.reject(error);
  }
);

export default api;
