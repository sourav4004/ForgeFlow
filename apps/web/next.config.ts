import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  transpilePackages: ['@flowforge/contracts', '@flowforge/workflow-core'],
};

export default nextConfig;
