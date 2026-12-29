/**
 * aws_platform_m0: Dark Fleet M0 AWS platform sample (VPC Endpoint, KMS, Secrets
 * Manager, ECR, SQS FIFO, VPC Lambda with SQS event source mapping, and API
 * Gateway). Single-file sample: functions and constants only, no top-level type
 * declarations.
 *
 * The blueprint (`authorFractal`) names only abstract Components
 * (VirtualNetwork, Subnet, SecurityGroup, VpcEndpoint, EncryptionKey,
 * SecretStore, ContainerRegistry, Broker, MessagingEntity, Function,
 * ApiGateway), structural dependencies, guardrails, and the `withRoute`
 * application operation. Concrete AWS offers are selected in `targetsFor`.
 *
 * Providers (PROVIDER, default aws):
 *   aws    AwsVpc + AwsSubnet + AwsSecurityGroup + AwsVpcEndpoint + AwsKmsKey +
 *          AwsSecretsManagerSecret + AwsEcrRepository + AwsMessaging +
 *          AwsSqsQueue (FIFO) + AwsLambda (VPC + SQS ESM) + AwsApiGateway
 *
 * Environment variables:
 *   PROVIDER                 aws (default: aws)
 *   OWNER_ID                 UUID of the Fractal Cloud owner            (required)
 *   SERVICE_ACCOUNT_ID       Fractal Cloud service account id           (required)
 *   SERVICE_ACCOUNT_SECRET   Fractal Cloud service account secret       (required)
 *   BC_NAME                  bounded-context name (default: reusable-templates)
 *   ENVIRONMENT_NAME         target environment name (default: dev)
 *   AWS_REGION               AWS region (default: eu-central-1)
 *   AWS_ACCOUNT_ID           AWS account id for SQS ESM ARN (default: 123456789012)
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
  ApiGateway,
  AwsApiGateway,
  AwsEcrRepository,
  AwsKmsKey,
  AwsLambda,
  AwsMessaging,
  AwsSecretsManagerSecret,
  AwsSecurityGroup,
  AwsSqsQueue,
  AwsSubnet,
  AwsVpc,
  AwsVpcEndpoint,
  Broker,
  ContainerRegistry,
  createFractal,
  createFractalCloudClient,
  EncryptionKey,
  FractalApiError,
  Function as ServerlessFunction,
  MessagingEntity,
  type Route,
  SecretStore,
  SecurityGroup,
  Subnet,
  VirtualNetwork,
  VpcEndpoint,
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
 * Author the "aws-platform-m0" Fractal. The result is immutable:
 * `.specialize()` never mutates it, so it is safe to author once and
 * instantiate many times.
 */
function authorFractal(ownerId: string) {
  return createFractal({
    id: 'aws-platform-m0',
    version: {major: 1, minor: 0, patch: 0},
    description:
      'Event-driven serverless platform: private VPC, KMS, Secrets Manager, ' +
      'ECR, SQS FIFO, VPC Lambda, and API Gateway.',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'reusable-templates',
    },
    blueprint: bp => {
      const vpc = bp.add(
        VirtualNetwork({
          id: 'platform-vpc',
          displayName: 'Platform VPC',
        }).withCidrBlock('10.189.0.0/16'),
      );

      const subnet = bp.add(
        Subnet({id: 'platform-subnet', displayName: 'Private Subnet'})
          .withCidrBlock('10.189.1.0/24')
          .dependsOn(vpc),
      );

      const securityGroup = bp.add(
        SecurityGroup({id: 'platform-sg', displayName: 'Lambda Security Group'})
          .withEgressRules([
            {
              protocol: 'tcp',
              fromPort: 443,
              toPort: 443,
              sourceCidr: '10.189.0.0/16',
            },
          ])
          .dependsOn(vpc),
      );

      const vpcEndpoint = bp.add(
        VpcEndpoint({
          id: 'secrets-vpc-endpoint',
          displayName: 'Secrets Manager VPC Endpoint',
        })
          .withServiceName('com.amazonaws.eu-central-1.secretsmanager')
          .withEndpointType('Interface')
          .withPrivateDnsEnabled(true)
          .dependsOn(vpc),
      );

      const kmsKey = bp.add(
        EncryptionKey({
          id: 'platform-kms-key',
          displayName: 'Platform Encryption Key',
        })
          .withKeyRotationEnabled(true)
          .withKeyUsage('ENCRYPT_DECRYPT')
          .withDeletionWindowDays(30)
          .withDescription(
            'Customer-managed encryption key for platform secrets and registry',
          ),
      );

      const secret = bp.add(
        SecretStore({id: 'app-secret', displayName: 'Application Secret'})
          .withRotationDays(30)
          .withRecoveryWindowDays(7)
          .withDescription('Runtime configuration secret for the API function'),
      );

      const registry = bp.add(
        ContainerRegistry({
          id: 'app-registry',
          displayName: 'Function Image Registry',
        })
          .withImmutableTags(true)
          .withScanOnPush(true)
          .withEncryption('at-rest')
          .withRetentionDays(90),
      );

      const broker = bp.add(
        Broker({id: 'platform-broker', displayName: 'Messaging Account'}),
      );

      const jobsQueue = bp.add(
        MessagingEntity({id: 'jobs-queue', displayName: 'Jobs Queue'})
          .withMessageRetentionHours(72)
          .withDeadLetterEnabled(true)
          .withMaxDeliveryAttempts(5)
          .dependsOn(broker),
      );

      const apiFunction = bp.add(
        ServerlessFunction({
          id: 'api-handler',
          displayName: 'API Handler Function',
        })
          .withRuntime('nodejs20.x')
          .withMemory(512)
          .withTimeout(30),
      );

      const apiGateway = bp.add(
        ApiGateway({id: 'public-api', displayName: 'Public API Gateway'})
          .withHttpsOnly(true)
          .withRateLimit({requestsPerSecond: 1000})
          .withCors({allowOrigins: ['https://acme.com']}),
      );

      bp.link(vpcEndpoint, subnet);
      bp.link(vpcEndpoint, securityGroup);
      bp.link(secret, kmsKey);
      bp.link(registry, kmsKey);
      bp.link(apiFunction, subnet);
      bp.link(apiFunction, securityGroup);
      bp.link(apiFunction, registry);
      bp.link(apiFunction, secret);
      bp.link(apiFunction, jobsQueue);
      bp.link(apiGateway, apiFunction);

      return {
        vpc,
        subnet,
        securityGroup,
        vpcEndpoint,
        kmsKey,
        secret,
        registry,
        broker,
        jobsQueue,
        apiFunction,
        apiGateway,
      };
    },
    operations: s => ({
      /** Expose an application route through the governed API gateway. */
      withRoute: (route: Route) => s.apiGateway.append('routes', route),
    }),
  });
}

// ── Per-provider offers: the only place a vendor is named ────────────────────

function targetsFor(region: string, accountId: string) {
  return {
    aws: {
      select: {
        'platform-vpc': AwsVpc({region}),
        'platform-subnet': AwsSubnet({region}),
        'platform-sg': AwsSecurityGroup({region}),
        'secrets-vpc-endpoint': AwsVpcEndpoint({
          region,
          serviceName: `com.amazonaws.${region}.secretsmanager`,
          endpointType: 'Interface',
          privateDnsEnabled: true,
        }),
        'platform-kms-key': AwsKmsKey({
          region,
          alias: 'alias/aws-platform-m0',
          enableKeyRotation: true,
          pendingWindowInDays: 30,
        }),
        'app-secret': AwsSecretsManagerSecret({
          region,
          secretName: 'aws-platform-m0/app-config',
          recoveryWindowInDays: 7,
        }),
        'app-registry': AwsEcrRepository({
          region,
          repositoryName: 'aws-platform-m0/api-handler',
          imageTagMutability: 'IMMUTABLE',
          scanOnPush: true,
          encryptionType: 'KMS',
        }),
        'platform-broker': AwsMessaging({region}),
        'jobs-queue': AwsSqsQueue({
          fifo: true,
          contentBasedDeduplication: true,
          visibilityTimeoutSeconds: 90,
        }),
        'api-handler': AwsLambda({
          region,
          handler: 'index.handler',
          vpcConfig: {
            subnetIds: ['subnet-0123456789abcdef0'],
            securityGroupIds: ['sg-0123456789abcdef0'],
          },
          ephemeralStorageMb: 1024,
          eventSourceMappings: [
            {
              queueArn: `arn:aws:sqs:${region}:${accountId}:jobs-queue.fifo`,
              batchSize: 10,
              maximumBatchingWindowSeconds: 0,
              enabled: true,
            },
          ],
        }),
        'public-api': AwsApiGateway({
          region,
          name: 'aws-platform-m0-api',
          protocolType: 'HTTP',
          stageName: '$default',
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

  const region = process.env['AWS_REGION'] ?? 'eu-central-1';
  const accountId = process.env['AWS_ACCOUNT_ID'] ?? '123456789012';
  const targets = targetsFor(region, accountId);
  const provider = readProvider(targets, 'aws');
  if (dryRun) {
    console.log(`PROVIDER=${String(provider)}`);
  }
  const target = targets[provider];
  const fractal = authorFractal(ownerId);
  const liveSystem = fractal
    .specialize()
    .withRoute({
      path: '/orders',
      methods: ['GET', 'POST'],
      upstream: 'api-handler',
    })
    .toLiveSystem({
      name: 'aws-platform-m0',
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
