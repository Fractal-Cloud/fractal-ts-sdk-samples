/**
 * basic_container_apps: a serverless container platform with one web Workload,
 * on Azure Container Apps or on AWS ECS (Fargate). Single-file sample: see
 * basic_storage for the template.
 *
 * The blueprint (`authorFractal`) is vendor-agnostic: a ContainerPlatform and a
 * Workload that runs on it (the image, port and replica count are shared
 * guardrails). The vendor is named once, in `targetsFor`.
 *
 * Providers (PROVIDER, default azure):
 *   azure  Container Apps environment + Container App
 *   aws    ECS cluster + ECS service
 *
 * Environment variables:
 *   PROVIDER                 azure | aws (default: azure)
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
 *   DRY_RUN=1 PROVIDER=azure node build/src/index.js     # check the blueprint
 *   PROVIDER=azure node build/src/index.js               # deploy
 */
import {
  AzureContainerApp,
  AzureContainerAppsEnvironment,
  ContainerPlatform,
  createFractal,
  createFractalCloudClient,
  EcsCluster,
  EcsService,
  FractalApiError,
  Workload,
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

// ── Blueprint (cloud-agnostic) ───────────────────────────────────────────────

/**
 * Author the "container apps" Fractal. The result is immutable:
 * `.specialize()` never mutates it.
 *
 * The Workload runs on the platform itself (a Container Apps environment, an
 * ECS cluster), not on a Kubernetes cluster. Its delivery model is the one of
 * the offer selected for it, which differs per provider (the Container App
 * offer is PaaS, the ECS service offer is CaaS), so the model is named next to
 * the targets in `targetsFor` and passed in here. The blueprint owns the
 * structure: the Workload depends on the platform, and the image, port and
 * replica count are guardrails shared by both clouds.
 */
function authorFractal(ownerId: string, deliveryModel: 'PaaS' | 'CaaS') {
  return createFractal({
    id: 'basic-container-apps',
    version: {major: 1, minor: 0, patch: 0},
    description: 'Governed serverless containers: one web Workload.',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'reusable-templates',
    },
    blueprint: bp => {
      const platform = bp.add(
        ContainerPlatform({
          id: 'capps-platform',
          displayName: 'Container Apps Platform',
        }),
      );
      const web = bp.add(
        Workload({id: 'capps-web', displayName: 'Web', deliveryModel})
          .withImage('public.ecr.aws/nginx/nginx:1.27')
          .withPort(80)
          .withReplicas(1)
          .dependsOn(platform),
      );
      return {platform, web};
    },
  });
}

// ── Per-provider offers: the only place a vendor is named ────────────────────

function targetsFor() {
  return {
    azure: {
      // CustomWorkloads.PaaS.AzureContainerApp is a PaaS offer.
      deliveryModel: 'PaaS' as const,
      select: {
        'capps-platform': AzureContainerAppsEnvironment({
          region: 'westeurope',
          location: 'westeurope',
        }),
        // Reachable from the internet. The replica count is the blueprint's.
        'capps-web': AzureContainerApp({externalIngress: true}),
      },
    },
    aws: {
      // NetworkAndCompute.CaaS.ECSService is a CaaS offer.
      deliveryModel: 'CaaS' as const,
      select: {
        'capps-platform': EcsCluster({region: 'us-east-1'}),
        'capps-web': EcsService({
          region: 'us-east-1',
          launchType: 'FARGATE',
          assignPublicIp: true,
        }),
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

  const targets = targetsFor();
  const provider = readProvider(targets, 'azure');
  if (dryRun) {
    console.log(`PROVIDER=${String(provider)}`);
  }
  const fractal = authorFractal(ownerId, targets[provider].deliveryModel);
  const liveSystem = fractal.specialize().toLiveSystem({
    name: 'acme-container-apps',
    environment: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['ENVIRONMENT_NAME'] ?? 'dev',
    },
    select: targets[provider].select,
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
