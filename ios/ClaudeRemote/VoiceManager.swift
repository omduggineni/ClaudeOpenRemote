import Foundation
import Speech
import AVFoundation
import Observation

/// On-device-capable speech recognition (dictation / voice mode) + speech synthesis.
@Observable @MainActor
final class VoiceManager: NSObject, AVSpeechSynthesizerDelegate {
    var listening = false
    var speaking = false
    var denied = false

    private let recognizer = SFSpeechRecognizer(locale: .current)
    private let engine = AVAudioEngine()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var silence: Timer?
    private let synth = AVSpeechSynthesizer()
    private var speakDone: (() -> Void)?
    private var latest = ""
    private var onFinal: ((String) -> Void)?

    override init() { super.init(); synth.delegate = self }

    func authorize() async -> Bool {
        let speech = await withCheckedContinuation { c in SFSpeechRecognizer.requestAuthorization { c.resume(returning: $0 == .authorized) } }
        let mic = await AVAudioApplication.requestRecordPermission()
        denied = !(speech && mic)
        return speech && mic
    }

    /// Streams partial transcripts to `onPartial`; calls `onFinal` once after `silenceTimeout` seconds of quiet (or on stop).
    func startListening(silenceTimeout: TimeInterval = 1.6, onPartial: @escaping (String) -> Void, onFinal: @escaping (String) -> Void) {
        Task {
            guard await authorize(), let recognizer, recognizer.isAvailable else { onFinal(""); return }
            stopSpeaking(); tearDown()
            do {
                let s = AVAudioSession.sharedInstance()
                try s.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetoothHFP])
                try s.setActive(true, options: .notifyOthersOnDeactivation)
                let req = SFSpeechAudioBufferRecognitionRequest(); req.shouldReportPartialResults = true
                if recognizer.supportsOnDeviceRecognition { req.requiresOnDeviceRecognition = true }
                request = req; latest = ""; self.onFinal = onFinal
                let input = engine.inputNode
                input.installTap(onBus: 0, bufferSize: 1024, format: input.outputFormat(forBus: 0)) { buf, _ in req.append(buf) }
                engine.prepare(); try engine.start(); listening = true
                task = recognizer.recognitionTask(with: req) { [weak self] result, error in
                    Task { @MainActor in
                        guard let self, self.listening else { return }
                        if let r = result {
                            self.latest = r.bestTranscription.formattedString; onPartial(self.latest)
                            self.silence?.invalidate()
                            self.silence = Timer.scheduledTimer(withTimeInterval: silenceTimeout, repeats: false) { _ in Task { @MainActor in self.finish() } }
                            if r.isFinal { self.finish() }
                        } else if error != nil { self.finish() }
                    }
                }
            } catch { listening = false; onFinal("") }
        }
    }

    /// Ends listening and delivers whatever was heard.
    func finish() {
        guard listening else { return }
        let text = latest.trimmingCharacters(in: .whitespacesAndNewlines), cb = onFinal
        tearDown(); cb?(text)
    }
    /// Ends listening silently.
    func cancelListening() { onFinal = nil; tearDown() }

    private func tearDown() {
        silence?.invalidate(); silence = nil
        if engine.isRunning { engine.stop(); engine.inputNode.removeTap(onBus: 0) }
        request?.endAudio(); task?.cancel(); request = nil; task = nil; listening = false
    }

    // MARK: speech synthesis
    func speak(_ text: String, done: (() -> Void)? = nil) {
        let clean = Self.speakable(text)
        guard !clean.isEmpty else { done?(); return }
        try? AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .spokenAudio, options: [.defaultToSpeaker, .allowBluetoothHFP])
        speakDone = done; speaking = true
        let u = AVSpeechUtterance(string: clean); u.voice = AVSpeechSynthesisVoice(language: Locale.current.identifier)
        synth.speak(u)
    }
    func stopSpeaking() { speakDone = nil; if synth.isSpeaking { synth.stopSpeaking(at: .immediate) }; speaking = false }

    nonisolated func speechSynthesizer(_ s: AVSpeechSynthesizer, didFinish u: AVSpeechUtterance) { Task { @MainActor in self.speaking = false; let d = self.speakDone; self.speakDone = nil; d?() } }
    nonisolated func speechSynthesizer(_ s: AVSpeechSynthesizer, didCancel u: AVSpeechUtterance) { Task { @MainActor in self.speaking = false } }

    static func speakable(_ t: String) -> String {
        var s = t.replacingOccurrences(of: "```[\\s\\S]*?```", with: " code block omitted. ", options: .regularExpression)
        s = s.replacingOccurrences(of: "`([^`]+)`", with: "$1", options: .regularExpression)
        s = s.replacingOccurrences(of: "[*_#>]", with: "", options: .regularExpression)
        return String(s.trimmingCharacters(in: .whitespacesAndNewlines).prefix(1500))
    }

    /// Interprets a spoken answer to a permission prompt: (allow, remember), or nil if unclear.
    static func parsePermissionAnswer(_ t: String) -> (Bool, Bool)? {
        let s = t.lowercased()
        func has(_ p: String) -> Bool { s.range(of: "\\b(\(p))\\b", options: .regularExpression) != nil }
        if has("always") { return (true, true) }
        if has("allow|yes|yeah|approve|go ahead|ok|okay|sure") { return (true, false) }
        if has("deny|no|nope|stop|don't|cancel|reject") { return (false, false) }
        return nil
    }
}
