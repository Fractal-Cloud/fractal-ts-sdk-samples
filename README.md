# fractal-ts-sdk-samples

Example projects for the [Fractal Cloud TypeScript SDK](https://github.com/fractal-cloud/fractal-ts-sdk), pinned to `@fractal_cloud/sdk` 3.2.0 except where noted: the three `fractalcloud_*` samples need, and pin, 3.2.1, `basic_container_apps` pins 3.4.0, `basic_environment` pins 3.5.0, and `aws_platform_m0` pins 3.7.0.

Each sample authors a **Fractal** (a cloud-agnostic blueprint of abstract Components), builds a **Live System** by selecting one concrete provider **Offer** per component, and deploys it to the Fractal Cloud API. Offer selection is the only place a vendor is named, and one Live System may span vendors.

## Requirements

- Node.js 22
- A Fractal Cloud account with a service account (to deploy; checking a blueprint needs neither)

## Layout

Every sample is its own npm package, so a sample can be copied out on its own:

```
<sample>/
  package.json        # exact SDK pin, "compile" script, fractalSample manifest
  package-lock.json
  tsconfig.json
  eslint.config.js  .prettierrc.js
  src/index.ts        # THE file: blueprint, one offer map per provider, deploy
```

`src/index.ts` opens with a header comment: what it builds, the providers it supports, every environment variable it reads and how to run it. The cloud is picked with `PROVIDER`; an unsupported value fails with a message listing the supported ones. [`basic_iaas`](./basic_iaas) is the one multi-file sample (blueprint, deploy and one file per cloud); [`basic_storage`](./basic_storage) is the template the single-file samples follow.

`package.json` carries a `fractalSample` manifest: `providers` (the values `PROVIDER` accepts), `default`, and, for samples that must stay out of the weekly cloud sweep, `"sweep": false`.

## Running a sample

```bash
cd basic_load_balancer
npm ci && npm run compile
DRY_RUN=1 PROVIDER=azure node build/src/index.js   # build and print the Live System, no credentials, no network
PROVIDER=azure node build/src/index.js             # deploy
```

`DRY_RUN=1` builds the blueprint and the Live System, which includes every offer's pre-deploy refusals, prints `LIVE_SYSTEM_ID=...` and one `COMPONENT <type> <id>` line per component, and exits 0. It reads no credential and opens no socket, so `OWNER_ID` may be unset. Without it the sample registers the blueprint, then deploys the Live System. On success it prints `LIVE_SYSTEM_ID=<ownerType>/<ownerId>/<bc>/<name>` before submitting; on failure it prints `deploy failed: <reason>` and exits 1. The reason is built only from the API error's status, method, url, reason code and response body, never from the error object, so no credential reaches the output.

## Environment variables

Credentials come from the shell (or your CI's secret store); there is no `.env` loader.

| Variable | Used by | Meaning |
|---|---|---|
| `PROVIDER` | every sample | Which cloud's offers to select; each sample's default is in the table below |
| `OWNER_ID` | every sample | UUID of the Fractal Cloud owner (required, except under `DRY_RUN`) |
| `SERVICE_ACCOUNT_ID`, `SERVICE_ACCOUNT_SECRET` | every sample | Fractal Cloud service account (required, except under `DRY_RUN`) |
| `BC_NAME` | every sample | Bounded-context name (each sample has a default) |
| `ENVIRONMENT_NAME` | every sample except `basic_environment` | Target environment (default `dev`) |
| `DEPLOY_MODE` | every sample | `wait` (default) blocks until the Live System is Active or fails; `fire-and-forget` submits and returns |
| `DRY_RUN` | every sample | `1`: stop after printing the Live System |

Sample-specific settings, each listed in that sample's header:

| Variable | Sample | Meaning |
|---|---|---|
| `FUNCTION_SOURCE_ARTIFACT` | `basic_serverless` | Location of the function package the cloud agent can fetch |
| `LAMBDA_ROLE_ARN` | `basic_serverless` on `aws-lambda` | Execution role of the Lambda |
| `WIIT_CONTROL_PLANE_FLAVOR`, `WIIT_WORKER_FLAVOR`, `WIIT_IMAGE` | `fractalcloud_*` on `wiit` | WIIT cluster sizing and node image |
| `WITH_SPARK` | `fractalcloud_big_data` | `true` also declares Spark and MLflow (default off) |
| `SPARK_JOB_ARTIFACT_URI` | `basic_caas_spark` | URL of the Spark job's Python wheel |
| `DOMAIN_NAME` | `basic_dns_email` | A domain you control |
| `OCI_COMPARTMENT_ID` | `basic_iaas` on `oci` | Compartment to deploy into |
| `REGION`, `IMAGE_LINK`, `VM_SERVICE_ACCOUNT` | `basic_gpu_inference` | See that sample |
| `AZURE_*`, `SSH_PRIVATE_KEY`, `DB_PASSWORD` | `basic_environment` | See that sample |
| `AWS_REGION`, `AWS_ACCOUNT_ID` | `aws_platform_m0` | Target AWS region (default `eu-central-1`) and account ID for SQS FIFO ARN in Lambda `eventSourceMappings` |

A required variable that is missing fails before the first network call.

## Samples

Folder names are stable: the weekly cloud sweep (Tier 3, run by the platform team) keys on them. `PROVIDER` values are the `fractalSample.providers` of each sample.

| Sample | Builds |
|---|---|
| [basic_iaas](./basic_iaas) | Network + Subnet + SecurityGroup + two VirtualMachines, with a web-to-api traffic rule. The multi-file reference sample, on five clouds |
| [basic_load_balancer](./basic_load_balancer) | Network + Subnet + SecurityGroup + two VMs behind a LoadBalancer (`AzureLb`, `AwsLb`, `GcpGlb`) |
| [basic_container_apps](./basic_container_apps) | Serverless containers: Azure Container Apps environment + app, or an ECS cluster + service |
| [basic_serverless](./basic_serverless) | One Function: Azure Functions, AWS Lambda or Google Cloud Functions. Needs a function package you supply |
| [basic_storage](./basic_storage) | ObjectStorage + RelationalDbms with two databases; `mixed` spans AWS S3 and Azure PostgreSQL in one Live System. The single-file template |
| [basic_messaging](./basic_messaging) | A Broker with two MessagingEntity topics |
| [basic_mysql](./basic_mysql) | RelationalDbms on MySQL |
| [basic_big_data](./basic_big_data) | ComputeCluster + DataProcessingJob + MlExperiment + Datalake on Databricks |
| [basic_api_management](./basic_api_management) | One ApiGateway |
| [basic_container_platform](./basic_container_platform) | Network + ContainerPlatform + three Workloads. Atom mode: the blueprint brings its own network ([private cluster guide](./docs/private-cluster.md)) |
| [governed_network_container_platform](./governed_network_container_platform) | Molecule mode: a ContainerPlatform and a Workload placed in the environment's governed network |
| [app_with_identity](./app_with_identity) | ContainerPlatform + RelationalDbms + IdentityProvider, with links and typed operations |
| [basic_observability](./basic_observability) | Monitoring and tracing on a cluster |
| [basic_environment](./basic_environment) | Environment management: a management and an operational Environment, a cloud agent, a secret and a CI/CD profile, then a Live System |
| [basic_cicd](./basic_cicd) | The IaaS scaffold deployed from a CI/CD pipeline in `wait` mode |
| [basic_gpu_inference](./basic_gpu_inference) | A GPU VM self-hosting vLLM, a results bucket and an Unmanaged AI component |
| [basic_onprem_vmware](./basic_onprem_vmware) | vSphere port group, VLAN and two VMs |
| [basic_onprem_openshift](./basic_onprem_openshift) | NetworkPolicy, Workloads, Service, IP address pool, PersistentVolume and a KubeVirt VM |
| [basic_caas_data](./basic_caas_data) | AKS running self-hosted Kafka with a topic, and MinIO |
| [basic_caas_spark](./basic_caas_spark) | AKS running Spark on Kubernetes (cluster and job), MLflow and MinIO |
| [basic_caas_security](./basic_caas_security) | AKS running Keycloak behind a Traefik gateway, with one Workload |
| [fractalcloud_storage](./fractalcloud_storage) | Fractal Cloud managed Valkey, FerretDB, OpenSearch and MinIO object storage with a bucket, on an Aruba or WIIT KaaS cluster. Needs SDK 3.2.1 |
| [fractalcloud_messaging](./fractalcloud_messaging) | Fractal Cloud managed Kafka (with a topic) and Artemis (with a queue and a topic), on an Aruba or WIIT KaaS cluster. Needs SDK 3.2.1 |
| [fractalcloud_big_data](./fractalcloud_big_data) | Fractal Cloud managed datalake and Unity Catalog with a table, on an Aruba or WIIT KaaS cluster; Spark and MLflow behind `WITH_SPARK=true`, off by default because agent v0.1.0 refuses them. Needs SDK 3.2.1 |
| [basic_dns_email](./basic_dns_email) | An AWS Route 53 hosted zone and an SES email identity. Needs a domain you control |
| [aws_platform_m0](./aws_platform_m0) | Dark Fleet M0 AWS offers: `AwsVpcEndpoint`, `AwsKmsKey`, `AwsSecretsManagerSecret`, `AwsEcrRepository`, `AwsSqsQueue` (FIFO), `AwsLambda` (VPC, `ephemeralStorageMb`, SQS ESM), and `AwsApiGateway` |


Samples whose folders belong to other units of the rewrite (`app_with_identity`, `basic_container_platform`, `governed_network_container_platform`, `basic_observability`, `basic_environment`, and the remaining older samples) are listed by their current folder names; their providers below are as they are on main today.

### Provider matrix

A tick means `PROVIDER=<column>` is supported. Bold marks the default provider (`fractalSample.default`) in a cloud column; in the `other` column it is marked `(default)` when more than one name is listed. `npm run check` compares this table with every manifest.

| Sample | aws | azure | gcp | oci | hetzner | other |
|---|---|---|---|---|---|---|
| `basic_iaas` | ✓ | **✓** | ✓ | ✓ | ✓ | |
| `basic_load_balancer` | ✓ | **✓** | ✓ | | | |
| `basic_container_apps` | ✓ | **✓** | | | | |
| `basic_serverless` | | | | | | `azure-functions` (default) `aws-lambda` `gcp-functions` |
| `basic_storage` | ✓ | **✓** | ✓ | | | `mixed` |
| `basic_messaging` | ✓ | **✓** | ✓ | | | |
| `basic_mysql` | ✓ | | **✓** | | | `aruba` |
| `basic_big_data` | ✓ | **✓** | ✓ | | | |
| `basic_api_management` | ✓ | **✓** | ✓ | | | |
| `basic_container_platform` | ✓ | **✓** | ✓ | | | |
| `governed_network_container_platform` | ✓ | **✓** | ✓ | | | |
| `app_with_identity` | ✓ | **✓** | | | | `mixed` |
| `basic_observability` | | **✓** | | | | |
| `basic_environment` | | **✓** | | | | |
| `basic_cicd` | **✓** | | | | | |
| `basic_gpu_inference` | | | **✓** | | | |
| `basic_onprem_vmware` | | | | | | `vmware` |
| `basic_onprem_openshift` | | | | | | `openshift` |
| `basic_caas_data` | | | | | | `azure-aks` |
| `basic_caas_spark` | | | | | | `azure-aks` |
| `basic_caas_security` | | | | | | `azure-aks` |
| `fractalcloud_storage` | | | | | | `aruba` (default) `wiit` |
| `fractalcloud_messaging` | | | | | | `aruba` (default) `wiit` |
| `fractalcloud_big_data` | | | | | | `aruba` (default) `wiit` |
| `basic_dns_email` | | | | | | `aws-route53` |
| `aws_platform_m0` | **✓** | | | | | |

### Samples outside the weekly sweep

The platform team's weekly cloud sweep deploys every sample that is not marked `"sweep": false` in its `fractalSample` manifest, at real cost. The samples below are marked `"sweep": false`, so the default sweep skips them. The workflow cannot run them at all, because they list no `aws`, `azure` or `gcp` provider: a dispatch with `samples=` names them, but the provider walk only picks `azure`, `aws`, `gcp` (or a default among those), so they land in the skipped list (`::warning::Skipped (no aws/azure/gcp entrypoint)`), and a dispatch that names only these fails with `::error::No runnable samples`. **Run these samples locally** (`PROVIDER` unset for the default provider, or one of the listed names). The cluster-bound ones create a Kubernetes cluster (AKS, Aruba or WIIT KaaS; about ten minutes, billed); `basic_dns_email` needs a domain; `basic_serverless` needs a function package. The on-prem samples (`vmware`, `openshift`) are excluded by the workflow itself.

## Offer coverage

SDK 3.2.0 has 123 offers; 3.2.1 adds `ArubaKaas` and `WiitKaas`, which the table includes. Every offer is either used by a sample below or listed with its reason for having none. Rows for the in-flight samples follow the rewrite plan.

#### APIManagement

| Offer | Component | Sample |
|---|---|---|
| `Ambassador` | `ApiGateway` | [basic_observability](./basic_observability) |
| `AwsApiGateway` | `ApiGateway` | [aws_platform_m0](./aws_platform_m0) |
| `AwsCloudFront` | `ApiGateway` | [basic_api_management](./basic_api_management) |
| `AzureApiManagement` | `ApiGateway` | [basic_api_management](./basic_api_management) |
| `GcpApiGateway` | `ApiGateway` | [basic_api_management](./basic_api_management) |
| `Traefik` | `ApiGateway` | No sample, on purpose: deprecated in SDK 3.0.0; `TraefikGateway` replaces it. |
| `TraefikGateway` | `ApiGateway` | [basic_caas_security](./basic_caas_security) |

#### BigData

| Offer | Component | Sample |
|---|---|---|
| `AwsDatabricksCluster` | `ComputeCluster` | [basic_big_data](./basic_big_data) |
| `AzureDatabricksCluster` | `ComputeCluster` | [basic_big_data](./basic_big_data) |
| `CaaSSparkCluster` | `ComputeCluster` | [basic_caas_spark](./basic_caas_spark) |
| `FractalSparkCluster` | `ComputeCluster` | [fractalcloud_big_data](./fractalcloud_big_data) |
| `GcpDatabricksCluster` | `ComputeCluster` | [basic_big_data](./basic_big_data) |
| `FractalUnityCatalog` | `DataCatalog` | [fractalcloud_big_data](./fractalcloud_big_data) |
| `FractalUnityCatalogTable` | `DataCatalogTable` | [fractalcloud_big_data](./fractalcloud_big_data) |
| `AwsS3Datalake` | `Datalake` | [basic_big_data](./basic_big_data) |
| `AzureDatalake` | `Datalake` | [basic_big_data](./basic_big_data) |
| `FractalDatalake` | `Datalake` | [fractalcloud_big_data](./fractalcloud_big_data) |
| `GcpDatalake` | `Datalake` | [basic_big_data](./basic_big_data) |
| `AwsDatabricksJob` | `DataProcessingJob` | [basic_big_data](./basic_big_data) |
| `AzureDatabricksJob` | `DataProcessingJob` | [basic_big_data](./basic_big_data) |
| `CaaSSparkJob` | `DataProcessingJob` | [basic_caas_spark](./basic_caas_spark) |
| `FractalSparkJob` | `DataProcessingJob` | [fractalcloud_big_data](./fractalcloud_big_data) |
| `GcpDatabricksJob` | `DataProcessingJob` | [basic_big_data](./basic_big_data) |
| `AwsDatabricks` | `DistributedDataProcessing` | [basic_big_data](./basic_big_data) |
| `AzureDatabricks` | `DistributedDataProcessing` | [basic_big_data](./basic_big_data) |
| `FractalSparkPlatform` | `DistributedDataProcessing` | [fractalcloud_big_data](./fractalcloud_big_data) |
| `GcpDatabricks` | `DistributedDataProcessing` | [basic_big_data](./basic_big_data) |
| `AwsDatabricksMlflow` | `MlExperiment` | [basic_big_data](./basic_big_data) |
| `AzureDatabricksMlflow` | `MlExperiment` | [basic_big_data](./basic_big_data) |
| `CaaSMlflow` | `MlExperiment` | [basic_caas_spark](./basic_caas_spark) |
| `FractalMlflow` | `MlExperiment` | [fractalcloud_big_data](./fractalcloud_big_data) |
| `GcpDatabricksMlflow` | `MlExperiment` | [basic_big_data](./basic_big_data) |

#### CustomWorkloads

| Offer | Component | Sample |
|---|---|---|
| `AwsLambda` | `Function` | [aws_platform_m0](./aws_platform_m0), [basic_serverless](./basic_serverless) |
| `AzureFunction` | `Function` | [basic_serverless](./basic_serverless) |
| `GcpFunction` | `Function` | [basic_serverless](./basic_serverless) |
| `AzureContainerApp` | `Workload` | [basic_container_apps](./basic_container_apps) |
| `CloudRun` | `Workload` | [basic_container_platform](./basic_container_platform) |
| `EcsService` | `Workload` | [basic_container_apps](./basic_container_apps), [basic_container_platform](./basic_container_platform) |
| `K8sWorkload` | `Workload` | [basic_caas_security](./basic_caas_security), [basic_container_platform](./basic_container_platform), [governed_network_container_platform](./governed_network_container_platform) |
| `OpenshiftWorkload` | `Workload` | [basic_onprem_openshift](./basic_onprem_openshift) |

#### Messaging

| Offer | Component | Sample |
|---|---|---|
| `AwsMessaging` | `Broker` | [aws_platform_m0](./aws_platform_m0) |
| `AzureServiceBus` | `Broker` | [basic_messaging](./basic_messaging) |
| `FractalArtemis` | `Broker` | [fractalcloud_messaging](./fractalcloud_messaging) |
| `FractalKafka` | `Broker` | [fractalcloud_messaging](./fractalcloud_messaging) |
| `GcpPubSub` | `Broker` | [basic_messaging](./basic_messaging) |
| `Kafka` | `Broker` | [basic_caas_data](./basic_caas_data) |
| `AwsSesIdentity` | `EmailSender` | [basic_dns_email](./basic_dns_email) |
| `AwsSnsTopic` | `MessagingEntity` | [basic_messaging](./basic_messaging) |
| `AwsSqsQueue` | `MessagingEntity` | [aws_platform_m0](./aws_platform_m0), [basic_messaging](./basic_messaging) |
| `AzureServiceBusTopic` | `MessagingEntity` | [basic_messaging](./basic_messaging) |
| `FractalArtemisQueue` | `MessagingEntity` | [fractalcloud_messaging](./fractalcloud_messaging) |
| `FractalArtemisTopic` | `MessagingEntity` | [fractalcloud_messaging](./fractalcloud_messaging) |
| `FractalKafkaTopic` | `MessagingEntity` | [fractalcloud_messaging](./fractalcloud_messaging) |
| `GcpPubSubTopic` | `MessagingEntity` | [basic_messaging](./basic_messaging) |
| `KafkaTopic` | `MessagingEntity` | [basic_caas_data](./basic_caas_data) |

#### NetworkAndCompute

| Offer | Component | Sample |
|---|---|---|
| `ArubaKaas` | `ContainerPlatform` | [fractalcloud_big_data](./fractalcloud_big_data), [fractalcloud_messaging](./fractalcloud_messaging), [fractalcloud_storage](./fractalcloud_storage) |
| `WiitKaas` | `ContainerPlatform` | [fractalcloud_big_data](./fractalcloud_big_data), [fractalcloud_messaging](./fractalcloud_messaging), [fractalcloud_storage](./fractalcloud_storage) |
| `Aks` | `ContainerPlatform` | [app_with_identity](./app_with_identity), [basic_caas_data](./basic_caas_data), [basic_caas_security](./basic_caas_security), [basic_caas_spark](./basic_caas_spark), [basic_container_platform](./basic_container_platform), [basic_observability](./basic_observability), [governed_network_container_platform](./governed_network_container_platform) |
| `AzureContainerAppsEnvironment` | `ContainerPlatform` | [basic_container_apps](./basic_container_apps) |
| `EcsCluster` | `ContainerPlatform` | [basic_container_apps](./basic_container_apps) |
| `Eks` | `ContainerPlatform` | [app_with_identity](./app_with_identity), [basic_container_platform](./basic_container_platform), [governed_network_container_platform](./governed_network_container_platform) |
| `Gke` | `ContainerPlatform` | [basic_container_platform](./basic_container_platform), [governed_network_container_platform](./governed_network_container_platform) |
| `AwsRoute53HostedZone` | `DnsZone` | [basic_dns_email](./basic_dns_email) |
| `AwsLb` | `LoadBalancer` | [basic_load_balancer](./basic_load_balancer) |
| `AzureLb` | `LoadBalancer` | [basic_load_balancer](./basic_load_balancer) |
| `GcpGlb` | `LoadBalancer` | [basic_load_balancer](./basic_load_balancer) |
| `OpenshiftService` | `LoadBalancer` | [basic_onprem_openshift](./basic_onprem_openshift) |
| `AwsSecurityGroup` | `SecurityGroup` | [aws_platform_m0](./aws_platform_m0), [basic_cicd](./basic_cicd), [basic_container_platform](./basic_container_platform), [basic_iaas](./basic_iaas), [basic_load_balancer](./basic_load_balancer) |
| `AzureNsg` | `SecurityGroup` | [basic_container_platform](./basic_container_platform), [basic_iaas](./basic_iaas), [basic_load_balancer](./basic_load_balancer) |
| `GcpFirewall` | `SecurityGroup` | [basic_container_platform](./basic_container_platform), [basic_gpu_inference](./basic_gpu_inference), [basic_iaas](./basic_iaas), [basic_load_balancer](./basic_load_balancer) |
| `HetznerFirewall` | `SecurityGroup` | [basic_iaas](./basic_iaas) |
| `OciSecurityList` | `SecurityGroup` | [basic_iaas](./basic_iaas) |
| `OpenshiftSecurityGroup` | `SecurityGroup` | [basic_onprem_openshift](./basic_onprem_openshift) |
| `AwsSubnet` | `Subnet` | [aws_platform_m0](./aws_platform_m0), [basic_cicd](./basic_cicd), [basic_container_platform](./basic_container_platform), [basic_iaas](./basic_iaas), [basic_load_balancer](./basic_load_balancer) |
| `AzureSubnet` | `Subnet` | [basic_caas_data](./basic_caas_data), [basic_caas_security](./basic_caas_security), [basic_caas_spark](./basic_caas_spark), [basic_container_platform](./basic_container_platform), [basic_iaas](./basic_iaas), [basic_load_balancer](./basic_load_balancer), [basic_observability](./basic_observability) |
| `GcpSubnet` | `Subnet` | [basic_container_platform](./basic_container_platform), [basic_gpu_inference](./basic_gpu_inference), [basic_iaas](./basic_iaas), [basic_load_balancer](./basic_load_balancer) |
| `HetznerSubnet` | `Subnet` | [basic_iaas](./basic_iaas) |
| `OciSubnet` | `Subnet` | [basic_iaas](./basic_iaas) |
| `OpenshiftIpAddressPool` | `Subnet` | [basic_onprem_openshift](./basic_onprem_openshift) |
| `VsphereVlan` | `Subnet` | [basic_onprem_vmware](./basic_onprem_vmware) |
| `AzureVm` | `VirtualMachine` | [basic_iaas](./basic_iaas), [basic_load_balancer](./basic_load_balancer) |
| `Ec2Instance` | `VirtualMachine` | [basic_cicd](./basic_cicd), [basic_iaas](./basic_iaas), [basic_load_balancer](./basic_load_balancer) |
| `GcpVm` | `VirtualMachine` | [basic_gpu_inference](./basic_gpu_inference), [basic_iaas](./basic_iaas), [basic_load_balancer](./basic_load_balancer) |
| `HetznerServer` | `VirtualMachine` | [basic_iaas](./basic_iaas) |
| `OciInstance` | `VirtualMachine` | [basic_iaas](./basic_iaas) |
| `OpenshiftVm` | `VirtualMachine` | [basic_onprem_openshift](./basic_onprem_openshift) |
| `VsphereVm` | `VirtualMachine` | [basic_onprem_vmware](./basic_onprem_vmware) |
| `AwsVpc` | `VirtualNetwork` | [aws_platform_m0](./aws_platform_m0), [basic_cicd](./basic_cicd), [basic_container_platform](./basic_container_platform), [basic_iaas](./basic_iaas), [basic_load_balancer](./basic_load_balancer) |
| `AwsVpcEndpoint` | `VpcEndpoint` | [aws_platform_m0](./aws_platform_m0) |
| `AzureVnet` | `VirtualNetwork` | [basic_caas_data](./basic_caas_data), [basic_caas_security](./basic_caas_security), [basic_caas_spark](./basic_caas_spark), [basic_container_platform](./basic_container_platform), [basic_iaas](./basic_iaas), [basic_load_balancer](./basic_load_balancer), [basic_observability](./basic_observability) |
| `GcpVpc` | `VirtualNetwork` | [basic_container_platform](./basic_container_platform), [basic_gpu_inference](./basic_gpu_inference), [basic_iaas](./basic_iaas), [basic_load_balancer](./basic_load_balancer) |
| `HetznerNetwork` | `VirtualNetwork` | [basic_iaas](./basic_iaas) |
| `OciVcn` | `VirtualNetwork` | [basic_iaas](./basic_iaas) |
| `VspherePortGroup` | `VirtualNetwork` | [basic_onprem_vmware](./basic_onprem_vmware) |

#### Observability

| Offer | Component | Sample |
|---|---|---|
| `GrafanaLoki` | `Logging` | [basic_observability](./basic_observability) |
| `GrafanaAlloy` | `LogShipper` | [basic_observability](./basic_observability) |
| `KubePrometheusStack` | `Monitoring` | [basic_observability](./basic_observability) |
| `Prometheus` | `Monitoring` | [basic_observability](./basic_observability) (deprecated since 3.0.0; its rewrite drops it) |
| `SqsExporter` | `Monitoring` | No sample, on purpose: it needs an EKS cluster and an SQS queue to scrape and adds little beside `basic_observability`. |
| `GrafanaTempo` | `Tracing` | [basic_observability](./basic_observability) |
| `Jaeger` | `Tracing` | [basic_observability](./basic_observability) (deprecated since 3.0.0; its rewrite drops it) |
| `Grafana` | `Visualization` | [basic_observability](./basic_observability) |

#### Security

| Offer | Component | Sample |
|---|---|---|
| `AwsKmsKey` | `EncryptionKey` | [aws_platform_m0](./aws_platform_m0) |
| `AwsSecretsManagerSecret` | `SecretStore` | [aws_platform_m0](./aws_platform_m0) |
| `Cognito` | `IdentityProvider` | [app_with_identity](./app_with_identity) |
| `EntraExternalId` | `IdentityProvider` | [app_with_identity](./app_with_identity) |
| `Keycloak` | `IdentityProvider` | [basic_caas_security](./basic_caas_security) |
| `Ocelot` | `ServiceMesh` | No sample, on purpose: deprecated in SDK 3.0.0; `TraefikGateway` and `Keycloak` replace it. |

#### Storage

| Offer | Component | Sample |
|---|---|---|
| `AwsEcrRepository` | `ContainerRegistry` | [aws_platform_m0](./aws_platform_m0) |
| `FractalFerretDb` | `DocumentDbms` | [fractalcloud_storage](./fractalcloud_storage) |
| `FractalValkey` | `KeyValueDbms` | [fractalcloud_storage](./fractalcloud_storage) |
| `AwsS3` | `ObjectStorage` | [basic_storage](./basic_storage) |
| `AzureBlob` | `ObjectStorage` | [basic_environment](./basic_environment), [basic_storage](./basic_storage) |
| `FractalObjectStorage` | `ObjectStorage` | [fractalcloud_storage](./fractalcloud_storage) |
| `FractalObjectStorageBucket` | `ObjectStorage` | [fractalcloud_storage](./fractalcloud_storage) |
| `GcsBucket` | `ObjectStorage` | [basic_gpu_inference](./basic_gpu_inference), [basic_storage](./basic_storage) |
| `MinIO` | `ObjectStorage` | [basic_caas_data](./basic_caas_data), [basic_caas_spark](./basic_caas_spark) |
| `OpenshiftPersistentVolume` | `ObjectStorage` | [basic_onprem_openshift](./basic_onprem_openshift) |
| `AwsRdsMySqlDatabase` | `RelationalDatabase` | [basic_mysql](./basic_mysql) |
| `AwsRdsPostgresDatabase` | `RelationalDatabase` | [basic_storage](./basic_storage) |
| `AzurePostgresDatabase` | `RelationalDatabase` | [basic_storage](./basic_storage) |
| `GcpPostgresDatabase` | `RelationalDatabase` | [basic_storage](./basic_storage) |
| `ArubaMySqlDbms` | `RelationalDbms` | [basic_mysql](./basic_mysql) |
| `AwsRdsMySqlDbms` | `RelationalDbms` | [basic_mysql](./basic_mysql) |
| `AwsRdsPostgresDbms` | `RelationalDbms` | [app_with_identity](./app_with_identity) |
| `AzurePostgresDbms` | `RelationalDbms` | [app_with_identity](./app_with_identity), [basic_storage](./basic_storage) |
| `GcpMySqlDbms` | `RelationalDbms` | [basic_mysql](./basic_mysql) |
| `GcpPostgresDbms` | `RelationalDbms` | [basic_storage](./basic_storage) |
| `FractalOpenSearch` | `Search` | [fractalcloud_storage](./fractalcloud_storage) |
| `StorageOpenSearch` | `Search` | [basic_observability](./basic_observability) |

#### Unmanaged

| Offer | Component | Sample |
|---|---|---|
| `UnmanagedAi` | `Unmanaged` | [basic_gpu_inference](./basic_gpu_inference) |

`Prometheus` and `Jaeger` stay in `basic_observability` only until its rewrite lands.
