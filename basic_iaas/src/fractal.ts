/**
 * fractal.ts: the ARCHITECT (CCoE) authors this ONCE.
 *
 * This is a vendor-AGNOSTIC Fractal: the blueprint references only abstract
 * Components (VirtualNetwork, Subnet, SecurityGroup, VirtualMachine). It NEVER
 * names a vendor or an offer; those are chosen later, per component, in
 * providers/<cloud>.ts. Add a vendor to the catalog tomorrow and this Fractal
 * supports it unchanged.
 *
 * What lives here:
 *   - STRUCTURE: which Components exist, their DEPENDENCIES (`.dependsOn`) and
 *     their LINKS (`bp.link`). The blueprint owns ALL structure.
 *   - GUARDRAILS: infra parameters the architect locks at design time through
 *     each Component's `.withXxx()` setter (CIDR blocks, ingress rules). A
 *     consuming developer cannot override them.
 *
 * What does NOT live here:
 *   - OPERATIONS: application-level verbs. This IaaS pattern has none, so
 *     `operations` is omitted.
 *   - VENDOR PARAMETERS (instance type, VM size, machine type, shape, ...): these
 *     are offer config, given at selection time in providers/<cloud>.ts.
 */
import {
  createFractal,
  Subnet,
  SecurityGroup,
  VirtualMachine,
  VirtualNetwork,
} from '@fractal_cloud/sdk/model';
import {Posture} from './posture';

/** The posture every provider uses unless its offers cannot honor a guardrail. */
export const DEFAULT_POSTURE: Posture = {
  id: 'basic-iaas',
  lockNetworkCidr: true,
};

/**
 * Author the "basic IaaS" Fractal: a virtual network with a public subnet, a
 * web-facing security group, and two VMs (an api server behind a web server).
 * The result is immutable: `.specialize()` never mutates it.
 */
export function authorFractal(posture: Posture, ownerId: string) {
  return createFractal({
    id: posture.id,
    version: {major: 1, minor: 1, patch: 0},
    description:
      'Governed IaaS: a virtual network, subnet, security group + VMs.',
    boundedContextId: {
      ownerType: 'Personal',
      ownerId,
      name: process.env['BC_NAME'] ?? 'wizard',
    },
    blueprint: bp => {
      // Two things are locked down here, for two different reasons.
      //
      // The id is NOT cosmetic: the AWS agent names the VPC after the component
      // id. Ownership is resolved from resource tags, so a shared id does not
      // merge two samples' VPCs, but a generic id such as 'main-network' is
      // still a trap. Keep it specific to this sample.
      //
      // The address space must stay clear of whatever networking the target
      // environment already has. Low 10.0.x ranges are commonly in use. Each
      // sample owns one /16 from 10.180.0.0/16 up and keeps its subnets inside
      // it. Do not tidy either back to a generic value.
      const vnet = VirtualNetwork({
        id: 'acme-iaas-network',
        displayName: 'Main Network',
      });
      const network = bp.add(
        posture.lockNetworkCidr
          ? vnet.withCidrBlock('10.182.0.0/16') // guardrail: fixed address space
          : vnet,
      );

      // Public subnet: carved from the network's CIDR, so it depends on it.
      const subnet = bp.add(
        Subnet({id: 'public-subnet', displayName: 'Public Subnet'})
          .withCidrBlock('10.182.1.0/24') // guardrail: subnet range
          .dependsOn(network),
      );

      // Web security group: inbound SSH (22) for admin and HTTP (80) for
      // serving. Depends on the network.
      const securityGroup = bp.add(
        SecurityGroup({id: 'web-sg', displayName: 'Web Security Group'})
          .withIngressRules([
            {fromPort: 22, toPort: 22, sourceCidr: '0.0.0.0/0'},
            {fromPort: 80, toPort: 80, sourceCidr: '0.0.0.0/0'},
          ])
          .dependsOn(network),
      );

      // Two VMs in the subnet (each depends on it).
      const apiServer = bp.add(
        VirtualMachine({id: 'api-server', displayName: 'API Server'}).dependsOn(
          subnet,
        ),
      );
      const webServer = bp.add(
        VirtualMachine({id: 'web-server', displayName: 'Web Server'}).dependsOn(
          subnet,
        ),
      );

      // Links are runtime relationships, distinct from dependencies.
      // Membership links (no settings): each VM joins the security group.
      bp.link(apiServer, securityGroup);
      bp.link(webServer, securityGroup);
      // Traffic-rule link (with settings): the web server may reach the api
      // server on 8080/tcp. The agent derives the managed security-group rules
      // from these settings, so no per-provider rule configuration is needed.
      bp.link(webServer, apiServer, {
        fromPort: 8080,
        toPort: 8080,
        protocol: 'tcp',
      });

      return {network, subnet, securityGroup, apiServer, webServer};
    },
  });
}
