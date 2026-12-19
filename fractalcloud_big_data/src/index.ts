/**
 * fractalcloud_big_data: a Kubernetes cluster (ArubaKaas or WiitKaas) with the Fractal Cloud managed big-data services: a datalake, Unity Catalog with a table, and (opt-in) Spark and MLflow. Single-file sample: see basic_storage for the
 * template.
 *
 * The services are Fractal Cloud managed offers (provider FractalCloud,
 * aria-agent-fractalcloud v0.1.0): each is installed on a Kubernetes cluster of
 * its own Live System, here the KaaS cluster they depend on. The table is its
 * own DataCatalogTable component under the Unity Catalog; the datalake is a
 * MinIO tenant. Neither is linked: agent v0.1.0 serves links to the catalog
 * only with a resource, and to a datalake bucket only from a managed Spark job.
 *
 * SPARK IS OFF BY DEFAULT. aria-agent-fractalcloud v0.1.0 refuses every Spark
 * component (platform, cluster, job) and MLflow, so a deploy that declares them
 * fails in the agent. WITH_SPARK=true declares them anyway, for the day the
 * agent serves them; leave it unset today.
 *
 * THE CLUSTER. The Fractal Cloud managed services install on a
 * NetworkAndCompute.PaaS.Kubernetes cluster of their own Live System, and need
 * the kubeconfig their cluster agent publishes. Only the Aruba and WIIT agents
 * publish it, so the cluster is ArubaKaas or WiitKaas, not AKS, EKS or GKE.
 *
 * COST AND SWEEP. The sample creates a Kubernetes cluster, and it needs SDK
 * 3.2.1 or later. It is NOT part of the weekly cloud sweep: its provider names
 * (aruba, wiit) are not ones the sweep picks, and `fractalSample.sweep` is
 * false. It joins the sweep once a manual run passes.
 *
 * The blueprint (`authorFractal`) is vendor-agnostic: a ContainerPlatform and
 * the components that run on it. The vendor is named once, in `targetsFor`.
 *
 * Providers (PROVIDER, default aruba):
 *   aruba  Aruba KaaS cluster (aria-agent-aruba)
 *   wiit   WIIT KaaS cluster (aria-agent-wiit); needs the three WIIT_* settings
 *
 * Environment variables:
 *   PROVIDER                 aruba | wiit (default: aruba)
 *   WITH_SPARK               true: also declare Spark and MLflow (default: off; see below)
 *   WIIT_CONTROL_PLANE_FLAVOR  control-plane flavor        (required, wiit)
 *   WIIT_WORKER_FLAVOR       worker flavor                          (required, wiit)
 *   WIIT_IMAGE               node image                             (required, wiit)
 *   OWNER_ID                 UUID of the Fractal Cloud owner            (required)
 *   SERVICE_ACCOUNT_ID       Fractal Cloud service account id           (required)
 *   SERVICE_ACCOUNT_SECRET   Fractal Cloud service account secret       (required)
 *   BC_NAME                  bounded-context name (default: reusable-templates)
 *   ENVIRONMENT_NAME         target environment name (default: dev)
 *   DEPLOY_MODE              wait | fire-and-forget (default: wait)
 *   DRY_RUN                  1: build and print the Live System, then exit 0.
 *                            Reads no credentials and makes no network call;
 *                            OWNER_ID and the WIIT_* settings may then be unset.
 *
 * Run:
 *   npm install && npm run compile
 *   DRY_RUN=1 node build/src/index.js                    # check the blueprint
 *   node build/src/index.js                              # deploy
 */
import {
  type AnyNode,
  ArubaKaas,
  ComputeCluster,
  ContainerPlatform,
  createFractal,
  createFractalCloudClient,
  DataCatalog,
  DataCatalogTable,
  Datalake,
  DataProcessingJob,
  DistributedDataProcessing,
  FractalApiError,
  FractalDatalake,
  FractalMlflow,
  FractalSparkCluster,
  FractalSparkJob,
  FractalSparkPlatform,
  FractalUnityCatalog,
  FractalUnityCatalogTable,
  MlExperiment,
  WiitKaas,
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
 * Author the "fractalcloud_big_data" Fractal. The result is immutable: `.specialize()`
 * never mutates it.
 */
function authorFractal(ownerId: string, withSpark: boolean) {
  return createFractal({
    id: 'fractalcloud-big-data',
    version: {major: 1, minor: 0, patch: 0},
    description:
      'Governed managed big data on a cluster: datalake, Unity Catalog, optional Spark.',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'reusable-templates',
    },
    blueprint: bp => {
      const cluster = bp.add(
        ContainerPlatform({id: 'fcdata-cluster', displayName: 'Cluster'}),
      );
      const lake = bp.add(
        Datalake({id: 'fcdata-lake', displayName: 'Datalake'}).dependsOn(
          cluster,
        ),
      );
      const catalog = bp.add(
        DataCatalog({
          id: 'fcdata-catalog',
          displayName: 'Unity Catalog',
        }).dependsOn(cluster),
      );
      const table = bp.add(
        DataCatalogTable({
          id: 'fcdata-orders',
          displayName: 'Orders Table',
          catalog,
        }),
      );
      // Every node added must be returned: the Fractal serializes its slots.
      const spark: Record<string, AnyNode> = {};
      if (withSpark) {
        const platform = bp.add(
          DistributedDataProcessing({
            id: 'fcdata-spark',
            displayName: 'Spark Platform',
          }).dependsOn(cluster),
        );
        const sparkCluster = bp.add(
          ComputeCluster({
            id: 'fcdata-engine',
            displayName: 'Spark Cluster',
          }).dependsOn(platform),
        );
        spark['platform'] = platform;
        spark['sparkCluster'] = sparkCluster;
        spark['job'] = bp.add(
          DataProcessingJob({
            id: 'fcdata-job',
            displayName: 'Nightly Job',
          }).dependsOn(sparkCluster),
        );
        spark['mlflow'] = bp.add(
          MlExperiment({id: 'fcdata-mlflow', displayName: 'MLflow'}).dependsOn(
            cluster,
          ),
        );
      }
      return {cluster, lake, catalog, table, ...spark};
    },
  });
}

// ── Per-provider offers: the only place a vendor is named ────────────────────

function targetsFor(withSpark: boolean) {
  // One factory per provider, so a provider's own required settings are read
  // (and validated) only when that provider is selected.
  return {
    aruba: () => ({
      select: {
        'fcdata-cluster': ArubaKaas({}),
        'fcdata-lake': FractalDatalake({}),
        'fcdata-catalog': FractalUnityCatalog({}),
        'fcdata-orders': FractalUnityCatalogTable({
          catalog: 'acme',
          schema: 'sales',
          table: 'orders',
          location: 's3://fcdata-lake/orders',
          columns: [{name: 'id', type: 'STRING'}],
        }),
        ...(withSpark
          ? {
              'fcdata-spark': FractalSparkPlatform({}),
              'fcdata-engine': FractalSparkCluster({}),
              'fcdata-job': FractalSparkJob({}),
              'fcdata-mlflow': FractalMlflow({}),
            }
          : {}),
      },
    }),
    wiit: (dryRun: boolean) => ({
      select: {
        'fcdata-cluster': WiitKaas({
          controlPlaneFlavor: dryRun
            ? 'dry-run'
            : required('WIIT_CONTROL_PLANE_FLAVOR'),
          workerFlavor: dryRun ? 'dry-run' : required('WIIT_WORKER_FLAVOR'),
          image: dryRun ? 'dry-run' : required('WIIT_IMAGE'),
        }),
        'fcdata-lake': FractalDatalake({}),
        'fcdata-catalog': FractalUnityCatalog({}),
        'fcdata-orders': FractalUnityCatalogTable({
          catalog: 'acme',
          schema: 'sales',
          table: 'orders',
          location: 's3://fcdata-lake/orders',
          columns: [{name: 'id', type: 'STRING'}],
        }),
        ...(withSpark
          ? {
              'fcdata-spark': FractalSparkPlatform({}),
              'fcdata-engine': FractalSparkCluster({}),
              'fcdata-job': FractalSparkJob({}),
              'fcdata-mlflow': FractalMlflow({}),
            }
          : {}),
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
  const withSpark = process.env['WITH_SPARK'] === 'true';

  const targets = targetsFor(withSpark);
  const provider = readProvider(targets, 'aruba');
  if (dryRun) {
    console.log(`PROVIDER=${String(provider)}`);
  }
  const fractal = authorFractal(ownerId, withSpark);
  const liveSystem = fractal.specialize().toLiveSystem({
    name: 'acme-fc-big-data',
    environment: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['ENVIRONMENT_NAME'] ?? 'dev',
    },
    select: targets[provider](dryRun).select,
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
