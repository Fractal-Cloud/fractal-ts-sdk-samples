import {
  AwsSecurityGroup,
  AwsSubnet,
  AwsVpc,
  Ec2Instance,
} from '@fractal_cloud/sdk/model';
import {DEFAULT_POSTURE} from '../fractal';
import {Target} from '../target';

export const aws = {
  posture: DEFAULT_POSTURE,
  select: {
    'acme-iaas-network': AwsVpc({}),
    'public-subnet': AwsSubnet({}),
    'web-sg': AwsSecurityGroup({}),
    'api-server': Ec2Instance({instanceType: 't3.micro'}),
    'web-server': Ec2Instance({instanceType: 't3.micro'}),
  },
} satisfies Target;
