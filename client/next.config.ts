import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  env: {
    NEXT_PUBLIC_API_BASE_URL:
      process.env.NEXT_PUBLIC_API_BASE_URL ?? "https://fu00mmnh14.execute-api.ap-south-1.amazonaws.com",
  },
};

export default nextConfig;
