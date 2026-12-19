// Proves the `deploy failed:` handler of every sample against a stub API that
// answers 403 and echoes credentials back: the run must exit 1, report the
// status, and print no credential, no Authorization value and no stack trace.
'use strict';
const path = require('node:path');
const {spawn} = require('node:child_process');
const {ROOT, samples, fail} = require('./lib.cjs');
const {start} = require('./stub-api.cjs');

// Synthetic values, not real credentials. Long enough to be unmistakable if
// they leak.
const CLIENT_ID = 'stub-client-id-0123456789';
const CLIENT_SECRET = 'stub-client-secret-ZZtop9876543210';
const AZURE_ID = '11111111-1111-1111-1111-111111111111';
const AZURE_SECRET = 'stub-azure-sp-secret-QQwerty0246813579';

// Settings a sample's default provider requires before its first network
// call. Synthetic values: the stub answers 403 whatever they are.
const SAMPLE_ENV = {
  basic_mysql: {GCP_NETWORK_NAME: 'stub-network'},
  basic_onprem_openshift: {LB_POOL_ADDRESSES: '192.168.10.240/28'},
  basic_caas_spark: {SPARK_JOB_ARTIFACT_URI: 'https://example.invalid/job.whl'},
  basic_dns_email: {DOMAIN_NAME: 'mail.example.org'},
  basic_serverless: {
    FUNCTION_SOURCE_ARTIFACT: 'https://example.invalid/function.zip',
  },
};

function runAgainstStub(sample, url) {
  return new Promise(resolve => {
    const child = spawn(
      process.execPath,
      [
        '--require',
        path.join(ROOT, 'scripts', 'redirect-sdk.cjs'),
        path.join('build', 'src', 'index.js'),
      ],
      {
        cwd: path.join(ROOT, sample),
        // A hang (SDK retry, wait mode) must fail the check, not stall CI.
        timeout: 60000,
        env: {
          PATH: process.env.PATH ?? '',
          STUB_URL: url,
          OWNER_ID: '00000000-0000-0000-0000-000000000000',
          SERVICE_ACCOUNT_ID: CLIENT_ID,
          SERVICE_ACCOUNT_SECRET: CLIENT_SECRET,
          // basic_environment requires its Azure settings before the first
          // network call. Synthetic values, shared with every sample (the
          // others ignore them).
          AZURE_TENANT_ID: AZURE_ID,
          AZURE_MANAGEMENT_SUBSCRIPTION_ID: AZURE_ID,
          AZURE_OPERATIONAL_SUBSCRIPTION_ID: AZURE_ID,
          AZURE_SP_CLIENT_ID: AZURE_ID,
          AZURE_SP_CLIENT_SECRET: AZURE_SECRET,
          ...SAMPLE_ENV[sample],
        },
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => (stdout += d));
    child.stderr.on('data', d => (stderr += d));
    child.on('close', status => resolve({status, stdout, stderr}));
  });
}

async function main() {
  const {server, url} = await start();
  const errors = [];
  try {
    await checkAll(url, errors);
  } finally {
    server.close();
  }
  if (errors.length > 0) {
    fail(errors);
  }
}

async function checkAll(url, errors) {
  for (const sample of samples()) {
    const r = await runAgainstStub(sample, url);
    const out = r.stdout + r.stderr;
    const problems = [];
    if (r.status !== 1) {
      problems.push(`exit ${r.status}, want 1`);
    }
    if (!/deploy failed: /.test(r.stderr)) {
      problems.push("no 'deploy failed: ' line on stderr");
    }
    if (!/status=403/.test(r.stderr)) {
      problems.push('status=403 not reported');
    }
    for (const leak of [
      CLIENT_SECRET,
      CLIENT_ID,
      AZURE_SECRET,
      'Bearer ',
      'Basic ',
    ]) {
      if (out.includes(leak)) {
        problems.push('output contains a credential or Authorization value');
      }
    }
    if (/\n\s+at .*:\d+:\d+/.test(out)) {
      problems.push('output contains a stack trace');
    }
    const first = r.stderr.trim().split('\n')[0].slice(0, 200);
    console.log(
      `${problems.length === 0 ? 'ok  ' : 'FAIL'} ${sample}: ` +
        `stub 403 -> exit ${r.status}; ${first}`,
    );
    errors.push(...problems.map(p => `${sample}: ${p}`));
  }
}

main().catch(error => {
  console.error('FAIL: ' + (error instanceof Error ? error.message : error));
  process.exit(1);
});
