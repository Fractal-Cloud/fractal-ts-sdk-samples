import {GcpFirewall, GcpSubnet, GcpVm, GcpVpc} from '@fractal_cloud/sdk/model';
import {Target} from '../target';

export const gcp = {
  // A custom-mode GCP VPC has no address range of its own: its subnets carry
  // the ranges. Building a Live System refuses a guardrail its offer cannot
  // enforce, so the GCP Fractal is authored without the network range. It is a
  // Fractal of its own; the subnet range stays locked.
  posture: {id: 'basic-iaas-gcp', lockNetworkCidr: false},
  select: {
    'acme-iaas-network': GcpVpc({}),
    'public-subnet': GcpSubnet({}),
    'web-sg': GcpFirewall({}),
    'api-server': GcpVm({machineType: 'e2-micro'}),
    'web-server': GcpVm({machineType: 'e2-micro'}),
  },
} satisfies Target;
