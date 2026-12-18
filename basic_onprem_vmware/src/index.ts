/**
 * basic_onprem_vmware: governed on-prem IaaS (a virtual network, a server subnet
 * and two VMs) deployed to VMware vSphere. One file, no type declarations (a
 * named type would be a second top-level type in the file), functions and
 * constants only.
 *
 * The blueprint (`authorFractal`) names only abstract Components
 * (NetworkAndCompute.VirtualNetwork, .Subnet, .VirtualMachine). The platform is
 * named once, in `targetsFor`; the vSphere knobs (the VM template, the dvSwitch
 * the port group binds to, the VLAN id) are offer config chosen there, never on
 * the blueprint. This pattern has no application-level verbs, so it has no
 * operations: everything in the blueprint is a locked guardrail.
 *
 * Providers (PROVIDER, default vmware):
 *   vmware  VMware vSphere (port group + VLAN + two VMs). Not part of the
 *           weekly cloud sweep: it has no aws, azure or gcp provider.
 *
 * Environment variables:
 *   PROVIDER                 vmware (default: vmware)
 *   OWNER_ID                 UUID of the Fractal Cloud owner            (required)
 *   SERVICE_ACCOUNT_ID       Fractal Cloud service account id           (required)
 *   SERVICE_ACCOUNT_SECRET   Fractal Cloud service account secret       (required)
 *   BC_NAME                  bounded-context name (default: test-rg)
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
  createFractal,
  createFractalCloudClient,
  FractalApiError,
  Subnet,
  VirtualMachine,
  VirtualNetwork,
  VspherePortGroup,
  VsphereVlan,
  VsphereVm,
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
 * Author the "basic on-prem" Fractal: a virtual network with a server subnet and
 * two VMs (a web server that reaches an API server). The result is immutable:
 * `.specialize()` never mutates it, so it is safe to author once and
 * instantiate many times. None of these ids is a global cloud name, so none
 * carries an owner suffix.
 */
function authorFractal(ownerId: string) {
  return createFractal({
    id: 'basic-onprem-vmware',
    version: {major: 1, minor: 0, patch: 0},
    description: 'Governed on-prem IaaS: a virtual network, subnet + two VMs.',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'test-rg',
    },
    blueprint: bp => {
      // The network's address space is a governed guardrail. The id is not
      // cosmetic (a generic id such as 'main-network', which four samples used
      // to share, is the generic-id trap), and the address space must stay clear
      // of whatever networking the target environment already has. Each sample
      // owns one /16 from 10.180.0.0/16 up and keeps its subnets inside it. Do
      // not tidy either back to a generic value.
      const network = bp.add(
        VirtualNetwork({
          id: 'acme-onprem-vmware-network',
          displayName: 'Main Network',
        }).withCidrBlock('10.184.0.0/16'), // guardrail: fixed by the architect
      );

      // The server subnet is carved from the network's CIDR and depends on it
      // (it cannot exist before the network). Its own CIDR is governed.
      const subnet = bp.add(
        Subnet({id: 'server-vlan', displayName: 'Server VLAN'})
          .withCidrBlock('10.184.1.0/24') // guardrail: fixed by the architect
          .dependsOn(network),
      );

      // Backend VM, and a frontend VM that proxies to it; both in the subnet.
      const apiServer = bp.add(
        VirtualMachine({id: 'api-server', displayName: 'API Server'}).dependsOn(
          subnet,
        ),
      );
      const webServer = bp.add(
        VirtualMachine({id: 'web-server', displayName: 'Web Server'}).dependsOn(
          subnet,
        ),
      );

      // Links are runtime relationships, distinct from dependencies. This
      // traffic rule lets the web server reach the api server on 8080/tcp; the
      // agent derives managed egress and ingress rules from it.
      bp.link(webServer, apiServer, {
        fromPort: 8080,
        toPort: 8080,
        protocol: 'tcp',
      });

      return {network, subnet, apiServer, webServer};
    },
  });
}

// ── Per-provider offers: the only place a vendor is named ────────────────────

function targetsFor() {
  return {
    vmware: {
      select: {
        // The dvSwitch the port group binds to, the VLAN id and the VM template
        // are vSphere config, never blueprint parameters.
        'acme-onprem-vmware-network': VspherePortGroup({dvSwitchName: 'dvs0'}),
        'server-vlan': VsphereVlan({vlanId: 100}),
        'api-server': VsphereVm({template: 'ubuntu-24.04'}),
        'web-server': VsphereVm({template: 'ubuntu-24.04'}),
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
  const provider = readProvider(targets, 'vmware');
  if (dryRun) {
    console.log(`PROVIDER=${String(provider)}`);
  }
  const fractal = authorFractal(ownerId);
  const liveSystem = fractal.specialize().toLiveSystem({
    name: 'basic-onprem-vmware',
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
