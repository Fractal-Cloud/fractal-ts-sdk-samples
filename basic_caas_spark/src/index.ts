/**
 * basic_caas_spark: an AKS cluster running Spark on Kubernetes (cluster + job), MLflow and a MinIO store. Single-file sample: see basic_storage for the
 * template.
 *
 * Spark, MLflow and MinIO are CaaS offers: the caas-k8s agent installs them
 * into the cluster they depend on. The Spark job runs a Python wheel the agent
 * must be able to fetch: SPARK_JOB_ARTIFACT_URI names it, and a real run refuses
 * to start without it. Nothing builds the wheel here.
 *
 * COST AND SWEEP. This sample creates an AKS cluster (about 10 minutes, billed)
 * and is cluster-bound, so it is NOT part of the weekly cloud sweep: its only
 * provider name, azure-aks, is not one the sweep picks, and
 * `fractalSample.sweep` is false. It joins the sweep once a manual run passes.
 *
 * NODE POOLS. The cluster declares its node pools on the Aks offer. Declare
 * EVERY pool the cluster should keep: once a cluster declares pools, the agent
 * deletes every pool the list omits. At least one pool must be a System pool.
 * `machineType` is left unset on purpose: SDK 3.2.0 then picks the cheapest
 * size the subscription has quota for in the cluster's region. Set it only to
 * pin a size.
 *
 * The blueprint (`authorFractal`) is vendor-agnostic: a network, a subnet, a
 * ContainerPlatform and the components that run on it. The vendor is named
 * once, in `targetsFor`.
 *
 * Providers (PROVIDER, default azure-aks):
 *   azure-aks  an AKS cluster in a new VNet, plus the components below
 *
 * Environment variables:
 *   PROVIDER                 azure-aks (default)
 *   SPARK_JOB_ARTIFACT_URI   location of the job's Python wheel      (required, real run)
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
 *   DRY_RUN=1 node build/src/index.js                    # check the blueprint
 *   node build/src/index.js                              # deploy
 */
import {
  Aks,
  AzureSubnet,
  AzureVnet,
  CaaSMlflow,
  CaaSSparkCluster,
  CaaSSparkJob,
  ComputeCluster,
  ContainerPlatform,
  createFractal,
  createFractalCloudClient,
  DataProcessingJob,
  FractalApiError,
  MinIO,
  MlExperiment,
  ObjectStorage,
  Subnet,
  VirtualNetwork,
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
 * Author the "basic_caas_spark" Fractal. The result is immutable: `.specialize()`
 * never mutates it. The address space (10.187.0.0/16) is this sample's own
 * /16, kept clear of the ranges a target environment commonly already uses.
 */
function authorFractal(ownerId: string) {
  return createFractal({
    id: 'basic-caas-spark',
    version: {major: 1, minor: 0, patch: 0},
    description:
      'Governed in-cluster data processing: Spark cluster and job, MLflow, MinIO.',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'reusable-templates',
    },
    blueprint: bp => {
      const network = bp.add(
        VirtualNetwork({
          id: 'caasspark-network',
          displayName: 'Cluster Network',
        }).withCidrBlock('10.187.0.0/16'),
      );
      const subnet = bp.add(
        Subnet({id: 'caasspark-subnet', displayName: 'Cluster Subnet'})
          .withCidrBlock('10.187.1.0/24')
          .dependsOn(network),
      );
      const cluster = bp.add(
        ContainerPlatform({
          id: 'caasspark-cluster',
          displayName: 'Cluster',
        }).dependsOn(subnet),
      );
      const store = bp.add(
        ObjectStorage({
          id: 'caasspark-store',
          displayName: 'MinIO Store',
          deliveryModel: 'CaaS',
        }).dependsOn(cluster),
      );
      const spark = bp.add(
        ComputeCluster({
          id: 'caasspark-cluster-spark',
          displayName: 'Spark Cluster',
          deliveryModel: 'CaaS',
        }).dependsOn(cluster),
      );
      const job = bp.add(
        DataProcessingJob({
          id: 'caasspark-job',
          displayName: 'Nightly Job',
          deliveryModel: 'CaaS',
        })
          .dependsOn(spark)
          .dependsOn(store),
      );
      const mlflow = bp.add(
        MlExperiment({
          id: 'caasspark-mlflow',
          displayName: 'MLflow',
          deliveryModel: 'CaaS',
        })
          .dependsOn(cluster)
          .dependsOn(store),
      );
      return {network, subnet, cluster, store, spark, job, mlflow};
    },
  });
}

// ── Per-provider offers: the only place a vendor is named ────────────────────

function targetsFor(artifactUri: string) {
  return {
    'azure-aks': {
      select: {
        'caasspark-network': AzureVnet({}),
        'caasspark-subnet': AzureSubnet({}),
        'caasspark-cluster': Aks({
          managedClusterSkuTier: 'Free',
          nodePools: [
            {
              name: 'system',
              agentPoolMode: 'System',
              minNodeCount: 2,
              maxNodeCount: 4,
              autoscalingEnabled: true,
            },
          ],
        }),
        'caasspark-store': MinIO({}),
        'caasspark-cluster-spark': CaaSSparkCluster({}),
        'caasspark-job': CaaSSparkJob({
          artifactType: 'python_wheel',
          artifactUri,
        }),
        'caasspark-mlflow': CaaSMlflow({}),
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
  const artifactUri = dryRun
    ? (process.env['SPARK_JOB_ARTIFACT_URI'] ??
      'https://example.invalid/job.whl')
    : required('SPARK_JOB_ARTIFACT_URI');

  const targets = targetsFor(artifactUri);
  const provider = readProvider(targets, 'azure-aks');
  if (dryRun) {
    console.log(`PROVIDER=${String(provider)}`);
  }
  const fractal = authorFractal(ownerId);
  const liveSystem = fractal.specialize().toLiveSystem({
    name: 'acme-caas-spark',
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
