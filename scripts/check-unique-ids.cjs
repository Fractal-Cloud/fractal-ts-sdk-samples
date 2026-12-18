// No two samples may declare the same component id for a component whose name
// can be global (storage accounts, buckets, database servers, namespaces, ...).
// The component list comes from each sample's own DRY_RUN output, so it is the
// real Live System, per provider. Prints the whole id namespace so a reviewer
// sees it in one place. (A sample's ids for these components also carry a
// suffix
// derived from the owner id, so two owners never share a name; this check is
// about two SAMPLES sharing one.)
'use strict';
const {samples, manifest, runSample, fail} = require('./lib.cjs');

// NetworkAndCompute.* components are scoped to a VPC / resource group, so a
// repeated id is fine there. GCP's are scoped to the project, and evergreen
// shares one project between samples, so those are NOT exempt.
function isScoped(type) {
  return (
    type.startsWith('NetworkAndCompute.') &&
    !type.startsWith('NetworkAndCompute.IaaS.Gcp')
  );
}

const seen = new Map(); // id -> Set of sample names
for (const sample of samples()) {
  for (const provider of manifest(sample).providers) {
    const r = runSample(sample, 'index.js', {PROVIDER: provider, DRY_RUN: '1'});
    if (r.status !== 0) {
      fail([`${sample} ${provider}: DRY_RUN failed`]);
    }
    for (const line of r.stdout.split('\n')) {
      const m = /^COMPONENT (\S+) (\S+)$/.exec(line);
      if (m && !isScoped(m[1])) {
        seen.set(m[2], (seen.get(m[2]) ?? new Set()).add(sample));
      }
    }
  }
}
console.log('global-name component ids found:');
for (const [id, owners] of [...seen].sort()) {
  console.log(`  ${id}: ${[...owners].join(', ')}`);
}
const clashes = [...seen].filter(([, owners]) => owners.size > 1);
if (clashes.length > 0) {
  fail(
    clashes.map(
      ([id, owners]) =>
        `id '${id}' is declared by ${[...owners].join(' and ')}`,
    ),
  );
}
console.log('ids ok: no id is declared by two samples');
