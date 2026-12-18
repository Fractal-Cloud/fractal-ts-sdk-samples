import {
  OciInstance,
  OciSecurityList,
  OciSubnet,
  OciVcn,
} from '@fractal_cloud/sdk/model';
import {DEFAULT_POSTURE} from '../fractal';
import {Target} from '../target';

export const oci = {
  posture: DEFAULT_POSTURE,
  // A real run needs the compartment; DRY_RUN does not (src/index.ts checks).
  requiredEnv: ['OCI_COMPARTMENT_ID'],
  select: {
    'acme-iaas-network': OciVcn({}),
    'public-subnet': OciSubnet({}),
    // The security list lives in a compartment: OCI_COMPARTMENT_ID is the OCID.
    'web-sg': OciSecurityList({
      compartmentId: process.env['OCI_COMPARTMENT_ID'] ?? '',
    }),
    'api-server': OciInstance({shape: 'VM.Standard.E4.Flex'}),
    'web-server': OciInstance({shape: 'VM.Standard.E4.Flex'}),
  },
} satisfies Target;
