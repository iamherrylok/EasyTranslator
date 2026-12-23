import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const isWatch = process.argv.includes('--watch');
const distDir = path.resolve('dist');
const publicDir = path.resolve('public');

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function copyStatic() {
  fs.mkdirSync(distDir, { recursive: true });
  copyDir(publicDir, distDir);
}

const commonOptions = {
  bundle: true,
  sourcemap: true,
  target: 'chrome120',
  logLevel: 'info',
};

const entryBuilds = [
  {
    ...commonOptions,
    entryPoints: ['src/background/index.ts'],
    outfile: 'dist/background.js',
    format: 'esm',
  },
  {
    ...commonOptions,
    entryPoints: ['src/popup/index.ts'],
    outfile: 'dist/popup.js',
    format: 'esm',
  },
  {
    ...commonOptions,
    entryPoints: ['src/content/index.ts'],
    outfile: 'dist/content.js',
    format: 'iife',
  },
];

copyStatic();

if (isWatch) {
  const contexts = await Promise.all(entryBuilds.map((opts) => esbuild.context(opts)));
  await Promise.all(contexts.map((ctx) => ctx.watch()));
  console.log('[EasyTranslator] Watching for changes...');
} else {
  await Promise.all(entryBuilds.map((opts) => esbuild.build(opts)));
  console.log('[EasyTranslator] Built extension into dist/');
}
