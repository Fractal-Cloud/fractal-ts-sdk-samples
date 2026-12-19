/**
 * basic_serverless: one serverless Function (AWS Lambda, Azure Functions or
 * Google Cloud Functions) deployed to a cloud of your choice. Single-file
 * sample: see basic_storage for the template.
 *
 * The blueprint (`authorFractal`) is vendor-agnostic: it names only the
 * abstract Function component and the settings every cloud shares (source
 * artifact, memory, timeout, environment). What differs per cloud (runtime
 * identifier, handler or entry point, region) is offer configuration, given
 * once in `targetsFor`.
 *
 * Providers (PROVIDER, default azure-functions):
 *   azure-functions  Azure Functions (AzureFunction)
 *   aws-lambda       AWS Lambda (AwsLambda)
 *   gcp-functions    Google Cloud Functions (GcpFunction)
 *
 * SWEEP. Not part of the weekly cloud sweep: evergreen supplies no function
 * package, so a sweep run would fail. The provider names are ones the sweep
 * never picks, and `fractalSample.sweep` is false. A manual run can still ask
 * for one.
 *
 * The function code is NOT built here. FUNCTION_SOURCE_ARTIFACT must name a
 * deployable package the cloud agent can fetch (for example a zip in an object
 * store the agent can read). A real run refuses to start without it; DRY_RUN
 * uses a placeholder, since it never contacts anything.
 *
 * Environment variables:
 *   PROVIDER                 azure-functions | aws-lambda | gcp-functions (default: azure-functions)
 *   FUNCTION_SOURCE_ARTIFACT location of the function package   (required, real run)
 *   LAMBDA_ROLE_ARN          execution role of the Lambda       (required, aws-lambda, real run)
 *   OWNER_ID                 UUID of the Fractal Cloud owner            (required)
 *   SERVICE_ACCOUNT_ID       Fractal Cloud service account id           (required)
 *   SERVICE_ACCOUNT_SECRET   Fractal Cloud service account secret       (required)
 *   BC_NAME                  bounded-context name (default: reusable-templates)
 *   ENVIRONMENT_NAME         target environment name (default: dev)
 *   DEPLOY_MODE              wait | fire-and-forget (default: wait)
 *   DRY_RUN                  1: build and print the Live System, then exit 0.
 *                            Reads no credentials and makes no network call;
 *                            OWNER_ID may then be unset.
 *
 * Run:
 *   npm ci && npm run compile
 *   DRY_RUN=1 PROVIDER=azure-functions node build/src/index.js     # check the blueprint
 *   FUNCTION_SOURCE_ARTIFACT=<package> PROVIDER=azure-functions node build/src/index.js
 */
import {createHash} from 'node:crypto';
import {
  AwsLambda,
  AzureFunction,
  createFractal,
  createFractalCloudClient,
  FractalApiError,
  Function as ServerlessFunction,
  GcpFunction,
} from '@fractal_cloud/sdk/model';

// ── Settings ─────────────────────────────────────────────────────────────────

/**
 * The provider named by PROVIDER. The supported list is the key set of the
 * targets map itself (see targetsFor), so it cannot drift from it.
 */
function readProvider<T extends object>(
  targets: T,
  fallback: keyof T & string,
): keyof T {
  const value = process.env['PROVIDER'] ?? fallback;
  const supported = Object.keys(targets);
  if (!supported.includes(value)) {
    throw new Error(
      `Unsupported PROVIDER '${value}'. Supported: ${supported.join(', ')}.`,
    );
  }
  return value as keyof T;
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set.`);
  }
  return value;
}

function readDeployMode(): 'wait' | 'fire-and-forget' {
  const mode = process.env['DEPLOY_MODE'] ?? 'wait';
  if (mode !== 'wait' && mode !== 'fire-and-forget') {
    throw new Error(
      `DEPLOY_MODE must be wait or fire-and-forget, got '${mode}'.`,
    );
  }
  return mode;
}

// ── Globally unique names ────────────────────────────────────────────────────

/**
 * Eight letters derived from the owner id: stable for one owner (re-running the
 * sample finds the same resources), different between owners.
 */
function ownerSuffix(ownerId: string): string {
  const digest = createHash('sha256').update(ownerId).digest();
  return Array.from(digest.subarray(0, 8), byte =>
    String.fromCharCode(97 + (byte % 16)),
  ).join('');
}

/**
 * The component id becomes the function's name. An Azure function app name is a
 * DNS label (`<name>.azurewebsites.net`), so it is global; the owner-derived
 * suffix keeps it from colliding with another owner. No other sample may use
 * this id (scripts/check-unique-ids.cjs).
 */
function functionId(ownerId: string): `fn-hello-${string}` {
  return `fn-hello-${ownerSuffix(ownerId)}`;
}

// ── Blueprint (cloud-agnostic) ───────────────────────────────────────────────

/**
 * Author the "serverless" Fractal. The result is immutable: `.specialize()`
 * never mutates it.
 *
 * The posture holds the guardrails the target's offers can honor. Building a
 * Live System refuses a guardrail its selected offer cannot enforce (the Azure
 * Functions agent takes no runtime, memory or timeout; the Cloud Functions
 * agent takes no memory, timeout or environment), so each posture locks only
 * what its cloud honors. A posture is its own Fractal (its own id): one
 * blueprint id must not stand for two different sets of guardrails. The runtime
 * identifier is spelled per cloud, so it is part of the posture.
 */
function authorFractal(
  ownerId: string,
  sourceArtifact: string,
  posture: {
    id: string;
    /** The cloud's runtime identifier, or undefined where the agent has none. */
    runtime: string | undefined;
    /** Lock memory (MB) and timeout (seconds). */
    lockSizing: boolean;
    /** Lock the function's environment variables. */
    lockEnvironment: boolean;
  },
) {
  return createFractal({
    id: posture.id,
    version: {major: 1, minor: 0, patch: 0},
    description: 'Governed serverless: one Function.',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'reusable-templates',
    },
    blueprint: bp => {
      let fn = ServerlessFunction({
        id: functionId(ownerId),
        displayName: 'Hello',
      }).withSourceArtifact(sourceArtifact);
      if (posture.runtime !== undefined) {
        fn = fn.withRuntime(posture.runtime);
      }
      if (posture.lockSizing) {
        fn = fn.withMemory(256).withTimeout(30);
      }
      if (posture.lockEnvironment) {
        fn = fn.withEnvironment({GREETING: 'hello'});
      }
      const hello = bp.add(fn);
      return {hello};
    },
  });
}

// ── Per-provider offers: the only place a vendor is named ────────────────────

function targetsFor(id: ReturnType<typeof functionId>, dryRun: boolean) {
  // One factory per provider, so a provider's own required settings are read
  // (and validated) only when that provider is selected.
  return {
    'azure-functions': () => ({
      posture: {
        id: 'basic-serverless-azure',
        runtime: undefined,
        lockSizing: false,
        lockEnvironment: true,
      },
      select: {[id]: AzureFunction({region: 'westeurope'})},
    }),
    'aws-lambda': () => ({
      posture: {
        id: 'basic-serverless-aws',
        runtime: 'nodejs22.x',
        lockSizing: true,
        lockEnvironment: true,
      },
      select: {
        [id]: AwsLambda({
          region: 'us-east-1',
          handler: 'index.handler',
          roleArn: dryRun
            ? 'arn:aws:iam::ACCOUNT:role/ROLE'
            : required('LAMBDA_ROLE_ARN'),
        }),
      },
    }),
    'gcp-functions': () => ({
      posture: {
        id: 'basic-serverless-gcp',
        runtime: 'nodejs22',
        lockSizing: false,
        lockEnvironment: false,
      },
      select: {
        [id]: GcpFunction({region: 'europe-west1', entryPoint: 'handler'}),
      },
    }),
  };
}

// ── Run ──────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const dryRun = process.env['DRY_RUN'] === '1';
  // Everything the run needs is read and validated before the first network
  // call, so a bad setting never leaves a half-registered blueprint behind.
  const ownerId = dryRun
    ? (process.env['OWNER_ID'] ?? '')
    : required('OWNER_ID');
  const mode = readDeployMode();
  const sourceArtifact = dryRun
    ? (process.env['FUNCTION_SOURCE_ARTIFACT'] ??
      'https://example.invalid/function.zip')
    : required('FUNCTION_SOURCE_ARTIFACT');

  const id = functionId(ownerId);
  const targets = targetsFor(id, dryRun);
  const provider = readProvider(targets, 'azure-functions');
  if (dryRun) {
    console.log(`PROVIDER=${String(provider)}`);
  }
  const target = targets[provider]();
  const fractal = authorFractal(ownerId, sourceArtifact, target.posture);
  const liveSystem = fractal.specialize().toLiveSystem({
    name: 'acme-serverless',
    environment: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['ENVIRONMENT_NAME'] ?? 'dev',
    },
    select: target.select,
  });

  const bc = liveSystem.boundedContext;
  console.log(
    'LIVE_SYSTEM_ID=' +
      [
        bc.ownerType ?? 'Personal',
        bc.ownerId ?? '',
        bc.name ?? '',
        liveSystem.name,
      ].join('/'),
  );

  if (dryRun) {
    for (const component of liveSystem.components) {
      console.log(`COMPONENT ${component.type} ${component.id}`);
    }
    return;
  }

  const cloud = createFractalCloudClient({
    clientId: required('SERVICE_ACCOUNT_ID'),
    clientSecret: required('SERVICE_ACCOUNT_SECRET'),
  });
  // A blueprint and a Live System are different entities: register the
  // reusable blueprint first; the API rejects a Live System whose Fractal is
  // not registered.
  await cloud.blueprints.create(fractal);
  await cloud.liveSystems.deploy(liveSystem, {mode});
}

/**
 * The failure text. Built only from FractalApiError's scrubbed fields or from
 * Error.message, never from the error object or its stack, so nothing the SDK
 * could not redact is printed.
 */
function failureMessage(error: unknown): string {
  if (error instanceof FractalApiError) {
    return [
      error.message,
      error.status === undefined ? '' : `status=${error.status}`,
      error.method === undefined ? '' : `method=${error.method}`,
      error.url === undefined ? '' : `url=${error.url}`,
      error.reasonCode === undefined ? '' : `reasonCode=${error.reasonCode}`,
      error.responseBody === undefined ? '' : `body=${error.responseBody}`,
    ]
      .filter(part => part !== '')
      .join(' ');
  }
  return error instanceof Error ? error.message : 'unknown error';
}

main().catch((error: unknown) => {
  console.error('deploy failed: ' + failureMessage(error));
  process.exit(1);
});
