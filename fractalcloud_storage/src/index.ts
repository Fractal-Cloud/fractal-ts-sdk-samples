/**
 * fractalcloud_storage: a Kubernetes cluster (ArubaKaas or WiitKaas) with the Fractal Cloud managed storage services: Valkey, FerretDB, OpenSearch and MinIO object storage with a bucket. Single-file sample: see basic_storage for the
 * template.
 *
 * The services are Fractal Cloud managed offers (provider FractalCloud,
 * aria-agent-fractalcloud v0.1.0): each is installed on a Kubernetes cluster of
 * its own Live System, here the KaaS cluster they depend on. Managed-profile
 * setters (withHaLayout and the like) are refused by some of them; this sample
 * sets none. A consumer Workload links to the key-value, document and search
 * services; the agent rewrites each link to the service's access settings.
 *
 * The bucket is its own ObjectStorage component depending on the tenant. It is
 * not linked: in agent v0.1.0 a link to a bucket from anything but a managed
 * Spark job is refused.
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
  ArubaKaas,
  ContainerPlatform,
  createFractal,
  createFractalCloudClient,
  DocumentDbms,
  FractalApiError,
  FractalFerretDb,
  FractalObjectStorage,
  FractalObjectStorageBucket,
  FractalOpenSearch,
  FractalValkey,
  K8sWorkload,
  KeyValueDbms,
  ObjectStorage,
  Search,
  WiitKaas,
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
 * Author the "fractalcloud_storage" Fractal. The result is immutable: `.specialize()`
 * never mutates it.
 */
function authorFractal(ownerId: string) {
  return createFractal({
    id: 'fractalcloud-storage',
    version: {major: 1, minor: 0, patch: 0},
    description:
      'Governed managed storage on a cluster: Valkey, FerretDB, OpenSearch, object storage.',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'reusable-templates',
    },
    blueprint: bp => {
      const cluster = bp.add(
        ContainerPlatform({id: 'fcstore-cluster', displayName: 'Cluster'}),
      );
      const cache = bp.add(
        KeyValueDbms({id: 'fcstore-cache', displayName: 'Valkey'}).dependsOn(
          cluster,
        ),
      );
      const documents = bp.add(
        DocumentDbms({
          id: 'fcstore-documents',
          displayName: 'FerretDB',
        }).dependsOn(cluster),
      );
      const search = bp.add(
        Search({id: 'fcstore-search', displayName: 'OpenSearch'}).dependsOn(
          cluster,
        ),
      );
      const objects = bp.add(
        ObjectStorage({
          id: 'fcstore-objects',
          displayName: 'Object Storage',
        }).dependsOn(cluster),
      );
      const bucket = bp.add(
        ObjectStorage({
          id: 'fcstore-bucket',
          displayName: 'Uploads Bucket',
        }).dependsOn(objects),
      );
      const app = bp.add(
        Workload({id: 'fcstore-app', displayName: 'Consumer'})
          .withImage('public.ecr.aws/nginx/nginx:1.27')
          .withPort(80)
          .withReplicas(1)
          .dependsOn(cluster),
      );
      bp.link(app, cache, {accessMode: 'readWrite'});
      bp.link(app, documents, {accessMode: 'readWrite'});
      bp.link(app, search, {access: 'read-write'});
      return {cluster, cache, documents, search, objects, bucket, app};
    },
  });
}

// ── Per-provider offers: the only place a vendor is named ────────────────────

function targetsFor() {
  // One factory per provider, so a provider's own required settings are read
  // (and validated) only when that provider is selected.
  return {
    aruba: () => ({
      select: {
        'fcstore-cluster': ArubaKaas({}),
        'fcstore-cache': FractalValkey({}),
        'fcstore-documents': FractalFerretDb({}),
        'fcstore-search': FractalOpenSearch({}),
        'fcstore-objects': FractalObjectStorage({}),
        'fcstore-bucket': FractalObjectStorageBucket({}),
        'fcstore-app': K8sWorkload({namespace: 'fcstore'}),
      },
    }),
    wiit: (dryRun: boolean) => ({
      select: {
        'fcstore-cluster': WiitKaas({
          controlPlaneFlavor: dryRun
            ? 'dry-run'
            : required('WIIT_CONTROL_PLANE_FLAVOR'),
          workerFlavor: dryRun ? 'dry-run' : required('WIIT_WORKER_FLAVOR'),
          image: dryRun ? 'dry-run' : required('WIIT_IMAGE'),
        }),
        'fcstore-cache': FractalValkey({}),
        'fcstore-documents': FractalFerretDb({}),
        'fcstore-search': FractalOpenSearch({}),
        'fcstore-objects': FractalObjectStorage({}),
        'fcstore-bucket': FractalObjectStorageBucket({}),
        'fcstore-app': K8sWorkload({namespace: 'fcstore'}),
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

  const targets = targetsFor();
  const provider = readProvider(targets, 'aruba');
  if (dryRun) {
    console.log(`PROVIDER=${String(provider)}`);
  }
  const fractal = authorFractal(ownerId);
  const liveSystem = fractal.specialize().toLiveSystem({
    name: 'acme-fc-storage',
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
