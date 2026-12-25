import { availableParallelism } from 'node:os';

export function capLocalReleaseWorkers(argv, parallelism = availableParallelism()) {
  const args = [];
  let maxWorkers = Math.min(4, parallelism);
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--') {
      args.push(...argv.slice(index));
      break;
    }
    const option = arg.match(/^--max(?:Workers|-workers)(?:=(.*))?$/);
    if (!option) {
      args.push(arg);
      continue;
    }
    const value = option[1] ?? argv[++index];
    if (!/^[0-9]+%?$/.test(value ?? '') || Number.parseInt(value, 10) < 1) {
      throw new Error('--maxWorkers requires a positive integer or percentage.');
    }
    const workers = value.endsWith('%')
      ? Math.max(1, Math.round(Number.parseInt(value, 10) / 100 * parallelism))
      : Number(value);
    maxWorkers = Math.min(maxWorkers, workers);
  }
  return { args: [`--maxWorkers=${maxWorkers}`, ...args], maxWorkers };
}
