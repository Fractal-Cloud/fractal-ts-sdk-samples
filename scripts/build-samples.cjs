// npm ci + npm run compile in every sample (what evergreen does per sample).
// Optional arguments limit it to the named samples.
'use strict';
const {spawnSync} = require('node:child_process');
const path = require('node:path');
const {ROOT, samples, fail} = require('./lib.cjs');

const only = process.argv.slice(2);
const errors = [];
for (const sample of samples().filter(
  s => only.length === 0 || only.includes(s),
)) {
  for (const args of [['ci'], ['run', 'compile']]) {
    console.log(`== ${sample}: npm ${args.join(' ')}`);
    const r = spawnSync('npm', args, {
      cwd: path.join(ROOT, sample),
      stdio: 'inherit',
    });
    if (r.status !== 0) {
      errors.push(`${sample}: npm ${args.join(' ')} exited ${r.status}`);
      break;
    }
  }
}
if (errors.length > 0) {
  fail(errors);
}
