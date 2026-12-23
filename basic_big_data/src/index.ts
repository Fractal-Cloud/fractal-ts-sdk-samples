/**
 * basic_big_data: a governed data platform (a Databricks workspace hosting a
 * cluster, a scheduled ETL job and an ML experiment tracker, plus a data lake)
 * deployed to a cloud of your choice. One file, no type declarations (a named
 * type would be a second top-level type in the file), functions and constants
 * only.
 *
 * The blueprint (`authorFractal`) names only abstract Components
 * (BigData.DistributedDataProcessing, .ComputeCluster, .DataProcessingJob,
 * .MlExperiment, .Datalake). The vendor is named once, in `targetsFor`, which
 * picks one Offer per component for each supported provider.
 *
 * Two kinds of specialization live in the blueprint. GUARDRAILS are
 * `.withXxx()` calls the architect makes at design time (max workers,
 * auto-termination, retries, versioning); their values are locked. OPERATIONS
 * are application-level verbs a consuming developer calls (what the cluster is
 * called, when the job runs, what the experiment is named), never
 * pass-through infrastructure knobs.
 *
 * Providers (PROVIDER, default azure):
 *   azure  Azure Databricks + ADLS Gen2 data lake
 *   aws    AWS Databricks + S3 data lake. Needs a Databricks account: the
 *          credential and storage configurations are created in the Databricks
 *          account console and named by the two variables below.
 *   gcp    GCP Databricks + Cloud Storage data lake
 *
 * Environment variables:
 *   PROVIDER                 azure | aws | gcp (default: azure)
 *   OWNER_ID                 UUID of the Fractal Cloud owner            (required)
 *   SERVICE_ACCOUNT_ID       Fractal Cloud service account id           (required)
 *   SERVICE_ACCOUNT_SECRET   Fractal Cloud service account secret       (required)
 *   BC_NAME                  bounded-context name (default: wizard)
 *   ENVIRONMENT_NAME         target environment name (default: dev)
 *   DEPLOY_MODE              wait | fire-and-forget (default: wait)
 *   DATABRICKS_CREDENTIALS_ID           PROVIDER=aws only (required there):
 *                            the Databricks credential configuration id
 *   DATABRICKS_STORAGE_CONFIGURATION_ID PROVIDER=aws only (required there):
 *                            the Databricks storage configuration id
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
  AwsDatabricks,
  AwsDatabricksCluster,
  AwsDatabricksJob,
  AwsDatabricksMlflow,
  AwsS3Datalake,
  AzureDatabricks,
  AzureDatabricksCluster,
  AzureDatabricksJob,
  AzureDatabricksMlflow,
  AzureDatalake,
  ComputeCluster,
  createFractal,
  createFractalCloudClient,
  Datalake,
  DataProcessingJob,
  DistributedDataProcessing,
  FractalApiError,
  GcpDatabricks,
  GcpDatabricksCluster,
  GcpDatabricksJob,
  GcpDatabricksMlflow,
  GcpDatalake,
  MlExperiment,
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
 * The component id becomes the storage / bucket name verbatim: on Azure a
 * Datalake is an ADLS Gen2 STORAGE ACCOUNT, whose name is GLOBAL across all of
 * Azure, and S3 and GCS bucket names are global too. The obvious id 'lake' is
 * already taken by another party, and 'acme-lake' is owned by a third party on
 * S3 (HeadBucket answers 403, not 404), so a plain name can never be created.
 * So the id is `<samplekey><role><ownersuffix>`, where the suffix is derived
 * from the owner id (see ownerSuffix). A storage account allows neither
 * hyphens nor more than 24 characters: 'bigdata' + 'lake' + 8 letters is 19.
 * No other sample may use this id (scripts/check-unique-ids.cjs).
 */
function lakeIds(ownerId: string): {lake: `bigdatalake${string}`} {
  // The template-literal type keeps the compiler's per-slot offer check.
  return {lake: `bigdatalake${ownerSuffix(ownerId)}`};
}

// ── Blueprint (cloud-agnostic) ───────────────────────────────────────────────

/**
 * What the ETL job runs: the maintained sample Python wheel
 * (fractal-workload-samples jobs/databricks/python-wheel), pinned by digest. A
 * Databricks job must name its artifact: without one the agent cannot tell what
 * to run, and the live systems service refuses the job before anything is
 * deployed.
 */
const ETL_JOB_WHEEL = {
  artifactType: 'python_wheel',
  artifactUri:
    'https://europe-docker.pkg.dev/v2/yanchware/fractal-cloud-public-components/yanchware/fractal-sample-databricks-job-python/blobs/sha256:046252852537a8c1d0ffdd2f2a089fec480bfc8c66019372e7193e1eca8b46a1',
  packageName: 'fractal_sample_job',
  entryPoint: 'main',
} as const;

/**
 * Author the "governed big data" Fractal. The result is immutable:
 * `.specialize()` never mutates it, so it is safe to author once and
 * instantiate many times.
 *
 * The posture holds the guardrails that depend on the target's offers.
 * Building a Live System refuses a guardrail its selected offer cannot enforce,
 * so the architect locks only what the target honors. A posture is its own
 * Fractal (its own id): one blueprint id must not stand for two different sets
 * of guardrails.
 */
function authorFractal(
  ownerId: string,
  posture: {
    /** The Fractal id of this posture. */
    id: string;
    /**
     * Lock object versioning on the data lake. S3 and GCS honor it; the Azure
     * Datalake agent sets no blob versioning.
     */
    lockLakeVersioning: boolean;
  },
) {
  const ids = lakeIds(ownerId);
  return createFractal({
    id: posture.id,
    // 1.2.0: the data lake id changed (owner-derived suffix), so this is not
    // the blueprint an owner may have registered as 1.1.0.
    version: {major: 1, minor: 2, patch: 0},
    description:
      'Governed data platform: a Spark workspace hosting a cluster, a ' +
      'scheduled ETL job, an ML experiment tracker, and a versioned data lake.',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'wizard',
    },
    blueprint: bp => {
      // The workspace the other BigData components live in. Each tenant
      // declares `dependsOn(workspace)`: that edge is how the platform knows
      // WHICH workspace to create it in, and it orders provisioning.
      const workspace = bp.add(
        DistributedDataProcessing({
          id: 'analytics-workspace',
          displayName: 'Analytics Workspace',
        }),
      );

      // Compute cluster: capacity and lifecycle are governed. The app may name
      // the cluster (withClusterName), but never resize it.
      const cluster = bp.add(
        ComputeCluster({
          id: 'analytics-cluster',
          displayName: 'Analytics Cluster',
        })
          .withMaxWorkers(10) // guardrail: capacity ceiling
          .withAutoTerminationMinutes(30) // guardrail: idle shutdown
          .dependsOn(workspace), // structural: runs in the workspace
      );

      // ETL job: the retry policy is governed; it cannot run before the
      // cluster. The app owns the schedule (withJobSchedule).
      const job = bp.add(
        DataProcessingJob({id: 'etl-job', displayName: 'ETL Job'})
          .withMaxRetries(3) // guardrail: retry policy
          .dependsOn(cluster) // structural: needs the cluster
          .dependsOn(workspace), // structural: runs in the workspace
      );

      // ML experiment tracker. The app owns its display name
      // (withExperimentName); there are no infra guardrails to govern.
      const experiment = bp.add(
        MlExperiment({
          id: 'fraud-model',
          displayName: 'Fraud Detection Model',
        }).dependsOn(workspace), // structural: tracked in the workspace
      );

      // Data lake: object versioning is governed (keep object history)
      // wherever the lake offer enforces it (see the posture).
      const datalake = Datalake({id: ids.lake, displayName: 'Data Lake'});
      const lake = bp.add(
        posture.lockLakeVersioning
          ? datalake.withVersioningEnabled(true) // guardrail
          : datalake,
      );

      return {workspace, cluster, job, experiment, lake};
    },

    // Application-level verbs only: what the app calls its cluster, when its
    // job runs, and what it names its experiment. Capacity, retry and
    // versioning are architect guardrails, not exposed here.
    operations: s => ({
      /** The name the application gives its compute cluster. */
      withClusterName: (v: string) => s.cluster.set('clusterName', v),
      /** The Quartz cron schedule (UTC) on which the application's ETL job runs. */
      withJobSchedule: (v: string) => s.job.set('cronSchedule', v),
      /** The display name the application gives its ML experiment. */
      withExperimentName: (v: string) => s.experiment.set('experimentName', v),
    }),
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

// Stands in for a setting a dry run does not read.
const DRY_RUN_PLACEHOLDER = 'dry-run-placeholder';

/**
 * `select` is a function so a provider's own settings are read, and required,
 * only when that provider is the one chosen.
 */
function targetsFor(ids: ReturnType<typeof lakeIds>, dryRun: boolean) {
  return {
    azure: {
      posture: {id: 'basic-big-data-azure', lockLakeVersioning: false},
      select: () => ({
        'analytics-workspace': AzureDatabricks({pricingTier: 'premium'}),
        'analytics-cluster': AzureDatabricksCluster({
          // 4 vCPU. The cluster starts with a driver and one worker (8 vCPU).
          // Change it if your subscription restricts this size in the region or
          // has no quota for its family (`az vm list-skus`, `list-usage`).
          nodeTypeId: 'Standard_D4ds_v6',
        }),
        'etl-job': AzureDatabricksJob({...ETL_JOB_WHEEL}),
        'fraud-model': AzureDatabricksMlflow({}),
        ...entry(ids.lake, AzureDatalake({})),
      }),
    },
    aws: {
      posture: {id: 'basic-big-data', lockLakeVersioning: true},
      select: () => ({
        // credentialsId and storageConfigurationId name a credential
        // configuration and a storage configuration created in the Databricks
        // ACCOUNT CONSOLE. The agent cannot derive them and this sample must
        // not hardcode them, so they come from the environment; a real run
        // refuses to start without them, or the workspace would fail its first
        // reconcile with REQUIRED_PARAMETER_MISSING. A dry run uses a
        // placeholder, since it reads no settings of the cloud.
        'analytics-workspace': AwsDatabricks({
          pricingTier: 'premium',
          credentialsId: dryRun
            ? DRY_RUN_PLACEHOLDER
            : required('DATABRICKS_CREDENTIALS_ID'),
          storageConfigurationId: dryRun
            ? DRY_RUN_PLACEHOLDER
            : required('DATABRICKS_STORAGE_CONFIGURATION_ID'),
        }),
        'analytics-cluster': AwsDatabricksCluster({nodeTypeId: 'i3.xlarge'}),
        'etl-job': AwsDatabricksJob({...ETL_JOB_WHEEL}),
        'fraud-model': AwsDatabricksMlflow({}),
        // The bucket name is the component id (see lakeIds).
        ...entry(ids.lake, AwsS3Datalake({bucket: ids.lake})),
      }),
    },
    gcp: {
      posture: {id: 'basic-big-data', lockLakeVersioning: true},
      select: () => ({
        'analytics-workspace': GcpDatabricks({pricingTier: 'premium'}),
        'analytics-cluster': GcpDatabricksCluster({nodeTypeId: 'n2-highmem-4'}),
        'etl-job': GcpDatabricksJob({...ETL_JOB_WHEEL}),
        'fraud-model': GcpDatabricksMlflow({}),
        ...entry(ids.lake, GcpDatalake({bucketName: ids.lake})),
      }),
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

  const targets = targetsFor(lakeIds(ownerId), dryRun);
  const provider = readProvider(targets, 'azure');
  if (dryRun) {
    console.log(`PROVIDER=${String(provider)}`);
  }
  const target = targets[provider];
  const fractal = authorFractal(ownerId, target.posture);
  const liveSystem = fractal
    .specialize()
    .withClusterName('analytics')
    // Databricks reads Quartz cron (seconds first), evaluated in UTC: 09:00,
    // Monday to Friday.
    .withJobSchedule('0 0 9 ? * MON-FRI')
    .withExperimentName('fraud')
    .toLiveSystem({
      name: 'basic-big-data',
      environment: {
        ownerType: 'Personal',
        ownerId,
        name: process.env['ENVIRONMENT_NAME'] ?? 'dev',
      },
      select: target.select(),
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
