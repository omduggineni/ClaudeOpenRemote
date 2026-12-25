import SwiftUI

struct ChatView: View {
    let route: ChatRoute
    @Environment(Store.self) private var store
    @State private var vm: ChatViewModel
    @State private var voice = VoiceManager()
    @State private var input = ""
    @State private var started = false
    @State private var voiceMode = false
    @State private var dictating = false
    @State private var askedPermission: String?
    @Environment(\.scenePhase) private var scenePhase

    init(route: ChatRoute) {
        self.route = route
        _vm = State(initialValue: ChatViewModel(sessionId: route.sessionId, cwd: route.cwd))
    }

    var body: some View {
        ZStack {
            Theme.bg.ignoresSafeArea()
            VStack(spacing: 0) {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 16) {
                            ForEach(vm.messages) { MessageRow(message: $0) }
                            ForEach(vm.pending) { p in PermissionCard(request: p) { allow, remember in vm.answer(p, allow: allow, remember: remember) } }
                            if vm.running && vm.pending.isEmpty { ProgressView().padding(.leading, 4) }
                            if let e = vm.error { Text(e).font(.footnote).foregroundStyle(.red.opacity(0.85)) }
                            Color.clear.frame(height: 1).id("bottom")
                        }.padding(.horizontal, 20).padding(.top, 12)
                    }
                    .scrollDismissesKeyboard(.interactively)
                    .onChange(of: vm.messages.last?.text) { proxy.scrollTo("bottom") }
                    .onChange(of: vm.messages.count) { proxy.scrollTo("bottom") }
                    .onChange(of: vm.pending.count) { proxy.scrollTo("bottom") }
                }
                if voiceMode { voiceBanner }
                inputBar
            }
        }
        .navigationTitle((vm.cwd as NSString).lastPathComponent)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { toggleVoiceMode() } label: { Image(systemName: voiceMode ? "waveform.circle.fill" : "waveform.circle").font(.title3).foregroundStyle(voiceMode ? Theme.accent : .white) }
            }
        }
        .task {
            await vm.load(store: store)
            if !started, let p = route.initialPrompt { started = true; vm.send(p, store: store) }
        }
        .onChange(of: vm.running) { _, running in
            guard voiceMode, !running else { return }
            if vm.error == nil, let t = vm.lastAssistantText { voice.speak(t) { listenForPrompt() } } else { listenForPrompt() }
        }
        .onChange(of: scenePhase) { _, p in if p == .active { vm.reconnectNow() } }
        .onChange(of: vm.pending.first?.requestId) { _, _ in if voiceMode { askPermissionByVoice() } }
        .onDisappear { stopVoiceMode(); voice.cancelListening(); voice.stopSpeaking() }
    }

    // MARK: input
    private var inputBar: some View {
        HStack(alignment: .bottom, spacing: 10) {
            TextField("Reply", text: $input, axis: .vertical).lineLimit(1...6).font(.system(size: 18))
                .padding(.horizontal, 16).padding(.vertical, 12)
                .background(Theme.card, in: RoundedRectangle(cornerRadius: 24)).overlay(RoundedRectangle(cornerRadius: 24).stroke(Theme.stroke))
            Button { toggleDictation() } label: {
                Image(systemName: dictating ? "mic.fill" : "mic").font(.system(size: 18))
                    .foregroundStyle(dictating ? .white : .white).frame(width: 44, height: 44)
                    .background(dictating ? Color.red : Theme.pill, in: Circle())
            }
            Button {
                if vm.running { vm.stop(store: store) } else { submit() }
            } label: {
                Image(systemName: vm.running ? "stop.fill" : "arrow.up").font(.system(size: 18, weight: .semibold)).foregroundStyle(.black)
                    .frame(width: 44, height: 44).background(.white, in: Circle())
            }.disabled(!vm.running && input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty).opacity(!vm.running && input.isEmpty ? 0.4 : 1)
        }.padding(.horizontal, 12).padding(.vertical, 8)
    }

    private func submit() { let t = input; input = ""; vm.send(t, store: store) }

    // MARK: voice
    private var voiceBanner: some View {
        HStack(spacing: 8) {
            Image(systemName: voice.listening ? "mic.fill" : voice.speaking ? "speaker.wave.2.fill" : "ellipsis")
            Text(vm.pending.first != nil ? "Say “allow”, “always allow” or “deny”" : voice.listening ? "Listening…" : voice.speaking ? "Speaking…" : vm.running ? "Thinking…" : "Voice mode")
        }.font(.footnote).foregroundStyle(Theme.accent).padding(.vertical, 6)
    }

    private func toggleDictation() {
        if dictating { voice.finish(); dictating = false; return }
        dictating = true
        voice.startListening(silenceTimeout: 3, onPartial: { input = $0 }, onFinal: { _ in dictating = false })
    }

    private func toggleVoiceMode() { voiceMode ? stopVoiceMode() : startVoiceMode() }
    private func startVoiceMode() { voiceMode = true; listenForPrompt() }
    private func stopVoiceMode() { voiceMode = false; voice.cancelListening(); voice.stopSpeaking() }

    private func listenForPrompt() {
        guard voiceMode, !vm.running else { return }
        if vm.pending.first != nil { return askPermissionByVoice() }
        voice.startListening(onPartial: { input = $0 }, onFinal: { text in
            guard voiceMode else { return }
            if text.isEmpty { return voice.denied ? stopVoiceMode() : listenForPrompt() }   // silence → keep listening
            input = ""; vm.send(text, store: store)
        })
    }

    private func askPermissionByVoice() {
        guard voiceMode, let p = vm.pending.first else { return }
        voice.cancelListening()
        voice.speak("Claude wants to use \(p.tool). \(p.description ?? p.input). Say allow, always allow, or deny.") {
            guard voiceMode, vm.pending.first?.requestId == p.requestId else { return }
            voice.startListening(silenceTimeout: 1.2, onPartial: { _ in }, onFinal: { text in
                guard voiceMode, vm.pending.first?.requestId == p.requestId else { return }
                if let (allow, remember) = VoiceManager.parsePermissionAnswer(text) { vm.answer(p, allow: allow, remember: remember && p.canRemember) }
                else { askPermissionByVoice() }
            })
        }
    }
}

struct PermissionCard: View {
    let request: PermissionRequest
    let onAnswer: (_ allow: Bool, _ remember: Bool) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("Allow \(request.tool)?", systemImage: "lock.shield").font(.system(size: 16, weight: .semibold))
            if let d = request.description, !d.isEmpty { Text(d).font(.system(size: 14)).foregroundStyle(Theme.secondary) }
            ScrollView { Text(request.detail.isEmpty ? request.input : request.detail).font(.system(size: 12, design: .monospaced)).foregroundStyle(Theme.secondary).frame(maxWidth: .infinity, alignment: .leading) }
                .frame(maxHeight: 140)
            HStack(spacing: 8) {
                Button { onAnswer(true, false) } label: { Text("Allow").fontWeight(.semibold).foregroundStyle(.black).padding(.horizontal, 18).padding(.vertical, 10).background(.white, in: Capsule()) }
                if request.canRemember { Button { onAnswer(true, true) } label: { Text("Always allow").padding(.horizontal, 14).padding(.vertical, 10).background(Theme.pill, in: Capsule()) } }
                Button { onAnswer(false, false) } label: { Text("Deny").foregroundStyle(.red).padding(.horizontal, 14).padding(.vertical, 10).background(Theme.pill, in: Capsule()) }
            }.buttonStyle(.plain)
        }
        .padding(14).background(Theme.card, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.accent))
    }
}

struct MessageRow: View {
    let message: ChatMessage
    @State private var expanded = false

    var body: some View {
        switch message.role {
        case .user:
            Text(message.text).padding(.horizontal, 16).padding(.vertical, 10)
                .background(Theme.pill, in: RoundedRectangle(cornerRadius: 20))
                .frame(maxWidth: .infinity, alignment: .trailing).padding(.leading, 50)
        case .assistant:
            Text((try? AttributedString(markdown: message.text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(message.text))
                .font(.system(size: 17)).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
        case .tool:
            VStack(alignment: .leading, spacing: 6) {
                Button { withAnimation(.snappy) { expanded.toggle() } } label: {
                    HStack(spacing: 8) {
                        Image(systemName: message.result == nil ? "ellipsis.circle" : (message.isError ? "xmark.circle" : "checkmark.circle"))
                            .foregroundStyle(message.isError ? .red : Theme.secondary)
                        Text(message.toolName ?? "Tool").fontWeight(.medium)
                        Text(message.text).lineLimit(1).foregroundStyle(Theme.secondary)
                        if !message.children.isEmpty { Text("\(message.children.count) step\(message.children.count > 1 ? "s" : "")").font(.system(size: 11)).padding(.horizontal, 8).padding(.vertical, 2).background(Theme.pill, in: Capsule()).foregroundStyle(Theme.secondary) }
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.down").rotationEffect(.degrees(expanded ? 180 : 0)).font(.caption).foregroundStyle(Theme.secondary)
                    }.font(.system(size: 14, design: .monospaced))
                }.buttonStyle(.plain)
                if expanded {
                    Text(message.text).font(.system(size: 12, design: .monospaced)).textSelection(.enabled)
                    if let r = message.result { Text(r).font(.system(size: 12, design: .monospaced)).foregroundStyle(Theme.secondary).textSelection(.enabled) }
                    if !message.children.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(message.children) { k in
                                HStack(spacing: 8) {
                                    Image(systemName: k.result == nil ? "ellipsis" : (k.isError ? "xmark" : "checkmark")).font(.system(size: 10)).foregroundStyle(k.isError ? .red : Theme.green)
                                    Text(k.toolName ?? "Tool").fontWeight(.semibold)
                                    Text(k.text).lineLimit(1).foregroundStyle(Theme.secondary)
                                }.font(.system(size: 12, design: .monospaced))
                            }
                        }.padding(.leading, 10).overlay(alignment: .leading) { Rectangle().fill(Theme.pill).frame(width: 2) }.padding(.top, 4)
                    }
                }
            }.padding(12).background(Theme.card, in: RoundedRectangle(cornerRadius: 14)).overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.stroke))
        }
    }
}
