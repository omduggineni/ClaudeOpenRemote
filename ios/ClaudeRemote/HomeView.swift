import SwiftUI

struct HomeView: View {
    @Environment(Store.self) private var store
    @State private var path: [ChatRoute] = []
    @State private var prompt = ""
    @State private var showSettings = false
    @State private var searching = false
    @State private var query = ""
    @State private var voice = VoiceManager()
    @State private var dictating = false
    @FocusState private var focused: Bool

    private var filtered: [Session] {
        query.isEmpty ? store.sessions : store.sessions.filter { $0.title.localizedCaseInsensitiveContains(query) }
    }

    var body: some View {
        NavigationStack(path: $path) {
            ZStack {
                Theme.bg.ignoresSafeArea()
                VStack(alignment: .leading, spacing: 0) {
                    header
                    ScrollView {
                        VStack(alignment: .leading, spacing: 0) {
                            Text("Code").font(.system(size: 34, weight: .bold)).padding(.top, 12).padding(.bottom, 30)
                            sectionLabel("Devices")
                            deviceRow
                            sectionLabel("Sessions").padding(.top, 28)
                            sessionList
                        }.padding(.horizontal, 20)
                    }
                    .scrollDismissesKeyboard(.interactively)
                    .refreshable { await store.refresh() }
                    composer
                }
            }
            .navigationBarHidden(true)
            .navigationDestination(for: ChatRoute.self) { ChatView(route: $0) }
            .sheet(isPresented: $showSettings) { SettingsView() }
            .task { if !store.configured { showSettings = true }; await store.refresh() }
            .onChange(of: showSettings) { _, open in if !open { Task { await store.refresh() } } }
        }
    }

    // MARK: header
    private var header: some View {
        HStack {
            Button { showSettings = true } label: {
                Image(systemName: "line.3.horizontal.decrease").font(.system(size: 18, weight: .medium))
                    .frame(width: 52, height: 52).background(Theme.pill, in: Circle()).overlay(Circle().stroke(Theme.stroke))
            }
            Spacer()
            HStack(spacing: 0) {
                if searching {
                    TextField("Search sessions", text: $query).textFieldStyle(.plain).padding(.leading, 18).frame(width: 190)
                } else {
                    Button { withAnimation { searching = true } } label: { Image(systemName: "magnifyingglass").font(.system(size: 18)).frame(width: 56, height: 52) }
                }
                Menu {
                    if searching { Button("Close search") { withAnimation { searching = false; query = "" } } }
                    Button("Refresh") { Task { await store.refresh() } }
                    Button("Settings") { showSettings = true }
                } label: {
                    Image(systemName: "ellipsis").foregroundStyle(.black).frame(width: 44, height: 44).background(.white.opacity(0.92), in: Circle())
                }.padding(.trailing, 4)
            }
            .foregroundStyle(.white).background(Theme.pill, in: Capsule()).overlay(Capsule().stroke(Theme.stroke))
        }.padding(.horizontal, 20).padding(.top, 4)
    }

    private func sectionLabel(_ t: String) -> some View {
        Text(t).font(.system(size: 18, weight: .medium)).foregroundStyle(Theme.secondary).padding(.bottom, 14)
    }

    // MARK: devices
    private var deviceRow: some View {
        HStack(spacing: 14) {
            DeviceIcon(online: store.reachable)
            Text(store.info?.name ?? (store.configured ? "Connecting…" : "Not configured")).font(.system(size: 22))
            Spacer()
            Image(systemName: "chevron.up.chevron.down").foregroundStyle(Theme.secondary)
        }.contentShape(Rectangle()).onTapGesture { showSettings = true }
    }

    // MARK: sessions
    @ViewBuilder private var sessionList: some View {
        if let e = store.error, !store.reachable {
            Text(e).font(.footnote).foregroundStyle(.red.opacity(0.8))
        } else if filtered.isEmpty {
            Text("No sessions yet").foregroundStyle(Theme.secondary)
        }
        ForEach(filtered) { s in
            Button { path.append(ChatRoute(sessionId: s.id, cwd: s.cwd ?? store.folder, initialPrompt: nil)) } label: {
                VStack(alignment: .leading, spacing: 4) {
                    Text(s.title).font(.system(size: 17)).lineLimit(2).multilineTextAlignment(.leading)
                    Text("\((s.cwd as NSString?)?.lastPathComponent ?? "") · \(s.date.formatted(.relative(presentation: .named)))")
                        .font(.system(size: 14)).foregroundStyle(Theme.secondary)
                }.frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 12)
            }.buttonStyle(.plain)
            Divider().overlay(Theme.stroke)
        }
    }

    // MARK: composer
    private var composer: some View {
        VStack(spacing: 10) {
            HStack(spacing: 10) {
                HStack(spacing: 8) { DeviceIcon(online: store.reachable); Text(store.info?.name ?? "Mac").lineLimit(1) }.font(.system(size: 17)).foregroundStyle(Theme.secondary).pill()
                Menu {
                    ForEach(store.info?.folders ?? [], id: \.self) { f in Button { store.folder = f } label: { Label((f as NSString).lastPathComponent, systemImage: store.folder == f ? "checkmark" : "folder") } }
                } label: {
                    HStack(spacing: 8) { Image(systemName: "folder"); Text(store.folder.isEmpty ? "Folder" : (store.folder as NSString).lastPathComponent).lineLimit(1) }
                        .font(.system(size: 17)).foregroundStyle(Theme.secondary).pill()
                }
                Spacer(minLength: 0)
            }.padding(.horizontal, 20)

            VStack(spacing: 10) {
                TextField("Start a coding session", text: $prompt, axis: .vertical).lineLimit(1...6).font(.system(size: 22)).focused($focused).padding(.top, 4)
                HStack(spacing: 10) {
                    Menu {
                        Picker("Permissions", selection: Bindable(store).permission) { ForEach(PermissionChoice.allCases) { Text($0.label).tag($0) } }
                    } label: { Image(systemName: "plus").font(.system(size: 22)).frame(width: 44, height: 44).background(Theme.pill, in: Circle()) }
                    Menu {
                        Picker("Model", selection: Bindable(store).model) { ForEach(ModelChoice.allCases) { Text($0.label).tag($0) } }
                        Picker("Effort", selection: Bindable(store).effort) { ForEach(EffortChoice.allCases) { Text($0.label).tag($0) } }
                    } label: {
                        HStack(spacing: 6) { Text(store.model.label).foregroundStyle(.white); Text(store.effort.label).foregroundStyle(Theme.secondary) }
                            .font(.system(size: 17)).padding(.horizontal, 18).frame(height: 44).background(Theme.pill, in: Capsule())
                    }
                    Spacer()
                    Button { toggleDictation() } label: {
                        Image(systemName: dictating ? "mic.fill" : "mic").font(.system(size: 18)).frame(width: 44, height: 44)
                            .background(dictating ? Color.red : Theme.pill, in: Circle())
                    }
                    Button { sendNew() } label: {
                        Image(systemName: "arrow.up").font(.system(size: 20, weight: .medium))
                            .foregroundStyle(canSend ? .black : Theme.secondary).frame(width: 44, height: 44)
                            .background(canSend ? Color.white : Theme.pill, in: Circle())
                    }.disabled(!canSend)
                }
            }
            .padding(.horizontal, 16).padding(.vertical, 12)
            .background(Theme.card, in: RoundedRectangle(cornerRadius: 30)).overlay(RoundedRectangle(cornerRadius: 30).stroke(Theme.stroke))
            .padding(.horizontal, 12)
        }.padding(.top, 8).padding(.bottom, 4)
    }

    private var canSend: Bool { store.configured && !store.folder.isEmpty && !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    private func toggleDictation() {
        if dictating { voice.finish(); dictating = false; return }
        dictating = true; focused = false
        voice.startListening(silenceTimeout: 3, onPartial: { prompt = $0 }, onFinal: { _ in dictating = false })
    }

    private func sendNew() {
        if dictating { voice.cancelListening(); dictating = false }
        let p = prompt; prompt = ""; focused = false
        path.append(ChatRoute(sessionId: nil, cwd: store.folder, initialPrompt: p))
    }
}

struct DeviceIcon: View {
    let online: Bool
    var body: some View {
        Image(systemName: "laptopcomputer").font(.system(size: 22)).foregroundStyle(Theme.secondary)
            .overlay(alignment: .topTrailing) { Circle().fill(online ? Theme.green : .gray).frame(width: 9, height: 9).offset(x: 3, y: -3) }
    }
}

struct ChatRoute: Hashable {
    let sessionId: String?
    let cwd: String
    let initialPrompt: String?
}
