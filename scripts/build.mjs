import * as esbuild from 'esbuild';
import { mkdirSync } from 'node:fs';

mkdirSync('dist', { recursive: true });

const sharedConfig = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  sourcemap: false,
  minify: false,
  logLevel: 'info',
};

// GitHub Actions runtime targets Node 24 (runs.using: node24)
await esbuild.build({
  ...sharedConfig,
  target: 'node24',
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.js',
});

// Local CLI retains Node 20+ compatibility
await esbuild.build({
  ...sharedConfig,
  target: 'node20',
  entryPoints: ['src/cli.ts'],
  outfile: 'dist/cli.js',
  banner: {
    js: '#!/usr/bin/env node',
  },
});
