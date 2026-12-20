# Welcome

Thank you for being willing to contribute to this project. To make edits and verify what
you've done is correct/ok, please use the example project (in `/example`) to validate your changes.

```console
npm install
cd example
npm install
npm run android   # or `npm run ios`, which takes longer to build
```

Note that whenever you make changes to code in the package itself (e.g. `index.tsx`), you'll need to
update the example app to use it:

```console
npm run build
cd example
npm i .. # This reinstalls the stuff you just built into `/dist`
npm run android
npm run ios
```

## Validation
I've unfortunately had no time to write tests for this, nor do I have the expertise to know how to
test panResponder stuff correctly. So if you can believe it, all changes need to be manually tested
in this package.

### Test Cases

**You must test on both Android and iOS!** Annoyingly, the native implementations of lists and
animations are different enough between the platforms that we often find one OS works great while
the other goes janky/wonky.

When testing in the example app, please consider at least the following:
- Dragging items in the short list. This is the basic case.
- Beginning to drag an item, but then placing it back where you started.
- Dragging items in the long, scrolling list.
- Dragging items in the scrolling list beyond its bottom or top extent to test auto-scrolling.
- Swiping the scrolling list with your finger on a row, as when scrolling, and checking that every
  row is left in its slot.
- Tapping "Scroll to End" and "Scroll to Top" to make sure forwardRefs aren't broken.
- Dragging in the horizontal list.

### Automated device tests

The cases above also run as device tests, from `e2e/scenarios.json`, on every PR that touches
`src/`, `example/` or `e2e/`: the E2E workflow builds the example app in release mode and drives it
on an Android emulator and an iOS simulator, each on React Native's new and old architectures.
Each scenario's screen recording, final screenshot and logs are uploaded as the run's artifacts
(`e2e-android-new`, `e2e-ios-old`, etc.), so you can watch what happened. Watch them for a change
that moves things around: the tests check where rows end up, not how smoothly they got there.

To run them locally against a release build of the example app:

- Android: with one emulator or device on `adb` and the app installed,
  `node e2e/android/run.mjs`.
- iOS: with Xcode and [XcodeGen](https://github.com/yonaskolb/XcodeGen) (`brew install xcodegen`),
  `node e2e/ios/run.mjs --app PATH/TO/example.app`.

Both take `--only NAME[,NAME...]` to run some scenarios, `--arch new|old` to check which
architecture the app was built for, and `--out DIR` (default `e2e/artifacts/<platform>`).

They don't replace trying a change on real hardware: how a drag feels, jank, and conflicts with
native gestures still need a person and a phone.

## Releases
Merged changes collect on `main` until a maintainer has tried them on real hardware. Then a maintainer
runs the Release workflow by hand, which publishes everything since the last release as one version,
with notes built from the squashed commit messages. So PR titles follow
[Conventional Commits](https://www.conventionalcommits.org/): `fix: ...` makes the next release at least
a patch and `feat: ...` at least a minor version.

## Thank You!
I will try to be active on PRs and issues to help contributors as much as possible. Thanks!