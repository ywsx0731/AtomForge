import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  partialPrefetching: true,
  // 允许局域网 IP 访问开发服务器（否则 dev 资源/HMR 会被跨域保护拦截，页面无法水合）
  allowedDevOrigins: ["172.20.20.170", "192.168.17.56", "192.168.31.209"],
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
