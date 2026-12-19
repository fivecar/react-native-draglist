#!/usr/bin/env node
// Runs e2e/scenarios.json against the example app's release build on an iOS
// simulator. The gestures and checks live in the XCUITest bundle in
// e2e/ios/Tests; this script builds it once, then runs it per scenario inside
// a screen recording, and saves each scenario's video, final screenshot and
// xcodebuild log in the output folder.
//
// Usage: node e2e/ios/run.mjs --app PATH/example.app [--device NAME]
//          [--out DIR] [--only NAME[,NAME...]]
// Needs Xcode and xcodegen.

import {execFileSync, spawn, spawnSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {parseCommandLine, runAll} from '../shared/harness.mjs';

const PLATFORM = 'ios';
const EXAMPLE_BUNDLE_ID = 'org.reactjs.native.example.example';
const DEFAULT_DEVICE = 'iPhone 16';
const TEST_ID = 'Tests/ScenarioTests/testScenario';
// recordVideo says this on stderr once frames are being written.
const RECORDING_STARTED = /Recording started/;
const MAX_FAILURE_LINES = 5;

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
      '-project', project,
      '-scheme', 'Tests',
      '-destination', `id=${udid}`,
      '-derivedDataPath', derivedData,
      ...extraArgs,
    ],
    {encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env},
  );
}

async function startRecording(udid, file) {
  const child = spawn(
    'xcrun',
    ['simctl', 'io', udid, 'recordVideo', '--codec=h264', '--force', file],
    {stdio: ['ignore', 'ignore', 'pipe']},
  );
  const exited = new Promise(resolve => child.on('exit', resolve));
  await new Promise((resolve, reject) => {
    child.stderr.on('data', chunk => {
      if (RECORDING_STARTED.test(chunk)) {
        resolve();
      }
    });
    exited.then(code => reject(new Error(`recordVideo exited (${code})`)));
  });
  return async () => {
    // SIGINT makes recordVideo finish the file.
    child.kill('SIGINT');
    await exited;
  };
}

// XCTest reports a failure as "FILE:LINE: error: -[Class test] : failed: ...".
const XCTEST_FAILURE = /: error: -\[[^\]]+\] : (?:failed: (?:caught error: )?)?/;

// The XCTest failure lines from an xcodebuild log, for the report. Other
// "error:" lines (e.g. about saving the result bundle) aren't the test's.
function failureSummary(log) {
  const lines = log
    .split('\n')
    .filter(line => XCTEST_FAILURE.test(line))
    .map(line => line.split(XCTEST_FAILURE)[1]);
  return [...new Set(lines)].slice(0, MAX_FAILURE_LINES).join('; ') ||
    'xcodebuild failed; see the log';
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
  async run(scenario) {
    // Each scenario starts from a fresh launch, and the test relaunches the
    // app itself; terminating first just keeps the video's start clean.
    spawnSync('xcrun', ['simctl', 'terminate', udid, EXAMPLE_BUNDLE_ID]);
    const stopRecording = await startRecording(
      udid,
      join(args.out, `${scenario.name}.mp4`),
    );
    let result;
    try {
      result = xcodebuild('test-without-building', udid, [
        `-only-testing:${TEST_ID}`,
      ], {...process.env, TEST_RUNNER_E2E_SCENARIO: scenario.name});
    } finally {
      run('xcrun', [
        'simctl', 'io', udid, 'screenshot',
        join(args.out, `${scenario.name}.png`),
      ]);
      await stopRecording();
    }
    const log = `${result.stdout}\n${result.stderr}`;
    writeFileSync(join(args.out, `${scenario.name}.log`), log);
    if (result.status !== 0) {
      throw new Error(failureSummary(log));
    }
  },
});
