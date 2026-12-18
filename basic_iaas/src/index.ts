/**
 * basic_iaas: the multi-file reference sample. One cloud-agnostic Fractal
 * (a network, a subnet, a security group and two VMs, with a web-to-api traffic
 * rule) deployed to any of five clouds.
 *
 *   src/index.ts          this file: pick the provider, build, deploy
 *   src/fractal.ts        the blueprint: ALL structure and guardrails
 *   src/posture.ts        the guardrail switches a provider's offers can honor
 *   src/target.ts         the shape of a provider file
 *   src/providers/*.ts    one file per cloud: the `select` map, the only place a
 *                         vendor is named
 *   src/settings.ts       reading and validating the environment
 *   src/deploy.ts         the shared run: LIVE_SYSTEM_ID, DRY_RUN, deploy
 *   src/failure.ts        the `deploy failed:` handler
 *
 * Every other sample is a single src/index.ts. See README.md for the walk-through.
 *
 * Environment variables:
 *   PROVIDER                 azure | aws | gcp | oci | hetzner (default: azure)
 *   OWNER_ID                 UUID of the Fractal Cloud owner            (required)
 *   SERVICE_ACCOUNT_ID       Fractal Cloud service account id           (required)
 *   SERVICE_ACCOUNT_SECRET   Fractal Cloud service account secret       (required)
 *   OCI_COMPARTMENT_ID       OCI compartment OCID (provider oci only)
 *   BC_NAME                  bounded-context name (default: wizard)
 *   ENVIRONMENT_NAME         target environment name (default: dev)
 *   DEPLOY_MODE              wait | fire-and-forget (default: wait)
 *   DRY_RUN                  1: build and print the Live System, then exit 0.
 *                            Reads no credentials and makes no network call.
 *
 *   npm ci && npm run compile
 *   DRY_RUN=1 PROVIDER=aws node build/src/index.js
 */
import {deploy} from './deploy';
import {exitOnFailure} from './failure';
import {authorFractal} from './fractal';
import {PROVIDERS, Provider, targets} from './providers';
import {isDryRun, readDeployMode, readOwnerId, required} from './settings';

function readProvider(): Provider {
  const value = process.env['PROVIDER'] ?? 'azure';
  const provider = PROVIDERS.find(p => p === value);
  if (provider === undefined) {
    throw new Error(
      `Unsupported PROVIDER '${value}'. Supported: ${PROVIDERS.join(', ')}.`,
    );
  }
  return provider;
}

async function main(): Promise<void> {
  const provider = readProvider();
  if (isDryRun()) {
    console.log(`PROVIDER=${provider}`);
  }
  const target = targets[provider];
  // Everything the run needs is read and validated before the first network
  // call, so a bad setting never leaves a half-registered blueprint behind.
  const ownerId = readOwnerId();
  const mode = readDeployMode();
  if (!isDryRun()) {
    // Not every provider declares extra variables (see Target.requiredEnv).
    for (const name of 'requiredEnv' in target ? target.requiredEnv : []) {
      required(name);
    }
  }

  const fractal = authorFractal(target.posture, ownerId);
  const liveSystem = fractal.specialize().toLiveSystem({
    name: 'basic-iaas',
    environment: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['ENVIRONMENT_NAME'] ?? 'dev',
    },
    select: target.select,
  });
  await deploy(fractal, liveSystem, mode);
}

main().catch(exitOnFailure);
