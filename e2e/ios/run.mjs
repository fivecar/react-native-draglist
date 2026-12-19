#!/usr/bin/env node
// Runs e2e/scenarios.json against the example app's release build on an iOS
// simulator. The gestures and checks live in the XCUITest bundle in
// e2e/ios/Tests; this script builds it once, then runs it per scenario inside
// a screen recording, and saves each scenario's video, final screenshot and
// xcodebuild log in the output folder.
//
// Usage: node e2e/ios/run.mjs --app PATH/example.app [--device NAME]
//          [--out DIR] [--only NAME[,NAME...]] [--arch new|old]
// Needs Xcode and xcodegen.

import {execFileSync, spawn, spawnSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {
  ARCHITECTURE_CHECK,
  exitOf,
  parseCommandLine,
  runAll,
  sleep,
  spec,
} from '../shared/harness.mjs';

const PLATFORM = 'ios';
const DEFAULT_DEVICE = 'iPhone 16';
const SCENARIO_TEST = 'Tests/ScenarioTests/testScenario';
const ARCHITECTURE_TEST = 'Tests/ScenarioTests/testArchitecture';
// recordVideo says this on stderr once frames are being written.
const RECORDING_STARTED = /Recording started/;
const MAX_FAILURE_LINES = 5;
// Each test run reinstalls the XCUITest runner, and the simulator sometimes
// refuses to launch it while the previous install is still finishing. No test
// ran then, so the run is retried after a pause.
const RUNNER_BUSY = /is installing or uninstalling, and cannot be launched/;
const RUNNER_BUSY_RETRIES = 2;
const RUNNER_BUSY_WAIT_MS = 5000;

const here = dirname(fileURLToPath(import.meta.url));
const args = parseCommandLine(PLATFORM, {
  app: {type: 'string'},
  device: {type: 'string', default: DEFAULT_DEVICE},
});
if (!args.app) {
  throw new Error('--app PATH/example.app is required');
}
const project = join(here, 'E2E.xcodeproj');
const derivedData = join(here, 'build');

function run(command, argv, options = {}) {
  return execFileSync(command, argv, {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    ...options,
  });
}

// Runtime ids look like com.apple.CoreSimulator.SimRuntime.iOS-18-5.
const IOS_RUNTIME = /\.iOS-(\d+)-(\d+)$/;

function compareVersions(a, b) {
  return a[0] - b[0] || a[1] - b[1];
}

// The simulator with that name on the newest iOS runtime that the selected
// Xcode can test against (runners carry newer runtimes than its SDK), booted.
function bootSimulator(name) {
  const sdk = run('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-version'])
    .trim()
    .split('.')
    .map(Number);
  const {devices} = JSON.parse(
    run('xcrun', ['simctl', 'list', 'devices', 'available', '--json']),
  );
  const runtimes = Object.keys(devices)
    .map(id => ({id, version: IOS_RUNTIME.exec(id)?.slice(1).map(Number)}))
    .filter(
      ({id, version}) =>
        version &&
        compareVersions(version, sdk) <= 0 &&
        devices[id].some(d => d.name === name),
    )
    .sort((a, b) => compareVersions(a.version, b.version))
    .map(({id}) => id);
  if (!runtimes.length) {
    throw new Error(
      `No available ${name} simulator on iOS ${sdk.join('.')} or older`,
    );
  }
  const {udid} = devices[runtimes.at(-1)].find(d => d.name === name);
  run('xcrun', ['simctl', 'bootstatus', udid, '-b'], {stdio: 'inherit'});
  return udid;
}

function xcodebuild(action, udid, extraArgs = [], env = process.env) {
  return spawnSync(
    'xcodebuild',
    [
      action,
      '-project',
      project,
      '-scheme',
      'Tests',
      '-destination',
      `id=${udid}`,
      '-derivedDataPath',
      derivedData,
      ...extraArgs,
    ],
    {encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env},
  );
}

function startRecording(udid, file) {
  const child = spawn(
    'xcrun',
    ['simctl', 'io', udid, 'recordVideo', '--codec=h264', '--force', file],
    {stdio: ['ignore', 'ignore', 'pipe']},
  );
  const exited = exitOf(child);
  const started = new Promise((resolve, reject) => {
    // Chunks can split a line, so match what has arrived so far.
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      stderr += chunk;
      if (RECORDING_STARTED.test(stderr)) {
        resolve();
      }
    });
    exited.then(code => reject(new Error(`recordVideo exited (${code})`)));
  });
  return {
    started,
    async stop() {
      // SIGINT makes recordVideo finish the file.
      child.kill('SIGINT');
      await exited;
    },
  };
}

// XCTest reports a failure as "FILE:LINE: error: -[Class test] : failed: ...".
const XCTEST_FAILURE =
  /: error: -\[[^\]]+\] : (?:failed: (?:caught error: )?)?/;

// The XCTest failure lines from an xcodebuild log, for the report. Other
// "error:" lines (e.g. about saving the result bundle) aren't the test's.
function failureSummary(log) {
  const lines = log
    .split('\n')
    .filter(line => XCTEST_FAILURE.test(line))
    .map(line => line.split(XCTEST_FAILURE)[1]);
  return (
    [...new Set(lines)].slice(0, MAX_FAILURE_LINES).join('; ') ||
    'xcodebuild failed; see the log'
  );
}

// Runs one XCUITest method against the installed app, with the environment
// that ScenarioTests reads (E2E_SCENARIO, E2E_ARCH), writing xcodebuild's log
// to logFile. Throws the XCTest failures if it fails.
async function runTest(udid, test, env, logFile) {
  const testEnv = {...process.env};
  for (const [key, value] of Object.entries(env)) {
    testEnv[`TEST_RUNNER_${key}`] = value;
  }
  for (let attempt = 1; ; attempt++) {
    const result = xcodebuild(
      'test-without-building',
      udid,
      [`-only-testing:${test}`],
      testEnv,
    );
    const log = `${result.stdout}\n${result.stderr}`;
    // Every attempt's log is kept, so a retry leaves a trace.
    writeFileSync(logFile, `=== attempt ${attempt}\n${log}`, {
      flag: attempt === 1 ? 'w' : 'a',
    });
    if (result.status === 0) {
      return;
    }
    if (!RUNNER_BUSY.test(log) || attempt > RUNNER_BUSY_RETRIES) {
      throw new Error(failureSummary(log));
    }
    console.log(
      '      the simulator was still installing the test runner; retrying',
    );
    await sleep(RUNNER_BUSY_WAIT_MS);
  }
}

const udid = bootSimulator(args.device);
run('xcrun', ['simctl', 'install', udid, args.app], {stdio: 'inherit'});
run('xcodegen', ['generate', '--spec', join(here, 'project.yml')], {
  stdio: 'inherit',
});
const build = xcodebuild('build-for-testing', udid);
if (build.status !== 0) {
  console.error(build.stdout, build.stderr);
  throw new Error('Building the XCUITest bundle failed');
}
await runAll({
  platform: PLATFORM,
  title: 'iOS e2e',
  out: args.out,
  only: args.only,
  arch: args.arch,
  driver: {
    checkArchitecture: arch =>
      runTest(
        udid,
        ARCHITECTURE_TEST,
        {E2E_ARCH: arch},
        join(args.out, `${ARCHITECTURE_CHECK}.log`),
      ),
    // Each scenario starts from a fresh launch, and the test relaunches the
    // app itself; terminating first just keeps the video's start clean.
    prepare() {
      spawnSync('xcrun', ['simctl', 'terminate', udid, spec.app.iosBundleId]);
    },
    startRecording: name => startRecording(udid, join(args.out, `${name}.mp4`)),
    run: scenario =>
      runTest(
        udid,
        SCENARIO_TEST,
        {E2E_SCENARIO: scenario.name},
        join(args.out, `${scenario.name}.log`),
      ),
    saveFinalScreen(name) {
      run('xcrun', [
        'simctl',
        'io',
        udid,
        'screenshot',
        join(args.out, `${name}.png`),
      ]);
    },
  },
});
