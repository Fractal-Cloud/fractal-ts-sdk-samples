/**
 * basic_container_platform: a cloud-agnostic three-tier container workload. A
 * network, a managed cluster, a web + api pair of workloads on the vendor's
 * container service, and a third workload running INSIDE the cluster itself on
 * the vendor-neutral Kubernetes offer. This is "atom mode".
 *
 * Molecule or atom?
 *   This sample is atom mode: the blueprint brings its own VirtualNetwork, Subnet
 *   and SecurityGroup, home-brewed rather than provided by the environment. Its
 *   pair, `governed_network_container_platform`, is molecule mode: it declares no
 *   network, and the environment's governed network provides one. Both are
 *   supported. The distinction is a division of responsibility, not of
 *   capability: both can run a private cluster.
 *
 *   Pick atom when you bring your own network (your own address space, or IaaS
 *   components such as the ECS services here that must be told which subnet to sit
 *   in). What comes with it is that YOU own making the cluster work with the
 *   agent: the agent needs a network path to the cluster's API server (a route and
 *   name resolution), and in atom mode your peering, routing and DNS provide it.
 *   docs/private-cluster.md is the per-cloud procedure, including where the agent
 *   sits. Pick molecule when the environment's governed network is the one you
 *   are meant to be in: there the platform provides that path.
 *
 * What it provisions:
 *   VirtualNetwork (acme-container-platform-network, 10.181.0.0/16, not on GCP)
 *   └── Subnet (cplat-subnet, 10.181.1.0/24)
 *   SecurityGroup (cplat-sg): TCP 80 from anywhere, TCP 8080 from the network
 *   ContainerPlatform (cplat-cluster): pools "system" (1-3) and "user" (1-3),
 *   declared on the blueprint, or on the offer for AKS
 *       ├── cplat-web          member of cplat-sg, links to the api on TCP 8080
 *       ├── cplat-api          member of cplat-sg
 *       └── cplat-incluster    runs ON the cluster (Deployment + Service)
 *   The container images and replica counts are application choices, set through
 *   the Fractal's operations. The in-cluster tier takes `K8sWorkload`, the
 *   vendor-neutral CaaS offer, on every cloud; the agent finds the cluster by
 *   walking its dependency edge, so that single `dependsOn` routes it to AKS, EKS
 *   or GKE. Its image must be FULLY QUALIFIED: a host-less image is prefixed with
 *   the environment's own registry, which a public image is not in.
 *
 * Providers (PROVIDER, default azure):
 *   azure  AKS + K8sWorkload for web, api and the in-cluster tier. The serverless
 *          offer there (AzureContainerApp) does not run on a cluster: it needs a
 *          managed AzureContainerAppsEnvironment this blueprint does not declare.
 *   aws    EKS + ECS (Fargate) for web and api + K8sWorkload in-cluster
 *   gcp    GKE + Cloud Run for web and api + K8sWorkload in-cluster. A custom-mode
 *          GCP VPC has no address range of its own (its subnets carry them), so
 *          the GCP posture leaves the network CIDR unlocked: a Fractal of its own.
 *
 * NODE POOLS
 *   On AWS and GCP the pools are the blueprint's neutral `withNodePools`
 *   guardrail; GCP adds a `machineType` to each, without which a new cluster is
 *   refused. On AKS they are declared on the offer, in `nodePools`, because
 *   each pool needs an `agentPoolMode` (at least one must be 'System'), which a
 *   neutral pool cannot carry. The Azure posture therefore leaves the pools
 *   unlocked and is a Fractal of its own: a pool list locked on the blueprint
 *   replaces the offer's list, modes and all, and the agent then refuses the
 *   cluster. `machineType` is left unset: the agent then picks the cheapest size
 *   of at least 2 vCPUs and 4 GB that the subscription may use in the cluster's
 *   region and has core quota for, which a pinned size cannot promise. EVERY
 *   POOL MUST BE DECLARED. Once a cluster declares pools, the agent DELETES
 *   every pool the list leaves out, so before adding pools to a cluster that
 *   already runs, list its pools
 *   (`az aks nodepool list -g <rg> --cluster-name <cluster> -o table`) and
 *   declare each one by its current name, mode and `machineType`.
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
  AwsSecurityGroup,
  AwsSubnet,
  AwsVpc,
  AzureNsg,
  AzureSubnet,
  AzureVnet,
  CloudRun,
  ContainerPlatform,
  createFractal,
  createFractalCloudClient,
  EcsService,
  Eks,
  FractalApiError,
  GcpFirewall,
  GcpSubnet,
  GcpVpc,
  Gke,
  K8sWorkload,
  SecurityGroup,
  Subnet,
  VirtualNetwork,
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
 * Author the "governed container platform" Fractal. The result is immutable:
 * `.specialize()` never mutates it, so it is safe to author once and
 * instantiate many times.
 *
 * The posture holds the guardrails that depend on the target's offers. Building
 * a Live System refuses a guardrail its selected offer cannot enforce, so the
 * architect locks only what the target honors. A posture is its own Fractal (its
 * own id): one blueprint id must not stand for two different sets of guardrails.
 *
 * Two kinds of specialization live here. GUARDRAILS are `.withXxx()` calls the
 * architect makes at design time; their values are locked (CIDR blocks, ingress
 * rules, and node pools on EKS and GKE). OPERATIONS are application-level verbs
 * (the container image and replica count of each tier), never pass-through
 * infrastructure knobs. STRUCTURE (dependencies and links) is owned entirely by
 * the blueprint.
 */
function authorFractal(
  ownerId: string,
  posture: {
    /** The Fractal id of this posture. */
    id: string;
    /**
     * Lock the network's address space. A custom-mode GCP VPC has none (its
     * subnets carry the ranges), so the GCP posture leaves it unset.
     */
    lockNetworkCidr: boolean;
    /**
     * Lock the neutral node pool guardrail. EKS and GKE honor it. On AKS the
     * pools are the offer's `nodePools` (each needs an `agentPoolMode`, which a
     * neutral pool cannot carry), so the Azure posture leaves it unlocked.
     */
    lockNodePools: boolean;
    /** The machine type of each locked pool, where the cluster needs one. */
    nodeMachineType?: string;
    /**
     * The ports the web and api images listen on, where the container service
     * has to be told: a new Cloud Run service is refused without one.
     */
    webPort?: number;
    apiPort?: number;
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
      'Governed container platform: a network, a managed cluster, a web + ' +
      'api workload pair on the vendor container service, and a third ' +
      'workload running inside the cluster itself.',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'wizard',
    },
    blueprint: bp => {
      // ── Network. The id is NOT cosmetic: the AWS agent names the VPC after
      //    the component id, so keep it specific to this sample. The address
      //    space must stay clear of whatever networking the target environment
      //    already has: each sample owns one /16 from 10.180.0.0/16 up (this one
      //    10.181.0.0/16) and keeps its subnets inside it. ──
      const vnet = VirtualNetwork({
        id: 'acme-container-platform-network',
        displayName: 'Main Network',
      });
      const network = bp.add(
        posture.lockNetworkCidr
          ? vnet.withCidrBlock('10.181.0.0/16') // guardrail
          : vnet,
      );
      const subnet = bp.add(
        Subnet({id: 'cplat-subnet', displayName: 'Private Subnet'})
          .withCidrBlock('10.181.1.0/24') // guardrail
          .dependsOn(network),
      );

      // ── Security posture: HTTP from anywhere to the web tier, internal-only
      //    traffic on 8080 to the api tier. ──
      const sg = bp.add(
        SecurityGroup({
          id: 'cplat-sg',
          displayName: 'Application Security Group',
        })
          .dependsOn(network)
          .withIngressRules([
            {fromPort: 80, toPort: 80, sourceCidr: '0.0.0.0/0'}, // guardrail
            {fromPort: 8080, toPort: 8080, sourceCidr: '10.181.0.0/16'}, // guardrail
          ]),
      );

      // ── Managed cluster: node pool topology and autoscaling are governed
      //    wherever the cluster offer can take the pools as they are (see the
      //    posture). EVERY pool the cluster should have is declared here (on
      //    AKS, in the offer's `nodePools`). ──
      const platform = ContainerPlatform({
        id: 'cplat-cluster',
        displayName: 'Application Cluster',
      }).dependsOn(subnet);
      // A new GKE cluster is refused without a machine type for each pool. The
      // neutral pool has no such field, so it is added to the pool objects.
      const nodePools = ['system', 'user'].map(name => ({
        name,
        minNodeCount: 1,
        maxNodeCount: 3,
        autoscalingEnabled: true,
        ...(posture.nodeMachineType !== undefined && {
          machineType: posture.nodeMachineType,
        }),
      }));
      const cluster = bp.add(
        posture.lockNodePools
          ? platform.withNodePools(nodePools) // guardrail: cluster capacity is an infra decision
          : platform,
      );

      // ── Workloads: the api and web tiers. Each depends on the cluster (where
      //    it runs) and the subnet (where it is placed). Image and replica count
      //    are application choices, exposed as operations below. ──
      const apiWorkload = Workload({
        id: 'cplat-api',
        displayName: 'API Workload',
      })
        .dependsOn(cluster)
        .dependsOn(subnet);
      const api = bp.add(
        posture.apiPort === undefined
          ? apiWorkload
          : apiWorkload.withPort(posture.apiPort), // guardrail
      );
      const webWorkload = Workload({
        id: 'cplat-web',
        displayName: 'Web Workload',
      })
        .dependsOn(cluster)
        .dependsOn(subnet);
      const web = bp.add(
        posture.webPort === undefined
          ? webWorkload
          : webWorkload.withPort(posture.webPort), // guardrail
      );

      // ── The in-cluster tier: runs ON the cluster, as a container in it, not
      //    beside it on a managed container service. Its only dependency is the
      //    cluster. It is deliberately NOT a member of the app security group:
      //    pod networking is the cluster's, not the VPC's. ──
      const inCluster = bp.add(
        Workload({
          id: 'cplat-incluster',
          displayName: 'In-Cluster Workload',
        }).dependsOn(cluster),
      );

      // ── Links (structure): membership + traffic rules, architect-owned. ──
      bp.link(api, sg); // api is a member of the app security group
      bp.link(web, sg); // web is a member of the app security group
      bp.link(web, api, {fromPort: 8080, toPort: 8080, protocol: 'tcp'}); // web → api

      return {network, subnet, sg, cluster, api, web, inCluster};
    },

    operations: s => ({
      /** The container image the web tier ships. */
      withWebImage: (image: string) => s.web.set('image', image),
      /** How many replicas of the web tier to run. */
      withWebReplicas: (replicas: number) => s.web.set('replicas', replicas),
      /** The container image the api tier ships. */
      withApiImage: (image: string) => s.api.set('image', image),
      /** How many replicas of the api tier to run. */
      withApiReplicas: (replicas: number) => s.api.set('replicas', replicas),
      /**
       * The container image the in-cluster tier ships.
       *
       * The in-cluster tier sets `containerImage`, the name the Kubernetes
       * workload contract declares. The web and api operations set the neutral
       * `image`, which the SDK translates for the offers that read another
       * name. Pass a FULLY-QUALIFIED image.
       */
      withInClusterImage: (image: string) =>
        s.inCluster.set('containerImage', image),
      /** The port the in-cluster tier listens on. */
      withInClusterPort: (port: number) =>
        s.inCluster.set('containerPort', port),
      /** How many replicas of the in-cluster tier to run. */
      withInClusterReplicas: (replicas: number) =>
        s.inCluster.set('replicas', replicas),
    }),
  });
}

// ── Per-provider offers: the only place a vendor is named ────────────────────

/** The same vendor-neutral CaaS workload offer on every cloud. */
function inClusterWorkload() {
  return K8sWorkload({namespace: 'acme-container-platform'});
}

function targets() {
  return {
    azure: {
      posture: {
        id: 'basic-container-platform-azure',
        lockNetworkCidr: true,
        lockNodePools: false,
        minorVersion: 2,
      },
      select: {
        'acme-container-platform-network': AzureVnet({}),
        'cplat-subnet': AzureSubnet({}),
        'cplat-sg': AzureNsg({region: 'westeurope', resourceGroup: 'rg-cp'}),
        'cplat-cluster': Aks({
          managedClusterSkuTier: 'Free',
          // Every pool the cluster should have: the agent deletes a pool the
          // cluster no longer lists. At least one must be 'System'.
          nodePools: [
            {
              name: 'system',
              agentPoolMode: 'System',
              minNodeCount: 1,
              maxNodeCount: 3,
              autoscalingEnabled: true,
            },
            {
              name: 'user',
              agentPoolMode: 'User',
              minNodeCount: 1,
              maxNodeCount: 3,
              autoscalingEnabled: true,
            },
          ],
        }),
        // The blueprint says these run on the cluster, so on Azure they are
        // plain Kubernetes workloads on the AKS cluster above.
        'cplat-web': K8sWorkload({namespace: 'acme-container-platform'}),
        'cplat-api': K8sWorkload({namespace: 'acme-container-platform'}),
        'cplat-incluster': inClusterWorkload(),
      },
    },
    aws: {
      posture: {
        id: 'basic-container-platform',
        lockNetworkCidr: true,
        lockNodePools: true,
        minorVersion: 2,
      },
      select: {
        'acme-container-platform-network': AwsVpc({}),
        'cplat-subnet': AwsSubnet({}),
        'cplat-sg': AwsSecurityGroup({}),
        'cplat-cluster': Eks({}),
        'cplat-web': EcsService({launchType: 'FARGATE'}),
        'cplat-api': EcsService({launchType: 'FARGATE'}),
        'cplat-incluster': inClusterWorkload(),
      },
    },
    gcp: {
      posture: {
        id: 'basic-container-platform-gcp',
        lockNetworkCidr: false,
        lockNodePools: true,
        nodeMachineType: 'e2-standard-2',
        webPort: 80,
        apiPort: 8080,
        // 1.3.0: the web and api ports and the pools' machine type are on the
        // blueprint.
        minorVersion: 3,
      },
      select: {
        'acme-container-platform-network': GcpVpc({}),
        'cplat-subnet': GcpSubnet({}),
        'cplat-sg': GcpFirewall({}),
        'cplat-cluster': Gke({}),
        // Public, as on the other clouds (the security group opens TCP 80 to
        // anywhere). The agent grants no anonymous access, so Cloud Run still
        // asks callers for an identity until that is granted on the service.
        'cplat-web': CloudRun({
          region: 'europe-west1',
          cpu: '1',
          memory: '512Mi',
          concurrency: 80,
          ingress: 'all',
        }),
        // Not reachable from the internet. LIMIT: Cloud Run counts a call from
        // another service as internal only when it leaves through the VPC,
        // which this offer cannot configure, so the web tier cannot reach it.
        'cplat-api': CloudRun({
          region: 'europe-west1',
          cpu: '1',
          memory: '512Mi',
          concurrency: 80,
          ingress: 'internal',
        }),
        'cplat-incluster': inClusterWorkload(),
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
    // Application-level operations: the app picks its images + replica counts.
    // This image reaches every provider's web tier. Fully qualified, so that no
    // registry is prefixed to it, and on Docker Hub, which Cloud Run can pull
    // from directly.
    .withWebImage('docker.io/library/nginx:alpine')
    .withWebReplicas(2)
    // Listens on 8080, the port of the web → api link, and comes from Docker Hub
    // for the same reason as the web image.
    .withApiImage('docker.io/nginxinc/nginx-unprivileged:alpine')
    .withApiReplicas(2)
    // The in-cluster tier: a public, unauthenticated image, fully qualified so
    // the CaaS agent does not prefix it with the environment's own registry.
    // Docker Hub's mirror on ECR Public rather than docker.io itself: Hub
    // throttles anonymous pulls per source IP, and a whole cluster egresses
    // through one shared NAT address, so a throttled pull would show up as an
    // ImagePullBackOff indistinguishable from a real reconcile failure.
    .withInClusterImage('public.ecr.aws/docker/library/nginx:alpine')
    .withInClusterPort(80)
    .withInClusterReplicas(1)
    .toLiveSystem({
      name: 'basic-container-platform',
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
