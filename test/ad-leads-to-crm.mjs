#!/usr/bin/env node
// Tests the ad leads add-on (wp-plugin/pvw-ad-leads-to-crm) inside real
// WordPress, run by the WordPress Playground CLI, next to a stand-in for the
// landing page plugin (test/ad-leads/precision-ad-landing-pages). Nothing
// leaves the machine: the stand-in catches the CRM call.
//
//   node test/ad-leads-to-crm.mjs            PHP 8.3, then 7.4 (one at a time)
//   node test/ad-leads-to-crm.mjs 8.1        one version
//
// Needs the CLI once: npm i --prefix ~/.cache/pvw-playground @wp-playground/cli
// (or PLAYGROUND_CLI=/path/to/wp-playground-cli). The first run downloads WordPress.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = process.env.PLAYGROUND_CLI || path.join(os.homedir(), '.cache/pvw-playground/node_modules/.bin/wp-playground-cli');
// test/ad-leads-mutants.mjs points this at a broken copy of the add-on.
const addonDir = process.env.PVW_ALC_PLUGIN_DIR || path.join(repo, 'wp-plugin/pvw-ad-leads-to-crm');
const versions = process.argv.slice(2).length ? process.argv.slice(2) : ['8.3', '7.4'];

const SITE = 'https://www.precisionedmonton.com';
const WEBHOOK = 'https://services.leadconnectorhq.com/hooks/hrVgZySsdb9y1vpJfUw7/webhook-trigger/USkvJQNA7osuZzOhja9b';
const OK = '{"success":true,"data":{"saved":true}}';
const FAKE_OK = '{"success":true}';
const REFUSED = '{"success":false,"data":{"message":"Please fill in every field."}}';
const SENT = 'sent to the CRM (422)';
const PII = ['example.com', '780-555', 'Driver', 'Lee Fleet', 'Acme'];

let port = 0;
let passed = 0;
let failed = [];

function check(name, ok, detail) {
  if (ok) passed++;
  else failed.push(detail ? `${name}: ${detail}` : name);
}

function eq(name, actual, expected) {
  check(name, isDeepStrictEqual(actual, expected), `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function request(method, urlPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    if (body !== null) {
      h['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
      h['Content-Length'] = Buffer.byteLength(body);
    }
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.setTimeout(120000, () => req.destroy(new Error(`timed out: ${method} ${urlPath}`)));
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

// The body the landing page script builds: form fields in page order (the
// hidden palp_hp input is appended to the form last), then its own keys.
function submit(slug, fields, { form = 'header', t = 6400, hp = '', query = '', cookie = '', headers = {} } = {}) {
  const body = new URLSearchParams();
  for (const [k, v] of fields) body.append(k, v);
  body.append('palp_hp', hp);
  body.set('action', 'palp_lead');
  body.set('palp_page', slug);
  body.set('palp_form', form);
  body.set('palp_t', String(t));
  const h = { Referer: `${SITE}/${slug}/${query}`, 'User-Agent': 'Mozilla/5.0 (test)', ...headers };
  if (cookie) h.Cookie = cookie;
  return request('POST', '/wp-admin/admin-ajax.php', { headers: h, body: body.toString() });
}

async function dump() {
  const r = await request('GET', '/?test_dump=1');
  return JSON.parse(r.body);
}

function answered(name, r, body) {
  eq(`${name}: status`, r.status, 200);
  check(`${name}: JSON content type`, /^application\/json/.test(r.headers['content-type'] || ''), `got ${r.headers['content-type']}`);
  eq(`${name}: the page gets her answer unchanged`, r.body, body);
}

// One submission, then what reached the CRM. Returns the payload sent, or null.
async function lead(name, slug, fields, opts = {}, want = {}) {
  const r = await submit(slug, fields, opts);
  answered(name, r, want.answer ?? OK);
  const d = await dump();
  const sent = want.log === undefined || want.log.startsWith('sent') || want.log.startsWith('not sent');
  eq(`${name}: calls to the CRM`, d.calls.length, sent ? 1 : 0);
  eq(`${name}: log`, d.log.map((l) => l.result), [want.log ?? SENT]);
  if (d.log[0]) eq(`${name}: log page and form`, [d.log[0].page, d.log[0].form], [want.page ?? slug, opts.form === 'closing' ? 'closing' : 'header']);
  const logText = JSON.stringify(d.log);
  check(`${name}: log keeps no contact details`, !PII.some((s) => logText.includes(s)), logText);
  if (want.retries !== undefined) {
    eq(`${name}: retries waiting`, d.retries.length, want.retries);
  } else {
    eq(`${name}: retries waiting`, d.retries.length, 0);
  }
  if (!sent || !d.calls[0]) return null;
  const call = d.calls[0];
  eq(`${name}: webhook`, call.url, WEBHOOK);
  eq(`${name}: method`, call.method, 'POST');
  eq(`${name}: content type`, call.headers['Content-Type'], 'application/json');
  eq(`${name}: timeout`, call.timeout, 10);
  const p = JSON.parse(call.body);
  p.__retries = d.retries;
  return p;
}

function has(name, p, want) {
  if (!p) return check(`${name}: payload`, false, 'nothing was sent');
  for (const [k, v] of Object.entries(want)) {
    if (k === 'lines') eq(`${name}: message`, p.message.split('\n'), v);
    else eq(`${name}: ${k}`, p[k], v);
  }
}

const sam = [['fullname', 'Sam Driver'], ['phonenumber', '780-555-0101'], ['emailaddress', 'sam.driver@example.com']];

async function cases() {
  // 1. The 8 landing pages.
  let p = await lead('ppf basic', 'ppf-basic-package', [...sam, ['vehicleyearmakeand', '2023 Tesla Model Y'], ['package', 'Basic PPF'], ['transport', 'Reserve a courtesy car']]);
  if (p) {
    delete p.__retries;
    eq('ppf basic: whole payload', p, {
      firstName: 'Sam', lastName: 'Driver', email: 'sam.driver@example.com', phone: '780-555-0101',
      vehicle_year: '', vehicle_make: '', vehicle_model: '2023 Tesla Model Y', vehicle_trim: '',
      service_type: 'Paint Protection Film (PPF)',
      message: 'Package: Basic PPF\nTransport: Reserve a courtesy car\nLanding page: ppf-basic-package (top form)',
      sms_consent_transactional: false, sms_consent_marketing: false, consent_timestamp: '', consent_user_agent: '',
      source: 'Ad Landing Page', page_url: `${SITE}/ppf-basic-package/`, form_variant: 'landing:ppf-basic-package:header',
      company_name: '', vehicle_count: '',
      utm_source: '', utm_medium: '', utm_campaign: '', utm_term: '', utm_content: '', gclid: '', fbclid: '',
      landing_page: '', original_referrer: '', referrer: '', utm_summary: '',
    });
  }

  p = await lead('ppf full front', 'ppf-full-front', [...sam, ['vehicleyearmakeand', '2021 BMW X5'], ['package', 'Full Front PPF'], ['transport', 'Uber drop-off inside Edmonton']], { form: 'closing' });
  has('ppf full front', p, {
    service_type: 'Paint Protection Film (PPF)', vehicle_model: '2021 BMW X5', form_variant: 'landing:ppf-full-front:closing',
    lines: ['Package: Full Front PPF', 'Transport: Uber drop-off inside Edmonton', 'Landing page: ppf-full-front (bottom form)'],
  });

  p = await lead('business ppf', 'business-ppf', [['fullname', 'Sam Driver'], ['companyname', 'Acme Plumbing Ltd'], ['phonenumber', '780-555-0101'], ['emailaddress', 'sam.driver@example.com'], ['numberofvehicles', '2 to 5'], ['vehicletypes', 'Trucks'], ['coverage', 'Full Front']]);
  has('business ppf', p, {
    service_type: 'Business PPF (Work Vehicles)', vehicle_model: '', company_name: 'Acme Plumbing Ltd', vehicle_count: '2 to 5',
    lines: ['Company Name: Acme Plumbing Ltd', 'Number of vehicles: 2 to 5', 'Vehicle types: Trucks', 'Coverage: Full Front', 'Landing page: business-ppf (top form)'],
  });

  // Google Ads click id only in the _gcl_aw cookie.
  p = await lead('ceramic', 'ceramic-coating-edmonton', [...sam, ['vehicleyearmakeand', '2024 Honda Civic'], ['coat', 'Paint, Wheels and calipers']], { cookie: '_gcl_aw=GCL.1733000000.Cj0KCQiAgclid' });
  has('ceramic', p, {
    service_type: 'Ceramic Coating', gclid: 'Cj0KCQiAgclid', utm_summary: 'gclid',
    lines: ['What to coat: Paint, Wheels and calipers', 'Landing page: ceramic-coating-edmonton (top form)', 'Ad tracking: gclid'],
  });

  p = await lead('car wraps full', 'car-wraps-edmonton', [...sam, ['vehicleyearmakeand', '2020 Ford Mustang'], ['wraptype', 'Full colour change'], ['finishyoulike', 'Satin']]);
  has('car wraps full', p, {
    service_type: 'Color Change Wrap',
    lines: ['Wrap type: Full colour change', 'Finish you like: Satin', 'Landing page: car-wraps-edmonton (top form)'],
  });

  p = await lead('car wraps partial', 'car-wraps-edmonton', [...sam, ['vehicleyearmakeand', '2020 Ford Mustang'], ['wraptype', 'Partial wrap'], ['finishyoulike', 'Help me choose']], { form: 'closing' });
  has('car wraps partial', p, { service_type: 'Partial Wrap' });

  // Fleet: the CRM routes this exact service name to Alex. Full ad tracking.
  const fleetQuery = '?utm_source=google&utm_medium=cpc&utm_campaign=fleet-ads&gclid=abc123';
  p = await lead(
    'fleet',
    'fleet-wraps-edmonton',
    [['fullname', 'Jamie Lee Fleet'], ['companyname', 'Acme Plumbing Ltd'], ['phonenumber', '780-555-0102'], ['emailaddress', 'jamie@example.com'], ['numberofvehicles', '6 to 20'], ['vehicletypes', 'Vans'], ['design', 'We have artwork']],
    {
      form: 'closing',
      query: fleetQuery,
      cookie: [
        'utm_term=fleet%20wraps',
        `handl_landing_page=${encodeURIComponent(`${SITE}/fleet-wraps-edmonton/`)}`,
        `handl_original_ref=${encodeURIComponent('https://www.google.com/')}`,
        `handl_ref=${encodeURIComponent('https://www.google.com/search')}`,
        'utm_source=cookie-should-lose',
      ].join('; '),
    }
  );
  has('fleet', p, {
    firstName: 'Jamie', lastName: 'Lee Fleet', phone: '780-555-0102', email: 'jamie@example.com',
    service_type: 'Fleet Wrap (Multiple Vehicles)', vehicle_model: '', company_name: 'Acme Plumbing Ltd', vehicle_count: '6 to 20',
    page_url: `${SITE}/fleet-wraps-edmonton/${fleetQuery}`, form_variant: 'landing:fleet-wraps-edmonton:closing',
    utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'fleet-ads', utm_term: 'fleet wraps', utm_content: '', gclid: 'abc123', fbclid: '',
    landing_page: `${SITE}/fleet-wraps-edmonton/`, original_referrer: 'https://www.google.com/', referrer: 'https://www.google.com/search',
    utm_summary: `source=google | medium=cpc | campaign=fleet-ads | term=fleet wraps | gclid | landing=${SITE}/fleet-wraps-edmonton/ | ref=https://www.google.com/`,
    lines: [
      'Company Name: Acme Plumbing Ltd', 'Number of vehicles: 6 to 20', 'Vehicle types: Vans', 'Design: We have artwork',
      'Landing page: fleet-wraps-edmonton (bottom form)',
      `Ad tracking: source=google | medium=cpc | campaign=fleet-ads | term=fleet wraps | gclid | landing=${SITE}/fleet-wraps-edmonton/ | ref=https://www.google.com/`,
    ],
  });

  p = await lead('tint shade', 'window-tinting-edmonton', [...sam, ['vehicleyearmakeand', '2019 Toyota Camry'], ['windowstotint', 'Whole vehicle'], ['shade', '20']]);
  has('tint shade', p, {
    service_type: 'Window Tinting',
    lines: ['Windows to tint: Whole vehicle', 'Preferred shade: 20%', 'Landing page: window-tinting-edmonton (top form)'],
  });

  p = await lead('tint help', 'window-tinting-edmonton', [...sam, ['vehicleyearmakeand', '2019 Toyota Camry'], ['windowstotint', 'Front two windows'], ['shade', '30'], ['shade-help', 'Help me choose']], { cookie: 'fbclid=fb.1.abc' });
  has('tint help', p, {
    fbclid: 'fb.1.abc', utm_summary: 'fbclid',
    lines: ['Windows to tint: Front two windows', 'Preferred shade: Help me choose', 'Landing page: window-tinting-edmonton (top form)', 'Ad tracking: fbclid'],
  });

  p = await lead('windshield', 'windshield-protection-edmonton', [...sam, ['vehicleyearmakeand', '2022 Ram 1500'], ['glasstoprotect', 'Windshield only']]);
  has('windshield', p, {
    service_type: 'Windshield Protection',
    lines: ['Glass to protect: Windshield only', 'Landing page: windshield-protection-edmonton (top form)'],
  });

  // 2. A landing page or field added later, and form plumbing kept out of the note.
  p = await lead('new page', 'ppf-winter-deal', [...sam, ['vehicleyearmakeand', '2018 Audi A4'], ['budget', '2000'], ['_wpnonce', 'abc123'], ['g-recaptcha-response', 'tok'], ['security', 'x1']]);
  has('new page', p, {
    service_type: 'Paint Protection Film (PPF)',
    lines: ['budget: 2000', 'Landing page: ppf-winter-deal (top form)'],
  });

  p = await lead('unknown page', 'spring-promo', [...sam, ['vehicleyearmakeand', '2018 Audi A4']]);
  has('unknown page', p, { service_type: 'Not Sure Yet', lines: ['Landing page: spring-promo (top form)'] });

  // 3. Names.
  p = await lead('three part name', 'ppf-basic-package', [['fullname', '  Mary   Ann  Smith '], ['phonenumber', '780-555-0101'], ['emailaddress', 'mary@example.com'], ['vehicleyearmakeand', 'x'], ['package', 'Basic PPF'], ['transport', 'Not needed']]);
  has('three part name', p, { firstName: 'Mary', lastName: 'Ann Smith' });
  p = await lead('one name', 'ppf-basic-package', [['fullname', 'Cher'], ['phonenumber', '780-555-0101'], ['emailaddress', 'cher@example.com'], ['vehicleyearmakeand', 'x'], ['package', 'Basic PPF'], ['transport', 'Not needed']]);
  has('one name', p, { firstName: 'Cher', lastName: '' });
  p = await lead('accents', 'ppf-basic-package', [['fullname', 'Zoë Côté'], ['phonenumber', '780-555-0101'], ['emailaddress', 'zoe@example.com'], ['vehicleyearmakeand', 'Škoda Octavia'], ['package', 'Basic PPF'], ['transport', 'Not needed']]);
  has('accents', p, { firstName: 'Zoë', lastName: 'Côté', vehicle_model: 'Škoda Octavia' });

  // 4. Leads that must not reach the CRM.
  await lead('honeypot', 'ppf-full-front', [...sam, ['vehicleyearmakeand', 'x'], ['package', 'Basic PPF'], ['transport', 'Not needed']], { hp: 'http://spam.example' }, { answer: FAKE_OK, log: 'skipped: bot (hidden field filled)' });
  await lead('too fast', 'ppf-full-front', [...sam, ['vehicleyearmakeand', 'x'], ['package', 'Basic PPF'], ['transport', 'Not needed']], { t: 800 }, { log: 'skipped: bot (sent too fast)' });
  await lead('her form refuses', 'ppf-full-front', [...sam, ['vehicleyearmakeand', 'x'], ['package', 'Basic PPF'], ['transport', 'Not needed']], { headers: { 'X-Test-Mode': 'reject' } }, { answer: REFUSED, log: 'skipped: the landing page form did not accept it' });
  await lead('no contact', 'ppf-full-front', [['fullname', 'Sam Driver'], ['phonenumber', ''], ['emailaddress', ''], ['vehicleyearmakeand', 'x']], {}, { answer: REFUSED, log: 'skipped: no email or phone' });

  // 5. However her plugin answers, we still see it and the page still gets her answer.
  for (const mode of ['clean-buffers', 'early', 'init', 'late-buffer']) {
    p = await lead(`mode ${mode}`, 'fleet-wraps-edmonton', [['fullname', 'Sam Driver'], ['companyname', 'Acme Plumbing Ltd'], ['phonenumber', '780-555-0101'], ['emailaddress', 'sam.driver@example.com'], ['numberofvehicles', '1'], ['vehicletypes', 'Vans'], ['design', 'Design it for us']], { headers: { 'X-Test-Mode': mode } });
    has(`mode ${mode}`, p, { service_type: 'Fleet Wrap (Multiple Vehicles)' });
  }

  // 6. Our own warnings never reach the page, even with errors printed.
  p = await lead('warning swallowed', 'ceramic-coating-edmonton', [...sam, ['vehicleyearmakeand', 'x'], ['coat', 'Glass']], { headers: { 'X-Test-Display': 'on', 'X-Test-Warn': 'on' } });
  has('warning swallowed', p, { service_type: 'Ceramic Coating' });
  p = await lead('nested field', 'ceramic-coating-edmonton', [...sam, ['vehicleyearmakeand', 'x'], ['coat[a][b]', '1'], ['coat[c]', 'Glass']], { headers: { 'X-Test-Display': 'on' } });
  has('nested field', p, { lines: ['What to coat: 1, Glass', 'Landing page: ceramic-coating-edmonton (top form)'] });

  // 7. CRM down: tries again in 5 min, then 10, then gives up.
  p = await lead('crm down', 'window-tinting-edmonton', [...sam, ['vehicleyearmakeand', 'x'], ['windowstotint', 'Rear windows'], ['shade', '35']], { headers: { 'X-Test-CRM': 'down' } }, { log: 'not sent, try 1: cURL error 28: Operation timed out (tries again in 5 min)', retries: 1 });
  if (p) {
    const r = p.__retries[0];
    delete p.__retries;
    eq('crm down: retry is try 2', r.args[1], 2);
    eq('crm down: retry carries the lead', r.args[0], p);
    check('crm down: retry in about 5 min', r.in >= 280 && r.in <= 301, `in ${r.in} s`);

    const retry = async (attempt, crm) => {
      const body = new URLSearchParams({ payload: JSON.stringify(p), attempt: String(attempt) }).toString();
      await request('POST', '/?test_run_retry=1', { headers: crm ? { 'X-Test-CRM': crm } : {}, body });
      return dump();
    };
    let d = await retry(2, '');
    eq('retry ok: one call', d.calls.length, 1);
    if (d.calls[0]) eq('retry ok: same lead', JSON.parse(d.calls[0].body), p);
    eq('retry ok: log', d.log.map((l) => [l.page, l.form, l.result]), [['window-tinting-edmonton', 'header', 'sent to the CRM on try 2 (422)']]);
    eq('retry ok: nothing left waiting', d.retries.length, 0);

    d = await retry(2, 'down');
    eq('retry 2 down: log', d.log.map((l) => l.result), ['not sent, try 2: cURL error 28: Operation timed out (tries again in 10 min)']);
    eq('retry 2 down: try 3 waiting', d.retries.map((x) => x.args[1]), [3]);
    if (d.retries[0]) check('retry 2 down: in about 10 min', d.retries[0].in >= 580 && d.retries[0].in <= 601, `in ${d.retries[0].in} s`);

    d = await retry(3, 'down');
    eq('retry 3 down: log', d.log.map((l) => l.result), ['not sent, try 3: cURL error 28: Operation timed out']);
    eq('retry 3 down: gives up', d.retries.length, 0);
  }

  // 8. Tools > Ad leads to CRM.
  const a = JSON.parse((await request('GET', '/?test_admin_page=1')).body).html;
  check('admin page: sent row', a.includes('<td>fleet-wraps-edmonton</td><td>bottom</td><td>sent to the CRM (422)</td>'), a);
  check('admin page: skipped row', a.includes('<td>ppf-full-front</td><td>top</td><td>skipped: bot (hidden field filled)</td>'), a);
}

async function runOn(php) {
  passed = 0;
  failed = [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pvw-alc-'));
  const blueprint = path.join(tmp, 'blueprint.json');
  fs.writeFileSync(blueprint, JSON.stringify({
    steps: [
      { step: 'activatePlugin', pluginPath: 'precision-ad-landing-pages/precision-ad-landing-pages.php' },
      { step: 'activatePlugin', pluginPath: 'pvw-ad-leads-to-crm/pvw-ad-leads-to-crm.php' },
    ],
  }));
  port = await freePort();
  const server = spawn(process.execPath, [
    fs.realpathSync(cli), 'server', `--php=${php}`, '--wp=latest', `--port=${port}`, '--workers=1',
    `--mount=${addonDir}:/wordpress/wp-content/plugins/pvw-ad-leads-to-crm`,
    `--mount=${repo}/test/ad-leads/precision-ad-landing-pages:/wordpress/wp-content/plugins/precision-ad-landing-pages`,
    `--blueprint=${blueprint}`, '--verbosity=quiet',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  server.stdout.on('data', (c) => { out += c; });
  server.stderr.on('data', (c) => { out += c; });
  const stop = () => new Promise((resolve) => {
    if (server.exitCode !== null || server.signalCode !== null) return resolve();
    const t = setTimeout(() => server.kill('SIGKILL'), 5000);
    server.once('exit', () => { clearTimeout(t); resolve(); });
    server.kill('SIGTERM');
  });
  const onSignal = () => { server.kill('SIGKILL'); fs.rmSync(tmp, { recursive: true, force: true }); process.exit(130); };
  process.once('SIGINT', onSignal);
  try {
    const started = Date.now();
    let ping = null;
    while (!ping) {
      if (server.exitCode !== null) throw new Error(`Playground exited (${server.exitCode}):\n${out.slice(-3000)}`);
      if (Date.now() - started > 300000) throw new Error(`Playground not ready after 300 s:\n${out.slice(-3000)}`);
      try {
        const r = await request('GET', '/?test_ping=1', { headers: { 'X-Test-Mode': 'probe' } });
        if (r.status === 200 && r.body.startsWith('{')) ping = JSON.parse(r.body);
      } catch {
        // Not up yet.
      }
      if (!ping) await new Promise((res) => setTimeout(res, 1000));
    }
    console.log(`PHP ${ping.php}, WordPress ${ping.wp}, ready in ${Math.round((Date.now() - started) / 1000)} s`);
    eq('add-on is active', ping.active, true);
    eq('test headers reach PHP', ping.mode, 'probe');
    await cases();
  } catch (e) {
    failed.push(`crashed: ${e.stack || e}`);
  } finally {
    process.removeListener('SIGINT', onSignal);
    await stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  for (const f of failed) console.log(`  FAIL ${f}`);
  console.log(`PHP ${php}: ${passed} passed, ${failed.length} failed`);
  return failed.length === 0;
}

let ok = true;
for (const php of versions) {
  ok = (await runOn(php)) && ok;
}
process.exit(ok ? 0 : 1);
