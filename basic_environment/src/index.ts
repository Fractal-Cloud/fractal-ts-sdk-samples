/**
 * basic_environment: initialize a Fractal Cloud Environment on Azure with the SDK,
 * then deploy a Live System into it. This is the only sample that exercises the
 * environment surface (`cloud.environments.deploy`); the others deploy into an
 * environment that already exists.
 *
 * What it shows:
 *   - Creating the Bounded Contexts the environments group their resources in
 *     (`cloud.boundedContexts.create`, an upsert) and passing their `qualifiedId`
 *     (`Personal/<owner>/<shortName>`) as each environment's resource group.
 *   - A MANAGEMENT environment ('mgmt') that owns the Azure cloud agent (full
 *     identity: tenant + subscription) and one OPERATIONAL environment ('prod')
 *     that declares a cloud account (a subscription), a default CI/CD profile and
 *     a secret. Its tenant is inherited from the management agent.
 *   - `cloud.environments.deploy` create/updates both, pushes the secret and the
 *     CI/CD profile and initializes the cloud agents (`agentInit: 'wait'` blocks
 *     until each initialization completes).
 *   - A Live System deployed INTO the operational environment with a typo-proof
 *     binding, `management.operational('prod').ref()` (it throws if there is no
 *     'prod'). To target the management environment, use `management.ref()`.
 *
 * FEDERATED TOKEN PROVIDER (SDK 3.2.0). With AZURE_CLOUD_AGENT_AUTH=oidc the agent
 * authenticates with a short-lived OIDC token (the GitHub Actions id-token). The
 * sample passes `federatedToken: fetchAzureFederatedToken`, a FUNCTION, not a
 * token it minted up front. The SDK calls it right before each agent
 * `initialize`, so every request carries a fresh assertion. A token minted once at
 * the start of the run lives about five minutes on GitHub Actions: the management
 * agent initialized with it, but the operational one, initialized some twenty
 * minutes later under `agentInit: 'wait'`, was sent an expired assertion and Azure
 * refused it with AADSTS700024. Do not call the function yourself and pass its
 * result.
 *
 * Azure prerequisites. This sample CREATES two environments and initializes a real
 * cloud agent in each:
 *   1. Two DIFFERENT subscriptions, both unclaimed. Pointing both variables at one
 *      fails (an operational environment initializing on its management
 *      environment's subscription counts as reuse), as does a subscription
 *      already claimed by another Active Fractal environment: HTTP 400
 *      `AzureSubscriptionInUse`. Both must be in the tenant AZURE_TENANT_ID.
 *   2. A service principal with provisioning rights, per scope:
 *        operational subscription  Contributor + Role Based Access Control
 *                                  Administrator
 *        management subscription   Contributor + User Access Administrator
 *                                  (initialization creates a custom role
 *                                  definition; RBAC Administrator cannot)
 *        tenant                    Management Group Contributor at the Tenant
 *                                  Root Group (initialization creates four
 *                                  management groups)
 *      Use a principal dedicated to this sample. Missing roles do not fail early:
 *      the subscription claim succeeds and the run fails later, which reads like
 *      a credential problem.
 *   3. An auth mode (AZURE_CLOUD_AGENT_AUTH): `sp` (default; AZURE_SP_CLIENT_ID +
 *      AZURE_SP_CLIENT_SECRET) or `oidc` (AZURE_SP_CLIENT_ID + a federated
 *      credential on the app whose subject matches the token your CI mints, for
 *      example `repo:<org>/<repo>:ref:refs/heads/main`).
 *
 * To adapt the sample to another cloud, swap the management cloud agent
 * (`.withAwsCloudAgent`, `.withGcpCloudAgent`, `.withOciCloudAgent`,
 * `.withHetznerCloudAgent`) and the operational account (`.withAwsAccount`,
 * `.withGcpProject`, `.withOciCompartment`, `.withHetznerProject`), pass that
 * provider's credentials in `providerCredentials`, and select that cloud's offer.
 *
 * Providers (PROVIDER, default azure):
 *   azure  Azure Blob uploads bucket in the operational environment
 *
 * Environment variables:
 *   PROVIDER                           azure (default: azure)
 *   OWNER_ID                           UUID of the Fractal Cloud owner      (required)
 *   SERVICE_ACCOUNT_ID                 Fractal Cloud service account id     (required)
 *   SERVICE_ACCOUNT_SECRET             Fractal Cloud service account secret (required)
 *   AZURE_TENANT_ID                    Azure tenant hosting both subscriptions
 *   AZURE_MANAGEMENT_SUBSCRIPTION_ID   subscription of the management agent
 *   AZURE_OPERATIONAL_SUBSCRIPTION_ID  subscription of the `prod` environment
 *   AZURE_SP_CLIENT_ID                 service principal / OIDC app the agent uses
 *   AZURE_SP_CLIENT_SECRET             secret of that principal (auth mode sp)
 *   AZURE_CLOUD_AGENT_AUTH             sp | oidc (default: sp)
 *   AZURE_REINITIALIZE_AGENTS          true (default) | false. Re-initialize the
 *                                      agents even when the stored run reads
 *                                      Completed. A Completed run proves an
 *                                      initialization once finished, NOT that the
 *                                      agent still exists: when this sample's
 *                                      management plane was deleted out of band
 *                                      the deploy stayed green for 16 days while
 *                                      the Live System sat Unknown behind
 *                                      ENVIRONMENT_HAS_NO_AGENT. Keep it true for a
 *                                      disposable plane like this one; set false
 *                                      for a long-lived environment.
 *   SSH_PRIVATE_KEY, SSH_PASSPHRASE    optional default CI/CD deploy key (a
 *                                      complete PEM key; the single-line form with
 *                                      literal \n separators is accepted)
 *   DB_PASSWORD                        optional, stored as the `db-password`
 *                                      environment secret
 *   BC_NAME                            bounded-context name (default: reusable-templates)
 *   DEPLOY_MODE                        wait | fire-and-forget (default: wait)
 *   DRY_RUN                            1: build and print the Live System, then
 *                                      exit 0. Reads no credentials and makes no
 *                                      network call; OWNER_ID may then be unset.
 *
 * On a real run every Azure setting above (tenant, both subscriptions, the
 * service principal id and, in `sp` mode, its secret) is required before the first
 * network call; none has a default.
 *
 * Run:
 *   npm ci && npm run compile
 *   DRY_RUN=1 PROVIDER=azure node build/src/index.js     # check the blueprint
 *   PROVIDER=azure node build/src/index.js               # deploy
 */
import {createHash} from 'node:crypto';
import {
  AzureBlob,
  createFractal,
  createFractalCloudClient,
  FractalApiError,
  ManagementEnvironment,
  ObjectStorage,
  OperationalEnvironment,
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

function readAgentAuth(): 'sp' | 'oidc' {
  const auth = (process.env['AZURE_CLOUD_AGENT_AUTH'] ?? 'sp').toLowerCase();
  if (auth !== 'sp' && auth !== 'oidc') {
    throw new Error(
      `AZURE_CLOUD_AGENT_AUTH must be sp or oidc, got '${auth}'.`,
    );
  }
  return auth;
}

/**
 * Read SSH_PRIVATE_KEY and insist it is a COMPLETE PEM key.
 *
 * A truthiness guard is not enough. A PEM key spans several lines, and a
 * transport that cannot carry newlines leaves only the first one behind,
 * `-----BEGIN OPENSSH PRIVATE KEY-----`, which is perfectly truthy. That would
 * register a structurally invalid deploy key against the customer's
 * environment, and the failure would surface only later, at git-clone time
 * inside a pipeline, arbitrarily far from the cause. Fail here instead.
 *
 * CI secret stores that cannot hold real newlines commonly emit the single-line
 * form with literal `\n` separators, so that spelling is accepted and converted.
 */
function readSshPrivateKey(): string | undefined {
  const raw = process.env['SSH_PRIVATE_KEY'];
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  const pem = (raw.includes('\n') ? raw : raw.replace(/\\n/g, '\n')).trim();
  const lines = pem.split('\n');
  const complete =
    lines.length > 2 &&
    /^-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----$/.test(lines[0].trim()) &&
    /^-----END [A-Z0-9 ]*PRIVATE KEY-----$/.test(
      lines[lines.length - 1].trim(),
    );
  if (!complete) {
    // Report the SHAPE only. The value is a private key, or a fragment of one,
    // and this message travels to stderr and into CI logs.
    throw new Error(
      `SSH_PRIVATE_KEY is set but is not a complete PEM private key (${lines.length} line(s)). ` +
        'A PEM key spans several lines; quote it in the environment. ' +
        'The single-line form with literal \\n separators is also accepted. ' +
        'Leave SSH_PRIVATE_KEY empty to create the environment without a CI/CD profile.',
    );
  }
  return pem;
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
 * The component id becomes the Azure storage account name verbatim: global,
 * 3 to 24 lowercase alphanumeric characters, no hyphens. So it is
 * `<samplekey><role><ownersuffix>`: 'env' + 'uploads' + 8 letters is 18. The old
 * id, 'acmeenvuploads', was shared by every owner. The template-literal type
 * keeps the compiler's per-slot offer check.
 */
function uploadsId(ownerId: string): `envuploads${string}` {
  return `envuploads${ownerSuffix(ownerId)}`;
}

// ── Blueprint (cloud-agnostic) ───────────────────────────────────────────────

/**
 * A tiny governed Fractal to prove the environment binding: one governed uploads
 * bucket. The point of this sample is the Environment, not the blueprint; the
 * bucket exists only so there is a real Live System to deploy into the
 * operational environment. Vendor-agnostic as always: the offer is selected in
 * `main`.
 */
function authorFractal(ownerId: string) {
  return createFractal({
    id: 'basic-environment',
    version: {major: 1, minor: 1, patch: 0},
    description: 'A single governed uploads bucket (sample payload).',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'reusable-templates',
    },
    blueprint: bp => {
      const uploads = bp.add(
        ObjectStorage({id: uploadsId(ownerId), displayName: 'Uploads Bucket'})
          .withEncryption('at-rest')
          .withPublicAccess(false),
      );
      return {uploads};
    },
  });
}

// ── Environments ─────────────────────────────────────────────────────────────

/**
 * Mint a short-lived federated token for Azure workload-identity federation.
 * In GitHub Actions with `permissions: id-token: write` the runner exposes an
 * OIDC token endpoint; this requests a token whose audience is Azure AD's token
 * exchange. The SDK calls it right before each agent initialize (it is passed
 * as a function, never called here), so no secret is involved and no token is
 * older than the request that carries it.
 */
async function fetchAzureFederatedToken(): Promise<string> {
  const requestUrl = process.env['ACTIONS_ID_TOKEN_REQUEST_URL'];
  const requestToken = process.env['ACTIONS_ID_TOKEN_REQUEST_TOKEN'];
  if (!requestUrl || !requestToken) {
    throw new Error(
      'AZURE_CLOUD_AGENT_AUTH=oidc requires a GitHub Actions OIDC token ' +
        '(ACTIONS_ID_TOKEN_REQUEST_URL + ACTIONS_ID_TOKEN_REQUEST_TOKEN; set ' +
        '`permissions: id-token: write`).',
    );
  }
  const audience = 'api://AzureADTokenExchange';
  const res = await fetch(
    `${requestUrl}&audience=${encodeURIComponent(audience)}`,
    {headers: {Authorization: `Bearer ${requestToken}`}},
  );
  if (!res.ok) {
    throw new Error(
      `Failed to mint GitHub OIDC token: ${res.status} ${res.statusText}`,
    );
  }
  const body = (await res.json()) as {value: string};
  return body.value;
}

/**
 * The management environment: owns the Azure cloud agent (tenant + a management
 * subscription) and the operational environment 'prod', which declares a
 * subscription, an optional CI/CD profile and an optional secret. Each
 * environment groups its resources in a Bounded Context named by its qualified
 * id (`Personal/<owner>/<shortName>`).
 */
function managementEnvironment(
  ownerId: string,
  resourceGroups: {mgmt: string; prod: string},
  azure: {
    tenantId: string;
    managementSubscriptionId: string;
    operationalSubscriptionId: string;
  },
  sshPrivateKeyData: string | undefined,
) {
  let prod = OperationalEnvironment({shortName: 'prod'}).withAzureSubscription({
    region: 'westeurope',
    subscriptionId: azure.operationalSubscriptionId,
  });
  // The CI/CD profile and the secret are OPTIONAL. Only attach them when a real
  // value is supplied: the SDK rejects an empty secret value / ssh key.
  if (sshPrivateKeyData) {
    prod = prod.withDefaultCiCdProfile({
      shortName: 'default',
      displayName: 'Default deploy key',
      sshPrivateKeyData,
      sshPrivateKeyPassphrase: process.env['SSH_PASSPHRASE'],
    });
  }
  const dbPassword = process.env['DB_PASSWORD'];
  if (dbPassword) {
    prod = prod.withSecret({
      shortName: 'db-password',
      displayName: 'Database password',
      value: dbPassword,
    });
  }
  return ManagementEnvironment({
    id: {type: 'Personal', ownerId, shortName: 'mgmt'},
    resourceGroups: [resourceGroups.mgmt],
  })
    .withAzureCloudAgent({
      region: 'westeurope',
      tenantId: azure.tenantId,
      subscriptionId: azure.managementSubscriptionId,
    })
    .withOperationalEnvironments([prod.withResourceGroup(resourceGroups.prod)]);
}

/**
 * One `select` entry whose key keeps its (template-literal) type, so the
 * compiler still checks that the offer satisfies the component in its slot.
 */
function entry<K extends string, O>(key: K, offer: O): Record<K, O> {
  return {[key]: offer} as Record<K, O>;
}

// ── Per-provider offers: the only place a vendor is named ────────────────────

function targets() {
  return {
    azure: {uploads: AzureBlob({sku: 'Standard_LRS'})},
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
  const auth = readAgentAuth();
  // The optional deploy key is validated here too: a truncated PEM must fail
  // before the first Bounded Context exists, not at git-clone time later.
  const sshPrivateKeyData = readSshPrivateKey();
  const reinitializeAgents =
    (process.env['AZURE_REINITIALIZE_AGENTS'] ?? 'true').toLowerCase() !==
    'false';

  const available = targets();
  const provider = readProvider(available);
  if (dryRun) {
    console.log(`PROVIDER=${String(provider)}`);
  }
  const target = available[provider];

  const fractal = authorFractal(ownerId);
  const buildLiveSystem = (
    management: ReturnType<typeof managementEnvironment>,
  ) =>
    fractal.specialize().toLiveSystem({
      name: 'acme-uploads',
      // The binding is typo-proof: `operational('prod')` throws if there is no
      // operational environment of that name.
      environment: management.operational('prod').ref(),
      select: entry(uploadsId(ownerId), target.uploads),
    });

  if (dryRun) {
    // A dry run reads no credential: the Azure identifiers are placeholders.
    const dryManagement = managementEnvironment(
      ownerId,
      {
        mgmt: `Personal/${ownerId}/mgmt-rg`,
        prod: `Personal/${ownerId}/prod-rg`,
      },
      {
        tenantId: '',
        managementSubscriptionId: '',
        operationalSubscriptionId: '',
      },
      sshPrivateKeyData,
    );
    const dryLiveSystem = buildLiveSystem(dryManagement);
    printLiveSystem(dryLiveSystem);
    for (const component of dryLiveSystem.components) {
      console.log(`COMPONENT ${component.type} ${component.id}`);
    }
    return;
  }

  // Every Azure setting is read and validated here, before the first network
  // call: a run that lacks one fails before any Bounded Context is created.
  const azure = {
    tenantId: required('AZURE_TENANT_ID'),
    managementSubscriptionId: required('AZURE_MANAGEMENT_SUBSCRIPTION_ID'),
    operationalSubscriptionId: required('AZURE_OPERATIONAL_SUBSCRIPTION_ID'),
  };
  const spClientId = required('AZURE_SP_CLIENT_ID');
  if (auth === 'oidc') {
    // The token is minted later, right before each agent initialize; its two
    // request settings are checked now so a missing one fails before any call.
    required('ACTIONS_ID_TOKEN_REQUEST_URL');
    required('ACTIONS_ID_TOKEN_REQUEST_TOKEN');
  }
  const azureCredentials =
    auth === 'oidc'
      ? {clientId: spClientId, federatedToken: fetchAzureFederatedToken}
      : {spClientId, spClientSecret: required('AZURE_SP_CLIENT_SECRET')};

  const cloud = createFractalCloudClient({
    clientId: required('SERVICE_ACCOUNT_ID'),
    clientSecret: required('SERVICE_ACCOUNT_SECRET'),
  });

  // 0. Create the Bounded Contexts the environments group their resources in.
  //    An environment refers to them, so they exist first. `create` is an
  //    upsert: re-running the sample leaves them as they are.
  const [mgmtRg, prodRg] = await Promise.all([
    cloud.boundedContexts.create({
      type: 'Personal',
      shortName: 'mgmt-rg',
      displayName: 'Management environment resources',
    }),
    cloud.boundedContexts.create({
      type: 'Personal',
      shortName: 'prod-rg',
      displayName: 'Production environment resources',
    }),
  ]);
  const management = managementEnvironment(
    ownerId,
    {mgmt: mgmtRg.qualifiedId, prod: prodRg.qualifiedId},
    azure,
    sshPrivateKeyData,
  );

  // 1. Deploy the environment tree: create/update mgmt + operational envs, push
  //    secrets + CI/CD profiles, initialize cloud agents. ONE options object
  //    covers the whole tree: the SDK initializes the management agent and then
  //    each operational env's inherited agent from these same options. Provider
  //    credentials are passed explicitly (never read from process.env by the
  //    SDK). In 'sp' mode they are the SP client id + secret; in 'oidc' mode a
  //    (public) client id + a federated token PROVIDER, called right before each
  //    initialize, so no secret leaves the runner and no assertion is stale.
  await cloud.environments.deploy(management, {
    agentInit: 'wait',
    reinitializeAgents,
    providerCredentials: {azure: azureCredentials},
  });

  // 2. Deploy a Live System INTO the operational environment. A blueprint and a
  //    Live System are different entities: register the reusable blueprint
  //    first; the API rejects a Live System whose Fractal is not registered.
  const liveSystem = buildLiveSystem(management);
  printLiveSystem(liveSystem);
  await cloud.blueprints.create(fractal);
  await cloud.liveSystems.deploy(liveSystem, {mode});
}

function printLiveSystem(liveSystem: {
  boundedContext: {ownerType?: string; ownerId?: string; name?: string};
  name: string;
}): void {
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
}

// ── Failure output ───────────────────────────────────────────────────────────

/**
 * Environment variables whose values the SDK cannot see and so cannot redact:
 * the CI/CD passphrase, the environment secret, the Actions token and the
 * agent's service principal secret.
 */
const REDACTED_VARIABLES = [
  'SSH_PASSPHRASE',
  'DB_PASSWORD',
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  'AZURE_SP_CLIENT_SECRET',
];

/** Replace the value of each variable above, wherever it appears in a message. */
function redactVariables(text: string): string {
  let out = text;
  for (const name of REDACTED_VARIABLES) {
    const value = process.env[name];
    // One- and two-character values are skipped: replacing every occurrence of
    // a single character would destroy the message, and such a value cannot be
    // a meaningful credential.
    if (value !== undefined && value.length >= 3) {
      out = out.split(value).join(`***${name} REDACTED***`);
    }
  }
  return out;
}

/**
 * The failure text. Built only from FractalApiError's scrubbed fields or from
 * Error.message, never from the error object or its stack, so nothing the SDK
 * could not redact is printed; the variables above are redacted on top.
 */
function failureMessage(error: unknown): string {
  if (error instanceof FractalApiError) {
    return redactVariables(
      [
        error.message,
        error.status === undefined ? '' : `status=${error.status}`,
        error.method === undefined ? '' : `method=${error.method}`,
        error.url === undefined ? '' : `url=${error.url}`,
        error.reasonCode === undefined ? '' : `reasonCode=${error.reasonCode}`,
        error.responseBody === undefined ? '' : `body=${error.responseBody}`,
      ]
        .filter(part => part !== '')
        .join(' '),
    );
  }
  return redactVariables(
    error instanceof Error ? error.message : 'unknown error',
  );
}

main().catch((error: unknown) => {
  console.error('deploy failed: ' + failureMessage(error));
  process.exit(1);
});
