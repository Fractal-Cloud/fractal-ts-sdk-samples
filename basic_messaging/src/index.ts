/**
 * basic_messaging: governed messaging (an event broker with two governed
 * topics, or on AWS two entities that need no broker) deployed to a cloud of
 * your choice. One file, no type declarations (a named type would be a second
 * top-level type in the file), functions and constants only.
 *
 * The blueprint (`authorFractal`) names only abstract Components
 * (Messaging.Broker, Messaging.MessagingEntity). The vendor is named once, in
 * `targetsFor`, which picks one Offer per component for each supported
 * provider. A topic cannot exist without its broker, so where a broker exists
 * each topic depends on it and the agent reconciles the broker first. Amazon SNS
 * and SQS have no broker component, so the AWS posture declares none: its
 * orders entity is an SNS topic and its notifications entity is an SQS queue
 * subscribed to that topic.
 *
 * Providers (PROVIDER, default azure):
 *   azure  Azure Service Bus namespace + two topics
 *   gcp    Google Pub/Sub + two topics
 *   aws    an SNS topic (orders) + an SQS queue subscribed to it (notifications)
 *
 * Environment variables:
 *   PROVIDER                 azure | gcp | aws (default: azure)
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
import {createHash} from 'node:crypto';
import {
  AwsSnsTopic,
  AwsSqsQueue,
  AzureServiceBus,
  AzureServiceBusTopic,
  Broker,
  createFractal,
  createFractalCloudClient,
  FractalApiError,
  GcpPubSub,
  GcpPubSubTopic,
  MessagingEntity,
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

// ── Globally unique names ────────────────────────────────────────────────────

/**
 * Eight letters derived from the owner id: stable for one owner (re-running the
 * sample finds the same resources), different between owners.
 */
function ownerSuffix(ownerId: string): string {
  const digest = createHash('sha256').update(ownerId).digest();
  return Array.from(digest.subarray(0, 8), byte =>
    String.fromCharCode(97 + (byte % 16)),
  ).join('');
}

/**
 * The broker id becomes the Service Bus namespace name verbatim, and that name
 * is a GLOBAL DNS label (*.servicebus.windows.net): a generic id such as
 * 'event-broker' is taken by another tenant. So the id is
 * `<samplekey>-<role>-<ownersuffix>`, where the suffix is derived from the owner
 * id (see ownerSuffix). No other sample may use this id
 * (scripts/check-unique-ids.cjs).
 */
function messagingIds(ownerId: string): {broker: `messaging-broker-${string}`} {
  // The template-literal type keeps the compiler's per-slot offer check.
  return {broker: `messaging-broker-${ownerSuffix(ownerId)}`};
}

// ── Blueprint (cloud-agnostic) ───────────────────────────────────────────────

/**
 * Author the "governed messaging" Fractal. The result is immutable:
 * `.specialize()` never mutates it, so it is safe to author once and
 * instantiate many times.
 *
 * The posture holds what depends on the target's offers. Building a Live System
 * refuses a guardrail its selected offer cannot enforce, so the architect locks
 * only what the target honors. A posture is its own Fractal (its own id): one
 * blueprint id must not stand for two different sets of guardrails.
 */
function authorFractal(
  ownerId: string,
  posture: {
    /** The Fractal id of this posture. */
    id: string;
    /** Whether the target has a broker the topics live on (no on AWS). */
    brokered: boolean;
    /**
     * Lock the message retention of the orders topic. Service Bus honors it;
     * the Pub/Sub topic agent and SNS have no retention setting.
     */
    lockOrdersRetention: boolean;
    /**
     * Lock the message retention of the notifications entity. Service Bus
     * honors it, and so does an SQS queue (`messageRetentionSeconds`); Pub/Sub
     * does not.
     */
    lockNotificationsRetention: boolean;
  },
) {
  const ids = messagingIds(ownerId);
  return createFractal({
    id: posture.id,
    // 1.2.0: the broker id changed (owner-derived suffix), so this is not the
    // blueprint an owner may have registered as 1.1.0.
    version: {major: 1, minor: 2, patch: 0},
    description: 'Governed messaging: an event broker + two governed topics.',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'wizard',
    },
    blueprint: bp => {
      // The event broker is the backbone all topics live on. The vendor
      // (Service Bus, Pub/Sub) is selected per Live System; the blueprint only
      // declares that an abstract Broker is needed.
      const broker = posture.brokered
        ? bp.add(Broker({id: ids.broker, displayName: 'Event Broker'}))
        : undefined;

      // Message retention is an architect guardrail wherever the topic offer
      // enforces it (see the posture): 72 hours is locked governance, so a
      // consuming developer cannot shorten the audit and replay window.
      const orders = MessagingEntity({
        id: 'orders-topic',
        displayName: 'Orders Topic',
      });
      const notifications = MessagingEntity({
        id: 'notifications-topic',
        displayName: 'Notifications Topic',
      });
      // A topic cannot exist without its broker: where one exists, each topic
      // depends on it. Without a broker (AWS), the notifications queue is
      // subscribed to the orders topic instead.
      const ordersAttached =
        broker === undefined ? orders : orders.dependsOn(broker);
      const ordersTopic = bp.add(
        posture.lockOrdersRetention
          ? ordersAttached.withMessageRetentionHours(72) // guardrail
          : ordersAttached,
      );
      const notificationsAttached =
        broker === undefined
          ? notifications.withTopic(ordersTopic)
          : notifications.dependsOn(broker);
      const notificationsTopic = bp.add(
        posture.lockNotificationsRetention
          ? notificationsAttached.withMessageRetentionHours(72)
          : notificationsAttached,
      );
      return {
        ...(broker === undefined ? {} : {broker}),
        ordersTopic,
        notificationsTopic,
      };
    },
  });
}

// ── Per-provider offers: the only place a vendor is named ────────────────────

/**
 * One `select` entry whose key keeps its (template-literal) type, so the
 * compiler still checks that each offer satisfies the component in its slot.
 */
function entry<K extends string, O>(key: K, offer: O): Record<K, O> {
  return {[key]: offer} as Record<K, O>;
}

function targetsFor(ids: ReturnType<typeof messagingIds>) {
  return {
    azure: {
      posture: {
        id: 'basic-messaging',
        brokered: true,
        lockOrdersRetention: true,
        lockNotificationsRetention: true,
      },
      select: {
        ...entry(ids.broker, AzureServiceBus({})),
        'orders-topic': AzureServiceBusTopic({}),
        'notifications-topic': AzureServiceBusTopic({}),
      },
    },
    gcp: {
      posture: {
        id: 'basic-messaging-gcp',
        brokered: true,
        lockOrdersRetention: false,
        lockNotificationsRetention: false,
      },
      select: {
        ...entry(ids.broker, GcpPubSub({})),
        'orders-topic': GcpPubSubTopic({}),
        'notifications-topic': GcpPubSubTopic({}),
      },
    },
    aws: {
      posture: {
        id: 'basic-messaging-aws',
        brokered: false,
        lockOrdersRetention: false, // SNS has no retention setting
        lockNotificationsRetention: true, // SQS honors it
      },
      select: {
        'orders-topic': AwsSnsTopic({}),
        'notifications-topic': AwsSqsQueue({}),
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

  const targets = targetsFor(messagingIds(ownerId));
  const provider = readProvider(targets, 'azure');
  if (dryRun) {
    console.log(`PROVIDER=${String(provider)}`);
  }
  const target = targets[provider];
  const fractal = authorFractal(ownerId, target.posture);
  const liveSystem = fractal.specialize().toLiveSystem({
    name: 'basic-messaging',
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
