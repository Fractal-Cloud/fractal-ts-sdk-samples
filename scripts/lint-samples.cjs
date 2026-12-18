// `npm run lint` in every sample. Each sample keeps its own eslint.config.js
// and
// .prettierrc.js (gts); moving them to the repo root is deferred. Optional
// arguments limit it to the named samples. Needs `npm ci` in each sample first.
'use strict';
const {spawnSync} = require('node:child_process');
const path = require('node:path');
const {ROOT, samples, fail} = require('./lib.cjs');

const only = process.argv.slice(2);
const errors = [];
for (const sample of samples().filter(
  s => only.length === 0 || only.includes(s),
)) {
  console.log(`== ${sample}: npm run lint`);
  const r = spawnSync('npm', ['run', 'lint'], {
    cwd: path.join(ROOT, sample),
    stdio: 'inherit',
  });
  if (r.status !== 0) {
    errors.push(`${sample}: lint exited ${r.status}`);
  }
}
if (errors.length > 0) {
  fail(errors);
}
