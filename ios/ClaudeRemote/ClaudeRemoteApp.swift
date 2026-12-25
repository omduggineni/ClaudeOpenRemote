import SwiftUI

@main
struct ClaudeRemoteApp: App {
    @State private var store = Store()
    var body: some Scene {
        WindowGroup {
            HomeView()
                .environment(store)
                .preferredColorScheme(.dark)
        }
    }
}
