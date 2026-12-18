// DRY_RUN=1 for every listed provider of every sample, and for every bridge
// shim: exit 0, exactly one LIVE_SYSTEM_ID= line, at least one COMPONENT line.
// An unlisted provider must fail with a `deploy failed:` line. The sample runs
// with NO credentials in its environment. Optional arguments limit the samples.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {ROOT, samples, manifest, runSample, fail} = require('./lib.cjs');

const only = process.argv.slice(2);
const errors = [];
for (const sample of samples().filter(
  s => only.length === 0 || only.includes(s),
)) {
  for (const provider of manifest(sample).providers) {
    const env = {PROVIDER: provider, DRY_RUN: '1'};
    const r = runSample(sample, 'index.js', env);
    const lines = r.stdout.split('\n');
    const ids = lines.filter(l => l.startsWith('LIVE_SYSTEM_ID='));
    const components = lines.filter(l => l.startsWith('COMPONENT '));
    const ok = r.status === 0 && ids.length === 1 && components.length > 0;
    console.log(
      `${ok ? 'ok  ' : 'FAIL'} ${sample} PROVIDER=${provider}: exit ${r.status}, ${ids.length} LIVE_SYSTEM_ID, ${components.length} components`,
    );
    if (!ok) {
      errors.push(`${sample} ${provider}: ${r.stderr.trim().slice(0, 300)}`);
    }
    // The bridge shim (the old evergreen runs build/src/<provider>.js) must
    // behave exactly like index.js.
    if (
      fs.existsSync(path.join(ROOT, sample, 'build', 'src', `${provider}.js`))
    ) {
      const s = runSample(sample, `${provider}.js`, env);
      const same = s.status === 0 && s.stdout === r.stdout;
      console.log(
        `${same ? 'ok  ' : 'FAIL'} ${sample} PROVIDER=${provider}: shim build/src/${provider}.js exit ${s.status}, output matches index.js`,
      );
      if (!same) {
        errors.push(`${sample}: shim ${provider}.js differs from index.js`);
      }
    }
  }
  // Settings are validated before the first network call: these runs have no
  // credentials and no network, so they can only fail on validation.
  for (const [label, env, expected] of [
    ['OWNER_ID unset', {}, 'deploy failed: OWNER_ID is not set.'],
    [
      'DEPLOY_MODE invalid',
      {OWNER_ID: '00000000-0000-0000-0000-000000000000', DEPLOY_MODE: 'later'},
      'deploy failed: DEPLOY_MODE must be',
    ],
  ]) {
    const v = runSample(sample, 'index.js', env);
    const vOk = v.status === 1 && v.stderr.includes(expected);
    console.log(
      `${vOk ? 'ok  ' : 'FAIL'} ${sample} real run, ${label}: rejected before any network call`,
    );
    if (!vOk) {
      errors.push(`${sample}: ${label} must fail with '${expected}'`);
    }
  }
  if (sample === 'basic_iaas') {
    const o = runSample(sample, 'index.js', {
      PROVIDER: 'oci',
      OWNER_ID: '00000000-0000-0000-0000-000000000000',
    });
    const oOk =
      o.status === 1 &&
      o.stderr.includes('deploy failed: OCI_COMPARTMENT_ID is not set.');
    console.log(
      `${oOk ? 'ok  ' : 'FAIL'} ${sample} real run on oci without OCI_COMPARTMENT_ID: rejected before any network call`,
    );
    if (!oOk) {
      errors.push(`${sample}: oci without OCI_COMPARTMENT_ID must be rejected`);
    }
  }
  const bad = runSample(sample, 'index.js', {
    PROVIDER: 'no-such-cloud',
    DRY_RUN: '1',
  });
  const badOk =
    bad.status !== 0 &&
    bad.stderr.includes('deploy failed: Unsupported PROVIDER');
  console.log(
    `${badOk ? 'ok  ' : 'FAIL'} ${sample} PROVIDER=no-such-cloud rejected`,
  );
  if (!badOk) {
    errors.push(
      `${sample}: an unlisted PROVIDER must fail with 'deploy failed: Unsupported PROVIDER'`,
    );
  }
}
if (errors.length > 0) {
  fail(errors);
}
