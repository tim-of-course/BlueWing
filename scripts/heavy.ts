import { blockedExitCode, printResourceStatus, runGuarded } from './resources';

try {
  if (process.argv[2] === '--check') await printResourceStatus();
  else {
    const args = process.argv.slice(2);
    if (args[0] === '--') args.shift();
    process.exitCode = await runGuarded(args, {
      waitSeconds: Number(process.env.BLUEWING_HEAVY_WAIT_SECONDS ?? 0),
    });
  }
} catch (error) {
  console.error(
    `[resource guard] ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = blockedExitCode;
}
