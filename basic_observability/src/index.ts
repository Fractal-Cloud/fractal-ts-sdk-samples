/**
 * basic_observability: governed metrics monitoring on a managed AKS cluster, its
 * console (Grafana) published through an in-cluster API gateway.
 *
 * What it provisions:
 *   VirtualNetwork (acme-observability-network, 10.183.0.0/16)
 *   └── Subnet (obs-subnet, 10.183.1.0/24)
 *   ContainerPlatform (obs-cluster)        AKS, pools declared on the offer
 *   ApiGateway        (obs-gateway)        TraefikGateway, in the cluster
 *   Monitoring        (obs-monitoring)     kube-prometheus-stack: Prometheus,
 *                                          Alertmanager and the bundled Grafana
 *   link obs-monitoring -> obs-gateway     publishes the Grafana console at /grafana/
 *
 * This replaces the self-hosted `Prometheus` + `Jaeger` + OpenSearch of the 2.x
 * sample. Those offers were deprecated in SDK 3.0.0: no agent serves them for a
 * customer Live System any more, so a Live System using one is stored and never
 * reconciled. `KubePrometheusStack` replaces Prometheus and `TraefikGateway`
 * replaces the Ambassador gateway.
 *
 * Why not the rest of the Grafana family? SDK 3.2.0 also offers `Grafana` (a
 * `Visualization` component), `GrafanaLoki` and `GrafanaTempo` (logs and traces),
 * and `GrafanaAlloy` (a log shipper). They are not in this sample on purpose:
 *   - `GrafanaLoki` and `GrafanaTempo` keep their data in ONE S3 bucket they link
 *     to with read-write access (the offers refuse any other backend), so they
 *     only fit an AWS cluster;
 *   - `Grafana` requires a Google OAuth client id and a client secret held in an
 *     environment secret (`secretEnv.GF_AUTH_GOOGLE_CLIENT_SECRET`), which a
 *     sample cannot invent; to use it, select `KubePrometheusStack({bundledGrafana:
 *     false})` and link a `Visualization` component to the monitoring component;
 *   - `GrafanaAlloy` ships to Loki, so it needs Loki.
 *   Tracing is therefore not part of this sample: the trace store and tracing
 *   components of the 2.x version are gone, with nothing equivalent on AKS.
 *
 * AKS NODE POOLS (form A: the Aks offer owns the pools)
 *   The Aks offer declares its pools with `nodePools`, each with an
 *   `agentPoolMode`. At least one must be 'System': the agent refuses a new AKS
 *   cluster without one. EVERY POOL MUST BE DECLARED. Once a cluster declares
 *   `nodePools`, the agent DELETES every pool the list leaves out, so before
 *   adding pools to a cluster that already runs, list its pools
 *   (`az aks nodepool list -g <rg> --cluster-name <cluster> -o table`) and
 *   declare each one by its current name, mode and VM size. The blueprint
 *   declares no pools, because the offer owns them.
 *
 * Providers (PROVIDER, default azure):
 *   azure  AKS + TraefikGateway + kube-prometheus-stack
 *
 * Environment variables:
 *   PROVIDER                 azure (default: azure)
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
  ApiGateway,
  AzureSubnet,
  AzureVnet,
  ContainerPlatform,
  createFractal,
  createFractalCloudClient,
  FractalApiError,
  gatewayRouteSettings,
  KubePrometheusStack,
  Monitoring,
  Subnet,
  TraefikGateway,
  VirtualNetwork,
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
 * Author the "governed observability" Fractal. The result is immutable:
 * `.specialize()` never mutates it, so it is safe to author once and
 * instantiate many times.
 *
 * GUARDRAILS here are the network's CIDR blocks. There are no OPERATIONS: this
 * is platform observability with no application-level verbs for a consuming
 * developer. Retention, scrape interval and sampling rate are not guardrails: the
 * stack offer sets none of them, and building a Live System refuses a guardrail
 * its offer cannot enforce.
 *
 * STRUCTURE (dependencies and links) is owned entirely by the blueprint:
 *   - the Subnet depends on the VirtualNetwork, the cluster on the Subnet;
 *   - the gateway and the monitoring stack depend on the CLUSTER. They are
 *     self-hosted (CaaS) capabilities, Kubernetes workloads, and the agent
 *     resolves WHICH cluster to install them on from that dependency edge;
 *   - monitoring links to the gateway: that is how Grafana is published, on the
 *     gateway's host behind a route, instead of on a public load balancer of its
 *     own.
 */
function authorFractal(ownerId: string) {
  return createFractal({
    id: 'basic-observability',
    version: {major: 2, minor: 0, patch: 0},
    description:
      'Governed observability: kube-prometheus-stack metrics monitoring and ' +
      'Grafana on a managed cluster, published through an API gateway.',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'wizard',
    },
    blueprint: bp => {
      // The network id is NOT cosmetic: the AWS agent names the VPC after the
      // component id, so keep it specific to this sample. The address space
      // must stay clear of whatever networking the target environment already
      // has: each sample owns one /16 from 10.180.0.0/16 up.
      const network = bp.add(
        VirtualNetwork({
          id: 'acme-observability-network',
          displayName: 'Platform Network',
        }).withCidrBlock('10.183.0.0/16'), // guardrail
      );
      const subnet = bp.add(
        Subnet({id: 'obs-subnet', displayName: 'Platform Subnet'})
          .withCidrBlock('10.183.1.0/24') // guardrail
          .dependsOn(network),
      );

      // The cluster the observability stack runs ON. Its node pools are the
      // Aks offer's (see the header), so the blueprint declares none.
      const cluster = bp.add(
        ContainerPlatform({
          id: 'obs-cluster',
          displayName: 'Platform Cluster',
        }).dependsOn(subnet),
      );

      // The gateway every console is published behind. No guardrail is set on
      // it: the ApiGateway Component's neutral parameters (httpsOnly, cors,
      // rateLimit, routes) are not in the parameter contract the in-cluster
      // gateway offer publishes, so one would be refused. Its own settings live
      // with the offer, below.
      const gateway = bp.add(
        ApiGateway({
          id: 'obs-gateway',
          displayName: 'Platform Gateway',
          // In-cluster (CaaS) gateway: the managed (PaaS) default is the
          // cloud's own API gateway, which no observability offer can publish
          // through.
          deliveryModel: 'CaaS',
        }).dependsOn(cluster),
      );

      const monitoring = bp.add(
        Monitoring({
          id: 'obs-monitoring',
          displayName: 'Monitoring',
        }).dependsOn(cluster),
      );

      // Link (structure): the bundled Grafana is published through the gateway
      // under /grafana/. The prefix must end with '/'; the gateway strips the
      // sub-path and Grafana's root_url becomes the prefix.
      bp.link(
        monitoring,
        gateway,
        gatewayRouteSettings({routes: [{prefix: '/grafana/'}]}),
      );

      return {network, subnet, cluster, gateway, monitoring};
    },
  });
}

// ── Per-provider offers: the only place a vendor is named ────────────────────

function targets() {
  return {
    azure: {
      select: {
        'acme-observability-network': AzureVnet({}),
        'obs-subnet': AzureSubnet({}),
        'obs-cluster': Aks({
          managedClusterSkuTier: 'Free',
          // Form A. DECLARE EVERY POOL the cluster has or should have: once
          // `nodePools` is declared the agent deletes every pool it omits. At
          // least one pool must be 'System'. `machineType` is left unset, so the
          // agent picks the cheapest small VM size the subscription may use. An
          // observability stack is not a single-node workload, hence 2 to 4.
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
        // The gateway. aria-agent-caas-k8s installs Traefik and publishes it as
        // a Service in this namespace, where the observability offers look for
        // it. Traefik matches a route by host, and a route with no host is
        // refused unless the gateway publishes a default one, so `host` is set.
        // 'obs.acme.example' is a placeholder under a reserved name: send that
        // Host header to the gateway's load balancer address, or replace it with
        // a DNS name you own (and add TLS: see the offer's `tlsSecretName`).
        'obs-gateway': TraefikGateway({
          namespace: 'traefik',
          host: 'obs.acme.example',
        }),
        // The stack, with its bundled Grafana (the default). Each capability gets
        // its own namespace.
        'obs-monitoring': KubePrometheusStack({namespace: 'monitoring'}),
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
  const fractal = authorFractal(ownerId);
  const liveSystem = fractal.specialize().toLiveSystem({
    name: 'basic-observability',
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
