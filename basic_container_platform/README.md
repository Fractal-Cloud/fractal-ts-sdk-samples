# basic_container_platform

Demonstrates a cloud-agnostic three-tier container workload using the Fractal Cloud TypeScript SDK. The same blueprint deploys on **AWS (ECS), Azure (Container Apps), or GCP (Cloud Run)** for the web and api tiers, plus a third tier that runs *inside* the managed cluster the sample creates, on the vendor-neutral Kubernetes offer. Pick the target provider by running its entrypoint. The vendor is named only when offers are selected.

## Molecule or atom?

This sample is **atom mode**: the blueprint brings its own `VirtualNetwork`,
`Subnet` and `SecurityGroup` — home-brewed rather than provided by the
environment. Its pair,
[`governed_network_container_platform`](../governed_network_container_platform),
is **molecule mode**: it declares no network at all, and the environment's own
governed network (the AWS Cloud Adoption Framework / Well-Architected shape)
provides one. Both are supported, and both keep working.

The distinction is a **division of responsibility**, not a difference in
capability. Both modes can run a private cluster; neither is second-class.

**Pick atom** — this sample — when you bring your own network: your own address
space, or IaaS components such as the ECS services here that must be told which
subnet to sit in. What comes with it is that **you own making the cluster work
with the agent**. The agent needs a network path to the cluster's API server, and
in atom mode the blueprint author provides it — your peering, your routing, your
DNS. A private control plane is entirely available on that basis:
[**docs/private-cluster.md**](../docs/private-cluster.md) is the concrete per-cloud procedure,
including where the agent actually sits so you know what you are peering to.

**Pick molecule** when the environment's governed network is the one you are
meant to be in. There the environment provides that path and there is nothing for
you to build. (What posture the cluster ends up with on AWS depends on the agent
sharing its VPC — the molecule sample's README is precise about which environments
that holds for.)

## What it provisions

```
VirtualNetwork (acme-container-platform-network, 10.181.0.0/16 — not on GCP)
└── Subnet (private-subnet, 10.181.1.0/24)
SecurityGroup (app-sg)
    ├── ingress: TCP 80   from 0.0.0.0/0     (public HTTP)
    └── ingress: TCP 8080 from 10.181.0.0/16 (internal only)
ContainerPlatform (app-cluster)   — node pool "system", autoscaling 1–3
    ├── web-workload      (deps: cluster + subnet)  — member of app-sg, links to api on TCP 8080
    ├── api-workload      (deps: cluster + subnet)  — member of app-sg
    └── cluster-workload  (deps: cluster)           — runs ON the cluster (K8s Deployment + Service)
```

All structure — CIDR/ingress guardrails, node-pool topology, dependencies, and
the `web-workload → api-workload` traffic-rule link on port 8080 — is declared
once in `fractal.ts`. The container images and replica counts are **application
choices**, set through the Fractal's operations in each per-cloud entrypoint
(here: web = `nginx:alpine` ×2, api = `registry.redhat.io/ubi9/httpd-24:latest` ×2,
in-cluster = `public.ecr.aws/docker/library/nginx:alpine` ×1 on port 80).

`cluster-workload` is the tier that exercises the cluster itself: its offer is
`K8sWorkload`, the vendor-neutral CaaS offer, identical in all three
entrypoints. The agent that reconciles it finds the cluster by walking the
component's dependency edge to `app-cluster`, so that single `dependsOn` is what
routes it to AKS, EKS or GKE. Its image must be **fully qualified**
(`public.ecr.aws/docker/library/...`): a host-less image is prefixed with the
environment's own container registry, which a public image is not in. It points
at Docker Hub's ECR Public mirror rather than `docker.io` because Hub rate-limits
anonymous pulls per source IP, and a throttled pull looks exactly like a failed
reconcile.

### Network range on GCP

A custom-mode GCP VPC has no address range of its own: its subnets carry the
ranges. Building a LiveSystem refuses a guardrail its offer cannot enforce, so
`gcp.ts` authors the Fractal without the network range
(`authorFractal({id: 'basic-container-platform-gcp', lockNetworkCidr: false})`), a Fractal of
its own. The subnet range stays locked on every cloud.

## Project layout

```
src/
  fractal.ts   # Cloud-agnostic blueprint — ALL structure + guardrails, plus the
               #   typed operations interface (withWebImage / withWebReplicas /
               #   withApiImage / withApiReplicas / withInClusterImage /
               #   withInClusterPort / withInClusterReplicas). Abstract
               #   Components only.
  aws.ts       # Self-contained AWS entrypoint — copy and run
  azure.ts     # Self-contained Azure entrypoint — copy and run
  gcp.ts       # Self-contained GCP entrypoint — copy and run
```

Each `src/<cloud>.ts` is a self-contained, runnable entrypoint. It specializes
the Fractal (sets images + replicas via operations), then builds the LiveSystem
by per-component OFFER SELECTION (the inline `select` map) and runs deploy() in
wait mode. Pick a cloud by copying and running its file — there is no provider
dispatch. The `select` map is the only cloud-specific code.

### Who owns what

| Concern | Lives in |
|---------|----------|
| CIDR blocks, ingress rules, node pools / autoscaling | `fractal.ts` — guardrails (locked `.withXxx()`) |
| Dependencies + workload/security-group/traffic links | `fractal.ts` — blueprint structure (`.dependsOn` / `bp.link`) |
| Container image + replica count per tier | per-cloud entrypoint — operations (`withWebImage`, `withWebReplicas`, …) |
| Which vendor satisfies each component, vendor knobs | per-cloud entrypoint — the `select` map (offer + offer config) |

The per-cloud entrypoint is the only place a vendor is named. It maps each
blueprint component id to a concrete Offer; the compiler enforces that each offer
satisfies its slot's Component. To retarget a component, swap one line in the
`select` map.

## Selecting a provider

Pick a provider by running its entrypoint: `aws.js` · `azure.js` · `gcp.js`

```bash
node build/src/azure.js
```

Per provider, the web and api workload offer is ECS (`EcsService`, Fargate) on
AWS, `K8sWorkload` on Azure, and `CloudRun` on GCP; the cluster is `Eks` /
`Aks` / `Gke`. The in-cluster tier is `K8sWorkload` on every provider — that is
the point of a vendor-neutral CaaS offer. Azure uses it for all three: the
serverless offer there, `AzureContainerApp`, does not run on a cluster at all —
it requires a managed `AzureContainerAppsEnvironment` as a dependency, a second
platform this blueprint does not declare. Offer config (launch type, region, resource group) is set as literals in
the `select` map of each per-cloud entrypoint.

## Quick start

```bash
cp .sample.env .env   # then fill in the blanks
./deploy.sh           # builds and deploys the default target (aws)
./deploy.sh azure     # ...or any other target
```

`deploy.sh` loads `.env` (variables already exported in the shell win, so CI can
inject secrets without a file), then runs `npm install`, `npm run compile` and
`node build/src/<target>.js`, propagating its exit code. `.sample.env` lists every
variable this sample reads, with the required ones left blank. Targets: `aws` `azure` `gcp`.

## Environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `SERVICE_ACCOUNT_ID` | yes | Fractal Cloud service account ID |
| `SERVICE_ACCOUNT_SECRET` | yes | Fractal Cloud service account secret |
| `OWNER_ID` | yes | UUID of the Fractal Cloud owner |
| `ENVIRONMENT_NAME` | no | Target environment name (default: `dev`) |
| `BC_NAME` | no | Bounded-context name (default: `wizard`) |

Pick a provider by running its entrypoint (`aws.js` · `azure.js` · `gcp.js`) — there is no provider-selection environment variable.

## Running

```bash
npm install
npm run compile
```

Export the required variables, then run:

```bash
export SERVICE_ACCOUNT_ID=<id>
export SERVICE_ACCOUNT_SECRET=<secret>
export OWNER_ID=<uuid>
export ENVIRONMENT_NAME=dev

node build/src/aws.js      # deploy on AWS (ECS)
node build/src/azure.js    # deploy on Azure (Container Apps)
node build/src/gcp.js      # deploy on GCP (Cloud Run)
```

The sample deploys in `wait` mode — it blocks until the live system is Active
(or exits non-zero on failure).

## Lint and type-check

```bash
npm run lint   # check
npm run fix    # auto-format
```
</content>
