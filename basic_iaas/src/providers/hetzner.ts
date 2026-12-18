import {
  HetznerFirewall,
  HetznerNetwork,
  HetznerServer,
  HetznerSubnet,
} from '@fractal_cloud/sdk/model';
import {DEFAULT_POSTURE} from '../fractal';
import {Target} from '../target';

export const hetzner = {
  posture: DEFAULT_POSTURE,
  select: {
    'acme-iaas-network': HetznerNetwork({}),
    'public-subnet': HetznerSubnet({}),
    'web-sg': HetznerFirewall({}),
    'api-server': HetznerServer({serverType: 'cx22'}),
    'web-server': HetznerServer({serverType: 'cx22'}),
  },
} satisfies Target;
