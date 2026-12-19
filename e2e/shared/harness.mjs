// What the platform drivers in e2e/<platform>/run.mjs share: loading
// e2e/scenarios.json, each scenario's lifecycle (prepare, record, run, save
// the final screen) and writing the report.

import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';

const e2eDir = join(dirname(fileURLToPath(import.meta.url)), '..');

export const spec = JSON.parse(
  readFileSync(join(e2eDir, 'scenarios.json'), 'utf8'),
);

// Every step kind a scenario may use; e2e/ios/Tests/Spec.swift decodes the
// same set.
const STEP_KINDS = [
  'drag',
  'hold',
  'swipe',
  'tap',
  'expectOrder',
  'expectText',
];

// React Native architectures that --arch accepts, as the example app names
// them after spec.app.architectureTextPrefix.
const ARCHITECTURES = ['new', 'old'];

// A screen recorder that hasn't started writing frames by then has hung.
const RECORDING_START_TIMEOUT_MS = 30_000;

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Rejects with "<what> timed out" if the promise hasn't settled within ms.
function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} timed out after ${ms / 1000}s`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// --out DIR (default e2e/artifacts/<platform>), --only NAME[,NAME...] and
// --arch new|old (the architecture the app must report; unchecked if absent),
// plus any platform-specific string options.
export function parseCommandLine(platform, extraOptions = {}) {
  const {values} = parseArgs({
    options: {
      out: {type: 'string', default: join(e2eDir, 'artifacts', platform)},
      only: {type: 'string'},
      arch: {type: 'string'},
      ...extraOptions,
    },
  });
  if (values.arch && !ARCHITECTURES.includes(values.arch)) {
    throw new Error(`--arch must be one of ${ARCHITECTURES.join(', ')}`);
  }
  return values;
}

// The text the example app shows when running on that architecture.
export function architectureText(arch) {
  return spec.app.architectureTextPrefix + arch;
}

export function scenariosFor(platform, only) {
  const names = only?.split(',');
  const unknown = names?.filter(
    name => !spec.scenarios.some(s => s.name === name),
  );
  if (unknown?.length) {
    throw new Error(`Unknown scenario(s): ${unknown.join(', ')}`);
  }
  for (const {name, steps} of spec.scenarios) {
    for (const step of steps) {
      const kinds = Object.keys(step);
      if (kinds.length !== 1 || !STEP_KINDS.includes(kinds[0])) {
        throw new Error(
          `Scenario ${name} has a step that isn't exactly one of ` +
            `${STEP_KINDS.join(', ')}: ${JSON.stringify(step)}`,
        );
      }
    }
  }
  return spec.scenarios.filter(
    s =>
      (!s.platforms || s.platforms.includes(platform)) &&
      (!names || names.includes(s.name)),
  );
}

// Runs fn, logging instead of throwing, so teardown can't hide the error
// that a scenario failed with.
async function bestEffort(what, fn) {
  try {
    await fn();
  } catch (e) {
    console.log(`      couldn't ${what}: ${e.message}`);
  }
}

// One scenario, recorded. The driver provides:
// - prepare(scenario): readies the app;
// - startRecording(name): {started, stop}, where started resolves once frames
//   are being written and stop() finishes the video;
// - run(scenario): runs it, throwing on failure;
// - saveFinalScreen(name): keeps what the screen ended on.
async function runRecorded(scenario, driver) {
  await driver.prepare(scenario);
  const recording = driver.startRecording(scenario.name);
  try {
    await withTimeout(
      recording.started,
      RECORDING_START_TIMEOUT_MS,
      'Starting the screen recording',
    );
    await driver.run(scenario);
  } finally {
    await bestEffort('save the final screen', () =>
      driver.saveFinalScreen(scenario.name),
    );
    await bestEffort('finish the recording', recording.stop);
  }
}

// Runs each scenario with the driver (see runRecorded), then
// writes report.md (and the GitHub step summary) and sets the exit code.
export async function runAll({platform, title, out, only, driver}) {
  mkdirSync(out, {recursive: true});
  const results = [];

  for (const scenario of scenariosFor(platform, only)) {
    const started = Date.now();
    console.log(`----  ${scenario.name}`);
    let error = null;
    try {
      await runRecorded(scenario, driver);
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
