import { spawn } from 'node:child_process';

const isWindows = process.platform === 'win32';
const pnpmCmd = isWindows ? 'pnpm.cmd' : 'pnpm';

const children = new Set();
let shuttingDown = false;

function spawnService(name, args) {
  const child = spawn(pnpmCmd, args, {
    stdio: 'inherit',
    env: process.env,
    shell: isWindows,
  });

  children.add(child);

  child.on('exit', (code, signal) => {
    children.delete(child);
    if (!shuttingDown) {
      shuttingDown = true;
      console.log(
        `[dev-runtime] ${name} exited (code=${code}, signal=${signal}); stopping remaining services...`,
      );
      stopAll(code ?? 0);
    }
  });

  return child;
}

function stopAll(exitCode = 0) {
  for (const child of children) {
    try {
      if (isWindows && child.pid) {
        spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
      } else {
        child.kill('SIGTERM');
      }
    } catch {
      // Best-effort child termination
    }
  }
  process.exitCode = exitCode;
}

process.once('SIGINT', () => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\n[dev-runtime] Received SIGINT; shutting down development services...');
  stopAll(0);
});

process.once('SIGTERM', () => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\n[dev-runtime] Received SIGTERM; shutting down development services...');
  stopAll(0);
});

spawnService('control-plane', ['--filter', '@nexusos/control-plane', 'run', 'dev']);
spawnService('web-dashboard', ['--filter', '@nexusos/web-dashboard', 'run', 'dev']);
