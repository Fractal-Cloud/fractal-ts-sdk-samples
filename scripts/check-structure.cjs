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

/**
 * A bridge shim: comments, then exactly two statements: force the provider the
 * file is named after, then load ./index (require, not import: an import is
 * hoisted above the assignment). The current evergreen workflow runs
 * build/src/<provider>.js and picks the provider by file name, so a shim that
 * did not set it would run whatever PROVIDER is, defaulting to azure.
 */
function isShim(body, provider) {
  const code = body
    .split('\n')
    .map(l => l.trim())
    .filter(l => l !== '' && !l.startsWith('//'));
  return (
    code.length === 2 &&
    code[0] === `process.env['PROVIDER'] = '${provider}';` &&
    code[1] === "require('./index');"
  );
}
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
    'notice: not yet on the new layout (no fractalSample manifest), ' +
      `skipped: ${unmigrated.join(', ')}`,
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
  if (m.sweep !== undefined && typeof m.sweep !== 'boolean') {
    errors.push(`${sample}: fractalSample.sweep must be absent or a boolean`);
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
  // Evergreen now reads fractalSample.providers and runs build/src/index.js,
  // so a sample needs no bridge shim. A sample that still has a src/<p>.ts for
  // a listed provider (the U1 samples, until their shims are removed) must
  // keep it a valid shim; one that has none is not asked for any.
  for (const provider of m.providers) {
    const file = path.join(srcDir, `${provider}.ts`);
    if (
      fs.existsSync(file) &&
      !isShim(fs.readFileSync(file, 'utf8'), provider)
    ) {
      errors.push(
        `${sample}: src/${provider}.ts must set PROVIDER to '${provider}' ` +
          "and then require('./index'), nothing else",
      );
    }
  }
  if (!EXTENSIVE_SAMPLES.has(sample)) {
    for (const f of fs.readdirSync(srcDir)) {
      if (f !== 'index.ts' && !m.providers.includes(f.replace(/\.ts$/, ''))) {
        errors.push(
          `${sample}: src/${f} is not allowed. A single-file sample has ` +
            'src/index.ts plus one bridge shim per listed provider',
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
// The README provider matrix must equal every manifest: the providers, and
// the default (bold in a cloud column, "(default)" in the other column when it
// lists several names).
const CLOUD_COLUMNS = ['aws', 'azure', 'gcp', 'oci', 'hetzner'];
const readmeBody = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
const matrixStart = readmeBody.indexOf('### Provider matrix');
if (matrixStart < 0) {
  errors.push('README.md: no "### Provider matrix" section');
} else {
  const rows = new Map();
  for (const line of readmeBody.slice(matrixStart).split('\n').slice(1)) {
    if (line.startsWith('#')) {
      break;
    }
    const m = /^\| `([a-z0-9_]+)` \|(.*)\|\s*$/.exec(line);
    if (m) {
      rows.set(m[1], m[2].split('|').map(c => c.trim()));
    }
  }
  for (const sample of samples()) {
    const cells = rows.get(sample);
    const mf = manifest(sample);
    if (!cells || cells.length !== CLOUD_COLUMNS.length + 1) {
      errors.push(`README.md: provider matrix has no valid row for ${sample}`);
      continue;
    }
    const listed = new Set();
    let marked;
    CLOUD_COLUMNS.forEach((p, i) => {
      if (cells[i].includes('✓')) {
        listed.add(p);
        if (cells[i].includes('**')) {
          marked = p;
        }
      }
    });
    const others = [...cells[CLOUD_COLUMNS.length].matchAll(/`([^`]+)`( \(default\))?/g)];
    for (const o of others) {
      listed.add(o[1]);
      if (o[2] !== undefined) {
        marked = o[1];
      }
    }
    if (marked === undefined && others.length === 1 && listed.size === 1) {
      marked = others[0][1];
    }
    const want = [...mf.providers].sort().join(',');
    if ([...listed].sort().join(',') !== want) {
      errors.push(`README.md: provider matrix row for ${sample} does not match its providers (${want})`);
    }
    if (marked !== mf.default) {
      errors.push(`README.md: provider matrix row for ${sample} does not mark its default (${mf.default})`);
    }
  }
  for (const name of rows.keys()) {
    if (!samples().includes(name) && !allSamples().includes(name)) {
      errors.push(`README.md: provider matrix lists unknown sample ${name}`);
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
// Relative markdown links in docs/ and in migrated samples' README must
// resolve.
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
