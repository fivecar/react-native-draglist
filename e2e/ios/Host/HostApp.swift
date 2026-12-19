import SwiftUI

// XCUITest bundles need a host app; the scenarios drive the example app.
@main
struct HostApp: App {
  var body: some Scene {
    WindowGroup {
      Text("draglist e2e host")
    }
  }
}
