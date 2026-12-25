import Foundation

struct API {
    let host: String
    let token: String

    private func request(_ path: String, method: String = "GET", body: Encodable? = nil, timeout: TimeInterval = 10) throws -> URLRequest {
        let base = host.hasPrefix("http") ? host : "http://\(host)"
        guard let url = URL(string: base + path) else { throw URLError(.badURL) }
        var r = URLRequest(url: url, timeoutInterval: timeout)
        r.httpMethod = method
        r.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if let body { r.httpBody = try JSONEncoder().encode(AnyEncodable(body)); r.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        return r
    }

    private func get<T: Decodable>(_ path: String) async throws -> T {
        let (data, resp) = try await URLSession.shared.data(for: request(path))
        if let h = resp as? HTTPURLResponse, h.statusCode == 401 { throw APIError.unauthorized }
        return try JSONDecoder().decode(T.self, from: data)
    }

    func info() async throws -> Info { try await get("/api/info") }
    func sessions() async throws -> [Session] { try await get("/api/sessions") }
    func transcript(_ id: String) async throws -> Transcript { try await get("/api/sessions/\(id)") }
    func cancel(_ requestId: String) async { if let r = try? request("/api/cancel", method: "POST", body: ["requestId": requestId]) { _ = try? await URLSession.shared.data(for: r) } }

    func answerPermission(chatId: String, requestId: String, allow: Bool, remember: Bool) async {
        struct Body: Encodable { let chatId, requestId: String; let allow, remember: Bool }
        if let r = try? request("/api/permission", method: "POST", body: Body(chatId: chatId, requestId: requestId, allow: allow, remember: remember)) { _ = try? await URLSession.shared.data(for: r) }
    }

    func runs() async throws -> [RunInfo] { try await get("/api/runs") }

    /// Starts a run on the Mac and streams its events. The run keeps going if this connection drops.
    func chat(prompt: String, cwd: String, sessionId: String?, model: String, effort: String, permission: String) -> AsyncThrowingStream<StreamEvent, Error> {
        var body: [String: String] = ["prompt": prompt, "cwd": cwd, "model": model, "effort": effort, "permissionMode": permission]
        if let sessionId { body["sessionId"] = sessionId }
        return stream { try request("/api/chat", method: "POST", body: body, timeout: 3600) }
    }

    /// Re-attaches to a run, replaying events after `after` (pending approvals are always redelivered).
    func attach(chatId: String, after: Int) -> AsyncThrowingStream<StreamEvent, Error> {
        stream { try request("/api/runs/\(chatId)/events?after=\(after)", timeout: 3600) }
    }

    private func stream(_ make: @escaping () throws -> URLRequest) -> AsyncThrowingStream<StreamEvent, Error> {
        AsyncThrowingStream { cont in
            let task = Task {
                do {
                    let (bytes, resp) = try await URLSession.shared.bytes(for: make())
                    if let h = resp as? HTTPURLResponse {
                        if h.statusCode == 401 { throw APIError.unauthorized }
                        if h.statusCode == 404 { throw APIError.gone }
                    }
                    for try await line in bytes.lines where line.hasPrefix("data: ") {
                        if let d = line.dropFirst(6).data(using: .utf8), let e = try? JSONDecoder().decode(StreamEvent.self, from: d) { cont.yield(e) }
                    }
                    cont.finish()
                } catch { cont.finish(throwing: error) }
            }
            cont.onTermination = { _ in task.cancel() }
        }
    }
}

enum APIError: LocalizedError {
    case unauthorized, gone
    var errorDescription: String? { self == .unauthorized ? "Unauthorized — check the token in Settings." : "Run is no longer available on the Mac." }
}

private struct AnyEncodable: Encodable {
    let value: Encodable
    init(_ v: Encodable) { value = v }
    func encode(to encoder: Encoder) throws { try value.encode(to: encoder) }
}
