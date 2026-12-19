import XCTest

// Runs one scenario from e2e/scenarios.json, named by the E2E_SCENARIO
// environment variable (set TEST_RUNNER_E2E_SCENARIO for xcodebuild), against
// the installed example app. e2e/ios/run.mjs runs every scenario this way, so
// each gets its own launch and screen recording.
final class ScenarioTests: XCTestCase {
  private static let exampleBundleID = "org.reactjs.native.example.example"
  // Text that only shows once the app's JS has rendered.
  private static let readyText = "Basic List"
  private static let launchTimeout: TimeInterval = 60

  override func setUp() {
    continueAfterFailure = false
  }

  func testScenario() throws {
    let name = try XCTUnwrap(
      ProcessInfo.processInfo.environment["E2E_SCENARIO"],
      "Set TEST_RUNNER_E2E_SCENARIO to a scenario name")
    let spec = try Spec.load()
    let scenario = try XCTUnwrap(
      spec.scenarios.first { $0.name == name }, "No scenario named \(name)")
    let rtl = scenario.rtl ?? false
    let app = XCUIApplication(bundleIdentifier: Self.exampleBundleID)

    // React Native reads these from user defaults, where launch arguments
    // take precedence, so no state carries over from an earlier scenario.
    app.launchArguments = [
      "-RCTI18nUtil_allowRTL", rtl ? "YES" : "NO",
      "-RCTI18nUtil_forceRTL", rtl ? "YES" : "NO",
    ]
    app.launch()
    XCTAssert(
      app.staticTexts[Self.readyText].waitForExistence(timeout: Self.launchTimeout),
      "The example app didn't render")
    if rtl {
      XCTAssert(app.staticTexts["Direction: RTL"].exists, "The app isn't in RTL")
    }

    let driver = Driver(app: app, spec: spec)
    for step in scenario.steps {
      try driver.run(step)
    }
    for list in spec.lists.keys.sorted() {
      try driver.expectTiled(list)
    }
  }
}

struct E2EFailure: Error, CustomStringConvertible {
  let description: String
}

private final class Driver {
  // Before the first move, so the row's onPressIn has started the drag.
  private static let defaultHoldStart: TimeInterval = 0.4
  // After the last move, before lifting.
  private static let defaultHoldEnd: TimeInterval = 0.3
  private static let dragVelocity: XCUIGestureVelocity = 400
  // A flick, about a quick scroll's speed.
  private static let swipeVelocity: XCUIGestureVelocity = .fast
  // Neighboring rows' edges may be this far apart or overlap this much (row
  // borders round to whole points) and still count as tiled.
  private static let tileTolerance: CGFloat = 1
  // Lets the drop settle (reorder, grace timer, re-render) before reading.
  private static let settle: TimeInterval = 1
  private static let elementTimeout: TimeInterval = 5

  private let app: XCUIApplication
  private let spec: Spec

  init(app: XCUIApplication, spec: Spec) {
    self.app = app
    self.spec = spec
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
    guard element.waitForExistence(timeout: Self.elementTimeout) else {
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
    guard element.waitForExistence(timeout: Self.elementTimeout) else {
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
    try visibleRows(name).map(\.label)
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
      forDuration: drag.holdStartMs.map { $0 / 1000 } ?? Self.defaultHoldStart,
      thenDragTo: coordinate(to),
      withVelocity: Self.dragVelocity,
      thenHoldForDuration: drag.holdEndMs.map { $0 / 1000 } ?? Self.defaultHoldEnd)
    Thread.sleep(forTimeInterval: Self.settle)
  }

  // XCUITest can't read the screen while a press is down, so unlike Android
  // this only checks what the press leaves behind; the video shows the rest.
  private func hold(_ hold: Hold) throws {
    let frame = try item(hold.list, hold.item).frame
    coordinate(CGPoint(x: frame.midX, y: frame.midY))
      .press(forDuration: hold.ms / 1000)
    Thread.sleep(forTimeInterval: Self.settle)
  }

  private func swipe(_ swipe: Swipe) throws {
    guard swipe.path.count == 2 else {
      throw E2EFailure(description: "A swipe takes exactly two waypoints")
    }
    let from = try point(swipe.path[0], in: swipe.list, origin: nil)
    let to = try point(swipe.path[1], in: swipe.list, origin: from)
    coordinate(from).press(
      forDuration: 0,
      thenDragTo: coordinate(to),
      withVelocity: Self.swipeVelocity,
      thenHoldForDuration: 0)
    Thread.sleep(forTimeInterval: Self.settle)
  }

  // Matches labels regardless of case, like the Android driver.
  private func tap(_ label: String) throws {
    let element = app.descendants(matching: .any)
      .matching(NSPredicate(format: "label ==[c] %@", label)).firstMatch
    guard element.waitForExistence(timeout: Self.elementTimeout) else {
      throw E2EFailure(description: "Nothing labeled \"\(label)\" to tap")
    }
    element.tap()
    Thread.sleep(forTimeInterval: Self.settle)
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
    if !element.waitForExistence(timeout: Self.elementTimeout) {
      throw E2EFailure(description: "No text \"\(text)\" on screen")
    }
  }
}
