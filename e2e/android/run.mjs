#!/usr/bin/env node
// Runs e2e/scenarios.json against the example app's release build on a
// running emulator. Gestures go through `input motionevent`, and the screen is
// read from `uiautomator dump`. Each scenario gets a screen recording and a
// final screenshot in the output folder.
//
// Usage: node e2e/android/run.mjs [--out DIR] [--only NAME[,NAME...]]
// Needs adb on PATH, one device, and the example app installed.

import {execFileSync, spawn} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';

import {parseCommandLine, runAll, sleep, spec} from '../shared/harness.mjs';

const PACKAGE = 'com.example';
const ACTIVITY = `${PACKAGE}/.MainActivity`;
const PLATFORM = 'android';
// Text that only shows once the app's JS has rendered.
const READY_TEXT = 'Basic List';
const READY_TIMEOUT_MS = 60_000;
const POLL_MS = 500;
// uiautomator refuses to dump while the screen animates; retry that long.
const DUMP_ATTEMPTS = 5;
// Before the first move, so the row's onPressIn has started the drag.
const DEFAULT_HOLD_START_MS = 400;
// After the last move, before lifting.
const DEFAULT_HOLD_END_MS = 300;
// PanResponder only grants on the first MOVE and measures the drag from
// there, so whatever that move covers is lost. A one-pixel first move grabs
// the item where the finger is, as a real touch's first few pixels do.
const GRAB_NUDGE_PX = 1;
// One `input motionevent` per this many dp, between bounds below. Each one
// costs an app_process launch (~100-300 ms), so this also sets drag speed.
const DP_PER_MOVE = 24;
const MIN_MOVES_PER_SEGMENT = 3;
const MAX_MOVES_PER_SEGMENT = 16;
// Lets the drop settle (reorder, grace timer, re-render) before reading.
const SETTLE_MS = 1_000;
// A row that moved by more than this during a press counts as a jump.
const STEADY_TOLERANCE_PX = 2;
const SWIPE_MS = 250;
const MAX_SCROLL_SWIPES = 12;
const RECORD_BIT_RATE = '4000000';
// No adb call should take this long; one that does has hung (e.g. uiautomator
// waiting forever for the app to go idle), so fail the scenario instead.
const ADB_TIMEOUT_MS = 60_000;

const args = parseCommandLine(PLATFORM);

function adb(...argv) {
  return execFileSync('adb', argv, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: ADB_TIMEOUT_MS,
  });
}

function shell(command) {
  return adb('shell', command);
}

const density = Number(
  /(\d+)\s*$/.exec(shell('wm density').trim().split('\n').pop())[1],
) / 160;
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

// The window's view hierarchy as uiautomator XML.
async function dumpHierarchy() {
  for (let attempt = 1; ; attempt++) {
    const out = adb('exec-out', 'uiautomator', 'dump', '/dev/tty');
    const end = out.lastIndexOf('</hierarchy>');
    if (end >= 0) {
      return out.slice(0, end + '</hierarchy>'.length);
    }
    if (attempt === DUMP_ATTEMPTS) {
      throw new Error(`uiautomator dump failed: ${out.trim()}`);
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

  list(name) {
    const {testID} = spec.lists[name];
    const node = this.find(n => n.attrs['resource-id'] === testID);
    if (!node) {
      throw new Error(`List ${name} (testID ${testID}) is not on screen`);
    }
    return node;
  }

  // An item is the row holding a Text with its name: the outermost view
  // inside the list that holds no other text. (Rows that only handle
  // onPressIn aren't marked clickable, so that can't identify them.)
  item(listName, name) {
    const list = this.list(listName);
    const label = this.find(node => node.attrs.text === name, list);
    if (!label) {
      throw new Error(`Item ${name} is not on screen in list ${listName}`);
    }
    return rowOf(list, label);
  }

  // Names of the rows whose centers lie inside the list's frame, in screen
  // order along the list's axis.
  visibleItems(listName) {
    const list = this.list(listName);
    const axis = axisOf(listName);
    const frame = list.bounds;
    const rows = [];

    for (const label of walk(list)) {
      if (label === list || !label.attrs.text) {
        continue;
      }
      const c = center(rowOf(list, label).bounds);
      if (
        c.x >= frame.x1 &&
        c.x <= frame.x2 &&
        c.y >= frame.y1 &&
        c.y <= frame.y2
      ) {
        rows.push({name: label.attrs.text, pos: c[axis]});
      }
    }
    return rows.sort((a, b) => a.pos - b.pos).map(row => row.name);
  }
}

function textsIn(node) {
  let count = 0;
  for (const n of walk(node)) {
    if (n.attrs.text) {
      count++;
    }
  }
  return count;
}

function rowOf(list, label) {
  let row = label;
  while (row.parent && row.parent !== list && textsIn(row.parent) === 1) {
    row = row.parent;
  }
  return row;
}

function center({x1, y1, x2, y2}) {
  return {x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2)};
}

function axisOf(listName) {
  return spec.lists[listName].horizontal ? 'x' : 'y';
}

async function waitForText(text) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if ((await Screen.read()).hasText(text)) {
      return;
    }
    await sleep(POLL_MS);
  }
  throw new Error(`Timed out waiting for "${text}"`);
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
  const [start, end] = axis === 'x' ? [frame.x1, frame.x2] : [frame.y1, frame.y2];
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
async function drag({list, path, holdStartMs, holdEndMs}) {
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
    pause(holdStartMs ?? DEFAULT_HOLD_START_MS),
    motion('MOVE', grab),
  ];
  for (let i = 1; i < points.length; i++) {
    commands.push(...movesBetween(points[i - 1], points[i]));
  }
  commands.push(
    pause(holdEndMs ?? DEFAULT_HOLD_END_MS),
    motion('UP', points[points.length - 1]),
  );
  shell(commands.join('; '));
  await sleep(SETTLE_MS);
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
  await sleep(SETTLE_MS);
}

async function scrollToEnd({list}) {
  let last = '';
  for (let i = 0; i < MAX_SCROLL_SWIPES; i++) {
    const screen = await Screen.read();
    const visible = screen.visibleItems(list).join(' ');
    if (visible === last) {
      return;
    }
    last = visible;
    const frame = screen.list(list).bounds;
    const from = center(frame);
    const to = {...from};
    const axis = axisOf(list);
    const quarter =
      axis === 'x' ? (frame.x2 - frame.x1) / 4 : (frame.y2 - frame.y1) / 4;
    from[axis] += Math.round(quarter);
    to[axis] -= Math.round(quarter);
    shell(`input swipe ${from.x} ${from.y} ${to.x} ${to.y} ${SWIPE_MS}`);
    await sleep(SETTLE_MS);
  }
  throw new Error(`List ${list} kept scrolling after ${MAX_SCROLL_SWIPES} swipes`);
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
  await sleep(SETTLE_MS);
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

async function expectText(text) {
  if (!(await Screen.read()).hasText(text)) {
    throw new Error(`No text "${text}" on screen`);
  }
}

const STEPS = {
  drag,
  hold,
  scrollToEnd,
  tap,
  expectOrder,
  expectText,
};

// ---------------------------------------------------------------------------
// Scenario lifecycle

async function launch() {
  shell(`am start -W -n ${ACTIVITY}`);
  await waitForText(READY_TEXT);
}

async function freshLaunch({rtl}) {
  shell(`pm clear ${PACKAGE}`);
  await launch();
  if (rtl) {
    // forceRTL persists, but only takes effect on a new process.
    await tap('Switch to RTL');
    await tap('OK');
    shell(`am force-stop ${PACKAGE}`);
    await launch();
    await waitForText('Direction: RTL');
  }
}

function startRecording(name) {
  const remote = `/sdcard/e2e-${name}.mp4`;
  const child = spawn(
    'adb',
    ['shell', 'screenrecord', '--bit-rate', RECORD_BIT_RATE, remote],
    {stdio: 'ignore'},
  );
  const exited = new Promise(resolve => child.on('exit', resolve));
  return async () => {
    // SIGINT makes screenrecord finish the file; killing adb would truncate it.
    shell('pkill -INT screenrecord');
    await exited;
    adb('pull', remote, join(args.out, `${name}.mp4`));
    shell(`rm ${remote}`);
  };
}

// A screenshot and the view hierarchy, for reading a failure afterwards.
async function saveFinalScreen(name) {
  const png = execFileSync('adb', ['exec-out', 'screencap', '-p'], {
    maxBuffer: 64 * 1024 * 1024,
    timeout: ADB_TIMEOUT_MS,
  });
  writeFileSync(join(args.out, `${name}.png`), png);
  writeFileSync(join(args.out, `${name}.xml`), await dumpHierarchy());
}

async function runScenario(scenario) {
  await freshLaunch(scenario);
  const stopRecording = startRecording(scenario.name);
  try {
    for (const step of scenario.steps) {
      const [kind, params] = Object.entries(step)[0];
      console.log(`      ${kind} ${JSON.stringify(params)}`);
      await STEPS[kind](params);
    }
  } finally {
    // Best effort: a failure here mustn't hide the scenario's own error.
    await saveFinalScreen(scenario.name).catch(e =>
      console.log(`      couldn't save the final screen: ${e.message}`),
    );
    await stopRecording();
  }
}

await runAll({
  platform: PLATFORM,
  title: 'Android e2e',
  out: args.out,
  only: args.only,
  run: runScenario,
});
