import SwiftUI

struct SettingsView: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var status: String?

    var body: some View {
        @Bindable var s = store
        NavigationStack {
            Form {
                Section {
                    TextField("100.x.y.z:7878 or host.tailnet.ts.net:7878", text: $s.host)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                    SecureField("Bridge token", text: $s.token).textInputAutocapitalization(.never).autocorrectionDisabled()
                } header: { Text("Mac bridge (Tailscale)") } footer: {
                    Text("Run `node bridge/server.mjs` on your Mac. It prints the token and listens only on its Tailscale address. This phone must be signed into the same tailnet.")
                }
                Section {
                    Button("Test connection") { Task { await test() } }
                    if let status { Text(status).font(.footnote).foregroundStyle(status.hasPrefix("✓") ? Theme.green : .red) }
                }
                Section("Defaults") {
                    Picker("Model", selection: $s.model) { ForEach(ModelChoice.allCases) { Text($0.label).tag($0) } }
                    Picker("Effort", selection: $s.effort) { ForEach(EffortChoice.allCases) { Text($0.label).tag($0) } }
                    Picker("Permissions", selection: $s.permission) { ForEach(PermissionChoice.allCases) { Text($0.label).tag($0) } }
                }
            }
            .navigationTitle("Settings").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }.preferredColorScheme(.dark)
    }

    private func test() async {
        status = "Connecting…"
        do { let i = try await store.api.info(); status = "✓ Connected to \(i.name)" }
        catch { status = error.localizedDescription }
    }
}
