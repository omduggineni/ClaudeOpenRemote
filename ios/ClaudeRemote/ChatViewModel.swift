import Foundation
import Observation

@Observable @MainActor
final class ChatViewModel {
    var messages: [ChatMessage] = []
    var pending: [PermissionRequest] = []
    var sessionId: String?
    var cwd: String
    var running = false
    var error: String?
    private var chatId: String?
    private var task: Task<Void, Never>?
    private var api: API?
    private var lastSeq = 0
    private var sawDone = false
    private var stopped = false
    private var attached = false
    private var newBlock = false
    private var current: Task<Void, Never>?

    init(sessionId: String? = nil, cwd: String) { self.sessionId = sessionId; self.cwd = cwd }

    var lastAssistantText: String? { messages.last(where: { $0.role == .assistant })?.text }

    func load(store: Store) async {
        guard let sessionId, messages.isEmpty else { return }
        do {
            let t = try await store.api.transcript(sessionId)
            if let c = t.cwd { cwd = c }
            for m in t.messages {
                switch m.role {
                case "user": messages.append(.init(role: .user, text: m.text ?? ""))
                case "assistant": messages.append(.init(role: .assistant, text: m.text ?? ""))
                case "tool_use": addTool(parent: m.parent, id: m.id, name: m.name, text: m.input ?? "")
                case "tool_result":
                    setResult(parent: m.parent, id: m.id, text: m.text, isError: m.isError ?? false)
                default: break
                }
            }
        } catch { self.error = error.localizedDescription }
        // a run may still be going on the Mac (e.g. the screen was locked): re-attach to it
        if !running, let run = try? await store.api.runs().first(where: { $0.sessionId == sessionId }) {
            chatId = run.chatId; lastSeq = run.seq; attached = true; newBlock = true
            begin(store: store) { api, id, after in api.attach(chatId: id ?? "", after: after) }
        }
    }

    func send(_ prompt: String, store: Store) {
        guard !running, !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        messages.append(.init(role: .user, text: prompt))
        lastSeq = 0; chatId = nil; attached = false; newBlock = false
        let model = store.model.rawValue, perm = store.permission.rawValue, effort = store.effort.rawValue
        var first = true
        begin(store: store) { [self] api, id, after in
            if first, id == nil { first = false; return api.chat(prompt: prompt, cwd: cwd, sessionId: sessionId, model: model, effort: effort, permission: perm) }
            return api.attach(chatId: id!, after: after)
        }
    }

    /// Runs `open` (initial request), then transparently re-attaches whenever the connection drops
    /// (screen lock, app switch, network blip) until the run reports done.
    private func begin(store: Store, open: @escaping (API, String?, Int) -> AsyncThrowingStream<StreamEvent, Error>) {
        running = true; error = nil; pending = []; stopped = false; sawDone = false
        let api = store.api; self.api = api
        task = Task {
            var fatal = false
            while !stopped && !sawDone && !fatal {
                let stream = open(api, chatId, lastSeq)
                current = Task { [self] in
                    do { for try await e in stream { handle(e) } }
                    catch {
                        if Task.isCancelled { return }
                        if let a = error as? APIError { self.error = a.localizedDescription; fatal = true }
                        else if chatId == nil { self.error = error.localizedDescription; fatal = true }
                    }
                }
                await current?.value
                if stopped || sawDone || fatal || Task.isCancelled || chatId == nil { break }   // no run id yet → nothing to re-attach to
                try? await Task.sleep(for: .milliseconds(700))     // dropped → re-attach and replay
            }
            running = false; pending = []; chatId = stopped ? nil : chatId
            if attached, let sid = sessionId { await reloadTranscript(sid, store: store) }
            await store.refresh()
        }
    }

    /// Called when the app returns to the foreground: drop a possibly-dead connection so we re-attach immediately.
    func reconnectNow() { if running { current?.cancel() } }

    private func reloadTranscript(_ sid: String, store: Store) async {
        guard let t = try? await store.api.transcript(sid) else { return }
        messages = []
        for m in t.messages {
            switch m.role {
            case "user": messages.append(.init(role: .user, text: m.text ?? ""))
            case "assistant": messages.append(.init(role: .assistant, text: m.text ?? ""))
            case "tool_use": addTool(parent: m.parent, id: m.id, name: m.name, text: m.input ?? "")
            case "tool_result": setResult(parent: m.parent, id: m.id, text: m.text, isError: m.isError ?? false)
            default: break
            }
        }
    }

    /// Tool calls made by a subagent are nested under the parent Agent card, keeping one conversation.
    private func addTool(parent: String?, id: String?, name: String?, text: String) {
        let t = ChatMessage(role: .tool, text: text, toolId: id, toolName: name)
        if let parent { if let i = messages.lastIndex(where: { $0.toolId == parent }) { messages[i].children.append(t) } }
        else { messages.append(t) }
    }
    private func setResult(parent: String?, id: String?, text: String?, isError: Bool) {
        if let parent {
            guard let i = messages.lastIndex(where: { $0.toolId == parent }), let j = messages[i].children.lastIndex(where: { $0.toolId == id }) else { return }
            messages[i].children[j].result = text; messages[i].children[j].isError = isError
        } else if let i = messages.lastIndex(where: { $0.toolId == id }) { messages[i].result = text; messages[i].isError = isError }
    }

    private func handle(_ e: StreamEvent) {
        if let s = e.seq, e.kind != "permission" { if s <= lastSeq { return }; lastSeq = s }
        switch e.kind {
        case "started": chatId = e.requestId
        case "session": sessionId = e.sessionId
        case "delta":
            if messages.last?.role == .assistant && !newBlock { messages[messages.count - 1].text += e.text ?? "" }
            else { messages.append(.init(role: .assistant, text: e.text ?? "")) }
            newBlock = false
        case "tool_use": addTool(parent: e.parent, id: e.id, name: e.name, text: e.input ?? "")
        case "tool_result":
            setResult(parent: e.parent, id: e.id, text: e.text, isError: e.isError ?? false)
        case "permission":
            if let rid = e.requestId, !pending.contains(where: { $0.requestId == rid }) {
                pending.append(.init(requestId: rid, tool: e.tool ?? e.name ?? "Tool", input: e.input ?? "", detail: e.detail ?? "", description: e.description, canRemember: e.canRemember ?? false))
            }
        case "permission_cancelled": pending.removeAll { $0.requestId == e.requestId }
        case "done":
            sawDone = true
            if e.isError == true { error = e.text }
            else if !attached, messages.last?.role != .assistant, let t = e.text, !t.isEmpty { messages.append(.init(role: .assistant, text: t)) }
        case "error": error = e.text; sawDone = true
        default: break
        }
    }

    func answer(_ p: PermissionRequest, allow: Bool, remember: Bool = false) {
        pending.removeAll { $0.requestId == p.requestId }
        guard let chatId, let api else { return }
        Task { await api.answerPermission(chatId: chatId, requestId: p.requestId, allow: allow, remember: remember) }
    }

    func stop(store: Store) {
        stopped = true
        if let r = chatId { Task { await store.api.cancel(r) } }
        current?.cancel()
    }
}
