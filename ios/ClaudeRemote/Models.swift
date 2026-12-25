import Foundation

struct Session: Codable, Identifiable, Hashable {
    let id: String
    let title: String
    let cwd: String?
    let updatedAt: Double
    var date: Date { Date(timeIntervalSince1970: updatedAt / 1000) }
}

struct RunInfo: Codable { let chatId: String; let sessionId: String?; let seq: Int }

struct Info: Codable { let name: String; let folders: [String] }

struct Transcript: Codable { let messages: [WireMessage]; let cwd: String? }
struct WireMessage: Codable {
    let parent: String?
    let role: String
    let text: String?
    let id: String?
    let name: String?
    let input: String?
    let isError: Bool?
}

struct ChatMessage: Identifiable, Hashable {
    enum Role { case user, assistant, tool }
    let id = UUID()
    var role: Role
    var text: String
    var toolId: String? = nil
    var toolName: String? = nil
    var result: String? = nil
    var isError = false
    var children: [ChatMessage] = []   // subagent steps nested under this (Agent) tool call
}

struct StreamEvent: Decodable {
    let kind: String
    let parent: String?
    let seq: Int?
    let tool: String?
    let detail: String?
    let description: String?
    let canRemember: Bool?
    let text: String?
    let sessionId: String?
    let requestId: String?
    let id: String?
    let name: String?
    let input: String?
    let isError: Bool?
}

struct PermissionRequest: Identifiable, Hashable {
    var id: String { requestId }
    let requestId: String
    let tool: String
    let input: String
    let detail: String
    let description: String?
    let canRemember: Bool
}

enum EffortChoice: String, CaseIterable, Identifiable {
    case low, medium, high, xhigh, max
    var id: String { rawValue }
    var label: String { switch self { case .xhigh: "Extra high"; default: rawValue.capitalized } }
}

enum ModelChoice: String, CaseIterable, Identifiable {
    case sonnet, opus, haiku
    var id: String { rawValue }
    var label: String { switch self { case .sonnet: "Sonnet 5.5"; case .opus: "Opus 5.5"; case .haiku: "Haiku 5.5" } }
}

enum PermissionChoice: String, CaseIterable, Identifiable {
    case acceptEdits, auto, plan, `default`, bypassPermissions
    var id: String { rawValue }
    var label: String { switch self { case .acceptEdits: "Accept edits"; case .auto: "Auto"; case .plan: "Plan mode"; case .default: "Ask (read-only)"; case .bypassPermissions: "Bypass all (dangerous)" } }
}
