/**
 * basic_mysql: a governed MySQL database engine deployed to a cloud of your
 * choice. One file, no type declarations (a named type would be a second
 * top-level type in the file), functions and constants only.
 *
 * The blueprint (`authorFractal`) names only the abstract Component
 * (Storage.RelationalDbms, plus RelationalDatabase children where the target
 * has a database offer). The vendor is named once, in `targetsFor`, which picks
 * one Offer per component for each supported provider.
 *
 * Databases: Amazon RDS has a MySQL database offer (`AwsRdsMySqlDatabase`), so
 * its posture declares two databases as components under the DBMS and selects
 * each offer explicitly. Cloud SQL for MySQL has none
 * (`Storage.PaaS.GcpMySqlDatabase` does not exist), and `toLiveSystem` refuses a
 * DBMS that has children rather than emit a type no agent handles, so the GCP
 * and Aruba postures declare none.
 *
 * Providers (PROVIDER, default gcp):
 *   gcp    Cloud SQL for MySQL (needs GCP_NETWORK_NAME)
 *   aws    Amazon RDS for MySQL + two databases
 *   aruba  Aruba MySQL. Served by a different agent (aria-agent-aruba) and not
 *          part of the weekly cloud sweep.
 *
 * Environment variables:
 *   PROVIDER                 gcp | aws | aruba (default: gcp)
 *   OWNER_ID                 UUID of the Fractal Cloud owner            (required)
 *   SERVICE_ACCOUNT_ID       Fractal Cloud service account id           (required)
 *   SERVICE_ACCOUNT_SECRET   Fractal Cloud service account secret       (required)
 *   GCP_NETWORK_NAME         PROVIDER=gcp only (required there): the VPC the
 *                            Cloud SQL instance is peered into, i.e. the spoke
 *                            network of the target environment. The agent
 *                            refuses to default it, and a plausible wrong name
 *                            passes every offline check and fails only against
 *                            the cloud, so it is not written in this file.
 *   BC_NAME                  bounded-context name (default: reusable-templates)
 *   ENVIRONMENT_NAME         target environment name (default: dev)
 *   DEPLOY_MODE              wait | fire-and-forget (default: wait)
 *   DRY_RUN                  1: build and print the Live System, then exit 0.
 *                            Reads no credentials and makes no network call;
 *                            OWNER_ID may then be unset.
 *
 * Run:
 *   npm ci && npm run compile
 *   DRY_RUN=1 PROVIDER=gcp node build/src/index.js       # check the blueprint
 *   PROVIDER=gcp node build/src/index.js                 # deploy
 */
import {createHash} from 'node:crypto';
import {
  ArubaMySqlDbms,
  AwsRdsMySqlDatabase,
  AwsRdsMySqlDbms,
  createFractal,
  createFractalCloudClient,
  FractalApiError,
  GcpMySqlDbms,
  RelationalDatabase,
  RelationalDbms,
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
 * The component id is not cosmetic: the GCP agent names the Cloud SQL instance
 * after it, and an instance name is unique per project (a deleted name cannot be
 * reused for a period), so two samples sharing an id request the same instance
 * and whichever runs second cannot get it. So the id is
 * `<samplekey>-<role>-<ownersuffix>`, where the suffix is derived from the owner
 * id (see ownerSuffix). No other sample may use this id
 * (scripts/check-unique-ids.cjs).
 */
function mysqlIds(ownerId: string): {dbms: `mysql-dbms-${string}`} {
  // The template-literal type keeps the compiler's per-slot offer check.
  return {dbms: `mysql-dbms-${ownerSuffix(ownerId)}`};
}

// ── Blueprint (cloud-agnostic) ───────────────────────────────────────────────

/** What both blueprints share: everything except the component list. */
function fractalHeader(ownerId: string, id: string) {
  return {
    id,
    // 1.2.0: the component id changed (owner-derived suffix), so this is not
    // the blueprint an owner may have registered as 1.1.0.
    version: {major: 1, minor: 2, patch: 0},
    description: 'Governed MySQL: one relational database engine.',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'reusable-templates',
    },
  };
}

/**
 * Author the "governed MySQL" Fractal. The result is immutable:
 * `.specialize()` never mutates it, so it is safe to author once and
 * instantiate many times.
 *
 * Which guardrails and components a blueprint carries depends on the target's
 * offers: building a Live System refuses a guardrail its selected offer cannot
 * enforce, so the architect locks only what the target honors. A posture is its
 * own Fractal (its own id): one blueprint id must not stand for two different
 * sets of guardrails.
 *
 * This variant is the engine alone, for targets with no database offer. The
 * storage size is locked only where the agent enforces it (Cloud SQL).
 */
function authorEngineFractal(
  ownerId: string,
  posture: {id: string; lockStorage: boolean},
) {
  const ids = mysqlIds(ownerId);
  return createFractal({
    ...fractalHeader(ownerId, posture.id),
    blueprint: bp => {
      const engine = RelationalDbms({
        id: ids.dbms,
        displayName: 'Application MySQL Engine',
      });
      const dbms = bp.add(
        posture.lockStorage ? engine.withStorageGb(100) : engine, // guardrail
      );
      return {dbms};
    },
  });
}

/**
 * The engine plus two databases, for targets with a MySQL database offer. Each
 * database is its own component under the DBMS, so each can be selected
 * explicitly. Their ids carry the sample key, since the check for duplicate
 * ids covers every component, and the database names stay `orders` and
 * `audit` (see the offers).
 *
 * Children added at specialization time with `addChild` are emitted
 * implicitly by the DBMS offer and cannot be selected, which is why these are
 * blueprint components.
 */
function authorFractalWithDatabases(ownerId: string, id: string) {
  const ids = mysqlIds(ownerId);
  return createFractal({
    ...fractalHeader(ownerId, id),
    blueprint: bp => {
      const dbms = bp.add(
        RelationalDbms({id: ids.dbms, displayName: 'Application MySQL Engine'}),
      );
      const orders = bp.add(
        RelationalDatabase({
          id: 'mysql-orders',
          displayName: 'Orders',
        }).dependsOn(dbms),
      );
      const audit = bp.add(
        RelationalDatabase({
          id: 'mysql-audit',
          displayName: 'Audit',
        }).dependsOn(dbms),
      );
      return {dbms, orders, audit};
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

const NAME = 'acme-mysql';

/**
 * Each target builds its own Live System, so a provider's settings are read,
 * and required, only when that provider is the one chosen.
 */
function targetsFor(
  ownerId: string,
  ids: ReturnType<typeof mysqlIds>,
  dryRun: boolean,
) {
  return {
    gcp: {
      build: (environmentName: string) => {
        const fractal = authorEngineFractal(ownerId, {
          id: 'basic-mysql',
          lockStorage: true,
        });
        return {
          fractal,
          liveSystem: fractal.specialize().toLiveSystem({
            name: NAME,
            environment: {
              ownerType: 'Personal',
              ownerId,
              name: environmentName,
            },
            select: {
              // The agent reads `instanceTier` and `instanceEdition`; the disk
              // size (`instanceDataDiskSizeGb`) is the Fractal's locked
              // `storageGb` guardrail, so it is not set here.
              ...entry(
                ids.dbms,
                GcpMySqlDbms({
                  network: dryRun
                    ? 'dry-run-placeholder'
                    : required('GCP_NETWORK_NAME'),
                  instanceTier: 'db-perf-optimized-N-4',
                  instanceEdition: 'ENTERPRISE_PLUS',
                }),
              ),
            },
          }),
        };
      },
    },
    aws: {
      build: (environmentName: string) => {
        const fractal = authorFractalWithDatabases(ownerId, 'basic-mysql-aws');
        return {
          fractal,
          liveSystem: fractal.specialize().toLiveSystem({
            name: NAME,
            environment: {
              ownerType: 'Personal',
              ownerId,
              name: environmentName,
            },
            select: {
              ...entry(ids.dbms, AwsRdsMySqlDbms({})),
              // The databases are selected explicitly: one offer per component.
              'mysql-orders': AwsRdsMySqlDatabase({databaseName: 'orders'}),
              'mysql-audit': AwsRdsMySqlDatabase({databaseName: 'audit'}),
            },
          }),
        };
      },
    },
    aruba: {
      build: (environmentName: string) => {
        const fractal = authorEngineFractal(ownerId, {
          id: 'basic-mysql-aruba',
          lockStorage: false,
        });
        return {
          fractal,
          liveSystem: fractal.specialize().toLiveSystem({
            name: NAME,
            environment: {
              ownerType: 'Personal',
              ownerId,
              name: environmentName,
            },
            select: {...entry(ids.dbms, ArubaMySqlDbms({}))},
          }),
        };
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

  const targets = targetsFor(ownerId, mysqlIds(ownerId), dryRun);
  const provider = readProvider(targets, 'gcp');
  if (dryRun) {
    console.log(`PROVIDER=${String(provider)}`);
  }
  const {fractal, liveSystem} = targets[provider].build(
    process.env['ENVIRONMENT_NAME'] ?? 'dev',
  );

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
