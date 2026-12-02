// Checks which form each page address gets when data-service is "auto".
// Runs the real PATHS, ALIASES and pickVariant() out of service-form.html.
// Usage: node test/landing-paths.mjs
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../service-form.html', import.meta.url), 'utf8');
const grab = (re, what) => {
  const m = src.match(re);
  if (!m) throw new Error('could not find ' + what + ' in service-form.html');
  return m[0];
};
const paths = grab(/var PATHS = \[[\s\S]*?\n  \];/, 'PATHS');
const aliases = grab(/var ALIASES = \{[\s\S]*?\n  \};/, 'ALIASES');
const pick = grab(/function pickVariant\(root\) \{[\s\S]*?\n  \}/, 'pickVariant');

const KEYS = ['ppf', 'colour-change', 'window-tinting', 'detailing', 'fleet', 'decals',
  'windshield', 'graphic-design', 'special-projects', 'general'];
const VARIANTS = Object.fromEntries(KEYS.map((k) => [k, {}]));
const window = { location: { pathname: '/' } };
// Our own file's code, run in a separate context that only has these two names.
const pickVariant = vm.runInNewContext(paths + '\n' + aliases + '\n' + pick + '\npickVariant;',
  { window, VARIANTS });

const root = (service) => ({ getAttribute: (n) => (n === 'data-service' ? service : null) });
const expect = {
  // Google Ads landing pages (2026-12-01)
  '/ppf-basic-package/': 'ppf',
  '/ppf-full-front/': 'ppf',
  '/business-ppf/': 'ppf',
  '/ceramic-coating-edmonton/': 'detailing',
  '/car-wraps-edmonton/': 'colour-change',
  '/fleet-wraps-edmonton/': 'fleet',
  '/window-tinting-edmonton/': 'window-tinting',
  '/windshield-protection-edmonton/': 'windshield',
  // the service pages the form already runs on must not change
  '/paint-protection-film/': 'ppf',
  '/window-tinting/': 'window-tinting',
  '/ceramic-coating/': 'detailing',
  '/commercial-fleet-wraps/': 'fleet',
  '/decals/': 'decals',
  '/windshield-glass-protection/': 'windshield',
  '/graphic-design/': 'graphic-design',
  '/special-projects/': 'special-projects',
  '/contact-us/': 'general',
  '/': 'general'
};

let bad = 0;
for (const [path, want] of Object.entries(expect)) {
  window.location.pathname = path;
  for (const service of ['auto', '', null]) {
    const got = pickVariant(root(service));
    if (got !== want) { bad++; console.log('FAIL ' + path + ' data-service=' + JSON.stringify(service) + ': got ' + got + ', want ' + want); }
  }
}
// an explicit data-service still wins over the address
window.location.pathname = '/ppf-basic-package/';
if (pickVariant(root('fleet')) !== 'fleet') { bad++; console.log('FAIL explicit data-service did not win'); }

const n = Object.keys(expect).length;
console.log(bad ? bad + ' failed' : 'ok: ' + n + ' page addresses x 3 settings, plus the explicit override');
process.exit(bad ? 1 : 0);
