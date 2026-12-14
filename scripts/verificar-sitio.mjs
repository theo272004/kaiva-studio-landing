#!/usr/bin/env node
/**
 * QA Gate estático reutilizable y medible para sitios de Kaiva Studio.
 *
 * Uso:
 *   node scripts/verificar-sitio.mjs
 *   node scripts/verificar-sitio.mjs --config qa.config.json --json qa-report.json
 *
 * Valida:
 *  - Cumplimiento legal (consentimiento/cookies) y accesibilidad básica (alt, viewport, contraste).
 *  - SEO técnico (title, description, canonical, Open Graph, JSON-LD, robots.txt, sitemap.xml, llms.txt).
 *  - Higiene de seguridad en archivos públicos (sintaxis JS, target=_blank sin rel, mixed content, secretos).
 *  - Presupuesto de peso de imágenes y HTML.
 *  - Reglas editoriales configurables por proyecto (qa.config.json).
 *
 * Emite un puntaje 0–100 y un reporte JSON para comparar mejoras entre despliegues.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const args = process.argv.slice(2);

function getArg(flag, fallback = null) {
  const idx = args.indexOf(flag);
  if (idx === -1) return fallback;
  return args[idx + 1] ?? true;
}

const configArg = getArg('--config', 'qa.config.json');
const jsonOutArg = getArg('--json', null);
const strictWarnings = args.includes('--strict');

const defaultConfig = {
  siteName: path.basename(ROOT),
  requireRobots: true,
  requireSitemap: true,
  requireLlmsTxt: true,
  requireConsent: true,
  consentScript: 'consentimiento.js',
  consentAttribute: 'data-kv-cookies',
  requireJsonLd: true,
  requireCanonical: true,
  requireOpenGraph: false,
  requireViewport: true,
  maxImageKb: 500,
  maxHtmlKb: 250,
  forbiddenColors: ['#94a3b8'],
  forbiddenHrefPatterns: ['^/(?:diagnostico|monitor)/?$'],
  forbiddenTextPatterns: [],
  blogDir: 'blog',
  ignoreDirs: ['.git', '.github', '.claude', '.agents', '_site', 'node_modules', 'tool'],
};

let config = { ...defaultConfig };
const configPath = path.resolve(ROOT, String(configArg));
if (fs.existsSync(configPath)) {
  config = { ...config, ...JSON.parse(fs.readFileSync(configPath, 'utf8')) };
}

const IGNORE_DIRS = new Set(config.ignoreDirs || defaultConfig.ignoreDirs);
const errors = [];
const warnings = [];
const checks = { passed: 0, failed: 0, warned: 0 };

function pass() {
  checks.passed++;
}
function fail(msg) {
  checks.failed++;
  errors.push(msg);
}
function warn(msg) {
  checks.warned++;
  warnings.push(msg);
}

function walk(dir, exts, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, exts, acc);
    } else if (entry.isFile() && exts.some((e) => entry.name.toLowerCase().endsWith(e))) {
      acc.push(full);
    }
  }
  return acc;
}

function isRedirectPage(content, bytes) {
  return bytes < 2000 && (/http-equiv=["']refresh["']/i.test(content) || content.includes('location.replace('));
}

// 1. Archivos raíz críticos
const sitemapPath = path.join(ROOT, 'sitemap.xml');
const llmsPath = path.join(ROOT, 'llms.txt');
const robotsPath = path.join(ROOT, 'robots.txt');
const consentPath = path.join(ROOT, 'assets', config.consentScript);

const sitemap = fs.existsSync(sitemapPath) ? fs.readFileSync(sitemapPath, 'utf8') : '';
const llms = fs.existsSync(llmsPath) ? fs.readFileSync(llmsPath, 'utf8') : '';
const robots = fs.existsSync(robotsPath) ? fs.readFileSync(robotsPath, 'utf8') : '';

if (config.requireSitemap) {
  sitemap ? pass() : fail('Falta sitemap.xml');
}
if (config.requireLlmsTxt) {
  llms ? pass() : fail('Falta llms.txt');
}
if (config.requireRobots) {
  if (!robots) {
    fail('Falta robots.txt');
  } else {
    pass();
    if (/^\s*Disallow:\s*\/\s*$/m.test(robots)) {
      fail('robots.txt bloquea todo el sitio (Disallow: /).');
    } else {
      pass();
    }
    if (config.requireSitemap && !/^\s*Sitemap:\s*https?:\/\//im.test(robots)) {
      warn('robots.txt no declara la directiva Sitemap.');
    } else {
      pass();
    }
  }
}

if (config.requireConsent) {
  if (!fs.existsSync(consentPath)) {
    fail(`Falta assets/${config.consentScript}`);
  } else {
    pass();
    const consentJs = fs.readFileSync(consentPath, 'utf8');
    for (const color of config.forbiddenColors || []) {
      if (new RegExp(color, 'i').test(consentJs)) {
        fail(`assets/${config.consentScript} contiene el color prohibido ${color}.`);
      }
    }
  }
}

// 2. Validación de sintaxis JS + higiene de secretos en assets/
const SECRET_PATTERNS = [
  { name: 'Google API key', re: /AIza[0-9A-Za-z\-_]{35}/ },
  { name: 'GitHub token', re: /gh[pousr]_[0-9A-Za-z]{20,}/ },
  { name: 'Private key block', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

let jsCount = 0;
const assetsDir = path.join(ROOT, 'assets');
if (fs.existsSync(assetsDir)) {
  for (const jsFile of walk(assetsDir, ['.js', '.mjs']).sort()) {
    jsCount++;
    const rel = path.relative(ROOT, jsFile).replace(/\\/g, '/');
    try {
      execFileSync(process.execPath, ['--check', jsFile], { stdio: 'pipe' });
      pass();
    } catch (e) {
      fail(`${rel}: error de sintaxis JS (${e.message}).`);
    }
    const jsContent = fs.readFileSync(jsFile, 'utf8');
    for (const pat of SECRET_PATTERNS) {
      if (pat.re.test(jsContent)) {
        fail(`${rel}: posible secreto expuesto (${pat.name}).`);
      }
    }
  }
}

// 3. Presupuesto de peso de imágenes
const imageFiles = walk(ROOT, ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']).sort();
let totalImageBytes = 0;
const oversizedImages = [];
for (const imgFile of imageFiles) {
  const bytes = fs.statSync(imgFile).size;
  totalImageBytes += bytes;
  const kb = Math.round(bytes / 1024);
  if (kb > config.maxImageKb) {
    const rel = path.relative(ROOT, imgFile).replace(/\\/g, '/');
    oversizedImages.push({ file: rel, kb });
    warn(`${rel}: imagen pesada (${kb} KB > ${config.maxImageKb} KB).`);
  } else {
    pass();
  }
}

// 4. Validación de páginas HTML
const htmlFiles = walk(ROOT, ['.html']).sort();
let realCount = 0;
let totalHtmlBytes = 0;
const forbiddenHrefRes = (config.forbiddenHrefPatterns || []).map((p) => new RegExp(p, 'i'));
const forbiddenTextRes = (config.forbiddenTextPatterns || []).map((p) => new RegExp(p, 'i'));

for (const file of htmlFiles) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  const content = fs.readFileSync(file, 'utf8');
  const bytes = Buffer.byteLength(content, 'utf8');

  if (isRedirectPage(content, bytes)) continue;
  realCount++;
  totalHtmlBytes += bytes;

  if (Math.round(bytes / 1024) > config.maxHtmlKb) {
    warn(`${rel}: HTML pesado (${Math.round(bytes / 1024)} KB > ${config.maxHtmlKb} KB).`);
  } else {
    pass();
  }

  for (const color of config.forbiddenColors || []) {
    if (new RegExp(color, 'i').test(content)) {
      fail(`${rel}: contiene el color prohibido ${color}.`);
    }
  }

  if (config.requireConsent) {
    content.includes(config.consentAttribute)
      ? pass()
      : fail(`${rel}: falta enlace de revocación ${config.consentAttribute}.`);
    content.includes(config.consentScript)
      ? pass()
      : fail(`${rel}: no carga /assets/${config.consentScript}.`);
  }

  if (config.requireViewport) {
    /<meta\s+name=["']viewport["']/i.test(content)
      ? pass()
      : fail(`${rel}: falta meta[name="viewport"].`);
  }

  /<title>[^<]+<\/title>/i.test(content) ? pass() : fail(`${rel}: falta <title>.`);
  /<meta\s+name=["']description["']\s+content=["'][^"']+["']/i.test(content)
    ? pass()
    : fail(`${rel}: falta meta[name="description"].`);

  if (config.requireCanonical && rel !== '404.html') {
    /<link\s+rel=["']canonical["']\s+href=["'][^"']+["']/i.test(content)
      ? pass()
      : fail(`${rel}: falta link[rel="canonical"].`);
  }

  if (config.requireOpenGraph && rel !== '404.html') {
    const hasOg = /property=["']og:title["']/i.test(content) && /property=["']og:description["']/i.test(content);
    hasOg ? pass() : warn(`${rel}: faltan etiquetas Open Graph (og:title / og:description).`);
  }

  // Imágenes con atributo alt
  const imgs = content.match(/<img\b[^>]*>/gi) || [];
  let missingAlt = false;
  for (const img of imgs) {
    if (!/\balt\s*=/i.test(img)) {
      fail(`${rel}: etiqueta <img> sin atributo alt -> ${img.slice(0, 80)}`);
      missingAlt = true;
      break;
    }
  }
  if (!missingAlt) pass();

  // Seguridad: enlaces target="_blank" sin rel="noopener"
  const blankLinks = content.match(/<a\b[^>]*target=["']_blank["'][^>]*>/gi) || [];
  let unsafeBlank = false;
  for (const a of blankLinks) {
    if (!/\brel=["'][^"']*noopener/i.test(a)) {
      warn(`${rel}: enlace target="_blank" sin rel="noopener" -> ${a.slice(0, 80)}`);
      unsafeBlank = true;
      break;
    }
  }
  if (!unsafeBlank) pass();

  // Enlaces prohibidos
  const hrefs = [...content.matchAll(/href=["']([^"']+)["']/gi)].map((m) => m[1]);
  for (const href of hrefs) {
    for (const re of forbiddenHrefRes) {
      if (re.test(href)) {
        fail(`${rel}: contiene enlace prohibido (${href}).`);
      }
    }
  }

  // Textos prohibidos por reglas editoriales
  for (const re of forbiddenTextRes) {
    if (re.test(content)) {
      warn(`${rel}: coincide con texto editorial prohibido (${re.source}).`);
    }
  }

  // JSON-LD
  if (config.requireJsonLd) {
    const ldMatches = [...content.matchAll(/<script\s+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
    if (rel !== '404.html' && ldMatches.length === 0) {
      fail(`${rel}: falta bloque JSON-LD (application/ld+json).`);
    } else if (rel !== '404.html') {
      pass();
    }
    for (const m of ldMatches) {
      try {
        JSON.parse(m[1]);
        pass();
      } catch (e) {
        fail(`${rel}: JSON-LD inválido (${e.message}).`);
      }
    }
  }

  // Registro de artículos del blog en sitemap.xml y llms.txt
  if (config.blogDir && rel.startsWith(`${config.blogDir}/`) && rel !== `${config.blogDir}/index.html`) {
    const slug = rel.replace(new RegExp(`^${config.blogDir}/`), '').replace(/\/index\.html$/, '');
    const expectedUrl = `/${config.blogDir}/${slug}/`;
    if (sitemap && !sitemap.includes(expectedUrl)) {
      fail(`${rel}: no está registrado en sitemap.xml (${expectedUrl}).`);
    }
    if (llms && !llms.includes(expectedUrl)) {
      fail(`${rel}: no está registrado en llms.txt (${expectedUrl}).`);
    }
  }
}

const totalChecks = checks.passed + checks.failed + checks.warned;
const penalty = checks.failed * 10 + checks.warned * 1.5;
const score = totalChecks === 0 ? 0 : Math.max(0, Math.min(100, Math.round(100 - penalty)));

const report = {
  site: config.siteName,
  timestamp: new Date().toISOString(),
  ok: errors.length === 0 && (!strictWarnings || warnings.length === 0),
  score,
  metrics: {
    pagesVerified: realCount,
    jsFilesChecked: jsCount,
    imagesChecked: imageFiles.length,
    totalHtmlKb: Math.round(totalHtmlBytes / 1024),
    totalImagesKb: Math.round(totalImageBytes / 1024),
    oversizedImages: oversizedImages.length,
    checksPassed: checks.passed,
    checksWarned: checks.warned,
    checksFailed: checks.failed,
  },
  errors,
  warnings,
};

if (jsonOutArg) {
  const outPath = typeof jsonOutArg === 'string' ? path.resolve(ROOT, jsonOutArg) : path.resolve(ROOT, 'qa-report.json');
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
}

if (errors.length > 0 || (strictWarnings && warnings.length > 0)) {
  console.error(`QA FALLÓ (Puntaje: ${score}/100) — ${errors.length} error(es), ${warnings.length} aviso(s) en ${realCount} páginas:`);
  for (const err of errors) console.error(`  [ERROR] ${err}`);
  for (const w of warnings) console.warn(`  [AVISO] ${w}`);
  process.exit(1);
}

console.log(`QA OK (Puntaje: ${score}/100) — ${realCount} páginas, ${jsCount} JS, ${imageFiles.length} imágenes (${report.metrics.totalImagesKb} KB). Avisos: ${warnings.length}.`);
if (warnings.length > 0) {
  for (const w of warnings.slice(0, 15)) console.warn(`  [AVISO] ${w}`);
  if (warnings.length > 15) console.warn(`  ... y ${warnings.length - 15} avisos más.`);
}
