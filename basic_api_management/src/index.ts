/**
 * basic_api_management: one API gateway, vendor-agnostic, deployed to a cloud of
 * your choice. One file, no type declarations (a named type would be a second
 * top-level type in the file), functions and constants only.
 *
 * The blueprint (`authorFractal`) names only the abstract Component
 * (APIManagement.ApiGateway). The vendor is named once, in `targetsFor`, which
 * picks one Offer for each supported provider. It sets no guardrail and no
 * operation: the gateway settings the SDK offers (`withHttpsOnly`,
 * `withRateLimit`, `withCors`, a `routes` list) are honored by none of the
 * gateway offers used here, and building a Live System refuses a setting its
 * offer cannot enforce. A guardrail nobody enforces would only look like
 * governance. What each gateway serves is the offer's: on GCP the routes are
 * the `apiConfig` OpenAPI document below.
 *
 * Providers (PROVIDER, default azure):
 *   azure  Azure API Management (Developer_1; slow to create and to delete)
 *   aws    Amazon CloudFront
 *   gcp    Google Cloud API Gateway
 *
 * Environment variables:
 *   PROVIDER                 azure | aws | gcp (default: azure)
 *   OWNER_ID                 UUID of the Fractal Cloud owner            (required)
 *   SERVICE_ACCOUNT_ID       Fractal Cloud service account id           (required)
 *   SERVICE_ACCOUNT_SECRET   Fractal Cloud service account secret       (required)
 *   BC_NAME                  bounded-context name (default: wizard)
 *   ENVIRONMENT_NAME         target environment name (default: dev)
 *   DEPLOY_MODE              wait | fire-and-forget (default: wait)
 *   DRY_RUN                  1: build and print the Live System, then exit 0.
 *                            Reads no credentials and makes no network call;
 *                            OWNER_ID may then be unset.
 *
 * Run:
 *   npm ci && npm run compile
 *   DRY_RUN=1 PROVIDER=azure node build/src/index.js     # check the blueprint
 *   PROVIDER=azure node build/src/index.js               # deploy
 */
import {createHash} from 'node:crypto';
import {
  ApiGateway,
  AwsCloudFront,
  AzureApiManagement,
  createFractal,
  createFractalCloudClient,
  FractalApiError,
  GcpApiGateway,
} from '@fractal_cloud/sdk/model';

// ── Settings ─────────────────────────────────────────────────────────────────

/**
 * The provider named by PROVIDER. The supported list is the key set of the
 * targets map itself (see targetsFor), so it cannot drift from it.
 */
function readProvider<T extends object>(
  targets: T,
  fallback: keyof T,
): keyof T {
  const value = process.env['PROVIDER'] ?? String(fallback);
  const supported = Object.keys(targets);
  for (const key of supported) {
    if (key === value && isKeyOf(targets, key)) {
      return key;
    }
  }
  throw new Error(
    `Unsupported PROVIDER '${value}'. Supported: ${supported.join(', ')}.`,
  );
}

/** A type guard, so the provider needs no cast. */
function isKeyOf<T extends object>(
  target: T,
  key: string,
): key is Extract<keyof T, string> {
  return Object.hasOwn(target, key);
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
 * The component id is not cosmetic: the Azure agent names the API Management
 * service after it, and an APIM service name is a GLOBAL DNS label
 * ({name}.azure-api.net). A generic id such as 'api-gateway' is already taken
 * by another tenant and Azure answers the create with 409 ServiceAlreadyExists
 * forever. APIM deletion is also a SOFT delete that holds the global name for
 * 48 hours, which is why the earlier id 'acme-apim-gateway' kept blocking this
 * sample after every run; renaming sidesteps the name that is held now. So the
 * id is `<samplekey>-<role>-<ownersuffix>`, where the suffix is derived from
 * the owner id (see ownerSuffix). No other sample may use this id
 * (scripts/check-unique-ids.cjs).
 */
function apimIds(ownerId: string): {gateway: `apim-gateway-${string}`} {
  // The template-literal type keeps the compiler's per-slot offer check.
  return {gateway: `apim-gateway-${ownerSuffix(ownerId)}`};
}

// ── Blueprint (cloud-agnostic) ───────────────────────────────────────────────

/**
 * Author the API gateway Fractal. The result is immutable: `.specialize()`
 * never mutates it, so it is safe to author once and instantiate many times.
 */
function authorFractal(ownerId: string) {
  const ids = apimIds(ownerId);
  return createFractal({
    id: 'basic-api-management',
    // 2.1.0: the component id changed (owner-derived suffix), so this is not
    // the blueprint an owner may have registered as 2.0.0.
    version: {major: 2, minor: 1, patch: 0},
    description: 'An API gateway, vendor-agnostic.',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'wizard',
    },
    blueprint: bp => {
      const gateway = bp.add(
        ApiGateway({id: ids.gateway, displayName: 'API Gateway'}),
      );
      return {gateway};
    },
  });
}

// ── Per-provider offers: the only place a vendor is named ────────────────────

/**
 * One `select` entry whose key keeps its (template-literal) type, so the
 * compiler still checks that each offer satisfies the component in its slot.
 */
function entry<K extends string, O>(key: K, offer: O): Record<K, O> {
  return {[key]: offer} as Record<K, O>;
}

// GCP API Gateway serves an API config, the OpenAPI 2.0 document of the API.
// The agent requires it; the routes the gateway serves are the paths below.
const GCP_API_CONFIG = `swagger: '2.0'
info:
  title: basic-api-management
  version: 1.0.0
paths:
  /orders:
    get:
      operationId: listOrders
      responses:
        '200':
          description: OK
    post:
      operationId: createOrder
      responses:
        '200':
          description: OK
  /users:
    get:
      operationId: listUsers
      responses:
        '200':
          description: OK
`;

function targetsFor(ids: ReturnType<typeof apimIds>) {
  return {
    azure: {
      select: {
        ...entry(
          ids.gateway,
          AzureApiManagement({
            publisherEmail: 'ops@acme.com',
            publisherName: 'Acme',
            skuName: 'Developer_1',
          }),
        ),
      },
    },
    aws: {
      select: {
        // No region pin. CloudFront is global and its control-plane calls are
        // exempt from the region guardrail, but the origin bucket it creates
        // is plain S3 and is not: pinning us-east-1 put that bucket outside the
        // permitted region and the create was denied.
        ...entry(ids.gateway, AwsCloudFront({})),
      },
    },
    gcp: {
      select: {
        ...entry(ids.gateway, GcpApiGateway({apiConfig: GCP_API_CONFIG})),
      },
    },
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

  const targets = targetsFor(apimIds(ownerId));
  const provider = readProvider(targets, 'azure');
  if (dryRun) {
    console.log(`PROVIDER=${String(provider)}`);
  }
  const target = targets[provider];
  const fractal = authorFractal(ownerId);
  const liveSystem = fractal.specialize().toLiveSystem({
    name: 'basic-api-management',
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
