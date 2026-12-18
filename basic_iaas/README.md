# basic_iaas

The **multi-file reference sample**. One cloud-agnostic Fractal (a virtual network, a subnet, a security group and two VMs, with a web-to-api traffic rule) deployed to **Azure, AWS, GCP, OCI or Hetzner**. Every other sample in this repository is a single `src/index.ts`; this one is split into files so you can see where each responsibility lives. It is also the only sample that covers OCI and Hetzner.

Built on `@fractal_cloud/sdk` 3.2.0 (exact pin; the lockfile is the truth).

## What it provisions

```
VirtualNetwork  (acme-iaas-network, 10.182.0.0/16 — not on GCP)
└── Subnet      (public-subnet, 10.182.1.0/24)
    ├── web-server  — frontend VM, links to api-server on TCP 8080
    └── api-server  — backend VM
SecurityGroup   (web-sg)
    └── ingress: TCP 22 (SSH), TCP 80 (HTTP) from 0.0.0.0/0
    └── both VMs are members via membership links
```

All structure (CIDR guardrails, ingress rules, dependencies and the `web-server → api-server` link on port 8080) is declared once, in `fractal.ts`, and carried into every provider's Live System. The agent derives the managed security-group rules from the link settings, so no per-provider rule configuration is needed.

## Layout

```
src/
  index.ts          entry (evergreen runs build/src/index.js): pick the provider, build, deploy
  fractal.ts        the cloud-agnostic blueprint: ALL structure and guardrails.
                    Abstract Components only. No vendor, no offer.
  posture.ts        the guardrail switches a provider's offers can honor
  target.ts         the shape of a provider file: { posture, select, requiredEnv? }
  settings.ts       reading and validating the environment (before any network call)
  providers/
    azure.ts aws.ts gcp.ts oci.ts hetzner.ts
                    one `select` map each: the ONLY place a vendor is named
    index.ts        the provider table
  deploy.ts         the shared run: LIVE_SYSTEM_ID, DRY_RUN, register blueprint, deploy
  failure.ts        the `deploy failed:` handler (never prints credentials or stacks)
  azure.ts aws.ts gcp.ts
                    one-line bridge shims for the current evergreen workflow; removed
                    once evergreen runs build/src/index.js
```

Each `providers/<cloud>.ts` maps every blueprint component id to a concrete Offer (`AwsVpc`, `AzureVnet`, `Ec2Instance`, ...) plus that offer's vendor configuration (instance type, VM size, machine type, shape, ...). The compiler checks that each selected offer satisfies the Component in its slot; because `Target.select` is typed loosely, a mismatch is reported where the map is passed to `toLiveSystem` in `src/index.ts`, not in the provider file. To retarget a component, change one line in one provider file.

### Network range on GCP

A custom-mode GCP VPC has no address range of its own: its subnets carry the ranges. Building a Live System refuses a guardrail its offer cannot enforce, so `providers/gcp.ts` authors the Fractal without the network range (`{id: 'basic-iaas-gcp', lockNetworkCidr: false}`), a Fractal of its own. The subnet range stays locked on every cloud.

## Environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `PROVIDER` | no | `azure` (default), `aws`, `gcp`, `oci`, `hetzner` |
| `SERVICE_ACCOUNT_ID` | yes (deploy) | Fractal Cloud service account id |
| `SERVICE_ACCOUNT_SECRET` | yes (deploy) | Fractal Cloud service account secret |
| `OWNER_ID` | yes (deploy) | UUID of the Fractal Cloud owner |
| `ENVIRONMENT_NAME` | no | Target environment name (default `dev`) |
| `BC_NAME` | no | Bounded-context name (default `wizard`) |
| `OCI_COMPARTMENT_ID` | `oci`, deploy | OCI compartment OCID for the security list (checked before any network call) |
| `DEPLOY_MODE` | no | `wait` (default) or `fire-and-forget` |
| `DRY_RUN` | no | `1`: build and print the Live System, then exit 0. Reads no credentials, makes no network call. |

## Running

Node 22 or newer.

```bash
npm ci
npm run compile

# Check the blueprint and a provider's offers without credentials or network
DRY_RUN=1 PROVIDER=aws node build/src/index.js

# Deploy
export SERVICE_ACCOUNT_ID=<id> SERVICE_ACCOUNT_SECRET=<secret> OWNER_ID=<uuid>
PROVIDER=azure node build/src/index.js
```

The sample prints `LIVE_SYSTEM_ID=<ownerType>/<ownerId>/<bc>/<name>` before submitting, deploys in `wait` mode (it blocks until the Live System is Active) and exits non-zero with a `deploy failed: <reason>` line on failure.

## Lint

```bash
npm run lint   # check
npm run fix    # auto-format
```
