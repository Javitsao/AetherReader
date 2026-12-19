import AppKit
import AVFoundation
import Foundation
import UniformTypeIdentifiers
import WebKit

@main
@MainActor
final class AetherAppMain: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, AVSpeechSynthesizerDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var serverProcess: Process?
    private var serverPort: Int = 0
    private let sessionToken: String = {
        var bytes = [UInt8](repeating: 0, count: 24)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        return bytes.map { String(format: "%02x", $0) }.joined()
    }()
    private var pendingOpenPaths: [String] = []
    private var pageLoaded = false
    private var stdoutBuffer = Data()

    private let synthesizer = AVSpeechSynthesizer()
    private var activeSpeakCallbackId: String?

    static func main() {
        let app = NSApplication.shared
        let delegate = AetherAppMain()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        app.run()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        synthesizer.delegate = self
        setupMainMenu()
        setupWindow()
        startBackendAndLoad()
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    func applicationWillTerminate(_ notification: Notification) {
        stopBackend()
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        let paths = urls.filter { $0.isFileURL }.map { $0.path }
        guard !paths.isEmpty else { return }
        if pageLoaded {
            deliverOpenPaths(paths)
        } else {
            pendingOpenPaths.append(contentsOf: paths)
        }
    }

    // MARK: - Window & WebView

    private func setupWindow() {
        let rect = NSRect(x: 0, y: 0, width: 1360, height: 880)
        window = NSWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "Aether Reader"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isMovableByWindowBackground = true
        window.minSize = NSSize(width: 900, height: 620)
        window.isOpaque = true
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = NSColor(calibratedRed: 0.031, green: 0.039, blue: 0.059, alpha: 1.0)
        window.center()
        window.setFrameAutosaveName("AetherMainWindow")

        let config = WKWebViewConfiguration()
        let userContent = WKUserContentController()
        userContent.add(self, name: "aether")
        config.userContentController = userContent
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")

        webView = WKWebView(frame: rect, configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = self
        webView.uiDelegate = self

        window.contentView = webView
        window.makeKeyAndOrderFront(nil)
    }

    private func setupMainMenu() {
        let mainMenu = NSMenu()

        // App Menu
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "關於 Aether Reader", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "隱藏 Aether Reader", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "結束 Aether Reader", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        mainMenu.addItem(appItem)

        // File Menu
        let fileItem = NSMenuItem()
        let fileMenu = NSMenu(title: "檔案")
        fileMenu.addItem(withTitle: "匯入書籍…", action: #selector(menuOpenFile(_:)), keyEquivalent: "o")
        fileMenu.addItem(withTitle: "匯入資料夾…", action: #selector(menuOpenFolder(_:)), keyEquivalent: "O")
        fileMenu.addItem(NSMenuItem.separator())
        fileMenu.addItem(withTitle: "關閉視窗", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        fileItem.submenu = fileMenu
        mainMenu.addItem(fileItem)

        // Edit Menu (ensures Copy/Paste/Cut/SelectAll/Undo work in inputs)
        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "編輯")
        editMenu.addItem(withTitle: "復原", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "剪下", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷貝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "貼上", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全選", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu
        mainMenu.addItem(editItem)

        // View Menu
        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "顯示方式")
        let fsItem = viewMenu.addItem(withTitle: "進入/離開全螢幕", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        fsItem.keyEquivalentModifierMask = [.command, .control]
        viewMenu.addItem(withTitle: "重新整理介面", action: #selector(menuReload(_:)), keyEquivalent: "r")
        viewItem.submenu = viewMenu
        mainMenu.addItem(viewItem)

        // Window Menu
        let winItem = NSMenuItem()
        let winMenu = NSMenu(title: "視窗")
        winMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        winItem.submenu = winMenu
        mainMenu.addItem(winItem)

        NSApp.mainMenu = mainMenu
    }

    @objc private func menuOpenFile(_ sender: Any?) {
        let paths = presentOpenPanel(chooseDirectories: false)
        if !paths.isEmpty { deliverOpenPaths(paths) }
    }

    @objc private func menuOpenFolder(_ sender: Any?) {
        let paths = presentOpenPanel(chooseDirectories: true)
        if !paths.isEmpty { deliverOpenPaths(paths) }
    }

    @objc private func menuReload(_ sender: Any?) {
        webView.reload()
    }

    // MARK: - Python Backend Lifecycle

    private func resolveProjectRoot() -> URL {
        // When running from <root>/Aether.app/Contents/MacOS/Aether -> project root is 3 levels up from .app
        let bundleURL = Bundle.main.bundleURL
        let parentDir = bundleURL.deletingLastPathComponent()
        if FileManager.default.fileExists(atPath: parentDir.appendingPathComponent("backend/server.py").path) {
            return parentDir
        }
        if let resPath = Bundle.main.resourceURL?.appendingPathComponent("backend/server.py"),
           FileManager.default.fileExists(atPath: resPath.path),
           let resDir = Bundle.main.resourceURL {
            return resDir
        }
        return URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
    }

    private func resolvePythonExecutable() -> String {
        let candidates = [
            "/opt/homebrew/bin/python3",
            "/usr/local/bin/python3",
            "/Library/Frameworks/Python.framework/Versions/3.14/bin/python3",
            "/usr/bin/python3",
        ]
        for path in candidates where FileManager.default.isExecutableFile(atPath: path) {
            return path
        }
        return "/usr/bin/env"
    }

    private func startBackendAndLoad() {
        let root = resolveProjectRoot()
        let serverScript = root.appendingPathComponent("backend/server.py").path
        let pythonPath = resolvePythonExecutable()

        let proc = Process()
        proc.currentDirectoryURL = root
        proc.executableURL = URL(fileURLWithPath: pythonPath)
        var args: [String] = []
        if pythonPath == "/usr/bin/env" { args.append("python3") }
        args.append(contentsOf: [serverScript, "--port", "0", "--token", sessionToken])
        proc.arguments = args

        let stdoutPipe = Pipe()
        proc.standardOutput = stdoutPipe
        proc.standardError = FileHandle.nullDevice

        let handle = stdoutPipe.fileHandleForReading
        stdoutBuffer.removeAll()

        handle.readabilityHandler = { [weak self] fh in
            let chunk = fh.availableData
            if chunk.isEmpty {
                fh.readabilityHandler = nil
                return
            }
            DispatchQueue.main.async {
                guard let self = self, self.serverPort == 0 else { return }
                self.stdoutBuffer.append(chunk)
                if let text = String(data: self.stdoutBuffer, encoding: .utf8) {
                    for line in text.split(separator: "\n") {
                        if line.hasPrefix("READY "), let port = Int(line.dropFirst(6).trimmingCharacters(in: .whitespaces)) {
                            self.stdoutBuffer.removeAll()
                            self.onServerReady(port: port)
                            break
                        }
                    }
                }
            }
        }

        do {
            try proc.run()
            self.serverProcess = proc
        } catch {
            showStartupError("無法啟動本地閱讀引擎：\(error.localizedDescription)")
        }
    }

    private func stopBackend() {
        if let proc = serverProcess, proc.isRunning {
            proc.terminate()
            proc.waitUntilExit()
        }
        serverProcess = nil
    }

    private func onServerReady(port: Int) {
        serverPort = port
        if let url = URL(string: "http://127.0.0.1:\(port)/?token=\(sessionToken)&native=1") {
            webView.load(URLRequest(url: url))
        }
    }

    private func showStartupError(_ msg: String) {
        let html = """
        <html><body style="background:#090B10;color:#E4E8F0;font-family:-apple-system;padding:48px;">
        <h2>Aether Reader 啟動異常</h2><p>\(msg)</p></body></html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    private func deliverOpenPaths(_ paths: [String]) {
        guard let jsonData = try? JSONSerialization.data(withJSONObject: paths),
              let jsonStr = String(data: jsonData, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.__aetherOpenPaths && window.__aetherOpenPaths(\(jsonStr));", completionHandler: nil)
    }

    // MARK: - WKNavigationDelegate & WKUIDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        pageLoaded = true
        if !pendingOpenPaths.isEmpty {
            let paths = pendingOpenPaths
            pendingOpenPaths.removeAll()
            deliverOpenPaths(paths)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        if let url = navigationAction.request.url,
           let scheme = url.scheme?.lowercased(),
           (scheme == "http" || scheme == "https"),
           url.host != "127.0.0.1" {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor () -> Void) {
        let alert = NSAlert()
        alert.messageText = "Aether Reader"
        alert.informativeText = message
        alert.addButton(withTitle: "確定")
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = "Aether Reader"
        alert.informativeText = message
        alert.addButton(withTitle: "確定")
        alert.addButton(withTitle: "取消")
        alert.beginSheetModal(for: window) { resp in
            completionHandler(resp == .alertFirstButtonReturn)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (String?) -> Void) {
        let alert = NSAlert()
        alert.messageText = prompt
        alert.addButton(withTitle: "確定")
        alert.addButton(withTitle: "取消")
        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 24))
        input.stringValue = defaultText ?? ""
        alert.accessoryView = input
        alert.window.initialFirstResponder = input
        alert.beginSheetModal(for: window) { resp in
            completionHandler(resp == .alertFirstButtonReturn ? input.stringValue : nil)
        }
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        panel.beginSheetModal(for: window) { resp in
            completionHandler(resp == .OK ? panel.urls : nil)
        }
    }

    // MARK: - JS Bridge (WKScriptMessageHandler)

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let action = body["action"] as? String else { return }
        let cbId = body["callbackId"] as? String

        switch action {
        case "openFileDialog":
            let paths = presentOpenPanel(chooseDirectories: false)
            resolveJS(cbId, value: paths)

        case "openFolderDialog":
            let paths = presentOpenPanel(chooseDirectories: true)
            resolveJS(cbId, value: paths)

        case "saveTextFile":
            let defaultName = (body["filename"] as? String) ?? "notes.md"
            let content = (body["content"] as? String) ?? ""
            let ext = URL(fileURLWithPath: defaultName).pathExtension.lowercased()
            let panel = NSSavePanel()
            panel.nameFieldStringValue = defaultName
            panel.canCreateDirectories = true
            if !ext.isEmpty, let ut = UTType(filenameExtension: ext) {
                panel.allowedContentTypes = [ut]
            }
            if panel.runModal() == .OK, let destUrl = panel.url {
                do {
                    try content.write(to: destUrl, atomically: true, encoding: .utf8)
                    resolveJS(cbId, value: ["saved": true, "cancelled": false, "filename": destUrl.lastPathComponent])
                } catch {
                    resolveJS(cbId, value: ["saved": false, "cancelled": false, "error": error.localizedDescription])
                }
            } else {
                resolveJS(cbId, value: ["saved": false, "cancelled": true])
            }

        case "setAppearance":
            let dark = (body["dark"] as? Bool) ?? true
            window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
            window.backgroundColor = dark
                ? NSColor(calibratedRed: 0.031, green: 0.039, blue: 0.059, alpha: 1.0)
                : NSColor(calibratedRed: 0.918, green: 0.894, blue: 0.851, alpha: 1.0)
            resolveJS(cbId, value: true)

        case "ttsVoices":
            let list: [[String: String]] = AVSpeechSynthesisVoice.speechVoices().map {
                ["id": $0.identifier, "name": $0.name, "lang": $0.language]
            }
            resolveJS(cbId, value: list)

        case "ttsSpeak":
            let text = body["text"] as? String ?? ""
            let rate = Float((body["rate"] as? Double) ?? 1.0)
            let voiceId = body["voiceId"] as? String ?? ""
            speakText(text: text, rate: rate, voiceId: voiceId, callbackId: cbId)

        case "ttsPause":
            synthesizer.pauseSpeaking(at: .word)
            resolveJS(cbId, value: true)

        case "ttsResume":
            synthesizer.continueSpeaking()
            resolveJS(cbId, value: true)

        case "ttsStop":
            if let oldCb = activeSpeakCallbackId {
                activeSpeakCallbackId = nil
                resolveJS(oldCb, value: ["finished": false])
            }
            synthesizer.stopSpeaking(at: .immediate)
            resolveJS(cbId, value: true)

        default:
            resolveJS(cbId, value: NSNull())
        }
    }

    private func presentOpenPanel(chooseDirectories: Bool) -> [String] {
        let panel = NSOpenPanel()
        panel.canChooseFiles = !chooseDirectories
        panel.canChooseDirectories = chooseDirectories
        panel.allowsMultipleSelection = true
        if !chooseDirectories {
            let exts = ["epub", "pdf", "txt", "md", "markdown", "cbz", "zip", "docx", "html", "htm", "fb2", "mobi", "azw3", "prc"]
            panel.allowedContentTypes = exts.compactMap { UTType(filenameExtension: $0) }
        }
        return panel.runModal() == .OK ? panel.urls.map { $0.path } : []
    }

    private func speakText(text: String, rate: Float, voiceId: String, callbackId: String?) {
        if let prevCb = activeSpeakCallbackId {
            activeSpeakCallbackId = nil
            resolveJS(prevCb, value: ["finished": false])
        }
        synthesizer.stopSpeaking(at: .immediate)
        activeSpeakCallbackId = callbackId

        let utt = AVSpeechUtterance(string: text)
        // Map UI 0.75..2.5x to AVSpeechUtterance rate cleanly
        let mapped = AVSpeechUtteranceDefaultSpeechRate * max(0.65, min(1.8, rate))
        utt.rate = min(AVSpeechUtteranceMaximumSpeechRate, max(AVSpeechUtteranceMinimumSpeechRate, mapped))
        if !voiceId.isEmpty, let v = AVSpeechSynthesisVoice(identifier: voiceId) {
            utt.voice = v
        } else {
            utt.voice = AVSpeechSynthesisVoice(language: "zh-TW")
        }
        synthesizer.speak(utt)
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self] in
            guard let self = self, let cb = self.activeSpeakCallbackId else { return }
            self.activeSpeakCallbackId = nil
            self.resolveJS(cb, value: ["finished": true])
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self] in
            guard let self = self, let cb = self.activeSpeakCallbackId else { return }
            self.activeSpeakCallbackId = nil
            self.resolveJS(cb, value: ["finished": false])
        }
    }

    private func resolveJS(_ callbackId: String?, value: Any) {
        guard let cbId = callbackId else { return }
        let jsonStr: String
        if let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]),
           let s = String(data: data, encoding: .utf8) {
            jsonStr = s
        } else {
            jsonStr = "null"
        }
        let js = "window.__aetherResolveCallback && window.__aetherResolveCallback(\"\(cbId)\", \(jsonStr));"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }
}
