process.env.FUNCTIONS_DISCOVERY_TIMEOUT = '120';
require('./clean-next-cache.js');
const { spawnSync } = require('child_process');

const extraArgs = process.argv.slice(2);
const hasProjectFlag = extraArgs.some(
  (arg) => arg === '--project' || arg === '-P' || arg.startsWith('--project=')
);

const deployArgs = [
  'firebase',
  'deploy',
  '--only',
  'hosting:main-site',
  ...(hasProjectFlag ? [] : ['--project', 'production']),
  '--non-interactive',
  ...extraArgs,
];

const result = spawnSync('npx', deployArgs, {
  stdio: 'inherit',
  shell: true,
  env: { ...process.env, FUNCTIONS_DISCOVERY_TIMEOUT: '120' }
});

process.exit(result.status || 0);
