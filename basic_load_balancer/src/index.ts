/**
 * basic_load_balancer: a virtual network with a public subnet, a web security
 * group, two web VMs and a LoadBalancer placed in front of them, deployed to a
 * cloud of your choice. Single-file sample: see basic_storage for the template.
 *
 * The blueprint (`authorFractal`) is vendor-agnostic: it names only abstract
 * Components (VirtualNetwork, Subnet, SecurityGroup, VirtualMachine,
 * LoadBalancer). The vendor is named once, in `targetsFor`, which picks one
 * Offer per component for each supported provider.
 *
 * Providers (PROVIDER, default azure):
 *   azure  VNet + NSG + VMs + Azure Load Balancer (AzureLb)
 *   aws    VPC + security group + EC2 + AWS load balancer (AwsLb)
 *   gcp    VPC + firewall + VMs + GCP load balancer (GcpGlb)
 *
 * Environment variables:
 *   PROVIDER                 azure | aws | gcp (default: azure)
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
  AwsLb,
  AwsSecurityGroup,
  AwsSubnet,
  AwsVpc,
  AzureLb,
  AzureNsg,
  AzureSubnet,
  AzureVm,
  AzureVnet,
  createFractal,
  createFractalCloudClient,
  Ec2Instance,
  FractalApiError,
  GcpFirewall,
  GcpGlb,
  GcpSubnet,
  GcpVm,
  GcpVpc,
  LoadBalancer,
  SecurityGroup,
  Subnet,
  VirtualMachine,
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
 * Author the "load balancer" Fractal. The result is immutable: `.specialize()`
 * never mutates it.
 *
 * The ids carry the sample key `lb-`: a GCP VPC, firewall and VM are named
 * after the component id inside a project that every sample shares, so a
 * generic id such as 'web-server' would collide with another sample. The
 * address space (10.184.0.0/16) is this sample's own /16, kept clear of the
 * ranges a target environment commonly already uses.
 *
 * The posture holds the guardrails the target's offers can honor. A custom-mode
 * GCP VPC has no address range of its own, so the GCP Fractal does not lock one;
 * a posture is its own Fractal (its own id).
 */
function authorFractal(
  ownerId: string,
  posture: {id: string; lockNetworkCidr: boolean},
) {
  return createFractal({
    id: posture.id,
    version: {major: 1, minor: 0, patch: 0},
    description: 'Governed IaaS: two web VMs behind a load balancer.',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'reusable-templates',
    },
    blueprint: bp => {
      const vnet = VirtualNetwork({
        id: 'lb-network',
        displayName: 'Load Balancer Network',
      });
      const network = bp.add(
        posture.lockNetworkCidr ? vnet.withCidrBlock('10.184.0.0/16') : vnet,
      );

      const subnet = bp.add(
        Subnet({id: 'lb-subnet', displayName: 'Public Subnet'})
          .withCidrBlock('10.184.1.0/24')
          .dependsOn(network),
      );

      const securityGroup = bp.add(
        SecurityGroup({id: 'lb-sg', displayName: 'Web Security Group'})
          .withIngressRules([
            {fromPort: 22, toPort: 22, sourceCidr: '0.0.0.0/0'},
            {fromPort: 80, toPort: 80, sourceCidr: '0.0.0.0/0'},
          ])
          .dependsOn(network),
      );

      const webA = bp.add(
        VirtualMachine({id: 'lb-web-a', displayName: 'Web A'}).dependsOn(
          subnet,
        ),
      );
      const webB = bp.add(
        VirtualMachine({id: 'lb-web-b', displayName: 'Web B'}).dependsOn(
          subnet,
        ),
      );
      bp.link(webA, securityGroup);
      bp.link(webB, securityGroup);

      // The load balancer is placed in the subnets it declares; the cloud
      // offers refuse a Live System where it declares none. It depends on both
      // VMs so it is created once they exist.
      const balancer = bp.add(
        LoadBalancer({
          id: 'lb-edge',
          displayName: 'Edge Load Balancer',
          subnets: [subnet],
        })
          .withScheme('internet-facing')
          .dependsOn(webA)
          .dependsOn(webB),
      );

      return {network, subnet, securityGroup, webA, webB, balancer};
    },
  });
}

// ── Per-provider offers: the only place a vendor is named ────────────────────

function targetsFor() {
  return {
    azure: {
      posture: {id: 'basic-load-balancer', lockNetworkCidr: true},
      select: {
        'lb-network': AzureVnet({}),
        'lb-subnet': AzureSubnet({}),
        'lb-sg': AzureNsg({region: 'westeurope', resourceGroup: 'rg-lb'}),
        // Burstable v2 size: Standard_B1s sits on a quota family Azure has
        // deprecated.
        'lb-web-a': AzureVm({
          vmSize: 'Standard_B2ats_v2',
          imageId: 'Canonical:ubuntu-24_04-lts:server:latest',
        }),
        'lb-web-b': AzureVm({
          vmSize: 'Standard_B2ats_v2',
          imageId: 'Canonical:ubuntu-24_04-lts:server:latest',
        }),
        'lb-edge': AzureLb({}),
      },
    },
    aws: {
      posture: {id: 'basic-load-balancer', lockNetworkCidr: true},
      select: {
        'lb-network': AwsVpc({}),
        'lb-subnet': AwsSubnet({}),
        'lb-sg': AwsSecurityGroup({}),
        'lb-web-a': Ec2Instance({instanceType: 't3.micro'}),
        'lb-web-b': Ec2Instance({instanceType: 't3.micro'}),
        'lb-edge': AwsLb({lbType: 'application'}),
      },
    },
    gcp: {
      posture: {id: 'basic-load-balancer-gcp', lockNetworkCidr: false},
      select: {
        'lb-network': GcpVpc({}),
        'lb-subnet': GcpSubnet({}),
        'lb-sg': GcpFirewall({}),
        'lb-web-a': GcpVm({machineType: 'e2-micro'}),
        'lb-web-b': GcpVm({machineType: 'e2-micro'}),
        'lb-edge': GcpGlb({}),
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
  const target = targets[provider];
  const fractal = authorFractal(ownerId, target.posture);
  const liveSystem = fractal.specialize().toLiveSystem({
    name: 'acme-load-balancer',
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
