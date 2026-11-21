/**
 * cli/prism.ts - the `prism` command-line tool: argument parsing, connection settings, dispatch.
 *
 * Connection settings, highest priority first: flags (--url --key --env), environment variables
 * (PRISM_URL, PRISM_KEY, PRISM_ENV), then .prism-cli.json, which `prism seed` writes so the
 * other commands work right after seeding.
 *
 * Run with `npm run prism -- <command> [options]`, or `npm link` for a global `prism`.
 */
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { commands } from './commands';

export interface CliContext {
  url: string;
  key: string;
  envId: number | null;
  serverKey?: string;
  positionals: string[];
  opts: Record<string, string | boolean | undefined>;
  api: <T = unknown>(method: string, path: string, body?: unknown) => Promise<T>;
  env: () => number;
}

export const SETTINGS_FILE = '.prism-cli.json';

const HELP = `prism - feature flags and experiments

usage: npm run prism -- <command> [args] [--options]

  seed [--users N]                       create a demo project, flags, experiments, and traffic
  flags list | get <key> | create <key> | enable <key> | disable <key>
  flags rollout <key> <percent> | kill <key> | unkill <key> | versions | rollback <version>
  flags draft <key> --rollout <percent>  create an UNPUBLISHED draft (use with simulate)
  drafts list | submit <id> | approve <id> | reject <id>
  experiments list | start <key> | stop <key>
  results <experiment> [--refresh]       experiment report (SRM, peeking guard, tests)
  why --flag F --user U [--at ISO] [--attrs JSON]    time-travel evaluation with reason trail
  timeline --flag F --user U [--attrs JSON]          every change of U's variant over history
  simulate --flag F --draft ID [--sample N]          what-if a draft on recent real users
  impact --flag F                        dependency graph (prerequisites, segments, experiments)
  audit report                           SDK drift audit
  interactions [--min-cell N]            overlapping-experiment interaction detector
  power --baseline 0.1 --mde 0.05 [--variants 2] [--daily N]
  bench                                  run the benchmark suite (scripts/bench.ts)

options: --url --key --env --json (raw JSON output)`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    strict: false,
    options: {
      url: { type: 'string' },
      key: { type: 'string' },
      env: { type: 'string' },
      json: { type: 'boolean' },
      flag: { type: 'string' },
      user: { type: 'string' },
      at: { type: 'string' },
      attrs: { type: 'string' },
      draft: { type: 'string' },
      sample: { type: 'string' },
      rollout: { type: 'string' },
      users: { type: 'string' },
      refresh: { type: 'boolean' },
      baseline: { type: 'string' },
      mde: { type: 'string' },
      variants: { type: 'string' },
      daily: { type: 'string' },
      'min-cell': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, ...rest] = positionals;
  if (!command || values.help || command === 'help') {
    console.log(HELP);
    return;
  }
  const saved = fs.existsSync(SETTINGS_FILE) ? JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) : {};
  const url = String(values.url ?? process.env.PRISM_URL ?? saved.url ?? 'http://localhost:4000');
  const key = String(values.key ?? process.env.PRISM_KEY ?? saved.adminKey ?? 'prism-root-dev-key');
  const envRaw = values.env ?? process.env.PRISM_ENV ?? saved.envId;
  const ctx: CliContext = {
    url,
    key,
    envId: envRaw === undefined ? null : Number(envRaw),
    serverKey: saved.serverKey,
    positionals: rest,
    opts: values as CliContext['opts'],
    api: async <T>(method: string, path: string, body?: unknown): Promise<T> => {
      const res = await fetch(url + path, {
        method,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
          'x-prism-actor': process.env.PRISM_ACTOR ?? 'cli',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      const data = text ? JSON.parse(text) : null;
      if (!res.ok) throw new Error(`${res.status} ${data?.error?.code ?? ''}: ${data?.error?.message ?? text}`);
      return data as T;
    },
    env: () => {
      if (ctx.envId === null || Number.isNaN(ctx.envId))
        throw new Error('no environment: pass --env <id>, set PRISM_ENV, or run `prism seed`');
      return ctx.envId;
    },
  };
  const handler = commands[command];
  if (!handler) {
    console.error(`unknown command "${command}"\n\n${HELP}`);
    process.exitCode = 1;
    return;
  }
  const output = await handler(ctx);
  if (output !== undefined) console.log(typeof output === 'string' ? output : JSON.stringify(output, null, 2));
}

main().catch((err) => {
  const msg = (err as Error).message;
  console.error(
    msg.includes('fetch failed') ? 'cannot reach the Prism server - is `npm run dev` running?' : `error: ${msg}`,
  );
  process.exitCode = 1;
});
