// Shared helpers for the repo checks. No cloud calls, no credentials.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');

// Samples that deliberately use more than src/index.ts (plan 3.3). An allowlist
// of one: basic_iaas is the multi-file reference.
const EXTENSIVE_SAMPLES = new Set(['basic_iaas']);

/**
 * Every top-level folder with a package.json and a src/ (what evergreen
 * sweeps).
 */
function allSamples() {
  return fs
    .readdirSync(ROOT, {withFileTypes: true})
    .filter(
      d =>
        d.isDirectory() &&
        fs.existsSync(path.join(ROOT, d.name, 'package.json')) &&
        fs.existsSync(path.join(ROOT, d.name, 'src')),
    )
    .map(d => d.name)
    .sort();
}

function readPackage(sample) {
  return JSON.parse(
    fs.readFileSync(path.join(ROOT, sample, 'package.json'), 'utf8'),
  );
}

/**
 * The samples already moved to the new layout, i.e. those whose package.json
 * has a `fractalSample` manifest. The checks cover these. A sample still on the
 * old layout is reported by check-structure and skipped by the rest until its
 * unit migrates it; once every sample has migrated, check-structure fails on
 * any sample without a manifest.
 */
function samples() {
  return allSamples().filter(s => readPackage(s).fractalSample !== undefined);
}

function manifest(sample) {
  return readPackage(sample).fractalSample;
}

/**
 * Run one entry of a compiled sample with a minimal environment: PATH plus what
 * the caller passes. The parent's environment is NOT inherited, so no
 * credential
 * can reach the sample from the machine running the checks.
 */
function runSample(sample, entry, env) {
  const result = spawnSync(
    process.execPath,
    [path.join('build', 'src', entry)],
    {
      cwd: path.join(ROOT, sample),
      env: {PATH: process.env.PATH ?? '', ...env},
      encoding: 'utf8',
      timeout: 120000,
    },
  );
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function fail(messages) {
  for (const m of messages) {
    console.error('FAIL: ' + m);
  }
  process.exit(1);
}

module.exports = {
  ROOT,
  EXTENSIVE_SAMPLES,
  allSamples,
  samples,
  readPackage,
  manifest,
  runSample,
  fail,
};
