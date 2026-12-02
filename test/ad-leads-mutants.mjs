#!/usr/bin/env node
// Breaks the ad leads add-on on purpose, one change at a time, in a scratch
// copy (the real file is never touched), and checks that
// test/ad-leads-to-crm.mjs fails every time. One Playground at a time.
//
//   node test/ad-leads-mutants.mjs          PHP 8.3
//   node test/ad-leads-mutants.mjs 7.4

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = path.join(here, '..', 'wp-plugin', 'pvw-ad-leads-to-crm', 'pvw-ad-leads-to-crm.php');
const suite = path.join(here, 'ad-leads-to-crm.mjs');
const php = process.argv[2] || '8.3';

// [what breaks, [[exact text, replacement], ...]]: each text must occur exactly once.
const MUTANTS = [
  ['fleet service name changes', [["return 'Fleet Wrap (Multiple Vehicles)';", "return 'Fleet Wrap';"]]],
  ['her answer is ignored', [["if ( ! is_array( $json ) || empty( $json['success'] ) ) {", 'if ( false ) {']]],
  ['honeypot is ignored', [["if ( '' !== trim( pvw_alc_str( $post, 'palp_hp' ) ) ) {", 'if ( false ) {']]],
  ['time floor is ignored', [['< PVW_ALC_MIN_MS', '< 0']]],
  ['capture starts at admin_init', [["add_action( 'init', 'pvw_alc_maybe_capture', -1000 );", "add_action( 'admin_init', 'pvw_alc_maybe_capture', -1000 );"]]],
  ['a later buffer hides her answer', [
    ['while ( ob_get_level() > $level + 1 ) {', 'while ( false ) {'],
    ['if ( ob_get_level() === $level + 1 ) {', 'if ( ob_get_level() > $level ) {'],
  ]],
  ['our output is not swallowed', [
    ["answer.\n\tob_start();", 'answer.'],
    ["\tob_end_clean();\n}", '}'],
  ]],
  ['a lead is captured twice', [["if ( $armed ) {\n\t\treturn;", "if ( false ) {\n\t\treturn;"]]],
  ['form plumbing reaches the note', [[" || 0 === strpos( $key, '_' ) || preg_match( '/nonce|captcha|turnstile|^security$/i', $key )", '']]],
  ['422 counts as a failure', [['if ( is_wp_error( $res ) ) {', 'if ( is_wp_error( $res ) || 422 === wp_remote_retrieve_response_code( $res ) ) {']]],
  ['no retry when the CRM is down', [['if ( $attempt < PVW_ALC_TRIES ) {', 'if ( false ) {']]],
  ['shade loses its %', [["$value . '%'", '$value']]],
  ['partial wrap becomes color change', [["'Partial Wrap' : 'Color Change Wrap'", "'Color Change Wrap' : 'Color Change Wrap'"]]],
  ['cookie beats the page address', [[
    "$a[ $k ] = pvw_alc_clean( '' !== $v ? $v : pvw_alc_str( $cookies, $k ), 300 );",
    "$c = pvw_alc_str( $cookies, $k ); $a[ $k ] = pvw_alc_clean( '' !== $c ? $c : $v, 300 );",
  ]]],
  ['nested fields print Array', [[
    "\t\t$flat = array();\n\t\tarray_walk_recursive(",
    "\t\treturn implode( ', ', array_map( 'strval', $v ) );\n\t\t$flat = array();\n\t\tarray_walk_recursive(",
  ]]],
];

const original = fs.readFileSync(source, 'utf8');
let survived = 0;
for (const [name, edits] of MUTANTS) {
  let text = original;
  for (const [from, to] of edits) {
    const n = text.split(from).length - 1;
    if (n !== 1) {
      console.log(`BAD MUTANT ${name}: found ${n} times: ${JSON.stringify(from)}`);
      survived++;
      text = null;
      break;
    }
    text = text.replace(from, () => to);
  }
  if (text === null) continue;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvw-alc-mutant-'));
  try {
    fs.writeFileSync(path.join(dir, 'pvw-ad-leads-to-crm.php'), text);
    const r = spawnSync(process.execPath, [suite, php], {
      env: { ...process.env, PVW_ALC_PLUGIN_DIR: dir },
      encoding: 'utf8',
      timeout: 600000,
    });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    const fails = out.split('\n').filter((l) => l.startsWith('  FAIL'));
    if (r.status === 0) {
      survived++;
      console.log(`SURVIVED ${name}`);
    } else if (!fails.length) {
      survived++;
      console.log(`NO VERDICT ${name} (exit ${r.status}):\n${out.slice(-1500)}`);
    } else {
      console.log(`killed   ${name}: ${fails.length} failed, first:${fails[0].slice(6, 200)}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
if (fs.readFileSync(source, 'utf8') !== original) {
  console.log('THE REAL ADD-ON FILE CHANGED DURING THE RUN');
  process.exit(2);
}
console.log(survived ? `${survived} of ${MUTANTS.length} mutants survived` : `all ${MUTANTS.length} mutants killed`);
process.exit(survived ? 1 : 0);
