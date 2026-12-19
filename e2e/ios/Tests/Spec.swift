import Foundation

// e2e/scenarios.json, which the test bundle carries as a resource. See its
// $comment for what each step means.
struct Spec: Decodable {
  let app: AppSpec
  let timing: Timing
  let rowTestIDPrefix: String
  let lists: [String: ListSpec]
  let scenarios: [Scenario]

  static func load() throws -> Spec {
    let bundle = Bundle(for: ScenarioTests.self)
    guard let url = bundle.url(forResource: "scenarios", withExtension: "json") else {
      throw E2EFailure(description: "scenarios.json is missing from the test bundle")
    }
    return try JSONDecoder().decode(Spec.self, from: Data(contentsOf: url))
  }
}

struct AppSpec: Decodable {
  let iosBundleId: String
  let readyText: String
  let rtlText: String
  let architectureTextPrefix: String
}

// Milliseconds, as in scenarios.json; the seconds XCTest takes are below.
struct Timing: Decodable {
  let launchTimeoutMs: Double
  let elementTimeoutMs: Double
  let holdStartMs: Double
  let holdEndMs: Double
  let settleMinMs: Double
  let settlePollMs: Double
  let settleTimeoutMs: Double
}

extension Double {
  var msToSeconds: TimeInterval { self / 1000 }
}

struct ListSpec: Decodable {
  let testID: String
  let horizontal: Bool
}

struct Scenario: Decodable {
  let name: String
  let rtl: Bool?
  let steps: [Step]
}

enum Step: Decodable {
  case drag(Drag)
  case hold(Hold)
  case swipe(Swipe)
  case tap(String)
  case expectOrder(ExpectOrder)
  case expectText(String)

  private enum Kind: String, CodingKey, CaseIterable {
    case drag, hold, swipe, tap, expectOrder, expectText
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: Kind.self)
    guard container.allKeys.count == 1, let kind = container.allKeys.first else {
      throw DecodingError.dataCorrupted(.init(
        codingPath: decoder.codingPath,
        debugDescription: "A step has exactly one of \(Kind.allCases.map(\.rawValue))"))
    }
    switch kind {
    case .drag: self = .drag(try container.decode(Drag.self, forKey: kind))
    case .hold: self = .hold(try container.decode(Hold.self, forKey: kind))
    case .swipe: self = .swipe(try container.decode(Swipe.self, forKey: kind))
    case .tap: self = .tap(try container.decode(String.self, forKey: kind))
    case .expectOrder: self = .expectOrder(try container.decode(ExpectOrder.self, forKey: kind))
    case .expectText: self = .expectText(try container.decode(String.self, forKey: kind))
    }
  }
}

struct Drag: Decodable {
  let list: String
  let path: [Waypoint]
  let holdStartMs: Double?
  let holdEndMs: Double?
}

struct Hold: Decodable {
  let list: String
  let item: String
  let ms: Double
}

struct Swipe: Decodable {
  let list: String
  let path: [Waypoint]
  let ms: Double
}

struct ExpectOrder: Decodable {
  let list: String
  let run: [String]
}

enum Edge: String, Decodable {
  case start, end
}

// An item's center ("hello", or {"item", "alongDp"} to nudge it along the
// list's axis), or a point beyondDp past one edge of a list (a negative
// beyondDp is inside it). iOS points are the same unit as Android dp.
enum Waypoint: Decodable {
  case item(name: String, alongDp: Double)
  case edge(list: String, edge: Edge, beyondDp: Double)

  private enum Keys: String, CodingKey {
    case item, alongDp, list, edge, beyondDp
  }

  init(from decoder: Decoder) throws {
    if let name = try? decoder.singleValueContainer().decode(String.self) {
      self = .item(name: name, alongDp: 0)
      return
    }
    let container = try decoder.container(keyedBy: Keys.self)
    if let name = try container.decodeIfPresent(String.self, forKey: .item) {
      self = .item(
        name: name, alongDp: try container.decodeIfPresent(Double.self, forKey: .alongDp) ?? 0)
    } else {
      self = .edge(
        list: try container.decode(String.self, forKey: .list),
        edge: try container.decode(Edge.self, forKey: .edge),
        beyondDp: try container.decode(Double.self, forKey: .beyondDp))
    }
  }
}
