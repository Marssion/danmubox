import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const tmpOutDir = path.join(projectRoot, 'dist-offline-tmp');
const finalOutDir = path.join(projectRoot, 'release-offline');

const pkgJson = JSON.parse(
  fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')
);
const versionTag = (process.env.RELEASE_VERSION || pkgJson.version || '1.0.0').replace(
  /^v/i,
  ''
);

async function main() {
  console.log('[offline-html] Building single-bundle Vite output...');
  fs.rmSync(tmpOutDir, { recursive: true, force: true });
  fs.mkdirSync(finalOutDir, { recursive: true });

  await build({
    root: projectRoot,
    configFile: false,
    base: './',
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': projectRoot,
      },
    },
    build: {
      outDir: tmpOutDir,
      emptyOutDir: true,
      target: 'es2020',
      cssCodeSplit: false,
      assetsInlineLimit: 100_000_000,
      sourcemap: false,
      rollupOptions: {
        output: {
          inlineDynamicImports: true,
        },
      },
    },
  });

  const indexPath = path.join(tmpOutDir, 'index.html');
  if (!fs.existsSync(indexPath)) {
    throw new Error('Offline build did not emit dist-offline-tmp/index.html');
  }

  let html = fs.readFileSync(indexPath, 'utf8');

  // Remove external Google Fonts links so air-gapped offline machines open instantly
  html = html.replace(
    /<link[^>]+href=["']https?:\/\/fonts\.(?:googleapis|gstatic)\.com[^"']*["'][^>]*>\s*/gi,
    ''
  );

  // Inline local favicon.ico if available
  const faviconPath = path.join(projectRoot, 'favicon.ico');
  if (fs.existsSync(faviconPath)) {
    const iconB64 = fs.readFileSync(faviconPath).toString('base64');
    html = html.replace(
      /<\/head>/i,
      `  <link rel="icon" href="data:image/x-icon;base64,${iconB64}" />\n  </head>`
    );
  }

  // Inline emitted stylesheets
  html = html.replace(
    /<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*>/gi,
    (match, href) => {
      if (/^https?:\/\//i.test(href)) return match;
      const cssFile = path.resolve(tmpOutDir, href.replace(/^\.?\//, ''));
      if (!fs.existsSync(cssFile)) return match;
      const css = fs.readFileSync(cssFile, 'utf8');
      return `<style>\n${css}\n</style>`;
    }
  );

  // Also handle href appearing before rel="stylesheet"
  html = html.replace(
    /<link\b[^>]*href=["']([^"']+)["'][^>]*rel=["']stylesheet["'][^>]*>/gi,
    (match, href) => {
      if (/^https?:\/\//i.test(href)) return match;
      const cssFile = path.resolve(tmpOutDir, href.replace(/^\.?\//, ''));
      if (!fs.existsSync(cssFile)) return match;
      const css = fs.readFileSync(cssFile, 'utf8');
      return `<style>\n${css}\n</style>`;
    }
  );

  // Inline module script(s) safely (escape closing </script tags inside JS strings)
  html = html.replace(
    /<script\b([^>]*)src=["']([^"']+)["']([^>]*)><\/script>/gi,
    (match, beforeAttrs, src, afterAttrs) => {
      if (/^https?:\/\//i.test(src)) return match;
      const jsFile = path.resolve(tmpOutDir, src.replace(/^\.?\//, ''));
      if (!fs.existsSync(jsFile)) return match;
      const js = fs
        .readFileSync(jsFile, 'utf8')
        .replace(/<\/script/gi, '<\\/script');
      const isModule = /type=["']module["']/i.test(`${beforeAttrs} ${afterAttrs}`);
      const typeAttr = isModule ? ' type="module"' : '';
      return `<script>window.__DANMUBOX_OFFLINE_HTML__=true;</script>\n<script${typeAttr}>\n${js}\n</script>`;
    }
  );

  // Drop modulepreload links since everything is now inlined
  html = html.replace(/<link\b[^>]*rel=["']modulepreload["'][^>]*>\s*/gi, '');

  const versionedName = `DanmuBox-${versionTag}-offline.html`;
  const latestName = 'DanmuBox-offline.html';
  fs.writeFileSync(path.join(finalOutDir, versionedName), html, 'utf8');
  fs.writeFileSync(path.join(finalOutDir, latestName), html, 'utf8');

  fs.rmSync(tmpOutDir, { recursive: true, force: true });

  const sizeMb = (Buffer.byteLength(html, 'utf8') / (1024 * 1024)).toFixed(2);
  console.log(
    `[offline-html] Done! Generated ${path.relative(projectRoot, path.join(finalOutDir, versionedName))} (${sizeMb} MB)`
  );
}

main().catch((err) => {
  console.error('[offline-html] Build failed:', err);
  process.exit(1);
});
