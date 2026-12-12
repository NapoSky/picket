import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

/** Use the images actually deployed, including services behind optional profiles. No secrets are interpolated. */
export function composeImages(): Record<string, string> {
  const config = JSON.parse(execFileSync('docker', [
    'compose', '--file', resolve('deploy/compose.yml'), '--env-file', '/dev/null',
    '--profile', '*', 'config', '--no-interpolate', '--format', 'json',
  ], { encoding: 'utf8' })) as { services: Record<string, { image: string }> };
  return Object.fromEntries(Object.entries(config.services).map(([name, service]) => [name, service.image]));
}
