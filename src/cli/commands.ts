/**
 * cli/commands.ts - one function per `prism` command. Each calls the REST API and returns either
 * a rendered string or, with --json, the raw response.
 */
import fs from 'node:fs';
import type { CliContext } from './prism';
import { SETTINGS_FILE } from './prism';
import {
  renderDrift,
  renderImpact,
  renderInteractions,
  renderResults,
  renderSimulation,
  renderTimeline,
  renderWhy,
  table,
} from './render';
import type { FlagConfig } from '../core/types';

type Handler = (ctx: CliContext) => Promise<unknown>;
const show = <T>(ctx: CliContext, data: T, render: (d: T) => string) => (ctx.opts.json ? data : render(data));

function need(ctx: CliContext, name: string): string {
  const v = ctx.opts[name];
  if (typeof v !== 'string' || !v) throw new Error(`missing --${name}`);
  return v;
}

function arg(ctx: CliContext, i: number, what: string): string {
  const v = ctx.positionals[i];
  if (!v) throw new Error(`missing ${what}`);
  return v;
}

/** Rollout serve that gives `percent` to the flag's first non-off variation (monotonic ramp). */
function rolloutFor(flag: FlagConfig, percent: number): FlagConfig['fallthrough'] {
  const target = flag.variations.find((v) => v.key !== flag.offVariation)?.key ?? flag.variations[0].key;
  const w = Math.round(percent * 100);
  return {
    rollout: [
      { variation: target, weight: w },
      { variation: flag.offVariation, weight: 10000 - w },
    ],
  };
}

const flags: Handler = async (ctx) => {
  const env = ctx.env();
  const sub = ctx.positionals[0] ?? 'list';
  const base = `/api/envs/${env}`;
  const getFlag = (key: string) => ctx.api<FlagConfig>('GET', `${base}/flags/${key}`);
  const put = async (flag: FlagConfig) => ctx.api('PUT', `${base}/flags/${flag.key}`, flag);
  switch (sub) {
    case 'list': {
      const r = await ctx.api<{ version: number; flags: FlagConfig[] }>('GET', `${base}/flags`);
      return show(
        ctx,
        r,
        (d) =>
          `config v${d.version}\n` +
          table(
            d.flags.map((f) => ({
              key: f.key,
              type: f.type,
              enabled: f.enabled,
              kill: f.killSwitch,
              rules: f.rules.length,
              prerequisites: f.prerequisites.map((p) => `${p.flagKey}=${p.variation}`).join(','),
              fallthrough:
                'variation' in f.fallthrough
                  ? f.fallthrough.variation
                  : f.fallthrough.rollout.map((w) => `${w.variation}:${w.weight / 100}%`).join(' '),
            })),
          ),
      );
    }
    case 'get':
      return getFlag(arg(ctx, 1, 'flag key'));
    case 'create':
      return ctx.api('POST', `${base}/flags`, { key: arg(ctx, 1, 'flag key') });
    case 'enable':
    case 'disable': {
      const f = await getFlag(arg(ctx, 1, 'flag key'));
      return put({ ...f, enabled: sub === 'enable' });
    }
    case 'rollout': {
      const f = await getFlag(arg(ctx, 1, 'flag key'));
      return put({ ...f, enabled: true, fallthrough: rolloutFor(f, Number(arg(ctx, 2, 'percent'))) });
    }
    case 'kill':
    case 'unkill':
      return ctx.api('POST', `${base}/flags/${arg(ctx, 1, 'flag key')}/kill`, { on: sub === 'kill' });
    case 'versions':
      return show(ctx, await ctx.api<Array<Record<string, unknown>>>('GET', `${base}/versions`), (d) => table(d));
    case 'rollback':
      return ctx.api('POST', `${base}/rollback`, { version: Number(arg(ctx, 1, 'version')) });
    case 'draft': {
      const f = await getFlag(arg(ctx, 1, 'flag key'));
      const percent = Number(need(ctx, 'rollout'));
      const d = await ctx.api<{ id: number }>('POST', `${base}/drafts`, {
        changes: { flags: { [f.key]: { ...f, fallthrough: rolloutFor(f, percent) } } },
        message: `ramp ${f.key} to ${percent}%`,
      });
      return show(
        ctx,
        d,
        () => `draft ${d.id} created (not served). Try: npm run prism -- simulate --flag ${f.key} --draft ${d.id}`,
      );
    }
    default:
      throw new Error(`unknown flags subcommand "${sub}"`);
  }
};

const drafts: Handler = async (ctx) => {
  const base = `/api/envs/${ctx.env()}/drafts`;
  const sub = ctx.positionals[0] ?? 'list';
  if (sub === 'list')
    return show(ctx, await ctx.api<Array<Record<string, unknown>>>('GET', base), (d) =>
      table(
        d.map(({ changes, ...rest }) => ({
          ...rest,
          changes: Object.keys((changes as Record<string, object>).flags ?? {}).join(','),
        })),
      ),
    );
  if (['submit', 'approve', 'reject'].includes(sub))
    return ctx.api('POST', `${base}/${arg(ctx, 1, 'draft id')}/${sub}`);
  throw new Error(`unknown drafts subcommand "${sub}"`);
};

const experiments: Handler = async (ctx) => {
  const base = `/api/envs/${ctx.env()}/experiments`;
  const sub = ctx.positionals[0] ?? 'list';
  if (sub === 'list') {
    const rows = await ctx.api<Array<Record<string, unknown>>>('GET', base);
    return show(ctx, rows, (d) =>
      table(
        d.map((e) => ({
          key: e.key,
          flag: e.flag_key,
          layer: e.layer_key,
          unit: e.unit,
          allocation: `${Number(e.allocation) / 100}%`,
          primary: e.primary_metric,
          status: e.status,
        })),
      ),
    );
  }
  if (sub === 'start' || sub === 'stop') return ctx.api('POST', `${base}/${arg(ctx, 1, 'experiment key')}/${sub}`);
  throw new Error(`unknown experiments subcommand "${sub}"`);
};

const enc = encodeURIComponent;

export const commands: Record<string, Handler> = {
  flags,
  drafts,
  experiments,
  results: async (ctx) =>
    show(
      ctx,
      await ctx.api(
        'GET',
        `/api/envs/${ctx.env()}/experiments/${arg(ctx, 0, 'experiment key')}/results${ctx.opts.refresh ? '?refresh=1' : ''}`,
      ),
      renderResults,
    ),
  why: async (ctx) => {
    const q =
      `flag=${enc(need(ctx, 'flag'))}&user=${enc(need(ctx, 'user'))}` +
      (ctx.opts.at ? `&at=${enc(String(ctx.opts.at))}` : '') +
      (ctx.opts.attrs ? `&attrs=${enc(String(ctx.opts.attrs))}` : '');
    return show(ctx, await ctx.api('GET', `/api/envs/${ctx.env()}/why?${q}`), renderWhy);
  },
  timeline: async (ctx) => {
    const q =
      `flag=${enc(need(ctx, 'flag'))}&user=${enc(need(ctx, 'user'))}` +
      (ctx.opts.attrs ? `&attrs=${enc(String(ctx.opts.attrs))}` : '');
    return show(ctx, await ctx.api('GET', `/api/envs/${ctx.env()}/timeline?${q}`), renderTimeline);
  },
  simulate: async (ctx) =>
    show(
      ctx,
      await ctx.api('POST', `/api/envs/${ctx.env()}/simulate`, {
        draftId: Number(need(ctx, 'draft')),
        flag: ctx.opts.flag,
        sample: ctx.opts.sample ? Number(ctx.opts.sample) : undefined,
      }),
      renderSimulation,
    ),
  impact: async (ctx) =>
    show(ctx, await ctx.api('GET', `/api/envs/${ctx.env()}/impact?flag=${enc(need(ctx, 'flag'))}`), renderImpact),
  audit: async (ctx) => show(ctx, await ctx.api('GET', `/api/envs/${ctx.env()}/drift`), renderDrift),
  interactions: async (ctx) =>
    show(
      ctx,
      await ctx.api(
        'GET',
        `/api/envs/${ctx.env()}/interactions${ctx.opts['min-cell'] ? `?minCell=${ctx.opts['min-cell']}` : ''}`,
      ),
      renderInteractions,
    ),
  power: async (ctx) => {
    const q =
      `baseline=${need(ctx, 'baseline')}&mde=${need(ctx, 'mde')}&variants=${ctx.opts.variants ?? 2}` +
      (ctx.opts.daily ? `&dailyUnits=${ctx.opts.daily}` : '');
    return show(
      ctx,
      await ctx.api<Record<string, unknown>>('GET', `/api/power?${q}`),
      (d) =>
        `need ${d.perVariant} units per variant (${d.total} total) at alpha ${d.alphaPerComparison} per comparison` +
        (d.days ? `; about ${d.days} days at the given traffic` : ''),
    );
  },
  seed: async (ctx) => {
    const { runSeed } = await import('../../scripts/seed');
    const result = await runSeed({
      url: ctx.url,
      rootKey: String(ctx.opts.key ?? process.env.PRISM_KEY ?? 'prism-root-dev-key'),
      users: Number(ctx.opts.users ?? 5000),
    });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(result.settings, null, 2));
    return result.summary + `\n\nsaved connection settings to ${SETTINGS_FILE}`;
  },
  bench: async () => {
    await import('../../scripts/bench');
    return undefined;
  },
};
