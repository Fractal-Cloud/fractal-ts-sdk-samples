import {createFractalCloudClient, LiveSystem} from '@fractal_cloud/sdk/model';
import {authorFractal} from './fractal';
import {isDryRun, required} from './settings';

/**
 * The shared run, identical for every provider: print the hand-off line,
 * stop there on DRY_RUN, otherwise register the blueprint and deploy. The deploy
 * mode is validated by the caller before this runs.
 */
export async function deploy(
  fractal: ReturnType<typeof authorFractal>,
  liveSystem: LiveSystem,
  mode: 'wait' | 'fire-and-forget',
): Promise<void> {
  const bc = liveSystem.boundedContext;
  console.log(
    'LIVE_SYSTEM_ID=' +
      [
        bc.ownerType ?? 'Personal',
        bc.ownerId ?? '',
        bc.name ?? '',
        liveSystem.name,
      ].join('/'),
  );

  if (isDryRun()) {
    for (const component of liveSystem.components) {
      console.log(`COMPONENT ${component.type} ${component.id}`);
    }
    return;
  }

  const cloud = createFractalCloudClient({
    clientId: required('SERVICE_ACCOUNT_ID'),
    clientSecret: required('SERVICE_ACCOUNT_SECRET'),
  });
  // A blueprint and a Live System are different entities: register the
  // reusable blueprint first; the API rejects a Live System whose Fractal is
  // not registered.
  await cloud.blueprints.create(fractal);
  await cloud.liveSystems.deploy(liveSystem, {mode});
}
