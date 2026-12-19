/**
 * basic_dns_email: a public DNS zone (AWS Route 53 hosted zone) and an email
 * sender identity (AWS SES) for the same domain. Single-file sample: see
 * basic_storage for the template.
 *
 * NEEDS A DOMAIN YOU CONTROL. The hosted zone is created for DOMAIN_NAME, and
 * SES verifies that domain; the registrar must delegate to the zone's name
 * servers before the identity can verify. For that reason this sample is NEVER
 * part of the weekly cloud sweep (`fractalSample.sweep` is false, and its only
 * provider name, aws-route53, is not one the sweep picks).
 *
 * The blueprint (`authorFractal`) is vendor-agnostic: a DnsZone and an
 * EmailSender. The vendor is named once, in `targetsFor`.
 *
 * Providers (PROVIDER, default aws-route53):
 *   aws-route53  Route 53 public hosted zone + SES email identity
 *
 * Environment variables:
 *   PROVIDER                 aws-route53 (default)
 *   DOMAIN_NAME              the domain, e.g. mail.example.org  (required, real run)
 *   OWNER_ID                 UUID of the Fractal Cloud owner            (required)
 *   SERVICE_ACCOUNT_ID       Fractal Cloud service account id           (required)
 *   SERVICE_ACCOUNT_SECRET   Fractal Cloud service account secret       (required)
 *   BC_NAME                  bounded-context name (default: reusable-templates)
 *   ENVIRONMENT_NAME         target environment name (default: dev)
 *   DEPLOY_MODE              wait | fire-and-forget (default: wait)
 *   DRY_RUN                  1: build and print the Live System, then exit 0.
 *                            Reads no credentials and makes no network call;
 *                            OWNER_ID and DOMAIN_NAME may then be unset.
 *
 * Run:
 *   npm ci && npm run compile
 *   DRY_RUN=1 node build/src/index.js                    # check the blueprint
 *   DOMAIN_NAME=mail.example.org node build/src/index.js # deploy
 */
import {
  AwsRoute53HostedZone,
  AwsSesIdentity,
  createFractal,
  createFractalCloudClient,
  DnsZoneComponent,
  EmailSender,
  FractalApiError,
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
 * Author the "DNS and email" Fractal. The result is immutable:
 * `.specialize()` never mutates it. The zone is public and not signed; the
 * sender is a separate component whose identity is for the same domain, which
 * its offer takes as configuration.
 */
function authorFractal(ownerId: string, domainName: string) {
  return createFractal({
    id: 'basic-dns-email',
    version: {major: 1, minor: 0, patch: 0},
    description: 'Governed DNS zone and email sender for one domain.',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'reusable-templates',
    },
    blueprint: bp => {
      const zone = bp.add(
        DnsZoneComponent({id: 'dnsmail-zone', displayName: 'Domain Zone'})
          .withDomainName(domainName)
          .withVisibility('public'),
      );
      const sender = bp.add(
        EmailSender({id: 'dnsmail-sender', displayName: 'Domain Sender'}),
      );
      return {zone, sender};
    },
  });
}

// ── Per-provider offers: the only place a vendor is named ────────────────────

function targetsFor(domainName: string) {
  return {
    'aws-route53': {
      select: {
        'dnsmail-zone': AwsRoute53HostedZone({region: 'us-east-1'}),
        'dnsmail-sender': AwsSesIdentity({
          region: 'us-east-1',
          domain: domainName,
          mailType: 'TRANSACTIONAL',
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
  // example.org is reserved for documentation: DRY_RUN never contacts anything.
  const domainName = dryRun
    ? (process.env['DOMAIN_NAME'] ?? 'mail.example.org')
    : required('DOMAIN_NAME');

  const targets = targetsFor(domainName);
  const provider = readProvider(targets, 'aws-route53');
  if (dryRun) {
    console.log(`PROVIDER=${String(provider)}`);
  }
  const fractal = authorFractal(ownerId, domainName);
  const liveSystem = fractal.specialize().toLiveSystem({
    name: 'acme-dns-email',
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
