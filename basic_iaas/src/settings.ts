/** Reading and validating the environment, before any network call. */

export function isDryRun(): boolean {
  return process.env['DRY_RUN'] === '1';
}

export function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set.`);
  }
  return value;
}

/** The owner id: required for a real run, optional (empty) for a DRY_RUN. */
export function readOwnerId(): string {
  return isDryRun() ? (process.env['OWNER_ID'] ?? '') : required('OWNER_ID');
}

export function readDeployMode(): 'wait' | 'fire-and-forget' {
  const mode = process.env['DEPLOY_MODE'] ?? 'wait';
  if (mode !== 'wait' && mode !== 'fire-and-forget') {
    throw new Error(
      `DEPLOY_MODE must be wait or fire-and-forget, got '${mode}'.`,
    );
  }
  return mode;
}
