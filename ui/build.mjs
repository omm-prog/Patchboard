import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const srcDir = path.join(__dirname, 'src');
const distDir = path.join(__dirname, 'dist');
fs.mkdirSync(distDir, { recursive: true });

const result = await esbuild.build({
  entryPoints: [path.join(srcDir, 'app.js')],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  target: ['es2020'],
  minify: false,
  legalComments: 'inline',
  logLevel: 'info',
});

const jsBundle = result.outputFiles[0].text;
const css = fs.readFileSync(path.join(srcDir, 'styles.css'), 'utf8');
const template = fs.readFileSync(path.join(srcDir, 'index.html'), 'utf8');

// Escape closing script tags defensively when inlining JS into HTML.
const safeJs = jsBundle.replace(/<\/script/gi, '<\\/script');
const html = template
  .replace('/*__PATCHBOARD_CSS__*/', () => css)
  .replace('/*__PATCHBOARD_JS__*/', () => safeJs);

const outPath = path.join(distDir, 'index.html');
fs.writeFileSync(outPath, html, 'utf8');
const kb = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1);
console.log(`Built ${outPath} (${kb} KiB)`);
