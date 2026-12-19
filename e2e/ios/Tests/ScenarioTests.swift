import XCTest

// Runs one scenario from e2e/scenarios.json, named by the E2E_SCENARIO
// environment variable (set TEST_RUNNER_E2E_SCENARIO for xcodebuild), against
// the installed example app. e2e/ios/run.mjs runs every scenario this way, so
// each gets its own launch and screen recording.
final class ScenarioTests: XCTestCase {
  override func setUpWithError() throws {
    try super.setUpWithError()
    continueAfterFailure = false
  }

  func testScenario() throws {
    let name = try environment("E2E_SCENARIO")
    let spec = try Spec.load()
    let scenario = try XCTUnwrap(
      spec.scenarios.first { $0.name == name }, "No scenario named \(name)")
    let app = launch(spec, rtl: scenario.rtl ?? false)

    let driver = Driver(app: app, spec: spec)
    for step in scenario.steps {
      try driver.run(step)
    }
    for list in spec.lists.keys.sorted() {
      try driver.expectTiled(list)
    }
  }

  // Checks that the app runs on the React Native architecture that E2E_ARCH
  // ("new" or "old") names, so a misconfigured build can't pass as the other
  // architecture's results.
  func testArchitecture() throws {
    let expected = try environment("E2E_ARCH")
    let spec = try Spec.load()
    let app = launch(spec, rtl: false)
    let prefix = spec.app.architectureTextPrefix
    let shown = app.staticTexts
      .matching(NSPredicate(format: "label BEGINSWITH %@", prefix)).firstMatch
    XCTAssertEqual(
      shown.exists ? shown.label : "no architecture", prefix + expected,
      "The app runs on another architecture")
  }

  private func environment(_ key: String) throws -> String {
    try XCTUnwrap(
      ProcessInfo.processInfo.environment[key], "Set TEST_RUNNER_\(key)")
  }

  private func launch(_ spec: Spec, rtl: Bool) -> XCUIApplication {
    let app = XCUIApplication(bundleIdentifier: spec.app.iosBundleId)
    // React Native reads these from user defaults, where launch arguments
    // take precedence, so no state carries over from an earlier scenario.
    app.launchArguments = [
      "-RCTI18nUtil_allowRTL", rtl ? "YES" : "NO",
      "-RCTI18nUtil_forceRTL", rtl ? "YES" : "NO",
    ]
    app.launch()
    XCTAssert(
      app.staticTexts[spec.app.readyText]
        .waitForExistence(timeout: spec.timing.launchTimeoutMs.msToSeconds),
      "The example app didn't render")
    if rtl {
      XCTAssert(app.staticTexts[spec.app.rtlText].exists, "The app isn't in RTL")
    }
    return app
  }
}

struct E2EFailure: Error, CustomStringConvertible {
  let description: String
}

private final class Driver {
  private static let dragVelocity: XCUIGestureVelocity = 400
  // Neighboring rows' edges may be this far apart or overlap this much and
  // still count as tiled. Frames are in points, which row borders round to,
  // where Android reports physical pixels (see e2e/android/run.mjs).
  private static let tileTolerance: CGFloat = 1

  private let app: XCUIApplication
  private let spec: Spec
  private let elementTimeout: TimeInterval

  init(app: XCUIApplication, spec: Spec) {
    self.app = app
    self.spec = spec
    elementTimeout = spec.timing.elementTimeoutMs.msToSeconds
  }

  func run(_ step: Step) throws {
    switch step {
    case .drag(let drag): try self.drag(drag)
    case .hold(let hold): try self.hold(hold)
    case .swipe(let swipe): try self.swipe(swipe)
    case .tap(let label): try tap(label)
    case .expectOrder(let expected): try expectOrder(expected)
    case .expectText(let text): try expectText(text)
    }
  }

  // MARK: Elements

  private func list(_ name: String) throws -> XCUIElement {
    let testID = try listSpec(name).testID
    let element = app.descendants(matching: .any)[testID].firstMatch
    guard element.waitForExistence(timeout: elementTimeout) else {
      throw E2EFailure(description: "List \(name) (testID \(testID)) is not on screen")
    }
    return element
  }

  private func listSpec(_ name: String) throws -> ListSpec {
    guard let list = spec.lists[name] else {
      throw E2EFailure(description: "No list named \(name) in scenarios.json")
    }
    return list
  }

  // The row whose testID names the item (see rowTestIDPrefix).
  private func item(_ list: String, _ name: String) throws -> XCUIElement {
    let element = try self.list(list).descendants(matching: .any)[spec.rowTestIDPrefix + name]
      .firstMatch
    guard element.waitForExistence(timeout: elementTimeout) else {
      throw E2EFailure(description: "Item \(name) is not on screen in list \(list)")
    }
    return element
  }

  // The rows (see rowTestIDPrefix) whose centers lie inside the list's
  // frame, as their items and frames, in screen order along the list's axis.
  private func visibleRows(_ name: String) throws -> [(label: String, frame: CGRect)] {
    let horizontal = try listSpec(name).horizontal
    let snapshot = try list(name).snapshot()
    let prefix = spec.rowTestIDPrefix
    var rows: [(label: String, frame: CGRect)] = []

    func collect(_ node: XCUIElementSnapshot) {
      let center = CGPoint(x: node.frame.midX, y: node.frame.midY)
      if node.identifier.hasPrefix(prefix), snapshot.frame.contains(center) {
        rows.append((label: String(node.identifier.dropFirst(prefix.count)), frame: node.frame))
      }
      node.children.forEach(collect)
    }
    snapshot.children.forEach(collect)
    return rows.sorted {
      horizontal ? $0.frame.midX < $1.frame.midX : $0.frame.midY < $1.frame.midY
    }
  }

  private func visibleItems(_ name: String) throws -> [String] {
    try visibleRows(name).map { $0.label }
  }

  // Every list's visible rows and their frames, or "absent" for a list that
  // isn't on screen, to compare reads by.
  private func rowLayout() throws -> [String] {
    try spec.lists.keys.sorted().map { name -> String in
      let testID = try listSpec(name).testID
      guard app.descendants(matching: .any)[testID].exists else {
        return "\(name): absent"
      }
      let rows = try visibleRows(name).map { "\($0.label) \($0.frame)" }
      return "\(name): " + rows.joined(separator: ", ")
    }
  }

  // Waits until the rows have stopped moving (see timing in scenarios.json).
  private func settle(minMs: Double? = nil) throws {
    let timing = spec.timing
    Thread.sleep(forTimeInterval: (minMs ?? timing.settleMinMs).msToSeconds)
    let deadline = Date().addingTimeInterval(timing.settleTimeoutMs.msToSeconds)
    var previous = try rowLayout()
    while true {
      Thread.sleep(forTimeInterval: timing.settlePollMs.msToSeconds)
      let current = try rowLayout()
      if current == previous {
        return
      }
      if Date() > deadline {
        throw E2EFailure(
          description: "Rows were still moving \(timing.settleTimeoutMs.msToSeconds)s "
            + "after the gesture")
      }
      previous = current
    }
  }

  // MARK: Gestures

  private func point(_ waypoint: Waypoint, in list: String, origin: CGPoint?) throws -> CGPoint {
    let horizontal = try listSpec(list).horizontal
    switch waypoint {
    case .item(let name, let alongDp):
      let frame = try item(list, name).frame
      return CGPoint(
        x: frame.midX + (horizontal ? alongDp : 0),
        y: frame.midY + (horizontal ? 0 : alongDp))
    case .edge(let edgeList, let edge, let beyondDp):
      guard let origin else {
        throw E2EFailure(description: "A drag can't start past a list's edge")
      }
      let frame = try self.list(edgeList).frame
      let beyond = edge == .end ? beyondDp : -beyondDp
      if horizontal {
        return CGPoint(x: (edge == .end ? frame.maxX : frame.minX) + beyond, y: origin.y)
      }
      return CGPoint(x: origin.x, y: (edge == .end ? frame.maxY : frame.minY) + beyond)
    }
  }

  private func coordinate(_ point: CGPoint) -> XCUICoordinate {
    app.coordinate(withNormalizedOffset: .zero)
      .withOffset(CGVector(dx: point.x, dy: point.y))
  }

  // XCUITest drags go from one point to another, so scenarios with longer
  // paths are marked Android-only.
  private func drag(_ drag: Drag) throws {
    guard drag.path.count == 2 else {
      throw E2EFailure(description: "iOS drags take exactly two waypoints")
    }
    let from = try point(drag.path[0], in: drag.list, origin: nil)
    let to = try point(drag.path[1], in: drag.list, origin: from)
    coordinate(from).press(
      forDuration: (drag.holdStartMs ?? spec.timing.holdStartMs).msToSeconds,
      thenDragTo: coordinate(to),
      withVelocity: Self.dragVelocity,
      thenHoldForDuration: (drag.holdEndMs ?? spec.timing.holdEndMs).msToSeconds)
    try settle(minMs: drag.settleMinMs)
  }

  // XCUITest can't read the screen while a press is down, so unlike Android
  // this only checks what the press leaves behind; the video shows the rest.
  private func hold(_ hold: Hold) throws {
    let frame = try item(hold.list, hold.item).frame
    coordinate(CGPoint(x: frame.midX, y: frame.midY))
      .press(forDuration: hold.ms.msToSeconds)
    try settle()
  }

  private func swipe(_ swipe: Swipe) throws {
    guard swipe.path.count == 2 else {
      throw E2EFailure(description: "A swipe takes exactly two waypoints")
    }
    let from = try point(swipe.path[0], in: swipe.list, origin: nil)
    let to = try point(swipe.path[1], in: swipe.list, origin: from)
    let distance = hypot(to.x - from.x, to.y - from.y)
    coordinate(from).press(
      forDuration: 0,
      thenDragTo: coordinate(to),
      withVelocity: XCUIGestureVelocity(distance / swipe.ms.msToSeconds),
      thenHoldForDuration: 0)
    try settle()
  }

  // Matches labels regardless of case, like the Android driver.
  private func tap(_ label: String) throws {
    let element = app.descendants(matching: .any)
      .matching(NSPredicate(format: "label ==[c] %@", label)).firstMatch
    guard element.waitForExistence(timeout: elementTimeout) else {
      throw E2EFailure(description: "Nothing labeled \"\(label)\" to tap")
    }
    element.tap()
    try settle()
  }

  // MARK: Checks

  private func expectOrder(_ expected: ExpectOrder) throws {
    let visible = try visibleItems(expected.list)
    let run = expected.run
    let contains = visible.indices.contains { start in
      Array(visible[start...].prefix(run.count)) == run
    }
    if !contains {
      throw E2EFailure(
        description: "List \(expected.list) shows [\(visible.joined(separator: ", "))], "
          + "expected the run [\(run.joined(separator: ", "))]")
    }
  }

  // Each visible row must start where the one before it ends, in screen
  // order (mirrored lists included, since frames are in screen coordinates).
  func expectTiled(_ name: String) throws {
    let horizontal = try listSpec(name).horizontal
    let rows = try visibleRows(name)
    for (previous, row) in zip(rows, rows.dropFirst()) {
      let gap = horizontal
        ? row.frame.minX - previous.frame.maxX
        : row.frame.minY - previous.frame.maxY
      if abs(gap) > Self.tileTolerance {
        throw E2EFailure(
          description: "List \(name) isn't tiled: \(row.label) starts \(gap)pt "
            + "\(gap > 0 ? "after" : "into") \(previous.label)")
      }
    }
  }

  private func expectText(_ text: String) throws {
    let element = app.descendants(matching: .any)
      .matching(NSPredicate(format: "label == %@", text)).firstMatch
    if !element.waitForExistence(timeout: elementTimeout) {
      throw E2EFailure(description: "No text \"\(text)\" on screen")
    }
  }
}
