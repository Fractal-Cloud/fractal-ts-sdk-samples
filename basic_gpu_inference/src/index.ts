/**
 * basic_gpu_inference: a single GPU VM that self-hosts an LLM with vLLM behind an
 * OpenAI-compatible API, plus a results bucket and a reference to an external
 * OpenAI-compatible service, deployed to GCP. One file, no type declarations (a
 * named type would be a second top-level type in the file), functions and
 * constants only.
 *
 * The blueprint (`authorFractal`) names only abstract Components (a network, a
 * subnet, a security group, a VirtualMachine, an ObjectStorage and an
 * Unmanaged service). The bucket and the external service are wired
 * declaratively with links: no hand-attached service account and no secret in
 * the blueprint. The vendor, the GPU machine size and the vLLM bootstrap script
 * are offer config, chosen once in `targetsFor`.
 *
 * Providers (PROVIDER, default gcp):
 *   gcp    a2-highgpu-1g (1x A100 40 GB) on Compute Engine
 *
 * ACTION=destroy tears the same Live System down (the GPU box is expensive: run
 * it the moment a run finishes). The registered blueprint stays, so the same
 * Fractal can be deployed again.
 *
 * Environment variables:
 *   PROVIDER                 gcp (default: gcp)
 *   ACTION                   deploy | destroy (default: deploy)
 *   OWNER_ID                 UUID of the Fractal Cloud owner            (required)
 *   SERVICE_ACCOUNT_ID       Fractal Cloud service account id           (required)
 *   SERVICE_ACCOUNT_SECRET   Fractal Cloud service account secret       (required)
 *   BC_NAME                  bounded-context name (default: wizard)
 *   ENVIRONMENT_NAME         target environment name (default: dev)
 *   DEPLOY_MODE              wait | fire-and-forget (default: wait)
 *   REGION                   GCP region (default: us-central1, which has
 *                            on-demand A100 quota for the a2 box)
 *   ZONE                     zone of REGION that offers a2-highgpu-1g
 *                            (default: us-central1-a; required for any other
 *                            REGION)
 *   IMAGE_LINK               boot image (default: Ubuntu 22.04 LTS family; the
 *                            bootstrap installs the NVIDIA driver with
 *                            `ubuntu-drivers`, which only Ubuntu has)
 *   VM_SERVICE_ACCOUNT       optional: email of a service account to attach to
 *                            the VM, so it reaches cloud resources without
 *                            injected keys
 *   DRY_RUN                  1: build and print the Live System, then exit 0.
 *                            Reads no credentials and makes no network call;
 *                            OWNER_ID may then be unset.
 *
 * The external service references the environment secret `openai-api-key` by
 * short name; define that secret on the environment before deploying. The raw
 * key never travels through the blueprint or the Live System.
 *
 * Run:
 *   npm ci && npm run compile
 *   DRY_RUN=1 node build/src/index.js                    # check the blueprint
 *   node build/src/index.js                              # deploy
 *   ACTION=destroy node build/src/index.js               # tear down
 */
import {createHash} from 'node:crypto';
import {
  createFractal,
  createFractalCloudClient,
  FractalApiError,
  GcpFirewall,
  GcpSubnet,
  GcpVm,
  GcpVpc,
  GcsBucket,
  ObjectStorage,
  type ObjectStorageLink,
  SecurityGroup,
  secretRef,
  Subnet,
  Unmanaged,
  UnmanagedAi,
  type UnmanagedLink,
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
 * The component id becomes the bucket name verbatim, and the GCS bucket
 * namespace is GLOBAL. The obvious id 'results-bucket' already exists in
 * another project (the unauthenticated GCS JSON API answers 401 for it and 404
 * for a name that is genuinely free), so this sample could never create it. So
 * the id is `<samplekey><role><ownersuffix>`, where the suffix is derived from
 * the owner id (see ownerSuffix). Kept lowercase alphanumeric so the same id is
 * also legal as an Azure storage account should the offer ever be swapped. No
 * other sample may use this id (scripts/check-unique-ids.cjs).
 */
function gpuIds(ownerId: string): {results: `gpuresults${string}`} {
  // The template-literal type keeps the compiler's per-slot offer check.
  return {results: `gpuresults${ownerSuffix(ownerId)}`};
}

// ── Blueprint (cloud-agnostic) ───────────────────────────────────────────────

// The address space is local to this sample and must stay clear of whatever
// networking the target environment already has: low 10.0.x ranges are
// commonly in use. Each sample owns one /16 from 10.180.0.0/16 up and keeps its
// subnets inside it. On GCP the range is the internal-traffic boundary (the
// vLLM ingress rule below) and the span the subnets are carved from: a
// custom-mode GCP VPC carries no address range of its own, so the network
// component sets none.
const VPC_CIDR = '10.185.0.0/16';
// Tighten to your admin range in a real deployment.
const SSH_SOURCE_CIDR = '0.0.0.0/0';
const VLLM_PORT = 8000;

/**
 * Author the "GPU inference host" Fractal. The result is immutable:
 * `.specialize()` never mutates it, so it is safe to author once and
 * instantiate many times.
 *
 * The blueprint owns the STRUCTURE (components, dependencies, links) and the
 * GUARDRAILS (the CIDRs and the security-group posture). Vendor parameters
 * (machineType, userData, image) are offer config, never on the blueprint. The
 * security group deliberately keeps the model port INTERNAL: vLLM's
 * OpenAI-compatible server ships with no authentication, so port 8000 is opened
 * only to the VPC CIDR and is never exposed to the internet.
 */
function authorFractal(ownerId: string) {
  const ids = gpuIds(ownerId);
  return createFractal({
    id: 'gpu-inference',
    // 1.2.0: the bucket id changed (owner-derived suffix), so this is not the
    // blueprint an owner may have registered as 1.1.0.
    version: {major: 1, minor: 2, patch: 0},
    description:
      'A single GPU VM serving a self-hosted LLM (vLLM) over an OpenAI-compatible API.',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'wizard',
    },
    blueprint: bp => {
      // No address-space guardrail on the network: a custom-mode GCP VPC has
      // none (its subnets carry the ranges), and building a Live System
      // refuses a guardrail its offer cannot enforce.
      const network = bp.add(
        VirtualNetwork({
          id: 'inference-net',
          displayName: 'Inference Network',
        }),
      );
      const subnet = bp.add(
        Subnet({id: 'inference-subnet', displayName: 'Inference Subnet'})
          .withCidrBlock('10.185.1.0/24')
          .dependsOn(network),
      );
      const securityGroup = bp.add(
        SecurityGroup({
          id: 'inference-sg',
          displayName: 'Inference Security Group',
        })
          .withIngressRules([
            {fromPort: 22, toPort: 22, sourceCidr: SSH_SOURCE_CIDR}, // SSH admin
            {fromPort: VLLM_PORT, toPort: VLLM_PORT, sourceCidr: VPC_CIDR}, // vLLM, internal only
          ])
          .dependsOn(network),
      );

      // The VM that serves the model, in the subnet. Its GPU size, its image
      // (Ubuntu, hence its OS) and the vLLM bootstrap are offer config. No
      // OS-type guardrail: the GCP VM's operating system follows its image.
      const gpuHost = bp.add(
        VirtualMachine({
          id: 'vllm-host',
          displayName: 'vLLM GPU Host',
        }).dependsOn(subnet),
      );

      // Where the box writes eval outputs and reads inputs.
      const resultsBucket = bp.add(
        ObjectStorage({
          id: ids.results,
          displayName: 'Eval Results Bucket',
        }),
      );

      // An OpenAI-compatible API Fractal does NOT provision. It only holds a
      // REFERENCE to the API key (an environment secret); the offer wires it.
      const openai = bp.add(
        Unmanaged({id: 'openai', displayName: 'OpenAI API'}),
      );

      // Links are runtime relationships, distinct from dependencies.
      // The host joins the security group. Membership needs no settings.
      bp.link(gpuHost, securityGroup);
      // The host reads AND writes the bucket. The agent ensures the VM has an
      // identity, grants it a bucket role scoped by `access` (least privilege,
      // no broad cloud-platform scope), and publishes the bucket URI to it.
      bp.link(gpuHost, resultsBucket, {
        access: 'read-write',
      } satisfies ObjectStorageLink);
      // The host consumes the external OpenAI API. The agent injects the config
      // plus a secret REFERENCE (never the raw key) under the OPENAI_ prefix.
      bp.link(gpuHost, openai, {envPrefix: 'OPENAI'} satisfies UnmanagedLink);

      return {network, subnet, securityGroup, gpuHost, resultsBucket, openai};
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

/**
 * First-boot script (NVIDIA stack + vLLM), passed to the VM as `userData`, so it
 * runs as the instance startup script and the box bootstraps itself. Assumes an
 * Ubuntu 22.04 LTS image; a GCP Deep Learning image ships the driver and lets
 * you drop step 1. Written as lines, so no character needs escaping.
 */
const VLLM_BOOTSTRAP = [
  '#!/usr/bin/env bash',
  'set -euxo pipefail',
  '',
  'MODEL_ID="Qwen/Qwen2.5-32B-Instruct-AWQ"     # 4-bit, ~20 GB; fits one A100 40 GB',
  'SERVED_AS="Qwen/Qwen2.5-32B-Instruct"        # the model name clients request',
  'VLLM_PORT=8000',
  '',
  '# 1. NVIDIA driver (Ubuntu). ubuntu-drivers picks the right build for the A100.',
  'export DEBIAN_FRONTEND=noninteractive',
  'apt-get update',
  'apt-get install -y ubuntu-drivers-common curl gnupg',
  'ubuntu-drivers install --gpgpu || apt-get install -y nvidia-driver-535-server',
  '',
  '# 2. Docker Engine.',
  'curl -fsSL https://get.docker.com | sh',
  '',
  '# 3. NVIDIA Container Toolkit (exposes the GPU to containers).',
  'curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey \\',
  '  | gpg --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg',
  'curl -s -L https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list \\',
  "  | sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' \\",
  '  > /etc/apt/sources.list.d/nvidia-container-toolkit.list',
  'apt-get update && apt-get install -y nvidia-container-toolkit',
  'nvidia-ctk runtime configure --runtime=docker',
  'systemctl restart docker',
  '',
  "# 4. Serve the model. --ipc=host is required for vLLM's shared-memory tensor ops.",
  '#    Binds 0.0.0.0 inside the box; the security group is what keeps the port',
  '#    reachable only from inside the VPC. For Qwen2.5-72B-AWQ use a 2xA100 box',
  '#    (a2-highgpu-2g) and add: --tensor-parallel-size 2',
  'docker run -d --restart=always --gpus all --ipc=host -p "${VLLM_PORT}:8000" \\',
  '  --name vllm vllm/vllm-openai:latest \\',
  '  --model "${MODEL_ID}" \\',
  '  --served-model-name "${SERVED_AS}" \\',
  '  --quantization awq_marlin \\',
  '  --max-model-len 16384 \\',
  '  --gpu-memory-utilization 0.92',
  '',
  '# 5. Linked resources: the bucket and the OpenAI service. The agent delivers',
  '#    these at first boot (the VM reconcile GATES on both targets being Active),',
  '#    so /etc/fractal/linked.env is already present here. It provides:',
  '#      RESULTS_BUCKET_URI   the results bucket, e.g. gs://results-bucket-ab12',
  '#      OPENAI_API_KEY_REF   a secret-store REFERENCE (never the raw key)',
  '#    The box authenticates with its OWN identity (granted by the read-write',
  '#    link), so there are no key files and no hand-attached service account.',
  'source /etc/fractal/linked.env',
  '',
  '# Prove write access: drop a boot marker into the results bucket. gsutil uses',
  "# the VM's attached identity; no credentials are passed.",
  'echo "vllm-host booted $(date -u +%FT%TZ)" > /tmp/boot-marker.txt',
  'gsutil cp /tmp/boot-marker.txt "${RESULTS_BUCKET_URI}/boot-marker.txt"',
  '',
  '# Resolve the OpenAI key from its reference. Disable command tracing first so',
  '# the secret value never lands in the startup-script log (`set -x` echoes it).',
  'set +x',
  'OPENAI_API_KEY="$(gcloud secrets versions access latest --secret "${OPENAI_API_KEY_REF}")"',
  'export OPENAI_API_KEY',
  'set -x',
  '# OPENAI_API_KEY is now available to any downstream eval process. Never echo it.',
  '',
].join('\n');

/**
 * Region for every regional GCP offer (selected per component, overriding the
 * environment default). The VM and its subnet must share it. The agent creates
 * no VM without a zone, inside the region and offering the a2 (A100) machine
 * type. Only the default region has a known default zone; zone letters differ
 * per region (europe-west1 has no -a), so any other REGION needs ZONE.
 */
function readRegionAndZone(): {region: string; zone: string} {
  const region = process.env['REGION'] ?? 'us-central1';
  // `||`, not `??`: an empty `ZONE=` is unset, not a blank zone.
  const zone =
    process.env['ZONE'] ||
    (region === 'us-central1' ? 'us-central1-a' : undefined);
  if (zone === undefined) {
    throw new Error(
      `ZONE is not set: set it to a zone of ${region} that offers a2-highgpu-1g ` +
        `(gcloud compute accelerator-types list --filter="zone~${region} AND name=nvidia-tesla-a100").`,
    );
  }
  return {region, zone};
}

function targetsFor(ids: ReturnType<typeof gpuIds>) {
  return {
    gcp: {
      select: () => {
        const {region, zone} = readRegionAndZone();
        const serviceAccount = process.env['VM_SERVICE_ACCOUNT'];
        return {
          'inference-net': GcpVpc({region}),
          'inference-subnet': GcpSubnet({region}),
          'inference-sg': GcpFirewall({region}),
          // a2-highgpu-1g = 1x NVIDIA A100 40 GB, on-demand (not spot) so a
          // long run is never evicted mid-flight; needs A100 quota in the
          // region. `userData` is the first-boot script. imageLink: the
          // bootstrap needs Ubuntu (`ubuntu-drivers`); the agent default
          // (debian-12) has none and the driver install fails.
          'vllm-host': GcpVm({
            region,
            zone,
            machineType: 'a2-highgpu-1g',
            userData: VLLM_BOOTSTRAP,
            imageLink:
              process.env['IMAGE_LINK'] ??
              'projects/ubuntu-os-cloud/global/images/family/ubuntu-2204-lts',
            // identity (optional): attach a service account so the box reaches
            // cloud resources without injected keys; scopes are
            // cloud-platform (narrow them via IAM roles on the account).
            ...(serviceAccount
              ? {
                  identity: {
                    serviceAccount,
                    scopes: ['https://www.googleapis.com/auth/cloud-platform'],
                  },
                }
              : {}),
          }),
          // A regional GCS bucket. The VM's read-write link makes the agent
          // grant the box's OWN identity a scoped bucket role and publish
          // RESULTS_BUCKET_URI to it: no shared service account.
          ...entry(ids.results, GcsBucket({region})),
          // The external AI service: the vendor-neutral AI.SaaS.Unmanaged
          // offer. Its `secret` references the environment secret by short
          // name.
          openai: UnmanagedAi({secret: secretRef('openai-api-key')}),
        };
      },
    },
  };
}

// ── Run ──────────────────────────────────────────────────────────────────────

function readAction(): 'deploy' | 'destroy' {
  const action = process.env['ACTION'] ?? 'deploy';
  if (action !== 'deploy' && action !== 'destroy') {
    throw new Error(`ACTION must be deploy or destroy, got '${action}'.`);
  }
  return action;
}

async function main(): Promise<void> {
  const dryRun = process.env['DRY_RUN'] === '1';
  // Everything the run needs is read and validated before the first network
  // call, so a bad setting never leaves a half-registered blueprint behind.
  const ownerId = dryRun
    ? (process.env['OWNER_ID'] ?? '')
    : required('OWNER_ID');
  const mode = readDeployMode();
  const action = readAction();

  const targets = targetsFor(gpuIds(ownerId));
  const provider = readProvider(targets, 'gcp');
  if (dryRun) {
    console.log(`PROVIDER=${String(provider)}`);
  }
  const fractal = authorFractal(ownerId);
  const liveSystem = fractal.specialize().toLiveSystem({
    name: 'gpu-inference',
    environment: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['ENVIRONMENT_NAME'] ?? 'dev',
    },
    select: targets[provider].select(),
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

  if (action === 'destroy') {
    // Tears down this instantiation only; the registered blueprint stays put.
    await cloud.liveSystems.destroy(liveSystem);
    console.log('destroyed');
    return;
  }

  // A blueprint and a Live System are different entities: register the
  // reusable blueprint first; the API rejects a Live System whose Fractal is
  // not registered.
  await cloud.blueprints.create(fractal);
  // In `wait` mode deploy resolves to the Live System state; in fire-and-forget
  // it returns undefined, so read the outputs back.
  const state =
    (await cloud.liveSystems.deploy(liveSystem, {mode})) ??
    (mode === 'fire-and-forget'
      ? await cloud.liveSystems.outputs(liveSystem)
      : undefined);

  // The host's private IP, straight from the SDK. vLLM listens on :8000,
  // VPC-internal, so this is the address to drive it.
  const privateIp = state?.components['vllm-host']?.outputFields.privateIp;
  if (privateIp) {
    console.log(`VLLM_PRIVATE_IP=${privateIp}`);
    console.log(`VLLM_BASE_URL=http://${privateIp}:${VLLM_PORT}`);
  } else {
    console.warn(
      '[vllm-host] has no privateIp yet: the VM may still be provisioning; ' +
        're-run with ACTION=deploy DEPLOY_MODE=fire-and-forget shortly.',
    );
  }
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
