import {
  AzureNsg,
  AzureSubnet,
  AzureVm,
  AzureVnet,
} from '@fractal_cloud/sdk/model';
import {DEFAULT_POSTURE} from '../fractal';
import {Target} from '../target';

// Burstable, AMD, v2 generation. Standard_B1s is v1, on the standardBSFamily
// quota family Azure has deprecated: it refuses any increase with
// DeprecatedQuotaType, so that family is permanently capped at 10 vCPU. Bsv2
// has no 1-vCPU size, so this is 2 vCPU / 1 GiB, the memory B1s gave. Not the
// `p` (Arm) line, cheaper still but needing an arm64 image.
const vm = {
  vmSize: 'Standard_B2ats_v2',
  imageId: 'Canonical:ubuntu-24_04-lts:server:latest',
};

export const azure = {
  posture: DEFAULT_POSTURE,
  select: {
    'acme-iaas-network': AzureVnet({}),
    'public-subnet': AzureSubnet({}),
    'web-sg': AzureNsg({region: 'westeurope', resourceGroup: 'rg-iaas'}),
    'api-server': AzureVm(vm),
    'web-server': AzureVm(vm),
  },
} satisfies Target;
