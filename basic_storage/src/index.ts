/**
 * basic_storage: a governed storage Fractal (object storage + a PostgreSQL DBMS
 * with two databases) deployed to a cloud of your choice. This is the template
 * every single-file sample follows: one file, no type declarations (a named type
 * would be a second top-level type in the file), functions and constants only.
 *
 * The blueprint (`authorFractal`) is vendor-agnostic: it names only abstract
 * Components (ObjectStorage, RelationalDbms, RelationalDatabase). The vendor is
 * named once, in `targetsFor`, which picks one Offer per component for each
 * supported provider. Everything else is shared.
 *
 * Providers (PROVIDER, default azure):
 *   azure  Azure Blob + Azure Database for PostgreSQL
 *   gcp    Cloud Storage + Cloud SQL for PostgreSQL
 *   aws    Amazon S3 + Amazon RDS for PostgreSQL
 *   mixed  ONE Live System spanning two clouds: an AWS S3 bucket + an Azure
 *          PostgreSQL server (offer selection is per component)
 *
 * Environment variables:
 *   PROVIDER                 azure | gcp | aws | mixed (default: azure)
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
import {createHash} from 'node:crypto';
import {
  AwsRdsPostgresDatabase,
  AwsRdsPostgresDbms,
  AwsS3,
  AzureBlob,
  AzurePostgresDatabase,
  AzurePostgresDbms,
  createFractal,
  createFractalCloudClient,
  FractalApiError,
  GcpPostgresDatabase,
  GcpPostgresDbms,
  GcsBucket,
  ObjectStorage,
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
 * The component id becomes the bucket / storage-account / PostgreSQL server
 * name verbatim, and these namespaces are global: S3 and GCS bucket names are
 * shared by everyone, and the Azure PostgreSQL server name is a DNS label. A
 * plain name such as 'uploads' is already owned by another party on S3
 * (HeadBucket answers 403, not 404) and the AWS agent does not work around a
 * name it cannot own. So the id is `<samplekey><role><ownersuffix>`, where the
 * suffix is derived from the owner id (see ownerSuffix). A storage account
 * allows neither hyphens nor more than 24 characters: 'storage' + 'uploads' +
 * 8 letters is 22. The DBMS id keeps hyphens (kebab-case, letters only in each
 * segment). No other sample may use these ids (scripts/check-unique-ids.cjs).
 */
function storageIds(ownerId: string): {
  uploads: `storageuploads${string}`;
  dbms: `storage-dbms-${string}`;
} {
  const suffix = ownerSuffix(ownerId);
  // The template-literal types keep the compiler's per-slot offer check: each
  // id stays distinguishable from the other.
  return {uploads: `storageuploads${suffix}`, dbms: `storage-dbms-${suffix}`};
}

// ── Blueprint (cloud-agnostic) ───────────────────────────────────────────────

/**
 * Author the "governed storage" Fractal. The result is immutable:
 * `.specialize()` never mutates it, so it is safe to author once and
 * instantiate many times.
 *
 * The posture holds the guardrails that depend on the target's offers. Building
 * a Live System refuses a guardrail its selected offer cannot enforce, so the
 * architect locks only what the target honors. A posture is its own Fractal (its
 * own id): one blueprint id must not stand for two different sets of guardrails.
 *
 * Two kinds of specialization live here. GUARDRAILS are `.withXxx()` calls the
 * architect makes at design time; their values are locked. OPERATIONS are
 * application-level verbs a consuming developer calls (folders, database names),
 * never pass-through infrastructure knobs.
 */
function authorFractal(
  ownerId: string,
  posture: {
    /** The Fractal id of this posture. */
    id: string;
    /** Lock object versioning. S3 and GCS honor it; Azure Blob does not. */
    lockVersioning: boolean;
    /** Lock bucket retention. S3 honors it (a lifecycle expiration). */
    lockRetention: boolean;
    /** Lock the storage class. GCS honors it; Azure Blob uses `accessTier`. */
    lockStorageClass: boolean;
    /**
     * Lock DBMS backup retention, storage and engine version. Azure PostgreSQL
     * honors them; the Cloud SQL for PostgreSQL agent declares none.
     */
    lockDbmsSizing: boolean;
    /**
     * Lock the databases' charset and collation. The Azure and GCP PostgreSQL
     * Database offers honor them; the RDS one declares neither.
     */
    lockDatabaseEncoding: boolean;
  },
) {
  const ids = storageIds(ownerId);
  return createFractal({
    id: posture.id,
    // 1.3.0: the databases are now components of the blueprint (selected
    // explicitly per provider), so this is not the blueprint an owner may have
    // registered as 1.2.0.
    version: {major: 1, minor: 3, patch: 0},
    description: 'Governed storage: an uploads bucket + a relational database.',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'reusable-templates',
    },
    blueprint: bp => {
      let bucket = ObjectStorage({
        id: ids.uploads,
        displayName: 'Uploads Bucket',
      })
        .withEncryption('at-rest') // guardrail: always encrypted
        .withPublicAccess(false); // guardrail: never public
      if (posture.lockVersioning) {
        bucket = bucket.withVersioningEnabled(true);
      }
      if (posture.lockRetention) {
        bucket = bucket.withRetentionDays(90);
      }
      if (posture.lockStorageClass) {
        bucket = bucket.withStorageClass('standard');
      }
      const uploads = bp.add(bucket);

      const engine = RelationalDbms({
        id: ids.dbms,
        displayName: 'Application Database Engine',
      });
      const dbms = bp.add(
        posture.lockDbmsSizing
          ? engine
              .withBackupRetentionDays(30)
              .withStorageGb(100)
              .withEngineVersion('16')
          : engine,
      );

      // The databases the application owns. Each is its own component under
      // the DBMS (not a child added at specialization time) so that each can
      // be selected explicitly: the Database offer is named per provider in
      // `targetsFor`. Charset and collation are architect-governed defaults,
      // locked wherever the Database offer enforces them (see the posture).
      const database = (id: 'orders' | 'audit', displayName: string) => {
        const db = RelationalDatabase({id, displayName}).dependsOn(dbms);
        return bp.add(
          posture.lockDatabaseEncoding
            ? db.withCharset('UTF8').withCollation('en_US.utf8')
            : db,
        );
      };
      const orders = database('orders', 'Orders');
      const audit = database('audit', 'Audit');

      return {uploads, dbms, orders, audit};
    },

    // Application-level verbs only: the application's bucket folder layout.
    // The databases are blueprint components, not operations.
    operations: s => ({
      withFolders: (folders: string[]) => s.uploads.set('folders', folders),
    }),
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

function targetsFor(ids: ReturnType<typeof storageIds>) {
  return {
    azure: {
      posture: {
        id: 'basic-storage-azure',
        lockVersioning: false,
        lockRetention: false,
        lockStorageClass: false,
        lockDbmsSizing: true,
        lockDatabaseEncoding: true,
      },
      select: {
        ...entry(ids.uploads, AzureBlob({sku: 'Standard_LRS'})),
        ...entry(ids.dbms, AzurePostgresDbms({skuName: 'Standard_D2ds_v5'})),
        orders: AzurePostgresDatabase({}),
        audit: AzurePostgresDatabase({}),
      },
    },
    gcp: {
      posture: {
        id: 'basic-storage-gcp',
        lockVersioning: true,
        lockRetention: false,
        lockStorageClass: true,
        lockDbmsSizing: false,
        lockDatabaseEncoding: true,
      },
      select: {
        ...entry(ids.uploads, GcsBucket({region: 'EU'})),
        ...entry(ids.dbms, GcpPostgresDbms({})),
        orders: GcpPostgresDatabase({}),
        audit: GcpPostgresDatabase({}),
      },
    },
    aws: {
      posture: {
        id: 'basic-storage-aws',
        lockVersioning: true,
        lockRetention: true,
        lockStorageClass: false,
        lockDbmsSizing: false,
        lockDatabaseEncoding: false,
      },
      select: {
        ...entry(ids.uploads, AwsS3({region: 'us-east-1'})),
        ...entry(ids.dbms, AwsRdsPostgresDbms({})),
        orders: AwsRdsPostgresDatabase({}),
        audit: AwsRdsPostgresDatabase({}),
      },
    },
    mixed: {
      posture: {
        id: 'basic-storage-mixed',
        lockVersioning: true,
        lockRetention: true,
        lockStorageClass: false,
        lockDbmsSizing: true,
        lockDatabaseEncoding: true,
      },
      select: {
        // AWS object storage...
        ...entry(ids.uploads, AwsS3({region: 'us-east-1'})),
        // ...+ an Azure database
        ...entry(ids.dbms, AzurePostgresDbms({skuName: 'Standard_D2ds_v5'})),
        orders: AzurePostgresDatabase({}),
        audit: AzurePostgresDatabase({}),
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

  const targets = targetsFor(storageIds(ownerId));
  const provider = readProvider(targets, 'azure');
  if (dryRun) {
    console.log(`PROVIDER=${String(provider)}`);
  }
  const target = targets[provider];
  const fractal = authorFractal(ownerId, target.posture);
  const liveSystem = fractal
    .specialize()
    .withFolders(['invoices', 'exports'])
    .toLiveSystem({
      name: 'acme-storage',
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
