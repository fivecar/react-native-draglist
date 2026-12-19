#!/usr/bin/env node
// Runs e2e/scenarios.json against the example app's release build on a
// running emulator. Gestures go through `input motionevent`, and the screen is
// read from `uiautomator dump`. Each scenario gets a screen recording and a
// final screenshot in the output folder.
//
// Usage: node e2e/android/run.mjs [--out DIR] [--only NAME[,NAME...]]
//          [--arch new|old]
// Needs adb on PATH, one device, and the example app installed.

import {execFileSync, spawn} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';

import {
  architectureText,
  exitOf,
  parseCommandLine,
  runAll,
  sleep,
  spec,
} from '../shared/harness.mjs';

const {app, timing} = spec;
const ACTIVITY = `${app.androidPackage}/.MainActivity`;
// What am start prints, while still exiting 0, when it can't start an activity.
const AM_START_ERROR = /^Error.*$/m;
const PLATFORM = 'android';
const POLL_MS = 500;
// uiautomator refuses to dump while the screen animates; retry that long.
const DUMP_ATTEMPTS = 5;
// PanResponder only grants on the first MOVE and measures the drag from
// there, so whatever that move covers is lost. A one-pixel first move grabs
// the item where the finger is, as a real touch's first few pixels do.
const GRAB_NUDGE_PX = 1;
// One `input motionevent` per this many dp, between bounds below. Each one
// costs an app_process launch (~100-300 ms), so this also sets drag speed.
const DP_PER_MOVE = 24;
const MIN_MOVES_PER_SEGMENT = 3;
const MAX_MOVES_PER_SEGMENT = 16;
// A row that moved by more than this during a press counts as a jump.
const STEADY_TOLERANCE_PX = 2;
// Neighboring rows' edges may be this far apart or overlap this much and
// still count as tiled. Row borders round to whole physical pixels here, one
// each way, where iOS reports frames in points (see ScenarioTests.swift).
const TILE_TOLERANCE_PX = 2;
const RECORD_BIT_RATE = '4000000';
// screenrecord's own maximum, and its default; a scenario that outlasts it
// loses the rest of its video.
const RECORD_TIME_LIMIT_S = 180;
// No adb call should take this long; one that does has hung (e.g. uiautomator
// waiting forever for the app to go idle), so fail the scenario instead.
const ADB_TIMEOUT_MS = 60_000;
// How long a force-stopped app's activity may take to leave the system's
// records (its process death is handled asynchronously).
const STOP_TIMEOUT_MS = 10_000;
// How `dumpsys activity activities` lists each activity in a task, as
// "    Hist  #0: ActivityRecord{... com.example/.MainActivity t15}" (with a
// leading "* " under -a). See ActivityRecord.dumpActivity in AOSP.
const HISTORY_ENTRY = /^\s*(?:\* )?Hist +#\d+: /;

const args = parseCommandLine(PLATFORM);

// How much of a failed adb command to quote; gestures run long ones.
const MAX_QUOTED_COMMAND = 120;

function adb(...argv) {
  try {
    return execFileSync('adb', argv, {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: ADB_TIMEOUT_MS,
    });
  } catch (e) {
    const command = argv.join(' ').slice(0, MAX_QUOTED_COMMAND);
    throw new Error(`adb ${command}: ${e.message}`);
  }
}

function shell(command) {
  return adb('shell', command);
}

const density =
  Number(/(\d+)\s*$/.exec(shell('wm density').trim().split('\n').pop())[1]) /
  160;
const dp = n => Math.round(n * density);

// ---------------------------------------------------------------------------
// Screen hierarchy

function parseBounds(text) {
  const [x1, y1, x2, y2] = text.match(/\d+/g).map(Number);
  return {x1, y1, x2, y2};
}

function parseHierarchy(xml) {
  const root = {children: [], attrs: {}};
  const stack = [root];
  const tag = /<node\b([^>]*?)(\/?)>|<\/node>/g;
  let match;

  while ((match = tag.exec(xml))) {
    if (match[0] === '</node>') {
      stack.pop();
      continue;
    }
    const attrs = {};
    for (const [, key, value] of match[1].matchAll(/([\w-]+)="([^"]*)"/g)) {
      attrs[key] = value
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
    }
    const node = {
      attrs,
      bounds: parseBounds(attrs.bounds),
      parent: stack[stack.length - 1],
      children: [],
    };
    node.parent.children.push(node);
    if (!match[2]) {
      stack.push(node);
    }
  }
  return root;
}

function* walk(node) {
  yield node;
  for (const child of node.children) {
    yield* walk(child);
  }
}

// uiautomator couldn't read the window within DUMP_ATTEMPTS: the screen kept
// animating, or the window had no view hierarchy yet ("null root node"), as a
// starting app's blank first frame doesn't.
class DumpFailedError extends Error {
  name = 'DumpFailedError';
}

// The window's view hierarchy as uiautomator XML.
async function dumpHierarchy() {
  for (let attempt = 1; ; attempt++) {
    const out = adb('exec-out', 'uiautomator', 'dump', '/dev/tty');
    const end = out.lastIndexOf('</hierarchy>');
    if (end >= 0) {
      return out.slice(0, end + '</hierarchy>'.length);
    }
    if (attempt === DUMP_ATTEMPTS) {
      throw new DumpFailedError(`uiautomator dump failed: ${out.trim()}`);
    }
    await sleep(POLL_MS);
  }
}

class Screen {
  constructor(root) {
    this.root = root;
  }

  static async read() {
    return new Screen(parseHierarchy(await dumpHierarchy()));
  }

  find(predicate, within = this.root) {
    for (const node of walk(within)) {
      if (node !== within && predicate(node)) {
        return node;
      }
    }
    return null;
  }

  hasText(text) {
    return !!this.find(node => node.attrs.text === text);
  }

  findList(name) {
    const {testID} = spec.lists[name];
    return this.find(n => n.attrs['resource-id'] === testID);
  }

  list(name) {
    const node = this.findList(name);
    if (!node) {
      const {testID} = spec.lists[name];
      throw new Error(`List ${name} (testID ${testID}) is not on screen`);
    }
    return node;
  }

  // The row whose testID names the item (see rowTestIDPrefix).
  item(listName, name) {
    const id = spec.rowTestIDPrefix + name;
    const row = this.find(
      node => node.attrs['resource-id'] === id,
      this.list(listName),
    );
    if (!row) {
      throw new Error(`Item ${name} is not on screen in list ${listName}`);
    }
    return row;
  }

  // The rows whose centers lie inside the list's frame, as {name, bounds}, in
  // screen order along the list's axis.
  visibleRows(listName) {
    const list = this.list(listName);
    const axis = axisOf(listName);
    const frame = list.bounds;
    const rows = [];

    for (const node of walk(list)) {
      const id = node.attrs['resource-id'] ?? '';
      if (!id.startsWith(spec.rowTestIDPrefix)) {
        continue;
      }
      const c = center(node.bounds);
      if (
        c.x >= frame.x1 &&
        c.x <= frame.x2 &&
        c.y >= frame.y1 &&
        c.y <= frame.y2
      ) {
        rows.push({
          name: id.slice(spec.rowTestIDPrefix.length),
          bounds: node.bounds,
          pos: c[axis],
        });
      }
    }
    return rows.sort((a, b) => a.pos - b.pos);
  }

  visibleItems(listName) {
    return this.visibleRows(listName).map(row => row.name);
  }
}

function center({x1, y1, x2, y2}) {
  return {x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2)};
}

function axisOf(listName) {
  return spec.lists[listName].horizontal ? 'x' : 'y';
}

async function waitForText(text) {
  const deadline = Date.now() + timing.launchTimeoutMs;
  let dumpFailure;
  while (Date.now() < deadline) {
    try {
      if ((await Screen.read()).hasText(text)) {
        return;
      }
      dumpFailure = undefined;
    } catch (error) {
      // A starting app's window can't be read until its first frame; until
      // the launch timeout, that's "not there yet".
      if (!(error instanceof DumpFailedError)) {
        throw error;
      }
      dumpFailure = error;
    }
    await sleep(POLL_MS);
  }
  const detail = dumpFailure ? ` (${dumpFailure.message})` : '';
  throw new Error(`Timed out waiting for "${text}"${detail}`);
}

// Every list's visible rows and where they are, or null for a list that isn't
// on screen (e.g. behind a dialog), as a string to compare reads by.
function rowLayout(screen) {
  return JSON.stringify(
    Object.keys(spec.lists).map(list =>
      screen.findList(list)
        ? screen.visibleRows(list).map(({name, bounds}) => [name, bounds])
        : null,
    ),
  );
}

// Waits until the rows have stopped moving (see timing in scenarios.json).
async function settle(minMs = timing.settleMinMs) {
  await sleep(minMs);
  const deadline = Date.now() + timing.settleTimeoutMs;
  let previous = rowLayout(await Screen.read());
  for (;;) {
    await sleep(timing.settlePollMs);
    const current = rowLayout(await Screen.read());
    if (current === previous) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `Rows were still moving ${timing.settleTimeoutMs / 1000}s after ` +
          `the gesture`,
      );
    }
    previous = current;
  }
}

// ---------------------------------------------------------------------------
// Gestures

// Resolves one waypoint (see scenarios.json) to a screen point. Points past an
// edge keep the dragged item's cross-axis position.
function resolvePoint(screen, listName, waypoint, origin) {
  const axis = axisOf(listName);
  if (typeof waypoint === 'string') {
    return center(screen.item(listName, waypoint).bounds);
  }
  if (waypoint.item) {
    const point = center(screen.item(listName, waypoint.item).bounds);
    point[axis] += dp(waypoint.alongDp ?? 0);
    return point;
  }
  const frame = screen.list(waypoint.list).bounds;
  const [start, end] =
    axis === 'x' ? [frame.x1, frame.x2] : [frame.y1, frame.y2];
  const point = {...origin};
  point[axis] =
    waypoint.edge === 'end'
      ? end + dp(waypoint.beyondDp)
      : start - dp(waypoint.beyondDp);
  return point;
}

function motion(action, {x, y}) {
  return `input motionevent ${action} ${x} ${y}`;
}

function pause(ms) {
  return `sleep ${(ms / 1000).toFixed(3)}`;
}

function movesBetween(a, b) {
  const distance = Math.hypot(b.x - a.x, b.y - a.y);
  const count = Math.min(
    MAX_MOVES_PER_SEGMENT,
    Math.max(MIN_MOVES_PER_SEGMENT, Math.ceil(distance / dp(DP_PER_MOVE))),
  );
  return Array.from({length: count}, (_, i) => {
    const t = (i + 1) / count;
    return motion('MOVE', {
      x: Math.round(a.x + (b.x - a.x) * t),
      y: Math.round(a.y + (b.y - a.y) * t),
    });
  });
}

// The whole gesture runs as one shell command, so adb's per-call latency
// can't stall the pointer mid-drag.
async function drag({list, path, holdStartMs, holdEndMs, settleMinMs}) {
  const screen = await Screen.read();
  const origin = resolvePoint(screen, list, path[0]);
  const points = path.map(waypoint =>
    resolvePoint(screen, list, waypoint, origin),
  );
  const axis = axisOf(list);
  const grab = {...points[0]};
  grab[axis] += Math.sign(points[1][axis] - points[0][axis]) * GRAB_NUDGE_PX;
  const commands = [
    motion('DOWN', points[0]),
    pause(holdStartMs ?? timing.holdStartMs),
    motion('MOVE', grab),
  ];
  for (let i = 1; i < points.length; i++) {
    commands.push(...movesBetween(points[i - 1], points[i]));
    if (path[i].holdMs) {
      commands.push(pause(path[i].holdMs));
    }
  }
  commands.push(
    pause(holdEndMs ?? timing.holdEndMs),
    motion('UP', points[points.length - 1]),
  );
  shell(commands.join('; '));
  await settle(settleMinMs);
}

// Presses an item without moving and checks mid-press that no row in its list
// has shifted.
async function hold({list, item, ms}) {
  const before = await Screen.read();
  const point = center(before.item(list, item).bounds);
  shell(motion('DOWN', point));
  try {
    await sleep(ms);
    const during = await Screen.read();
    for (const name of before.visibleItems(list)) {
      const a = before.item(list, name).bounds;
      const b = during.item(list, name).bounds;
      const shift = Math.max(
        Math.abs(a.x1 - b.x1),
        Math.abs(a.y1 - b.y1),
        Math.abs(a.x2 - b.x2),
        Math.abs(a.y2 - b.y2),
      );
      if (shift > STEADY_TOLERANCE_PX) {
        throw new Error(
          `${name} moved ${shift}px while ${item} was pressed without moving`,
        );
      }
    }
  } finally {
    shell(motion('UP', point));
  }
  await settle();
}

async function swipe({list, path, ms}) {
  const screen = await Screen.read();
  const from = resolvePoint(screen, list, path[0]);
  const to = resolvePoint(screen, list, path[1], from);
  shell(`input swipe ${from.x} ${from.y} ${to.x} ${to.y} ${ms}`);
  await settle();
}

// Android Buttons render their titles in caps, so labels match regardless of
// case.
async function tap(label) {
  const wanted = label.toLowerCase();
  const node = (await Screen.read()).find(
    n => n.attrs.text?.toLowerCase() === wanted,
  );
  if (!node) {
    throw new Error(`Nothing labeled "${label}" to tap`);
  }
  const {x, y} = center(node.bounds);
  shell(`input tap ${x} ${y}`);
  await settle();
}

// ---------------------------------------------------------------------------
// Checks

function containsRun(items, run) {
  const start = items.indexOf(run[0]);
  return start >= 0 && run.every((name, i) => items[start + i] === name);
}

async function expectOrder({list, run}) {
  const visible = (await Screen.read()).visibleItems(list);
  if (!containsRun(visible, run)) {
    throw new Error(
      `List ${list} shows [${visible.join(', ')}], expected the run [${run.join(', ')}]`,
    );
  }
}

// Each visible row must start where the one before it ends, in screen order
// (mirrored lists included, since bounds are in screen coordinates).
function expectTiled(screen, list) {
  const [start, end] = axisOf(list) === 'x' ? ['x1', 'x2'] : ['y1', 'y2'];
  const rows = screen.visibleRows(list);
  for (let i = 1; i < rows.length; i++) {
    const gap = rows[i].bounds[start] - rows[i - 1].bounds[end];
    if (Math.abs(gap) > TILE_TOLERANCE_PX) {
      throw new Error(
        `List ${list} isn't tiled: ${rows[i].name} starts ${gap}px ` +
          `${gap > 0 ? 'after' : 'into'} ${rows[i - 1].name}`,
      );
    }
  }
}

async function expectText(text) {
  if (!(await Screen.read()).hasText(text)) {
    throw new Error(`No text "${text}" on screen`);
  }
}

const STEPS = {
  drag,
  hold,
  swipe,
  tap,
  expectOrder,
  expectText,
};

// ---------------------------------------------------------------------------
// Scenario lifecycle

async function launch() {
  // No -W: it only waits for the activity to be displayed, which
  // waitForText(readyText) checks too, with a screenshot when it times out.
  const output = shell(`am start -n ${ACTIVITY}`);
  // am start exits 0 even when it can't start the activity.
  const error = AM_START_ERROR.exec(output);
  if (error) {
    throw new Error(`am start -n ${ACTIVITY}: ${error[0]}`);
  }
  await waitForText(app.readyText);
}

// Whether a task still holds the app's activity, finishing or not. Only
// history entries count; other lines (e.g. mLastPausedActivity) may still name
// a removed activity.
function hasActivityRecord() {
  return shell('dumpsys activity activities')
    .split('\n')
    .some(
      line =>
        HISTORY_ENTRY.test(line) &&
        line.includes(` ${ACTIVITY} `),
    );
}

// Force-stops the app and waits until the system has dropped its activity.
// Removing a task whose activity is still finishing (as `pm clear` does to a
// running app) defers killing the package's processes by a second
// (ActivityTaskSupervisor's KILL_TASK_PROCESSES_TIMEOUT_MS), and that kill
// takes whichever process the package has by then: the next launch's, which
// leaves a blank window forever. With the activity gone, it kills at once.
async function stopApp() {
  shell(`am force-stop ${app.androidPackage}`);
  const deadline = Date.now() + STOP_TIMEOUT_MS;
  while (hasActivityRecord()) {
    if (Date.now() >= deadline) {
      throw new Error(`${ACTIVITY} still exists after am force-stop`);
    }
    await sleep(POLL_MS);
  }
}

async function freshLaunch({rtl}) {
  // Each check's saved device log starts here.
  adb('logcat', '-c');
  await stopApp();
  shell(`pm clear ${app.androidPackage}`);
  await launch();
  if (rtl) {
    // forceRTL persists, but only takes effect on a new process.
    await tap('Switch to RTL');
    await tap('OK');
    await stopApp();
    await launch();
    await waitForText(app.rtlText);
  }
}

// Fails unless the app runs on that architecture.
async function checkArchitecture(arch) {
  await freshLaunch({rtl: false});
  const expected = architectureText(arch);
  const shown = (await Screen.read()).find(node =>
    node.attrs.text?.startsWith(app.architectureTextPrefix),
  )?.attrs.text;
  if (shown !== expected) {
    throw new Error(
      `The app shows "${shown ?? 'no architecture'}", expected "${expected}"`,
    );
  }
}

function startRecording(name) {
  const remote = `/sdcard/e2e-${name}.mp4`;
  shell(`rm -f ${remote}`);
  const child = spawn(
    'adb',
    [
      'shell',
      'screenrecord',
      '--bit-rate',
      RECORD_BIT_RATE,
      '--time-limit',
      String(RECORD_TIME_LIMIT_S),
      remote,
    ],
    {stdio: 'ignore'},
  );
  const exited = exitOf(child);
  return {
    started: recordingStarted(remote, exited),
    async stop() {
      // SIGINT makes screenrecord finish the file; killing adb would truncate
      // it.
      // It may have exited already (time limit, crash); keep what it wrote.
      shell('pkill -INT screenrecord || true');
      await exited;
      adb('pull', remote, join(args.out, `${name}.mp4`));
      shell(`rm ${remote}`);
    },
  };
}

// screenrecord starts writing its file once the encoder has its first frame.
async function recordingStarted(remote, exited) {
  let exitCode;
  exited.then(code => {
    exitCode = code;
  });
  while (Number(shell(`stat -c %s ${remote} 2>/dev/null || echo 0`)) === 0) {
    if (exitCode !== undefined) {
      throw new Error(`screenrecord exited (${exitCode})`);
    }
    await sleep(POLL_MS);
  }
}

// A screenshot, the view hierarchy and the device log since the check's
// launch, for reading a failure afterwards.
async function saveFinalScreen(name) {
  const png = execFileSync('adb', ['exec-out', 'screencap', '-p'], {
    maxBuffer: 64 * 1024 * 1024,
    timeout: ADB_TIMEOUT_MS,
  });
  writeFileSync(join(args.out, `${name}.png`), png);
  // Before the hierarchy, which a hung or blank window can fail to give.
  writeFileSync(join(args.out, `${name}.logcat.txt`), adb('logcat', '-d'));
  writeFileSync(join(args.out, `${name}.xml`), await dumpHierarchy());
}

async function run(scenario) {
  for (const step of scenario.steps) {
    const [kind, params] = Object.entries(step)[0];
    console.log(`      ${kind} ${JSON.stringify(params)}`);
    await STEPS[kind](params);
  }
  const screen = await Screen.read();
  for (const list of Object.keys(spec.lists)) {
    expectTiled(screen, list);
  }
}

await runAll({
  platform: PLATFORM,
  title: 'Android e2e',
  out: args.out,
  only: args.only,
  arch: args.arch,
  driver: {
    checkArchitecture,
    prepare: freshLaunch,
    startRecording,
    run,
    saveFinalScreen,
  },
});
