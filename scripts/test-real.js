'use strict';
// Runs the whole Jest suite against REAL Redis + Postgres (throwaway containers, data in RAM).
const { spawnSync } = require('child_process');
const run = (cmd, args, env = {}) =>
  spawnSync(cmd, args, { stdio: 'inherit', shell: true, env: { ...process.env, ...env } }).status;

const compose = ['compose', '-f', 'docker-compose.test.yml', '-p', 'flashtest'];
if (run('docker', [...compose, 'up', '-d', '--wait']) !== 0) process.exit(1);
const code = run('npx', ['jest', '--runInBand', '--forceExit'], { REAL_INFRA: '1' });
run('docker', [...compose, 'down', '-v']);
process.exit(code);
