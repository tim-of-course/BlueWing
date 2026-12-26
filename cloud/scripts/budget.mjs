// Offline, no credentials or network. See docs/cloud-pilot.md for the
// exact synthetic workload, hardware and billing exclusions.
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { monthlyOverage } from './rates.mjs';

const input = process.argv.slice(2);
const mix = input[0] === '--mix';
const counts = (mix ? input.slice(1) : input).map(Number);
if (
  counts.length !== (mix ? 3 : 1) ||
  counts.some((n) => !Number.isSafeInteger(n) || n < 0) ||
  !counts.some(Boolean)
)
  throw new Error(
    'Enter runs per month, e.g. budget.mjs 300 or budget.mjs --mix 40 160 100 (hosted, direct desktop, remote with helper).',
  );
const { setup, trials, date } = JSON.parse(
  readFileSync(
    new URL('../../docs/cloud-endurance.json', import.meta.url),
    'utf8',
  ),
);
const runs = counts.reduce((n, q) => n + q, 0);
const labels = ['Hosted', 'Desktop', 'Remote with helper'];
const routes = ['cloud', 'desktop', 'relay'].map((route, i) => {
  const trial = trials.find((entry) => entry.tuned && entry.route === route);
  if (!trial) throw new Error('Missing measured route ' + route);
  return { trial, runs: mix ? counts[i] : counts[0] };
});
const costs = (group) =>
  Object.fromEntries(
    Object.entries(monthlyOverage(group)).map(([key, dollars]) => [
      key,
      dollars.toFixed(2),
    ]),
  );
console.log(
  `${runs} runs per month × ${setup.clients} clients × ${setup.rounds} rounds = ${(runs * setup.geometryCount).toLocaleString('en-US')} assignments.`,
);
console.log(
  `Illustrative USD above a single $5 plan at ${date} rates, with independent projects.`,
);
console.table(
  mix
    ? { 'Mixed routes': costs(routes) }
    : Object.fromEntries(routes.map((group, i) => [labels[i], costs([group])])),
);
console.log(
  'Excludes model, device, stored capacity, startup CPU, WebSocket messages, KV, network and logs. Assumes no renderer usage on device runs. See docs/cloud-pilot.md.',
);
