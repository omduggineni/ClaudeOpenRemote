import AppKit
import Foundation

let root = "/Volumes/OmData/RemoteSessions/claude-remote"



// Opened by the user: show a status window.
func shell(_ cmd: String) -> String {
    let p = Process(); p.executableURL = URL(fileURLWithPath: "/bin/zsh"); p.arguments = ["-c", cmd]
    p.environment = ["PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", "HOME": NSHomeDirectory()]
    let o = Pipe(); p.standardOutput = o; p.standardError = Pipe()
    try? p.run(); p.waitUntilExit()
    return String(data: o.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
}

final class App: NSObject, NSApplicationDelegate, NSWindowDelegate {
    var win: NSWindow!
    let label = NSTextField(wrappingLabelWithString: "")
    var token = ""

    func applicationDidFinishLaunching(_ n: Notification) {
        token = (try? String(contentsOfFile: root + "/bridge/token.txt", encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 520, height: 300), styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        win.title = "Claude Remote Bridge"; win.center(); win.delegate = self; win.isReleasedWhenClosed = false
        label.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        label.isSelectable = true
        func btn(_ t: String, _ a: Selector) -> NSButton { let b = NSButton(title: t, target: self, action: a); b.bezelStyle = .rounded; return b }
        let buttons = NSStackView(views: [btn("Copy token", #selector(copyToken)), btn("Open web app", #selector(openWeb)), btn("Restart bridge", #selector(restart)), btn("View log", #selector(openLog))])
        buttons.spacing = 8
        let stack = NSStackView(views: [label, buttons]); stack.orientation = .vertical; stack.alignment = .leading; stack.spacing = 16
        stack.edgeInsets = NSEdgeInsets(top: 20, left: 20, bottom: 20, right: 20)
        win.contentView = stack
        NSApp.setActivationPolicy(.regular)
        refresh(); Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { _ in self.refresh() }
        win.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true)
        // if the bridge isn't running, start it
        if shell("pgrep -f 'node server.mjs'").isEmpty { restart() }
    }
    func refresh() {
        let pid = shell("pgrep -f 'node server.mjs' | head -1")
        let ip = shell("tailscale ip -4 | head -1")
        let host = shell("tailscale status --json | python3 -c 'import sys,json;print(json.load(sys.stdin)[\"Self\"][\"DNSName\"].rstrip(\".\"))'")
        let running = !pid.isEmpty
        label.stringValue = """
        Status:  \(running ? "● Running (pid \(pid))" : "○ Not running")
        Address: http://\(ip.isEmpty ? "(Tailscale not connected)" : ip):7878
        HTTPS:   \(host.isEmpty ? "n/a" : "https://" + host) (needs ./run-bridge.sh --https)
        Token:   \(token.prefix(8))…  (use Copy token)

        The bridge runs in the background and starts at login.
        Closing this window does not stop it.
        """
    }
    @objc func copyToken() { NSPasteboard.general.clearContents(); NSPasteboard.general.setString(token, forType: .string) }
    @objc func openWeb() { let ip = shell("tailscale ip -4 | head -1"); if let u = URL(string: "http://\(ip):7878") { NSWorkspace.shared.open(u) } }
    @objc func openLog() { NSWorkspace.shared.open(URL(fileURLWithPath: root + "/logs/launchagent.log")) }
    @objc func restart() { _ = shell("launchctl kickstart -k gui/$(id -u)/com.claude-remote.bridge"); DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.refresh() } }
    func windowWillClose(_ n: Notification) { NSApp.terminate(nil) }
    func applicationShouldHandleReopen(_ s: NSApplication, hasVisibleWindows f: Bool) -> Bool { win.makeKeyAndOrderFront(nil); return true }
}

let app = NSApplication.shared
let d = App(); app.delegate = d
app.run()
