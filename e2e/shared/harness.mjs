// What the platform drivers in e2e/<platform>/run.mjs share: loading
// e2e/scenarios.json, running each scenario and writing the report.

import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';

const e2eDir = join(dirname(fileURLToPath(import.meta.url)), '..');

export const spec = JSON.parse(
  readFileSync(join(e2eDir, 'scenarios.json'), 'utf8'),
);

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// --out DIR (default e2e/artifacts/<platform>) and --only NAME[,NAME...],
// plus any platform-specific string options.
export function parseCommandLine(platform, extraOptions = {}) {
  const {values} = parseArgs({
    options: {
      out: {type: 'string', default: join(e2eDir, 'artifacts', platform)},
      only: {type: 'string'},
      ...extraOptions,
    },
  });
  return values;
}

export function scenariosFor(platform, only) {
  const names = only?.split(',');
  const unknown = names?.filter(
    name => !spec.scenarios.some(s => s.name === name),
  );
  if (unknown?.length) {
    throw new Error(`Unknown scenario(s): ${unknown.join(', ')}`);
  }
  return spec.scenarios.filter(
    s =>
      (!s.platforms || s.platforms.includes(platform)) &&
      (!names || names.includes(s.name)),
  );
}

// Runs each scenario through run(scenario), which throws on failure, then
// writes report.md (and the GitHub step summary) and sets the exit code.
export async function runAll({platform, title, out, only, run}) {
  mkdirSync(out, {recursive: true});
  const results = [];

  for (const scenario of scenariosFor(platform, only)) {
    const started = Date.now();
    console.log(`----  ${scenario.name}`);
    let error = null;
    try {
      await run(scenario);
    } catch (e) {
      error = e;
    }
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    results.push({scenario, error});
    console.log(
      `${error ? 'FAIL' : 'pass'}  ${scenario.name} (${seconds}s)` +
        (error ? `\n      ${error.message}` : ''),
    );
  }

  const failed = results.filter(r => r.error).length;
  const report = [
    `### ${title}: ${results.length - failed}/${results.length} passed`,
    '',
    '| Scenario | Case | Result |',
    '| --- | --- | --- |',
    ...results.map(
      ({scenario, error}) =>
        `| ${scenario.name} | ${scenario.case} | ` +
        `${error ? `❌ ${oneLine(error.message)}` : '✅'} |`,
    ),
    '',
  ].join('\n');
  writeFileSync(join(out, 'report.md'), report);
  if (process.env.GITHUB_STEP_SUMMARY) {
    writeFileSync(process.env.GITHUB_STEP_SUMMARY, report, {flag: 'a'});
  }
  process.exitCode = failed ? 1 : 0;
}

function oneLine(text) {
  return text.replace(/\s+/g, ' ').replace(/\|/g, '\\|');
}
