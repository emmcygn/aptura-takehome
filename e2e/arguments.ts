import { RunnerError } from './runtime.js';
export function parseArgs(input: readonly string[]) {
  const args: string[] = [];
  const specs: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < input.length; index++) {
    const arg = input[index]!;
    if (/^e2e\/(?:[\w-]+\/)*[\w.-]+\.spec\.ts$/.test(arg)) {
      specs.push(arg);
      args.push('/' + arg.replaceAll('.', '\\.') + '$');
      continue;
    }
    const [option, inline] = arg.split(/=(.*)/s, 2);
    if (option === undefined || seen.has(option)) {
      throw new RunnerError('Invalid E2E argument: duplicate option');
    }
    seen.add(option);
    if (option === '--grep' || option === '--retries') {
      const value = inline ?? input[++index];
      if (!value || value.startsWith('-') || (option === '--retries' && !/^\d{1,2}$/.test(value))) {
        throw new RunnerError(`Invalid E2E argument: ${option} requires a value`);
      }
      if (option === '--grep') {
        try {
          new RegExp(value);
        } catch {
          throw new RunnerError('Invalid E2E argument: --grep requires a regular expression');
        }
      }
      args.push(`${option}=${value}`);
    } else if (arg === '--list' || arg === '--headed') {
      args.push(arg);
    } else if (arg !== '--chrome') {
      throw new RunnerError(
        'Unsupported E2E argument. Use e2e/*.spec.ts, --chrome, --grep, --retries, --headed or --list.',
      );
    }
  }
  return { chrome: seen.has('--chrome'), list: seen.has('--list'), specs, args };
}
