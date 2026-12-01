import path from 'path';
import withPWA from 'next-pwa';
import type { NextConfig } from 'next';

const instrumentationEdgeStub = path.join(__dirname, 'src', 'instrumentation.edge.ts');

const nextConfig: NextConfig = {
  reactStrictMode: true,
  output: 'standalone',
  // Keep OpenTelemetry outside the webpack bundle so instrumentation hooks load.
  serverExternalPackages: [
    '@opentelemetry/api-logs',
    '@opentelemetry/auto-instrumentations-node',
    '@opentelemetry/exporter-logs-otlp-proto',
    '@opentelemetry/exporter-metrics-otlp-proto',
    '@opentelemetry/exporter-trace-otlp-proto',
    '@opentelemetry/instrumentation-winston',
    '@opentelemetry/resources',
    '@opentelemetry/sdk-logs',
    '@opentelemetry/sdk-metrics',
    '@opentelemetry/sdk-node',
    '@grpc/grpc-js',
    'import-in-the-middle',
    'require-in-the-middle',
  ],
  async redirects() {
    return [
      {
        source: '/documents/privacy-policy.pdf',
        destination: '/privacy-policy',
        permanent: true,
      },
      {
        source: '/documents/terms-of-use.pdf',
        destination: '/terms-of-use',
        permanent: true,
      },
    ];
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'X-XSS-Protection', value: '1; mode=block' },
        ],
      },
      {
        source: '/sw.js',
        headers: [
          { key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' },
          { key: 'Pragma', value: 'no-cache' },
        ],
      },
      {
        source: '/documents/:path*.pdf',
        headers: [
          { key: 'Content-Type', value: 'application/pdf' },
          { key: 'Content-Disposition', value: 'inline' },
        ],
      },
    ];
  },

  async rewrites() {
    const apiBase = (
      process.env.API_INTERNAL_URL ??
      process.env.NEST_INTERNAL_URL ??
      'http://127.0.0.1:3000'
    ).replace(/\/$/, '');
    return [
      { source: '/favicon.ico', destination: '/icon-192.png' },
      // NOTE: /api/admin/* is an explicit allowlist, not a catch-all. Every new
      // admin API route must get a matching entry below, or it will 404 through
      // the domain even though the backend route is fine. (Non-admin /api/* uses
      // :path* wildcards further down, so those do not need per-route entries.)
      { source: '/api/admin-auth/:path*', destination: `${apiBase}/api/admin-auth/:path*` },
      { source: '/api/admin/stats', destination: `${apiBase}/api/admin/stats` },
      { source: '/api/admin/analytics/summary', destination: `${apiBase}/api/admin/analytics/summary` },
      { source: '/api/admin/analytics/export', destination: `${apiBase}/api/admin/analytics/export` },
      { source: '/api/admin/jobs', destination: `${apiBase}/api/admin/jobs` },
      { source: '/api/admin/jobs/:id', destination: `${apiBase}/api/admin/jobs/:id` },
      { source: '/api/admin/applications', destination: `${apiBase}/api/admin/applications` },
      { source: '/api/admin/notifications', destination: `${apiBase}/api/admin/notifications` },
      { source: '/api/admin/notifications/:id/read', destination: `${apiBase}/api/admin/notifications/:id/read` },
      { source: '/api/admin/reports', destination: `${apiBase}/api/admin/reports` },
      { source: '/api/admin/reports/:path*', destination: `${apiBase}/api/admin/reports/:path*` },
      { source: '/api/admin/placement-reviews', destination: `${apiBase}/api/admin/placement-reviews` },
      { source: '/api/admin/feedback', destination: `${apiBase}/api/admin/feedback` },
      { source: '/api/admin/feedback/:path*', destination: `${apiBase}/api/admin/feedback/:path*` },
      { source: '/api/admin/support-tickets', destination: `${apiBase}/api/admin/support-tickets` },
      { source: '/api/admin/support-tickets/:path*', destination: `${apiBase}/api/admin/support-tickets/:path*` },
      { source: '/api/admin/verifications', destination: `${apiBase}/api/admin/verifications` },
      { source: '/api/admin/verifications/:path*', destination: `${apiBase}/api/admin/verifications/:path*` },
      { source: '/api/admin/audit-logs', destination: `${apiBase}/api/admin/audit-logs` },
      { source: '/api/admin/match-fees', destination: `${apiBase}/api/admin/match-fees` },
      { source: '/api/admin/match-fees/:path*', destination: `${apiBase}/api/admin/match-fees/:path*` },
      {
        source: '/api/admin/hosts/:hostProfileId/clear-match-fee-review',
        destination: `${apiBase}/api/admin/hosts/:hostProfileId/clear-match-fee-review`,
      },
      { source: '/api/admin/users/:id/profile', destination: `${apiBase}/api/admin/users/:id/profile` },
      { source: '/api/admin/users/:id/remind', destination: `${apiBase}/api/admin/users/:id/remind` },
      { source: '/api/admin/users/broadcast', destination: `${apiBase}/api/admin/users/broadcast` },
      { source: '/api/auth/:path*',       destination: `${apiBase}/api/auth/:path*` },
      { source: '/api/public/:path*',     destination: `${apiBase}/api/public/:path*` },
      { source: '/api/host/stats',        destination: `${apiBase}/api/host/stats` },
      { source: '/api/host/:path*',       destination: `${apiBase}/api/host/:path*` },
      { source: '/api/locum/stats',       destination: `${apiBase}/api/locum/stats` },
      { source: '/api/locum/:path*',      destination: `${apiBase}/api/locum/:path*` },
      { source: '/api/messages/:path*',   destination: `${apiBase}/api/messages/:path*` },
      { source: '/api/feedback',          destination: `${apiBase}/api/feedback` },
      { source: '/api/upload/:path*',     destination: `${apiBase}/api/upload/:path*` },
      { source: '/api/notifications/:path*', destination: `${apiBase}/api/notifications/:path*` },
      // Stripe webhooks + any future payments routes (must reach Nest, not Next 404).
      { source: '/api/payments/:path*', destination: `${apiBase}/api/payments/:path*` },
      { source: '/api/health',            destination: `${apiBase}/api/health` },
    ];
  },
  webpack: (config, { dev, isServer, nextRuntime, webpack }) => {
    // Next compiles instrumentation.ts for Edge and the browser as well as
    // Node. Webpack follows the dynamic import before it can drop the branch,
    // then fails on Node built-ins (os, fs, stream, net). Swap in an empty
    // file for those compiles. The Node server compile keeps the real SDK.
    if (nextRuntime === 'edge' || !isServer) {
      config.plugins ??= [];
      config.plugins.push(
        new webpack.NormalModuleReplacementPlugin(
          /instrumentation\.node(\.ts)?$/,
          instrumentationEdgeStub,
        ),
      );
    } else {
      const externals = Array.isArray(config.externals) ? config.externals : [];
      externals.push(
        ({ request }: { request?: string }, callback: (err?: null, result?: string) => void) => {
          if (!request) {
            callback();
            return;
          }
          if (
            request.startsWith('@opentelemetry/') ||
            request.startsWith('@grpc/') ||
            request === 'import-in-the-middle' ||
            request === 'require-in-the-middle'
          ) {
            callback(null, `commonjs ${request}`);
            return;
          }
          callback();
        },
      );
      config.externals = externals;
    }
    if (!isServer && dev) {
      config.output = config.output ?? {};
      config.output.chunkLoadTimeout = 300000;
    }
    return config;
  },
};

export default withPWA({
  dest: 'public',
  register: true,
  skipWaiting: true,
  customWorkerDir: 'worker',
  disable: process.env.NODE_ENV === 'development',
  fallbacks: { document: '/offline' },
  navigateFallbackDenylist: [/^\/admin/, /^\/api/, /^\/_next/],
  runtimeCaching: [
    {
      urlPattern: ({ url }: { url: URL }) => url.pathname.startsWith('/api/'),
      handler: 'NetworkOnly',
      method: 'GET',
      options: {},
    },
    {
      urlPattern: ({ request }: { request: Request }) => request.mode === 'navigate',
      handler: 'NetworkFirst',
      options: {
        cacheName: 'document-cache',
        networkTimeoutSeconds: 10,
        expiration: {
          maxEntries: 32,
          maxAgeSeconds: 24 * 60 * 60,
        },
      },
    },
  ],
})(nextConfig);
