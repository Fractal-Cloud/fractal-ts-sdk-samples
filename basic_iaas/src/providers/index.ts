import {aws} from './aws';
import {azure} from './azure';
import {gcp} from './gcp';
import {hetzner} from './hetzner';
import {oci} from './oci';

/** Every supported provider and its target. Add a cloud here and in its own file. */
export const targets = {azure, aws, gcp, oci, hetzner};

export type Provider = keyof typeof targets;

export const PROVIDERS = Object.keys(targets) as Provider[];
