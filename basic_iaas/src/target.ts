import {Posture} from './posture';

/**
 * What a provider file contributes: the guardrail posture its offers can
 * honor, one Offer per blueprint component id, and the environment variables a
 * real (non-DRY_RUN) run needs beyond the common ones.
 */
export type Target = {
  posture: Posture;
  /**
   * Typed loosely here; the compiler checks the map against the blueprint's
   * component slots where it is passed to `toLiveSystem` (src/index.ts), not in
   * the provider file.
   */
  select: object;
  requiredEnv?: readonly string[];
};
