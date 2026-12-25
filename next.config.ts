import type { NextConfig } from "next";

// Vercel sets these for a connected GitHub repository. They become the "Code" links on the page.
const { VERCEL_GIT_REPO_OWNER: owner, VERCEL_GIT_REPO_SLUG: slug } = process.env;

const nextConfig: NextConfig = {
  env: {
    NEXT_PUBLIC_REPOSITORY_URL:
      process.env.NEXT_PUBLIC_REPOSITORY_URL ?? (owner && slug ? `https://github.com/${owner}/${slug}` : ""),
  },
  // Used while building the page to parse the examples. It reads its .wasm file from disk.
  serverExternalPackages: ["libpg-query"],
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
