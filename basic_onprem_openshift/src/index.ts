/**
 * basic_onprem_openshift: an on-prem application (a network policy, an API and a
 * web workload, a public service with the address pool it draws from, persistent
 * storage and a legacy VM) deployed to OpenShift. One file, no type
 * declarations (a named type would be a second top-level type in the file),
 * functions and constants only.
 *
 * The blueprint (`authorFractal`) names only abstract Components. The platform
 * is named once, in `targetsFor`. Two kinds of specialization live in the
 * blueprint: GUARDRAILS (the network policy's ingress rules, locked) and
 * OPERATIONS (application-level verbs: the image each workload runs and how many
 * replicas). All structure is the blueprint's: both workloads are members of the
 * network policy (a membership link), and the web workload may reach the API
 * workload on 8080 (a traffic link the agent turns into a NetworkPolicy rule).
 *
 * Providers (PROVIDER, default openshift):
 *   openshift  Red Hat OpenShift (with MetalLB and KubeVirt). Not part of the
 *              weekly cloud sweep: it has no aws, azure or gcp provider.
 *
 * Environment variables:
 *   PROVIDER                 openshift (default: openshift)
 *   OWNER_ID                 UUID of the Fractal Cloud owner            (required)
 *   SERVICE_ACCOUNT_ID       Fractal Cloud service account id           (required)
 *   SERVICE_ACCOUNT_SECRET   Fractal Cloud service account secret       (required)
 *   LB_POOL_ADDRESSES        comma-separated CIDRs or ranges the web load
 *                            balancer takes its address from, in the subnet of
 *                            the nodes (or VLAN) MetalLB announces them on,
 *                            e.g. 192.168.10.240/28 or
 *                            192.168.10.240-192.168.10.250       (required)
 *   BC_NAME                  bounded-context name (default: test-rg)
 *   ENVIRONMENT_NAME         target environment name (default: dev)
 *   DEPLOY_MODE              wait | fire-and-forget (default: wait)
 *   DRY_RUN                  1: build and print the Live System, then exit 0.
 *                            Reads no credentials and makes no network call;
 *                            OWNER_ID and LB_POOL_ADDRESSES may then be unset.
 *
 * Run:
 *   npm ci && npm run compile
 *   DRY_RUN=1 node build/src/index.js                    # check the blueprint
 *   node build/src/index.js                              # deploy
 */
import {
  createFractal,
  createFractalCloudClient,
  FractalApiError,
  LoadBalancer,
  ObjectStorage,
  OpenshiftIpAddressPool,
  OpenshiftPersistentVolume,
  OpenshiftSecurityGroup,
  OpenshiftService,
  OpenshiftVm,
  OpenshiftWorkload,
  SecurityGroup,
  Subnet,
  VirtualMachine,
  Workload,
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

// ── Blueprint (cloud-agnostic) ───────────────────────────────────────────────

/**
 * Author the "on-prem application" Fractal. The result is immutable:
 * `.specialize()` never mutates it, so it is safe to author once and
 * instantiate many times. None of these ids is a global cloud name (they live
 * inside the cluster), so none carries an owner suffix.
 */
function authorFractal(ownerId: string) {
  return createFractal({
    id: 'basic-onprem-openshift',
    version: {major: 1, minor: 1, patch: 0},
    description:
      'On-prem application: a network policy, API + web workloads, a public ' +
      'service and its subnet, persistent storage, and a legacy VM.',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'test-rg',
    },
    blueprint: bp => {
      // Network policy: the architect governs its ingress posture. Allow HTTP
      // from anywhere and the API port from the cluster pod CIDR.
      const sg = bp.add(
        SecurityGroup({
          id: 'app-network-policy',
          displayName: 'Application Network Policy',
        }).withIngressRules([
          {fromPort: 80, toPort: 80, sourceCidr: '0.0.0.0/0'}, // guardrail
          {fromPort: 8080, toPort: 8080, sourceCidr: '10.128.0.0/14'}, // guardrail
        ]),
      );

      // Workloads: the app declares image and replicas via the operations.
      const api = bp.add(
        Workload({id: 'api-workload', displayName: 'API Workload'}),
      );
      const web = bp.add(
        Workload({id: 'web-workload', displayName: 'Web Workload'}),
      );

      // The public service and the subnet its address comes from. A load
      // balancer is placed only in the subnets it declares. It fronts the web
      // workload: the Service selects that workload's pods and lands in its
      // namespace.
      const lbSubnet = bp.add(
        Subnet({id: 'web-lb-subnet', displayName: 'Web Load Balancer Subnet'}),
      );
      const lb = bp.add(
        LoadBalancer({
          id: 'web-service',
          displayName: 'Web Service Load Balancer',
          subnets: [lbSubnet],
        }).dependsOn(web),
      );

      // Persistent storage and a legacy VM. The OpenShift volume is a CaaS
      // offer, so the component is authored as CaaS (it is PaaS by default,
      // and an offer of the other delivery model is refused).
      const storage = bp.add(
        ObjectStorage({
          id: 'app-storage',
          displayName: 'Application Storage',
          deliveryModel: 'CaaS',
        }),
      );
      const vm = bp.add(
        VirtualMachine({id: 'legacy-vm', displayName: 'Legacy VM'}),
      );

      // Links are runtime relationships; the blueprint owns all structure. Both
      // workloads are members of the network policy (no settings). The web
      // workload may reach the API workload on 8080 (a traffic rule).
      bp.link(api, sg);
      bp.link(web, sg);
      bp.link(web, api, {fromPort: 8080, toPort: 8080, protocol: 'tcp'});

      return {sg, api, web, lbSubnet, lb, storage, vm};
    },

    // Application-level verbs only: the container image each workload runs and
    // how many replicas it wants.
    operations: s => ({
      /** The container image the API workload runs. */
      withApiImage: (image: string) => s.api.set('image', image),
      /** The number of API workload replicas. */
      withApiReplicas: (replicas: number) => s.api.set('replicas', replicas),
      /** The container image the web workload runs. */
      withWebImage: (image: string) => s.web.set('image', image),
      /** The number of web workload replicas. */
      withWebReplicas: (replicas: number) => s.web.set('replicas', replicas),
    }),
  });
}

// ── Per-provider offers: the only place a vendor is named ────────────────────

/**
 * `select` is a function so a provider's own settings are read, and required,
 * only when that provider is the one chosen.
 */
function targetsFor(dryRun: boolean) {
  return {
    openshift: {
      select: () => ({
        'app-network-policy': OpenshiftSecurityGroup({
          name: 'app-network-policy',
        }),
        'api-workload': OpenshiftWorkload({namespace: 'apps'}),
        'web-workload': OpenshiftWorkload({namespace: 'apps'}),
        'web-lb-subnet': OpenshiftIpAddressPool({
          name: 'web-lb',
          addresses: (dryRun
            ? '192.168.10.240/28'
            : required('LB_POOL_ADDRESSES')
          )
            .split(',')
            .map(address => address.trim())
            .filter(address => address !== ''),
        }),
        'web-service': OpenshiftService({
          name: 'web-service',
          serviceType: 'LoadBalancer',
          port: 80,
          targetPort: 80,
        }),
        'app-storage': OpenshiftPersistentVolume({
          name: 'app-storage',
          storageSize: '10Gi',
        }),
        'legacy-vm': OpenshiftVm({
          name: 'legacy-vm',
          image: 'quay.io/containerdisks/fedora:40',
        }),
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

  const targets = targetsFor(dryRun);
  const provider = readProvider(targets, 'openshift');
  if (dryRun) {
    console.log(`PROVIDER=${String(provider)}`);
  }
  const fractal = authorFractal(ownerId);
  const liveSystem = fractal
    .specialize()
    .withApiImage('registry.redhat.io/ubi9/httpd-24:latest')
    .withApiReplicas(2)
    .withWebImage('nginx:alpine')
    .withWebReplicas(2)
    .toLiveSystem({
      name: 'basic-onprem-openshift',
      environment: {
        ownerType: 'Personal',
        ownerId,
        name: process.env['ENVIRONMENT_NAME'] ?? 'dev',
      },
      select: targets[provider].select(),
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
