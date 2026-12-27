// Read aggregate metrics for this deployment only. Wrangler's credential
// stays in process memory, never in an argument, file or diagnostic.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import process from 'node:process';
import wrangler from 'wrangler';
import { rateEquivalents } from './rates.mjs';

const root = resolve(import.meta.dirname, '..');
const config = wrangler.unstable_readConfig({
  config: resolve(root, 'wrangler.jsonc'),
});
const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? config.account_id;
const directory = config.d1_databases.find(
  (d) => d.binding === 'DIRECTORY',
)?.database_id;
const bucket = config.r2_buckets.find(
  (d) => d.binding === 'FILES',
)?.bucket_name;
const script = config.name;
const uuid = /^[0-9a-f]{32}$/i;
const start = Date.parse(process.argv[2] ?? ''),
  end = Date.parse(process.argv[3] ?? '');
if (!Number.isFinite(start) || !(end > start) || end - start > 86400000)
  throw new Error(
    'Supply start and end timestamps with UTC offsets, up to 24 hours apart.',
  );
if (!uuid.test(account) || !directory || !bucket || !script)
  throw new Error(
    'Set CLOUDFLARE_ACCOUNT_ID and check the deployment configuration.',
  );

function cli(...args) {
  const result = spawnSync(
    process.execPath,
    ['node_modules/wrangler/bin/wrangler.js', ...args, '--json'],
    {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
    },
  );
  if (result.status === 0)
    try {
      return JSON.parse(result.stdout);
    } catch {
      /* redacted */
    }
  throw new Error(
    'Wrangler could not read ' + args[0] + '. Check account access.',
  );
}
const { token } = cli('auth', 'token');
if (!token)
  throw new Error('An authenticated Wrangler login or API token is required.');
const app = cli('containers', 'list').find(
  (a) => a.name === script + '-renderhost',
);
if (!app || !uuid.test(app.id.replaceAll('-', '')))
  throw new Error('Could not identify the private renderer.');
const renderer = app.id
  .replaceAll('-', '')
  .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
const from = new Date(start).toISOString(),
  until = new Date(end).toISOString();
const interval = 'datetime_geq:"' + from + '",datetime_lt:"' + until + '"';
const worker = 'scriptName:' + JSON.stringify(script) + ',' + interval;
async function report(fields) {
  const query =
    'query BluewingUsage($account:string){viewer{accounts(filter:{accountTag:$account}){' +
    fields +
    '}}}';
  const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ query, variables: { account } }),
  });
  if (!res.ok) throw new Error('Cloudflare analytics returned ' + res.status);
  const { data, errors } = await res.json();
  if (errors?.length || !data?.viewer?.accounts?.[0])
    throw new Error(
      'Analytics unavailable. Check the reporting window and Analytics Read permission.',
    );
  return data.viewer.accounts[0];
}
const data = await report(`
  web:workersInvocationsAdaptive(limit:1,filter:{${worker}}){
    sum{requests subrequests errors cpuTimeUs startupCpuTimeUs}
    quantiles{cpuTimeP50 cpuTimeP90 cpuTimeP99}
  }
  objects:durableObjectsInvocationsAdaptiveGroups(limit:128, filter:{${worker}}){
    dimensions{namespaceId type status} sum{requests errors}
  }
  render:containersUsageAdaptiveGroups(limit:1,filter:{applicationId:"${renderer}",${interval}}){
    sum{cpuTimeSec allocatedMemory allocatedDisk}
  }
  directory:d1AnalyticsAdaptiveGroups(limit:1, filter:{databaseId:${JSON.stringify(directory)},${interval}}){
    sum{readQueries writeQueries rowsRead rowsWritten}
  }
  files:r2OperationsAdaptiveGroups(limit:128, filter:{bucketName:${JSON.stringify(bucket)},${interval}}){
    dimensions{actionType actionStatus} sum{requests}
  }`);
const namespaces = Array.from(
  new Set(data.objects.map((r) => r.dimensions.namespaceId)),
);
const periodic = namespaces.length
  ? (
      await report(`
  metrics:durableObjectsPeriodicGroups(limit:1,filter:{namespaceId_in:${JSON.stringify(namespaces)},${interval}}){
    sum{duration cpuTime rowsRead rowsWritten exceededCpuErrors}
  }`)
    ).metrics[0]?.sum
  : null;
const web = data.web[0],
  files = {},
  statuses = {};
for (const { dimensions: d, sum } of data.files)
  files[d.actionType + ' ' + d.actionStatus] = sum.requests;
for (const { dimensions: d, sum } of data.objects) {
  const name = d.type + ' ' + d.status;
  statuses[name] = (statuses[name] ?? 0) + sum.requests;
}
const render = data.render[0]?.sum;
const round = (n) => Number(n.toFixed(8));
const memory = render?.allocatedMemory / 2 ** 30,
  disk = render?.allocatedDisk / 1e9;
console.log(
  JSON.stringify(
    {
      script,
      from,
      untilExclusive: until,
      web: web ? { ...web.sum, cpuMicroseconds: web.quantiles } : null,
      objects: { events: statuses, periodic: periodic ?? null },
      directory: data.directory[0]?.sum ?? null,
      files,
      renderer: render
        ? {
            cpuSeconds: render.cpuTimeSec,
            memoryGiBSeconds: round(memory),
            diskGBSeconds: round(disk),
            // Published standard container rates on 2026-12-26. Excludes other
            // products, account allowances and traffic outside the selected interval.
            approximateContainerUsd: round(
              render.cpuTimeSec * 0.00002 +
                memory * 0.0000025 +
                disk * 0.00000007,
            ),
          }
        : null,
      listRateEquivalentsUsd: rateEquivalents(
        web?.sum,
        statuses,
        periodic,
        data.directory[0]?.sum,
        files,
        render,
      ),
      exclusions:
        'Linear equivalents before monthly allowances and rounding. Includes successful listed R2 operations and DO RPC, HTTP and alarm events. Excludes startup, other events, storage capacity, subscription fees, network, logs, model and device costs.',
      note: 'Deployment-wide analytics. Delayed or sampled metrics and partial time buckets are possible. Missing data is not evidence of zero use. The renderer estimate is not an invoice.',
    },
    null,
    2,
  ),
);
