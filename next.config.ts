import type { NextConfig } from "next";
import path from "path";

const nextConfig: NextConfig = {
  turbopack: {
    root: path.resolve(__dirname),
  },
  reactCompiler: true,
  async headers() {
    const noFrame = [{ key: "X-Frame-Options", value: "DENY" }];
    return [
      { source: "/:path*", headers: [{ key: "X-Content-Type-Options", value: "nosniff" }] },
      // El panel no se puede incrustar en otra página (clickjacking); las galerías sí, como hasta ahora
      { source: "/dashboard/:path*", headers: noFrame },
      { source: "/projects/:path*", headers: noFrame },
    ];
  },
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "lh3.googleusercontent.com",
      },
    ],
  },
};

export default nextConfig;
