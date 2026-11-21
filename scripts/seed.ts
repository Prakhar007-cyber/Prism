/**
 * scripts/seed.ts - builds a realistic demo through the public API and the real Node SDK.
 *
 * Creates a project (dev + prod), flags with rules/segments/prerequisites, metrics, a layer, two
 * overlapping experiments, then simulates N users through the SDK so exposures and conversions
 * flow through the real ingestion pipeline (the server must be running: `npm run dev`).
 * Finally it creates an UNPUBLISHED draft so `prism simulate` has something to analyze.
 * Used by `npm run prism -- seed`.
 */
import { PrismClient } from '../packages/sdk-node/src/index';
import { mulberry32 } from '../src/stats/math';

interface SeedInput {
  url: string;
  rootKey: string;
  users: number;
}

export async function runSeed({ url, rootKey, users }: SeedInput) {
  const call = async (key: string, method: string, path: string, body?: unknown) => {
    const r = await fetch(url + path, {
      method,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
        'x-prism-actor': 'seed',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await r.json();
    if (!r.ok) throw new Error(`${method} ${path}: ${JSON.stringify(data)}`);
    return data;
  };
  const projectKey = `demo-${Date.now().toString(36)}`;
  const project = await call(rootKey, 'POST', '/api/projects', {
    key: projectKey,
    name: 'Demo shop',
    environments: ['dev', 'prod'],
    approvalIn: ['prod'],
  });
  const dev = project.environments[0];
  const admin = dev.keys.admin;
  const base = `/api/envs/${dev.id}`;
  const salt = (k: string) => `${k}-salt`;
  const bool = [
    { key: 'on', value: true },
    { key: 'off', value: false },
  ];

  await call(admin, 'PUT', `${base}/segments/beta-testers`, {
    included: Array.from({ length: 20 }, (_, i) => `user-${i}`),
    excluded: [],
    condition: { attribute: 'plan', op: 'eq', values: ['enterprise'] },
  });
  const flags = [
    {
      key: 'checkout-v2',
      type: 'boolean',
      variations: bool,
      enabled: true,
      offVariation: 'off',
      salt: salt('checkout-v2'),
      rules: [
        {
          id: 'india-first',
          description: 'launch in India first',
          condition: { attribute: 'country', op: 'eq', values: ['IN'] },
          serve: { variation: 'on' },
        },
      ],
      fallthrough: {
        rollout: [
          { variation: 'on', weight: 1000 },
          { variation: 'off', weight: 9000 },
        ],
      },
    },
    {
      key: 'express-pay',
      type: 'boolean',
      variations: bool,
      enabled: true,
      offVariation: 'off',
      salt: salt('express-pay'),
      prerequisites: [{ flagKey: 'checkout-v2', variation: 'on' }],
      fallthrough: { variation: 'on' },
    },
    {
      key: 'new-nav',
      type: 'string',
      variations: [
        { key: 'classic', value: 'classic' },
        { key: 'sidebar', value: 'sidebar' },
      ],
      enabled: true,
      offVariation: 'classic',
      salt: salt('new-nav'),
      rules: [{ id: 'beta', condition: { segment: 'beta-testers' }, serve: { variation: 'sidebar' } }],
      fallthrough: { variation: 'classic' },
    },
    {
      key: 'pricing-page',
      type: 'string',
      variations: [
        { key: 'control', value: 'full-price' },
        { key: 'discount', value: 'ten-percent-off' },
      ],
      enabled: true,
      offVariation: 'control',
      salt: salt('pricing-page'),
      fallthrough: { variation: 'control' },
    },
  ];
  for (const f of flags) await call(admin, 'PUT', `${base}/flags/${f.key}`, f);

  await call(admin, 'POST', `${base}/metrics`, { key: 'purchase', type: 'conversion', eventKey: 'purchase' });
  await call(admin, 'POST', `${base}/metrics`, { key: 'revenue', type: 'mean', eventKey: 'purchase' });
  await call(admin, 'POST', `${base}/layers`, { key: 'checkout-layer' });
  const twoWay = (a: string, b: string) => [
    { variation: a, weight: 5000 },
    { variation: b, weight: 5000 },
  ];
  await call(admin, 'POST', `${base}/experiments`, {
    key: 'pricing-test',
    flagKey: 'pricing-page',
    layer: 'checkout-layer',
    variants: twoWay('control', 'discount'),
    allocationPercent: 80,
    primaryMetric: 'purchase',
    secondaryMetrics: ['revenue'],
    mde: 0.2,
  });
  await call(admin, 'POST', `${base}/experiments`, {
    key: 'nav-test',
    flagKey: 'new-nav',
    variants: twoWay('classic', 'sidebar'),
    primaryMetric: 'purchase',
    mde: 0.2,
  });
  await call(admin, 'POST', `${base}/experiments/pricing-test/start`);
  await call(admin, 'POST', `${base}/experiments/nav-test/start`);

  // Simulated traffic through the real SDK: discount lifts purchase rate from 10% to 13%.
  const rand = mulberry32(42);
  const client = new PrismClient({
    baseUrl: url,
    sdkKey: dev.keys.server,
    streaming: false,
    maxBatch: 500,
    auditSampleRate: 0.01,
  });
  await client.init();
  const countries = ['IN', 'US', 'DE', 'BR'];
  for (let i = 0; i < users; i++) {
    const ctx = {
      key: `user-${i}`,
      attributes: {
        country: countries[Math.floor(rand() * 4)],
        plan: rand() < 0.1 ? 'enterprise' : 'free',
        appVersion: rand() < 0.5 ? '2.1.0' : '1.9.3',
      },
    };
    client.variation('checkout-v2', ctx, false);
    client.variation('express-pay', ctx, false);
    client.variation('new-nav', ctx, 'classic');
    const price = client.variation<string>('pricing-page', ctx, 'full-price');
    if (rand() < (price === 'ten-percent-off' ? 0.13 : 0.1))
      client.track('purchase', ctx, Math.round(20 + rand() * 80));
    // A tight synchronous loop never yields to the network, so the SDK's bounded buffer would
    // overflow and drop events. Real apps evaluate per request; here we flush every 500 users.
    if (i % 500 === 499) await client.flush();
  }
  await client.close();
  if (client.droppedEvents > 0) throw new Error(`SDK dropped ${client.droppedEvents} events`);

  const flag = await call(admin, 'GET', `${base}/flags/checkout-v2`);
  const draft = await call(admin, 'POST', `${base}/drafts`, {
    message: 'ramp checkout-v2 to 30%',
    changes: {
      flags: {
        'checkout-v2': {
          ...flag,
          fallthrough: {
            rollout: [
              { variation: 'on', weight: 3000 },
              { variation: 'off', weight: 7000 },
            ],
          },
        },
      },
    },
  });

  const summary = [
    `seeded project "${projectKey}" (dev env id ${dev.id}, prod env id ${project.environments[1].id}, prod requires approval)`,
    `flags: ${flags.map((f) => f.key).join(', ')}; experiments: pricing-test (layer checkout-layer, 80%), nav-test`,
    `sent ${users} users of traffic through the Node SDK; unpublished draft #${draft.id} ramps checkout-v2 to 30%`,
    '',
    'try (give the consumer a few seconds to ingest first):',
    `  npm run prism -- flags list`,
    `  npm run prism -- why --flag checkout-v2 --user user-7 --attrs '{"country":"US"}'`,
    `  npm run prism -- simulate --flag checkout-v2 --draft ${draft.id}`,
    `  npm run prism -- impact --flag checkout-v2`,
    `  npm run prism -- results pricing-test --refresh`,
    `  npm run prism -- interactions`,
    `  npm run prism -- audit report`,
  ].join('\n');
  return {
    summary,
    settings: {
      url,
      projectKey,
      envId: dev.id,
      adminKey: admin,
      serverKey: dev.keys.server,
      clientKey: dev.keys.client,
      prodEnvId: project.environments[1].id,
      prodAdminKey: project.environments[1].keys.admin,
    },
  };
}
