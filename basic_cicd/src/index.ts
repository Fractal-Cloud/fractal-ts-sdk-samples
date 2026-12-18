/**
 * basic_cicd: a basic IaaS scaffold (a VPC, a public subnet, a web security
 * group and two VMs) deployed from a CI/CD pipeline in `wait` mode. One file, no
 * type declarations (a named type would be a second top-level type in the
 * file), functions and constants only.
 *
 * Unlike fire-and-forget, `wait` blocks until the Live System is Active. The
 * process exits 0 on success and 1 on failure, so it can gate any CI/CD system
 * that checks exit codes. That is the default here.
 *
 * The blueprint (`authorFractal`) names only abstract Components
 * (NetworkAndCompute.VirtualNetwork, .Subnet, .SecurityGroup, .VirtualMachine).
 * The vendor is named once, in `targetsFor`. Vendor-only knobs (amiId,
 * instanceType) are offer config chosen there, never on the blueprint. This
 * sample has no application layer, so it has no operations: every setting in
 * the blueprint is a locked guardrail.
 *
 * Providers (PROVIDER, default aws):
 *   aws    VPC + subnet + security group + two EC2 instances
 *
 * Environment variables:
 *   PROVIDER                 aws (default: aws)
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
 *   DRY_RUN=1 node build/src/index.js                    # check the blueprint
 *   node build/src/index.js                              # deploy, then exit
 *
 * In GitHub Actions, give the step the three required variables from secrets
 * and run `node build/src/index.js` after `npm ci && npm run compile`; the step
 * fails if the deployment fails or times out, so nothing downstream runs on
 * broken infrastructure.
 */
import {
  AwsSecurityGroup,
  AwsSubnet,
  AwsVpc,
  createFractal,
  createFractalCloudClient,
  Ec2Instance,
  FractalApiError,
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
 * Author the "basic CI/CD" Fractal. The result is immutable: `.specialize()`
 * never mutates it, so it is safe to author once and instantiate many times.
 *
 * None of these ids is a global cloud name (a VPC, subnet, security group and
 * VM live inside the account), so none carries an owner suffix.
 */
function authorFractal(ownerId: string) {
  return createFractal({
    id: 'basic-cicd',
    version: {major: 1, minor: 0, patch: 0},
    description:
      'Basic IaaS scaffold for a CI/CD pipeline: a VPC, a public subnet, a ' +
      'web security group, and two VMs (web + API).',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'wizard',
    },
    blueprint: bp => {
      // The VPC's address space is a governed guardrail. Two things are locked
      // down here. The id is not cosmetic: the AWS agent names the VPC after
      // the component id, and a generic id such as 'main-network' (four
      // samples used to share it) is the generic-id trap, so keep it specific
      // to this sample. The address space must also stay clear of whatever
      // networking the target environment already has: low 10.0.x ranges are
      // commonly in use, and the old 10.0.0.0/16 with a 10.0.1.0/24 subnet
      // collided with them. Each sample owns one /16 from 10.180.0.0/16 up and
      // keeps its subnets inside it. Do not tidy either back to a generic
      // value.
      const network = bp.add(
        VirtualNetwork({
          id: 'acme-cicd-network',
          displayName: 'Main Network',
        }).withCidrBlock('10.180.0.0/16'),
      );

      // Public subnet: carved from the VPC; cannot exist without it.
      const subnet = bp.add(
        Subnet({id: 'public-subnet', displayName: 'Public Subnet'})
          .withCidrBlock('10.180.1.0/24') // guardrail: subnet range
          .dependsOn(network), // structural dependency: subnet -> VPC
      );

      // Web security group: ingress posture is governed. SSH (22) for ops and
      // HTTP (80) for the web tier are the only inbound rules permitted.
      const webSg = bp.add(
        SecurityGroup({id: 'web-sg', displayName: 'Web Security Group'})
          .dependsOn(network)
          .withIngressRules([
            {fromPort: 22, toPort: 22, sourceCidr: '0.0.0.0/0'},
            {fromPort: 80, toPort: 80, sourceCidr: '0.0.0.0/0'},
          ]),
      );

      // Compute: both VMs live in the public subnet.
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

      // Link: web-server -> api-server on TCP 8080. The blueprint owns all
      // links. This is a traffic rule, so the agent derives the matching
      // managed security-group egress and ingress rules that let the web tier
      // reach the API tier on 8080.
      bp.link(webServer, apiServer, {
        fromPort: 8080,
        toPort: 8080,
        protocol: 'tcp',
      });

      return {network, subnet, webSg, apiServer, webServer};
    },
  });
}

// ── Per-provider offers: the only place a vendor is named ────────────────────

function targetsFor() {
  return {
    aws: {
      select: {
        'acme-cicd-network': AwsVpc({}),
        'public-subnet': AwsSubnet({}),
        'web-sg': AwsSecurityGroup({}),
        // Both VMs share the AMI but differ in instance size.
        'api-server': Ec2Instance({
          amiId: 'ami-096a4fdbcf530d8e0',
          instanceType: 't3.small',
        }),
        'web-server': Ec2Instance({
          amiId: 'ami-096a4fdbcf530d8e0',
          instanceType: 't3.micro',
        }),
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
  const provider = readProvider(targets, 'aws');
  if (dryRun) {
    console.log(`PROVIDER=${String(provider)}`);
  }
  const target = targets[provider];
  const fractal = authorFractal(ownerId);
  const liveSystem = fractal.specialize().toLiveSystem({
    name: 'basic-cicd',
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
