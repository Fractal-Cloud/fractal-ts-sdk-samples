/**
 * app_with_identity: a governed web application. A workload runs on a managed
 * ContainerPlatform, authenticates against an IdentityProvider and owns a
 * RelationalDatabase, all wired by governed Fractal operations. The blueprint is
 * cloud-agnostic; `targets` selects concrete offers per component and may mix
 * vendors within one Live System.
 *
 * What it provisions:
 *   ContainerPlatform (identity-platform)  managed Kubernetes
 *   RelationalDbms    (identity-dbms-<x>)  managed relational engine
 *   IdentityProvider  (identity-idp)       OAuth pool / tenant
 *   withStatefulService('identity-orders') adds, in one governed verb:
 *     Workload            (identity-orders)     child of the platform
 *     RelationalDatabase  (identity-orders-db)  child of the DBMS
 *     link workload -> database {access: read-write}  DB role + connection env
 *     link workload -> idp      {clientType: web}     ONE web OAuth client
 *   The workload is a portable CustomWorkloads.CaaS.KubernetesWorkload,
 *   emitted by the platform offer and deployed by the CaaS/Kubernetes agent, not
 *   by the cloud agent.
 *
 * Providers (PROVIDER, default azure):
 *   azure  Azure AKS + Entra External ID + Azure Database for PostgreSQL
 *   aws    AWS EKS + Cognito + Amazon RDS / Aurora PostgreSQL (all AWS)
 *   mixed  ONE Live System spanning two clouds: EKS + Cognito on AWS, the
 *          database on Azure (offer selection is per component)
 *
 * Guardrails per target. Building a Live System refuses a guardrail its offer
 * cannot enforce, so each posture (its own Fractal id) locks only what the
 * target honors:
 *   azure  cluster version not set (the AKS agent does not declare it); database
 *          charset + collation locked; password policy + session duration not
 *          set (the Entra External ID agent sets neither, so only MFA is governed
 *          there, and password strength / session length are the tenant's
 *          defaults)
 *   aws    cluster version locked; charset + collation not set (RDS creates
 *          databases with engine defaults); password policy + session locked
 *   mixed  all three locked
 *   No posture locks a network policy provider, and availability is no guardrail:
 *   RDS sets it with multiAz / readerCount, Azure PostgreSQL with
 *   highAvailabilityMode, in the offer config.
 *
 * AKS NODE POOLS (form A: the Aks offer owns the pools)
 *   The Aks offer declares its pools with `nodePools`, each with an
 *   `agentPoolMode`. At least one must be 'System': the agent refuses a new AKS
 *   cluster without one. EVERY POOL MUST BE DECLARED. Once a cluster declares
 *   `nodePools`, the agent DELETES every pool the list leaves out, so before
 *   adding pools to a cluster that already runs, list its pools
 *   (`az aks nodepool list -g <rg> --cluster-name <cluster> -o table`) and
 *   declare each one by its current name, mode and VM size.
 *
 * Network isolation is the app team's job. The SDK has no Kubernetes
 * NetworkPolicy offer for EKS or AKS, so this Fractal cannot isolate the workload:
 * nothing restricts pod-to-pod traffic until the app team applies NetworkPolicy
 * objects to the workload's namespace (default-deny, then allows for its database,
 * the identity provider, DNS and its ingress path) on a network plugin that
 * enforces them.
 *
 * Container image. The sample ships `public.ecr.aws/nginx/nginx:latest`, a
 * fully-qualified public image, so it deploys on any cluster with no registry
 * push and no pull secret. It stands in for YOUR image; change the `image`
 * passed to `withStatefulService`. A bare tag such as `acme/web:1.4.0` is
 * auto-prefixed by the agent with the cluster provider's registry host (ECR,
 * ACR, GAR), so the image must already be pushed there or the workload sits in
 * ImagePullBackOff. A private external registry needs the workload's
 * `imagePullSecrets`. Serve on the container port (default 80) and honor the
 * architect's health check (/healthz on 8080).
 *
 * Globally unique names. The Azure PostgreSQL server name is a DNS label and the
 * Entra External ID tenant name is global, so both carry eight letters derived
 * from the owner id (stable per owner, different between owners):
 * `identity-dbms-<x>` and tenant `identity<x>`. See scripts/check-unique-ids.cjs.
 *
 * Environment variables:
 *   PROVIDER                 azure | aws | mixed (default: azure)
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
  Aks,
  AwsRdsPostgresDbms,
  AzurePostgresDbms,
  Cognito,
  ContainerPlatform,
  createFractal,
  createFractalCloudClient,
  Eks,
  EntraExternalId,
  FractalApiError,
  IdentityProvider,
  type IdentityProviderClientLink,
  RelationalDatabase,
  RelationalDbms,
  type RelationalDatabaseLink,
  Workload,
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
 * The DBMS component id becomes the Azure PostgreSQL server name verbatim (a
 * global DNS label), so it is `identity-dbms-<ownersuffix>`. The old id,
 * 'app-dbms', was shared by every run of every owner. The template-literal type
 * keeps the compiler's per-slot offer check.
 */
function identityIds(ownerId: string): {
  dbms: `identity-dbms-${string}`;
  tenant: string;
} {
  const suffix = ownerSuffix(ownerId);
  return {dbms: `identity-dbms-${suffix}`, tenant: `identity${suffix}`};
}

// ── Blueprint (cloud-agnostic) ───────────────────────────────────────────────

/**
 * Author the "governed web application platform" Fractal. The result is
 * immutable: `.specialize()` never mutates it, so it is safe to author once and
 * instantiate many times.
 *
 * Two kinds of specialization live here. GUARDRAILS are `.withXxx()` calls the
 * architect makes at design time (cluster version, backups, MFA, ...); their
 * values are locked. OPERATIONS are the typed interface a consuming developer
 * uses, application-level verbs only: `withStatefulService` adds ONE stateful
 * service, a workload (child of the platform) + its own database (child of the
 * DBMS) + the links that wire the workload to that database and to the identity
 * provider. Links are authored HERE, inside the operation, never on the dev's
 * surface: which database a workload may reach and which identity provider it
 * authenticates against stay governed, Fractal-level concerns. Connection facts
 * (issuer, JWKS, client id) are injected at reconciliation time, never carried
 * on the link.
 */
function authorFractal(
  ownerId: string,
  posture: {
    /** The Fractal id of this posture. */
    id: string;
    /**
     * Lock the cluster's Kubernetes version. EKS honors it; the AKS agent does
     * not declare it.
     */
    lockClusterVersion: boolean;
    /**
     * Lock the identity provider's password policy and session duration.
     * Cognito honors both; the Entra External ID agent sets neither.
     */
    lockIdentityPolicy: boolean;
    /**
     * Lock each service database's charset and collation. Azure PostgreSQL
     * honors both; the RDS agent creates every database with engine defaults.
     */
    lockDatabaseCollation: boolean;
  },
) {
  const ids = identityIds(ownerId);
  return createFractal({
    id: posture.id,
    version: {major: 1, minor: 2, patch: 0},
    description:
      'A governed web application platform: workloads run on a managed ' +
      'container platform, authenticate against an identity provider, and each ' +
      'owns a relational database, all wired by governed operations.',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'reusable-templates',
    },
    blueprint: bp => {
      // ── The "where": the managed container platform workloads run on. The
      //    cluster version is governed posture where the offer enforces it. ──
      const cluster = ContainerPlatform({
        id: 'identity-platform',
        displayName: 'Application Platform',
      });
      const platform = bp.add(
        posture.lockClusterVersion
          ? cluster
              // EKS versions are '<major>.<minor>'; the agent upgrades one
              // minor at a time and refuses a downgrade.
              .withKubernetesVersion('1.35') // guardrail
          : cluster,
      );

      // ── Database engine: capacity, backups and engine version governed.
      //    Logical databases are added per service by withStatefulService. ──
      const dbms = bp.add(
        RelationalDbms({
          id: ids.dbms,
          displayName: 'Application Database Engine',
        })
          .withBackupRetentionDays(30) // guardrail
          .withStorageGb(100) // guardrail
          .withEngineVersion('16'), // guardrail
      );

      // ── Identity provider: account security is governed. Mandatory MFA is
      //    locked posture everywhere; password policy and session duration
      //    where the offer enforces them. App clients are provisioned per link,
      //    inside withStatefulService. ──
      const identity = IdentityProvider({
        id: 'identity-idp',
        displayName: 'Identity Provider',
      }).withMfaConfiguration('ON'); // guardrail
      const idp = bp.add(
        posture.lockIdentityPolicy
          ? identity
              .withPasswordPolicy({minLength: 12}) // guardrail
              .withSessionDuration(3600) // guardrail
          : identity,
      );

      return {platform, dbms, idp};
    },

    operations: (s, {link}) => ({
      /** The application names the user directory it owns. */
      withUserDirectory: (name: string) => s.idp.set('userDirectoryName', name),
      /** Add ONE stateful service: workload + database + their links. */
      withStatefulService: (svc: {
        name: string;
        image: string;
        redirectUris: string[];
        logoutUris?: string[];
        scopes?: string[];
      }) => {
        const database = RelationalDatabase({
          id: `${svc.name}-db`,
          displayName: `${svc.name} database`,
        });
        const db = posture.lockDatabaseCollation
          ? database
              .withCharset('UTF8') // architect-governed default
              .withCollation('en_US.utf8') // architect-governed default
          : database;
        const workload = Workload({id: svc.name, displayName: svc.name})
          .withImage(svc.image) // the app's own choice
          .withMaxReplicas(5) // guardrail
          .withCpuRequest('250m') // guardrail
          .withMemoryRequest('512Mi') // guardrail
          .withHealthCheck({path: '/healthz', port: 8080}); // guardrail
        const idpClient = {
          clientType: 'web',
          redirectUris: svc.redirectUris,
          logoutUris: svc.logoutUris,
          scopes: svc.scopes,
        } satisfies IdentityProviderClientLink;
        const transforms = [
          s.dbms.addChild(db),
          s.platform.addChild(workload),
          // The workload uses its database. `access` scopes the DB role the
          // agent grants; connection env (DB_HOST/PORT/NAME/USERNAME and a
          // DB_PASSWORD_REF secret reference) is injected from the database's
          // output fields at reconciliation time.
          link(workload, db, {
            access: 'read-write',
          } satisfies RelationalDatabaseLink),
          // The workload authenticates against the identity provider; this link
          // provisions exactly one `web` app client.
          link(workload, s.idp, idpClient),
        ];
        return st => transforms.reduce((acc, t) => t(acc), st);
      },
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

function targetsFor(ids: ReturnType<typeof identityIds>) {
  return {
    azure: {
      posture: {
        id: 'app-with-identity-aks',
        lockClusterVersion: false,
        lockDatabaseCollation: true,
        lockIdentityPolicy: false,
      },
      // Entra External ID names the tenant by the offer's tenantName, so no
      // user directory is named here.
      userDirectory: undefined as string | undefined,
      select: {
        'identity-platform': Aks({
          managedClusterSkuTier: 'Free',
          // Form A. DECLARE EVERY POOL the cluster has or should have: once
          // `nodePools` is declared the agent deletes every pool it omits. At
          // least one pool must be 'System'. `machineType` is left unset, so the
          // agent picks the cheapest small VM size the subscription may use.
          nodePools: [
            {
              name: 'system',
              agentPoolMode: 'System',
              minNodeCount: 1,
              maxNodeCount: 3,
              autoscalingEnabled: true,
            },
          ],
        }),
        'identity-idp': EntraExternalId({tenantName: ids.tenant}),
        ...entry(ids.dbms, AzurePostgresDbms({skuName: 'Standard_D2ds_v5'})),
      },
    },
    aws: {
      posture: {
        id: 'app-with-identity-eks-rds',
        lockClusterVersion: true,
        lockDatabaseCollation: false,
        lockIdentityPolicy: true,
      },
      userDirectory: 'acme' as string | undefined,
      select: {
        'identity-platform': Eks({}),
        'identity-idp': Cognito({}),
        // An Aurora PostgreSQL cluster with a Serverless v2 writer. Availability
        // and retention DEFAULTS follow the environment: a production one
        // (networkTier=prod) gets a reader in a second zone and 14-day backups;
        // a non-production one a single writer and 1-day backups. Set
        // `readerCount` / `backupRetentionDays` to override. Encryption at rest,
        // private-only networking, IAM database authentication and AWS holding
        // the master credential in Secrets Manager never vary. Pass
        // `mode: 'provisioned-instance'` for a single instance instead.
        //
        // Note what is ABSENT: no VPC, no subnets. A managed database is a PaaS
        // capability, so the agent places it across the environment spoke's
        // per-AZ private subnets, as it does the EKS node subnets.
        ...entry(ids.dbms, AwsRdsPostgresDbms({})),
      },
    },
    mixed: {
      posture: {
        id: 'app-with-identity',
        lockClusterVersion: true,
        lockDatabaseCollation: true,
        lockIdentityPolicy: true,
      },
      userDirectory: 'acme' as string | undefined,
      select: {
        // AWS platform + AWS identity...
        'identity-platform': Eks({}),
        'identity-idp': Cognito({}),
        // ...+ an Azure database, by CHOICE, to show a Live System spanning
        // vendors: AwsRdsPostgresDbms satisfies the same component, so this is
        // a one-word swap in either direction.
        ...entry(ids.dbms, AzurePostgresDbms({skuName: 'Standard_D2ds_v5'})),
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

  const available = targetsFor(identityIds(ownerId));
  const provider = readProvider(available);
  if (dryRun) {
    console.log(`PROVIDER=${String(provider)}`);
  }
  const target = available[provider];
  const fractal = authorFractal(ownerId, target.posture);
  const specialized = fractal.specialize();
  const named =
    target.userDirectory === undefined
      ? specialized
      : specialized.withUserDirectory(target.userDirectory);
  const liveSystem = named
    // Application-level operation: add a stateful service (workload + its
    // database + the links wiring them together).
    .withStatefulService({
      name: 'identity-orders',
      // Fully-qualified public image: pulled as written on any cluster, with no
      // registry push or pull secret (see "Container image" above).
      image: 'public.ecr.aws/nginx/nginx:latest',
      redirectUris: ['https://app.acme.example/oauth2/callback'],
      logoutUris: ['https://app.acme.example/logout'],
      scopes: ['openid', 'profile', 'email'],
    })
    .toLiveSystem({
      name: 'acme-app',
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
