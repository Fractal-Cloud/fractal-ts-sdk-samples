// Layout rules (plan 3.7): manifest valid; one src/index.ts per sample (the
// declared extensive sample may have more); only bridge shims beside it; exact
// SDK pin; no committed credentials or leftover scaffolding.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {
  ROOT,
  EXTENSIVE_SAMPLES,
  allSamples,
  samples,
  readPackage,
  manifest,
  fail,
} = require('./lib.cjs');

// A bridge shim: comments, then the single line `import './index';`.
const SHIM = /^(\s*\/\/[^\n]*\n)*\s*import '\.\/index';\s*$/;
const SECRET_PATTERNS = [
  // A PEM header followed by key material. A header alone is documentation.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[A-Za-z0-9+/=\s]{200,}-----END/,
  /AKIA[0-9A-Z]{16}/,
  /gh[pousr]_[A-Za-z0-9]{36,}/,
];
const LEFTOVERS = ['deploy.sh', '.sample.env', '.env'];

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, {withFileTypes: true})) {
    if (['node_modules', 'build', '.git'].includes(e.name)) {
      continue;
    }
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      walk(p, out);
    } else {
      out.push(p);
    }
  }
  return out;
}

const errors = [];
const unmigrated = allSamples().filter(s => !samples().includes(s));
if (unmigrated.length > 0) {
  console.log(
    `notice: not yet on the new layout (no fractalSample manifest), skipped: ${unmigrated.join(', ')}`,
  );
}
for (const sample of samples()) {
  const m = manifest(sample);
  if (!m || !Array.isArray(m.providers) || m.providers.length === 0) {
    errors.push(`${sample}: fractalSample.providers is missing or empty`);
    continue;
  }
  if (!m.providers.includes(m.default)) {
    errors.push(`${sample}: fractalSample.default is not a listed provider`);
  }
  if (!fs.existsSync(path.join(ROOT, sample, 'package-lock.json'))) {
    errors.push(`${sample}: package-lock.json is missing`);
  }
  const sdk = readPackage(sample).dependencies?.['@fractal_cloud/sdk'];
  if (sdk === undefined || !/^\d+\.\d+\.\d+$/.test(sdk)) {
    errors.push(`${sample}: @fractal_cloud/sdk must be an exact version`);
  }
  const srcDir = path.join(ROOT, sample, 'src');
  if (!fs.existsSync(path.join(srcDir, 'index.ts'))) {
    errors.push(`${sample}: src/index.ts is missing`);
  }
  if (!EXTENSIVE_SAMPLES.has(sample)) {
    for (const f of fs.readdirSync(srcDir)) {
      if (f === 'index.ts') {
        continue;
      }
      const provider = f.replace(/\.ts$/, '');
      const isFile = fs.statSync(path.join(srcDir, f)).isFile();
      const body = isFile ? fs.readFileSync(path.join(srcDir, f), 'utf8') : '';
      if (
        !f.endsWith('.ts') ||
        !m.providers.includes(provider) ||
        !SHIM.test(body)
      ) {
        errors.push(
          `${sample}: src/${f} is not allowed. A single-file sample has src/index.ts plus bridge shims ("import './index';") named after a listed provider`,
        );
      }
    }
  }
  for (const name of LEFTOVERS) {
    if (fs.existsSync(path.join(ROOT, sample, name))) {
      errors.push(`${sample}: leftover ${name}`);
    }
  }
}
for (const file of walk(ROOT)) {
  const rel = path.relative(ROOT, file);
  if (
    /\.(ts|cjs|js|json|md|ya?ml|sh)$/.test(file) &&
    !rel.endsWith('package-lock.json') &&
    rel !== path.join('scripts', 'check-structure.cjs')
  ) {
    const body = fs.readFileSync(file, 'utf8');
    if (SECRET_PATTERNS.some(p => p.test(body))) {
      // Path only: never print the match.
      errors.push(`${rel}: looks like it contains a credential`);
    }
  }
}
// Relative markdown links in docs/ and in migrated samples' README must resolve.
const mdFiles = [
  ...fs
    .readdirSync(path.join(ROOT, 'docs'))
    .filter(f => f.endsWith('.md'))
    .map(f => path.join(ROOT, 'docs', f)),
  ...samples()
    .map(s => path.join(ROOT, s, 'README.md'))
    .filter(f => fs.existsSync(f)),
];
for (const file of mdFiles) {
  const body = fs.readFileSync(file, 'utf8');
  for (const m of body.matchAll(/\]\((\.{1,2}\/[^)#\s]*)/g)) {
    if (!fs.existsSync(path.resolve(path.dirname(file), m[1]))) {
      errors.push(`${path.relative(ROOT, file)}: broken link ${m[1]}`);
    }
  }
}

// The scripts themselves are plain JS no linter covers: at least parse them.
for (const f of fs.readdirSync(path.join(ROOT, 'scripts'))) {
  const r = spawnSync(process.execPath, [
    '--check',
    path.join(ROOT, 'scripts', f),
  ]);
  if (r.status !== 0) {
    errors.push(`scripts/${f}: does not parse`);
  }
}

if (errors.length > 0) {
  fail(errors);
}
console.log(`structure ok: ${samples().join(', ')}`);
