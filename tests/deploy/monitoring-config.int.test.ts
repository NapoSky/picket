import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { composeImages } from '@picket/testing';

const execute = promisify(execFile);

describe('production monitoring configurations', () => {
  const images = composeImages();
  it('keeps the existing database volume unless a fresh upgrade volume is explicitly selected', async () => {
    const render = async (volume: string) => {
      const { stdout } = await execute('docker', [
        'compose', '--file', resolve('deploy/compose.yml'), '--env-file', '/dev/null', 'config', '--format', 'json',
      ], { env: { ...process.env, COMPOSE_PROJECT_NAME: 'picket-upgrade-test', POSTGRES_DATA_VOLUME: volume,
        PICKET_IMAGE: 'picket:local-test', PICKET_HOST: 'picket.test.invalid',
        DISCORD_APPLICATION_ID: '900000000000000001', DISCORD_PUBLIC_KEY: '0'.repeat(64),
      } });
      return JSON.parse(stdout) as { volumes: { pgdata: { name: string } } };
    };
    expect((await render('')).volumes.pgdata.name).toBe('picket-upgrade-test_pgdata');
    expect((await render('picket-upgrade-test_pgdata19')).volumes.pgdata.name).toBe('picket-upgrade-test_pgdata19');
  });

  it('validates Prometheus expressions and simulated outages, rollouts, low traffic and backup absence', async () => {
    const mounted = ['--rm', '-v', `${resolve('deploy/monitoring')}:/etc/prometheus:ro`,
      '-v', `${resolve('tests/deploy/monitoring-alerts.yml')}:/tests/alerts.yml:ro`,
      '--entrypoint', 'promtool', images.prometheus!];
    await execute('docker', ['run', ...mounted, 'check', 'config', '/etc/prometheus/prometheus.yml']);
    const result = await execute('docker', ['run', ...mounted, 'test', 'rules', '/tests/alerts.yml']);
    expect(result.stdout).toContain('SUCCESS');
  }, 120_000);

  it('validates Loki retention and the Alloy pipeline using their official binaries', async () => {
    await execute('docker', ['run', '--rm', '-v', `${resolve('deploy/monitoring/loki.yml')}:/config.yml:ro`,
      images.loki!, '-config.file=/config.yml', '-verify-config=true']);
    await execute('docker', ['run', '--rm', '-v', `${resolve('deploy/monitoring/config.alloy')}:/config.alloy:ro`,
      images.alloy!, 'validate', '/config.alloy']);
  }, 120_000);
});
