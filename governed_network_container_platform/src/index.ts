/**
 * governed_network_container_platform: a managed Kubernetes cluster and one
 * workload running on it, placed in the ENVIRONMENT'S OWN governed network. The
 * blueprint declares no network at all. This is "molecule mode".
 *
 * Molecule or atom?
 *   This sample is molecule mode: the blueprint declares a cluster and a workload
 *   and NOTHING about networking (no VirtualNetwork, no Subnet, no SecurityGroup,
 *   no `dependsOn` pointing at one). That absence IS the mode. The environment
 *   already owns a governed network (the spoke the platform provisions per
 *   environment, the AWS Cloud Adoption Framework / Well-Architected shape), and a
 *   Live System with no network components of its own is placed into it. Its pair,
 *   `basic_container_platform`, is atom mode: the same cluster and workload, but
 *   the blueprint brings its own network and owns making it work with the agent.
 *   The SDK has no molecule flag: the mode is carried purely by which components
 *   the blueprint contains, and the reconciling agent reads that.
 *
 *   The distinction is a division of responsibility, not of capability. Both modes
 *   can run a private cluster. What differs is who provides the agent's network
 *   path to the cluster's API server (a route to it, and resolution of its name):
 *   in molecule mode the platform does, in atom mode the blueprint author does
 *   (see docs/private-cluster.md for the per-cloud procedure).
 *
 *   Per cloud, with no Subnet dependency:
 *     AWS    node subnets are the environment spoke VPC's per-AZ private subnets.
 *            Whether the EKS control plane is private is decided separately, from
 *            whether the agent shares the cluster's VPC (measured at create time).
 *            Today agents run only in management environments and every
 *            operational environment has its own account and spoke, so in an
 *            ordinary operational environment the private posture is not
 *            selected: do not read this sample as "molecule means private on AWS".
 *     Azure  the cluster's subnet (snet-<component id>) is created inside the
 *            environment spoke VNet. The cluster is private in either mode.
 *     GCP    GKE always uses the environment spoke network. The public endpoint is
 *            off in either mode.
 *   One thing molecule mode cannot do on AWS: an IaaS component that needs a
 *   subnet dependency (an ECS service, a load balancer) cannot be added without
 *   also adding the network. That is why this sample carries only the cluster and
 *   an in-cluster workload.
 *
 * Providers (PROVIDER, default azure):
 *   azure  AKS + a Kubernetes workload on it
 *   aws    EKS + a Kubernetes workload on it
 *   gcp    GKE + a Kubernetes workload on it
 *
 * AKS NODE POOLS (form A: the Aks offer owns the pools)
 *   On AKS the pools are declared on the offer with `nodePools`, each with its
 *   `agentPoolMode`. At least one must be a System pool: the agent refuses a new
 *   AKS cluster without one. EVERY POOL MUST BE DECLARED. Once a cluster declares
 *   `nodePools`, the agent DELETES every pool the list leaves out, so before
 *   adding pools to a cluster that already runs, list its pools
 *   (`az aks nodepool list -g <rg> --cluster-name <cluster> -o table`) and
 *   declare each one by its current name, mode and VM size. Because the offer
 *   owns the pools here, the blueprint does not lock them on Azure; on EKS and
 *   GKE the blueprint's neutral pool guardrail is locked as before.
 *   basic_container_platform declares its AKS pools the same way.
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
import {
  Aks,
  ContainerPlatform,
  createFractal,
  createFractalCloudClient,
  Eks,
  FractalApiError,
  Gke,
  K8sWorkload,
  Workload,
} from '@fractal_cloud/sdk/model';

// ── Settings ─────────────────────────────────────────────────────────────────

/**
 * The provider named by PROVIDER. The supported list is the key set of the
 * targets map itself (see targets), so it cannot drift from it.
 */
function readProvider<T extends object>(targets: T): keyof T {
  const value = process.env['PROVIDER'] ?? 'azure';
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
 * Author the "governed network container platform" Fractal. The result is
 * immutable: `.specialize()` never mutates it, so it is safe to author once and
 * instantiate many times.
 *
 * The posture holds the guardrails that depend on the target's offers. Building
 * a Live System refuses a guardrail its selected offer cannot enforce, so the
 * architect locks only what the target honors. A posture is its own Fractal (its
 * own id): one blueprint id must not stand for two different sets of guardrails.
 *
 * Two kinds of specialization live here. GUARDRAILS are `.withXxx()` calls the
 * architect makes at design time; their values are locked. OPERATIONS are
 * application-level verbs (which image, which port, how many replicas).
 *
 * The ids are specific to this sample, not generic: on AWS the cluster is NAMED
 * after the component id, on Azure the cluster's subnet is `snet-<component id>`
 * inside the spoke VNet, and on GCP the cluster takes the id too, so a generic
 * id such as 'app-cluster' would collide with the atom sample the moment both
 * run in one environment.
 */
function authorFractal(
  ownerId: string,
  posture: {
    /** The Fractal id of this posture. */
    id: string;
    /**
     * Lock the neutral node pool guardrail. EKS and GKE honor it. On AKS the
     * pools are the offer's `nodePools` (each needs an `agentPoolMode`, which a
     * neutral pool cannot carry) and the Aks offer refuses a locked pool value
     * it would replace, so the Azure posture leaves it unlocked.
     */
    lockNodePools: boolean;
    /** The machine type of each locked pool, where the cluster needs one. */
    nodeMachineType?: string;
    /**
     * The blueprint's minor version. It moves when this posture's blueprint
     * changes, so that it is not the one an owner may have registered before.
     */
    minorVersion: number;
  },
) {
  return createFractal({
    id: posture.id,
    version: {major: 1, minor: posture.minorVersion, patch: 0},
    description:
      'Governed container platform in MOLECULE mode: a managed cluster placed ' +
      "in the environment's own network, plus a Kubernetes workload running " +
      'inside it. The blueprint declares no network of its own.',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'wizard',
    },
    blueprint: bp => {
      // No `.dependsOn(subnet)`: there is no subnet to depend on.
      const platform = ContainerPlatform({
        id: 'governed-app-cluster',
        displayName: 'Governed Application Cluster',
      });
      // A new GKE cluster is refused without a machine type for each pool. The
      // neutral pool has no such field, so it is added to the pool object.
      const systemPool = {
        name: 'system',
        minNodeCount: 1,
        maxNodeCount: 3,
        autoscalingEnabled: true,
        ...(posture.nodeMachineType !== undefined && {
          machineType: posture.nodeMachineType,
        }),
      };
      const cluster = bp.add(
        posture.lockNodePools
          ? platform.withNodePools([systemPool]) // guardrail: cluster capacity is an infra decision
          : platform,
      );

      // The in-cluster workload runs ON the cluster above. Its one dependency is
      // the cluster: that edge is how the reconciling agent finds the cluster to
      // deploy into. Pod networking is the cluster's, so there is nothing else
      // for it to depend on or link to, even in atom mode.
      const workload = bp.add(
        Workload({
          id: 'governed-cluster-workload',
          displayName: 'In-Cluster Workload',
        }).dependsOn(cluster),
      );

      return {cluster, workload};
    },

    operations: s => ({
      /**
       * The container image the workload ships.
       *
       * The param key is `containerImage`, not `image`: that is the published
       * contract of the `CustomWorkloads.CaaS.KubernetesWorkload` offer (keys
       * `containerImage` / `containerPort` / `replicas` / `namespace`). Pass a
       * FULLY-QUALIFIED image: the agent prefixes a host-less image (one whose
       * first path segment carries no `.` or `:`) with the environment's own
       * container registry, which a public image is not in.
       */
      withImage: (image: string) => s.workload.set('containerImage', image),
      /** The port the workload listens on. */
      withPort: (port: number) => s.workload.set('containerPort', port),
      /** How many replicas of the workload to run. */
      withReplicas: (replicas: number) => s.workload.set('replicas', replicas),
    }),
  });
}

// ── Per-provider offers: the only place a vendor is named ────────────────────

/** The same vendor-neutral CaaS workload offer on every cloud. */
function inClusterWorkload() {
  return K8sWorkload({namespace: 'governed-container-platform'});
}

function targets() {
  return {
    azure: {
      posture: {
        id: 'governed-network-container-platform-azure',
        lockNodePools: false,
        minorVersion: 1,
      },
      // Note what is NOT here: no network offer, because the blueprint declares
      // no network component. The agent resolves the environment spoke VNet.
      select: {
        'governed-app-cluster': Aks({
          managedClusterSkuTier: 'Free',
          // Form A. DECLARE EVERY POOL the cluster has or should have: once
          // `nodePools` is declared the agent deletes every pool it omits. At
          // least one pool must be 'System'. `machineType` is left unset, so the
          // agent picks the cheapest small VM size the subscription may use.
          nodePools: [
            {
              name: 'system',
              agentPoolMode: 'System',
              minNodeCount: 1,
              maxNodeCount: 3,
              autoscalingEnabled: true,
            },
          ],
        }),
        'governed-cluster-workload': inClusterWorkload(),
      },
    },
    aws: {
      posture: {
        id: 'governed-network-container-platform-aws',
        lockNodePools: true,
        minorVersion: 1,
      },
      // The agent resolves the environment spoke VPC's per-AZ private subnets
      // as the EKS node subnets. The endpoint posture is not decided here.
      select: {
        'governed-app-cluster': Eks({}),
        'governed-cluster-workload': inClusterWorkload(),
      },
    },
    gcp: {
      posture: {
        id: 'governed-network-container-platform-gcp',
        lockNodePools: true,
        nodeMachineType: 'e2-standard-2',
        // 1.2.0: the pool's machine type is on the blueprint.
        minorVersion: 2,
      },
      // The agent always places a GKE cluster in the environment spoke network.
      select: {
        'governed-app-cluster': Gke({}),
        'governed-cluster-workload': inClusterWorkload(),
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

  const available = targets();
  const provider = readProvider(available);
  if (dryRun) {
    console.log(`PROVIDER=${String(provider)}`);
  }
  const target = available[provider];
  const fractal = authorFractal(ownerId, target.posture);
  const liveSystem = fractal
    .specialize()
    // A public, unauthenticated image, fully qualified so the CaaS agent does
    // not prefix it with the environment's own container registry. Docker Hub's
    // mirror on ECR Public rather than docker.io itself: Hub throttles anonymous
    // pulls per source IP, and a whole cluster egresses through one shared NAT
    // address, so a throttled pull would show up as an ImagePullBackOff
    // indistinguishable from a real reconcile failure.
    .withImage('public.ecr.aws/docker/library/nginx:alpine')
    .withPort(80)
    .withReplicas(1)
    .toLiveSystem({
      name: 'governed-network-container-platform',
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
