#!/usr/bin/env node
import { runDryRun } from '../image/selfhosted/dry-run.ts';

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && !['--test-error', '--hang'].includes(args[0]))) {
  console.error('Aufruf: node --experimental-strip-types scripts/runpod-dry-run.ts [--test-error | --hang]');
  process.exit(2);
}
const result = await runDryRun(args[0] === '--test-error' ? 'test_error' : args[0] === '--hang' ? 'timeout' : 'ok');
console.log(JSON.stringify(result, null, 2));
process.exitCode = result.state.outcome === 'ok' ? 0 : 1;
