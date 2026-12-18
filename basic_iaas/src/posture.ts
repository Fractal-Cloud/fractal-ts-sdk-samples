/**
 * The guardrails that depend on the target's offers. Building a Live System
 * refuses a guardrail its selected offer cannot enforce, so the architect locks
 * only what the target honors. A posture is its own Fractal (its own id): one
 * blueprint id must not stand for two different sets of guardrails.
 */
export type Posture = {
  /** The Fractal id of this posture. */
  id: string;
  /**
   * Lock the network's address space. A custom-mode GCP VPC has none (its
   * subnets carry the ranges), so the GCP posture leaves it unset.
   */
  lockNetworkCidr: boolean;
};
