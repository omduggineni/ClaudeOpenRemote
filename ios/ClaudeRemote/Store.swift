import Foundation
import Security
import Observation

@Observable
final class Store {
    var host: String { didSet { UserDefaults.standard.set(host, forKey: "host") } }
    var token: String { didSet { Keychain.set(token, for: "token") } }
    var model: ModelChoice { didSet { UserDefaults.standard.set(model.rawValue, forKey: "model") } }
    var permission: PermissionChoice { didSet { UserDefaults.standard.set(permission.rawValue, forKey: "perm") } }
    var effort: EffortChoice { didSet { UserDefaults.standard.set(effort.rawValue, forKey: "effort") } }
    var folder: String { didSet { UserDefaults.standard.set(folder, forKey: "folder") } }

    var info: Info?
    var sessions: [Session] = []
    var reachable = false
    var error: String?

    init() {
        let d = UserDefaults.standard
        host = d.string(forKey: "host") ?? ""          // e.g. 100.106.35.63:7878 or macbook.tailnet.ts.net:7878
        token = Keychain.get("token") ?? ""
        model = ModelChoice(rawValue: d.string(forKey: "model") ?? "") ?? .sonnet
        permission = PermissionChoice(rawValue: d.string(forKey: "perm") ?? "") ?? .acceptEdits
        effort = EffortChoice(rawValue: d.string(forKey: "effort") ?? "") ?? .medium
        folder = d.string(forKey: "folder") ?? ""
    }

    var configured: Bool { !host.isEmpty && !token.isEmpty }
    var api: API { API(host: host, token: token) }

    @MainActor func refresh() async {
        guard configured else { reachable = false; return }
        do {
            async let i = api.info(); async let s = api.sessions()
            let (info, sessions) = try await (i, s)
            self.info = info; self.sessions = sessions; reachable = true; error = nil
            if folder.isEmpty || !info.folders.contains(folder) { folder = info.folders.first ?? "" }
        } catch {
            reachable = false; self.error = error.localizedDescription
        }
    }
}

enum Keychain {
    static func set(_ value: String, for key: String) {
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrAccount as String: key]
        SecItemDelete(q as CFDictionary)
        guard !value.isEmpty else { return }
        var add = q; add[kSecValueData as String] = Data(value.utf8)
        SecItemAdd(add as CFDictionary, nil)
    }
    static func get(_ key: String) -> String? {
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrAccount as String: key,
                                kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne]
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
        return String(data: d, encoding: .utf8)
    }
}
