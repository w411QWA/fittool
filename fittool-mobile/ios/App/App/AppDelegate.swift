import UIKit
import WebKit
import CoreLocation
import CryptoKit
import Capacitor

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        return true
    }

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    }

    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        return ApplicationDelegateProxy.shared.application(application, continue: userActivity, restorationHandler: restorationHandler)
    }
}

// MARK: - Custom Bridge ViewController (registers Native Plugin + fttile:// proxy)
@objc(FitToolViewController)
class FitToolViewController: CAPBridgeViewController {
    private let tileHandler = FitToolTileSchemeHandler()

    override open func webViewConfiguration(for instanceConfiguration: InstanceConfiguration) -> WKWebViewConfiguration {
        let cfg = super.webViewConfiguration(for: instanceConfiguration)
        cfg.setURLSchemeHandler(tileHandler, forURLScheme: "fttile")
        return cfg
    }

    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(FitToolNativePlugin())
        webView?.allowsBackForwardNavigationGestures = true
    }
}

// MARK: - Native Tile Proxy & Disk Cache (fttile://tile-proxy & fttile://tile)
final class FitToolTileSchemeHandler: NSObject, WKURLSchemeHandler {
    private let tiandituKey = "41687b357b8bc0819b20475a76adf150"
    private let cacheTtl: TimeInterval = 7 * 24 * 60 * 60
    private let lock = NSLock()
    private var activeTasks: [ObjectIdentifier: URLSessionDataTask] = [:]
    private var stoppedIds = Set<ObjectIdentifier>()

    private lazy var session: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 10
        cfg.timeoutIntervalForResource = 15
        cfg.httpMaximumConnectionsPerHost = 6
        return URLSession(configuration: cfg)
    }()

    private lazy var cacheRoot: URL = {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first!
        let dir = base.appendingPathComponent("tile-cache", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        let taskId = ObjectIdentifier(urlSchemeTask)
        guard let url = urlSchemeTask.request.url,
              let comps = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            finishError(urlSchemeTask, taskId: taskId, status: 400)
            return
        }

        let host = (comps.host ?? "").lowercased()
        let queryItems = comps.queryItems ?? []
        let param = { (name: String) -> String? in
            queryItems.first(where: { $0.name == name })?.value
        }

        let targetUrlStr: String
        let cacheKey: String
        var headers: [String: String] = [
            "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8"
        ]

        if host == "tile-proxy" {
            guard let x = param("x"), let y = param("y"), let z = param("z") else {
                finishError(urlSchemeTask, taskId: taskId, status: 400)
                return
            }
            let rawLayer = param("layer") ?? "img"
            let layer = ["img", "cia", "vec", "cva"].contains(rawLayer) ? rawLayer : "img"
            cacheKey = "tdt:\(layer):\(z):\(x):\(y)"
            let sub = Int.random(in: 0..<7)
            targetUrlStr = "http://t\(sub).tianditu.gov.cn/\(layer)_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=\(layer)&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX=\(z)&TILEROW=\(y)&TILECOL=\(x)&tk=\(tiandituKey)"
            headers["User-Agent"] = "FitTool-TileCache/1.2"
        } else if host == "tile" {
            guard let rawTarget = param("u"),
                  rawTarget.hasPrefix("http://") || rawTarget.hasPrefix("https://") else {
                finishError(urlSchemeTask, taskId: taskId, status: 400)
                return
            }
            cacheKey = "url:\(rawTarget)"
            targetUrlStr = rawTarget
            let lower = rawTarget.lowercased()
            if lower.contains("tianditu") {
                headers["User-Agent"] = "FitTool-TileCache/1.2"
            } else {
                headers["User-Agent"] = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
                if lower.contains("autonavi") || lower.contains("amap") {
                    headers["Referer"] = "https://www.amap.com/"
                }
            }
        } else {
            finishError(urlSchemeTask, taskId: taskId, status: 404)
            return
        }

        if let cached = readCache(key: cacheKey) {
            finishImage(urlSchemeTask, taskId: taskId, data: cached)
            return
        }

        guard let targetUrl = URL(string: targetUrlStr) else {
            finishError(urlSchemeTask, taskId: taskId, status: 400)
            return
        }

        var req = URLRequest(url: targetUrl)
        for (k, v) in headers { req.setValue(v, forHTTPHeaderField: k) }

        let dataTask = session.dataTask(with: req) { [weak self] data, response, _ in
            guard let self = self else { return }
            self.lock.lock()
            self.activeTasks.removeValue(forKey: taskId)
            let isStopped = self.stoppedIds.remove(taskId) != nil
            self.lock.unlock()
            if isStopped { return }

            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            if code >= 200 && code < 300, let bytes = data, Self.isValidImage(bytes) {
                self.writeCache(key: cacheKey, data: bytes)
                self.finishImage(urlSchemeTask, taskId: taskId, data: bytes)
            } else {
                self.finishError(urlSchemeTask, taskId: taskId, status: 502)
            }
        }

        lock.lock()
        activeTasks[taskId] = dataTask
        lock.unlock()
        dataTask.resume()
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        let taskId = ObjectIdentifier(urlSchemeTask)
        lock.lock()
        stoppedIds.insert(taskId)
        let running = activeTasks.removeValue(forKey: taskId)
        lock.unlock()
        running?.cancel()
    }

    private func finishImage(_ task: WKURLSchemeTask, taskId: ObjectIdentifier, data: Data) {
        lock.lock()
        let isStopped = stoppedIds.contains(taskId)
        lock.unlock()
        if isStopped { return }

        guard let url = task.request.url else { return }
        let mime = Self.detectMime(data)
        let hdrs = [
            "Content-Type": mime,
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "public, max-age=604800",
            "Content-Length": String(data.count)
        ]
        if let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: hdrs) {
            task.didReceive(resp)
            task.didReceive(data)
            task.didFinish()
        }
    }

    private func finishError(_ task: WKURLSchemeTask, taskId: ObjectIdentifier, status: Int) {
        lock.lock()
        let isStopped = stoppedIds.contains(taskId)
        lock.unlock()
        if isStopped { return }

        guard let url = task.request.url else { return }
        let hdrs = ["Content-Type": "text/plain", "Access-Control-Allow-Origin": "*"]
        if let resp = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: hdrs) {
            task.didReceive(resp)
            task.didReceive(Data())
            task.didFinish()
        }
    }

    private func cacheFile(for key: String) -> URL {
        let digest = Insecure.SHA1.hash(data: Data(key.utf8))
        let hex = digest.map { String(format: "%02x", $0) }.joined()
        let sub = cacheRoot.appendingPathComponent(String(hex.prefix(2)), isDirectory: true)
        return sub.appendingPathComponent("\(hex).bin")
    }

    private func readCache(key: String) -> Data? {
        let file = cacheFile(for: key)
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: file.path),
              let mod = attrs[.modificationDate] as? Date,
              Date().timeIntervalSince(mod) <= cacheTtl else {
            return nil
        }
        return try? Data(contentsOf: file)
    }

    private func writeCache(key: String, data: Data) {
        let file = cacheFile(for: key)
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: file, options: .atomic)
    }

    private static func isValidImage(_ data: Data) -> Bool {
        guard data.count >= 16 else { return false }
        let b = [UInt8](data.prefix(12))
        let isPng = b[0] == 0x89 && b[1] == 0x50
        let isJpg = b[0] == 0xFF && b[1] == 0xD8
        let isWebp = b.count >= 12 && b[8] == 0x57 && b[9] == 0x45
        let isGif = b[0] == 0x47 && b[1] == 0x49
        return isPng || isJpg || isWebp || isGif
    }

    private static func detectMime(_ data: Data) -> String {
        guard data.count >= 12 else { return "image/jpeg" }
        let b = [UInt8](data.prefix(12))
        if b[0] == 0x89 && b[1] == 0x50 { return "image/png" }
        if b[0] == 0xFF && b[1] == 0xD8 { return "image/jpeg" }
        if b[8] == 0x57 && b[9] == 0x45 { return "image/webp" }
        if b[0] == 0x47 && b[1] == 0x49 { return "image/gif" }
        return "image/jpeg"
    }
}

// MARK: - Manual-redirect delegate for Keep/Codoon API compatibility
private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

// MARK: - FitToolNative Capacitor Plugin (HTTP / CoreLocation GPS / Files / Share)
@objc(FitToolNativePlugin)
public class FitToolNativePlugin: CAPPlugin, CAPBridgedPlugin, CLLocationManagerDelegate {
    public let identifier = "FitToolNativePlugin"
    public let jsName = "FitToolNative"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "httpRequest", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getLocation", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveDownload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareFile", returnType: CAPPluginReturnPromise),
    ]

    private let noRedirectDelegate = NoRedirectDelegate()
    private lazy var httpSession: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 25
        cfg.timeoutIntervalForResource = 35
        return URLSession(configuration: cfg, delegate: noRedirectDelegate, delegateQueue: nil)
    }()

    private var locationManager: CLLocationManager?
    private var pendingLocCall: CAPPluginCall?
    private var bestLocation: CLLocation?
    private var locTimer: Timer?

    @objc func httpRequest(_ call: CAPPluginCall) {
        let urlStr = call.getString("url") ?? ""
        let method = (call.getString("method") ?? "GET").uppercased()
        let reqHeaders = call.getObject("headers") ?? [:]
        let bodyBase64 = call.getString("bodyBase64") ?? ""
        let timeoutMs = call.getInt("timeoutMs") ?? 25000

        guard let url = URL(string: urlStr) else {
            call.reject("Invalid URL")
            return
        }

        var request = URLRequest(url: url, timeoutInterval: TimeInterval(max(5, timeoutMs / 1000)))
        request.httpMethod = method
        for (k, v) in reqHeaders {
            if let s = v as? String {
                request.setValue(s, forHTTPHeaderField: k)
            }
        }
        if !bodyBase64.isEmpty, let bodyData = Data(base64Encoded: bodyBase64) {
            request.httpBody = bodyData
        }

        let task = httpSession.dataTask(with: request) { data, response, error in
            if let err = error {
                call.reject("Network error: \(err.localizedDescription)")
                return
            }
            let httpResp = response as? HTTPURLResponse
            let status = httpResp?.statusCode ?? 200
            var respHeaders: [String: String] = [:]
            if let allHdrs = httpResp?.allHeaderFields {
                for (k, v) in allHdrs {
                    respHeaders[String(describing: k).lowercased()] = String(describing: v)
                }
            }
            call.resolve([
                "status": status,
                "statusText": HTTPURLResponse.localizedString(forStatusCode: status),
                "headers": respHeaders,
                "bodyBase64": (data ?? Data()).base64EncodedString(),
                "url": response?.url?.absoluteString ?? urlStr
            ])
        }
        task.resume()
    }

    @objc func getLocation(_ call: CAPPluginCall) {
        let timeoutMs = max(4000, min(25000, call.getInt("timeoutMs") ?? 12000))
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.finishPendingLocation(error: "新的定位请求已覆盖旧请求")

            let mgr = self.locationManager ?? CLLocationManager()
            mgr.delegate = self
            mgr.desiredAccuracy = kCLLocationAccuracyBest
            self.locationManager = mgr
            self.pendingLocCall = call
            self.bestLocation = nil

            let status: CLAuthorizationStatus
            if #available(iOS 14.0, *) {
                status = mgr.authorizationStatus
            } else {
                status = CLLocationManager.authorizationStatus()
            }

            if status == .denied || status == .restricted {
                self.finishPendingLocation(error: "未授予位置权限，请在 iPhone「设置 → FitTool → 位置」中开启", code: "PERMISSION_DENIED")
                return
            }

            self.locTimer = Timer.scheduledTimer(withTimeInterval: TimeInterval(timeoutMs) / 1000.0, repeats: false) { [weak self] _ in
                guard let self = self else { return }
                if let best = self.bestLocation ?? self.locationManager?.location {
                    self.resolveLocation(best)
                } else {
                    self.finishPendingLocation(error: "iPhone GPS 定位超时，请移至窗边/室外重试")
                }
            }

            if status == .notDetermined {
                mgr.requestWhenInUseAuthorization()
            } else {
                mgr.startUpdatingLocation()
            }
        }
    }

    public func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        guard pendingLocCall != nil else { return }
        if #available(iOS 14.0, *) {
            switch manager.authorizationStatus {
            case .authorizedWhenInUse, .authorizedAlways:
                manager.startUpdatingLocation()
            case .denied, .restricted:
                finishPendingLocation(error: "未授予位置权限，请在 iPhone 设置中开启定位", code: "PERMISSION_DENIED")
            default:
                break
            }
        }
    }

    public func locationManager(_ manager: CLLocationManager, didChangeAuthorization status: CLAuthorizationStatus) {
        guard pendingLocCall != nil else { return }
        if status == .authorizedWhenInUse || status == .authorizedAlways {
            manager.startUpdatingLocation()
        } else if status == .denied || status == .restricted {
            finishPendingLocation(error: "未授予位置权限，请在 iPhone 设置中开启定位", code: "PERMISSION_DENIED")
        }
    }

    public func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard pendingLocCall != nil else { return }
        for loc in locations {
            guard loc.horizontalAccuracy >= 0 else { continue }
            if bestLocation == nil || loc.horizontalAccuracy <= bestLocation!.horizontalAccuracy {
                bestLocation = loc
            }
            let age = abs(loc.timestamp.timeIntervalSinceNow)
            if age < 20 && loc.horizontalAccuracy <= 25 {
                resolveLocation(loc)
                return
            }
        }
    }

    public func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        if let best = bestLocation {
            resolveLocation(best)
        } else {
            finishPendingLocation(error: "定位失败：\(error.localizedDescription)")
        }
    }

    private func resolveLocation(_ loc: CLLocation) {
        guard let call = pendingLocCall else { return }
        pendingLocCall = nil
        locTimer?.invalidate()
        locTimer = nil
        locationManager?.stopUpdatingLocation()
        call.resolve([
            "latitude": loc.coordinate.latitude,
            "longitude": loc.coordinate.longitude,
            "accuracy": max(1, loc.horizontalAccuracy),
            "altitude": loc.altitude,
            "timestamp": Int64(loc.timestamp.timeIntervalSince1970 * 1000)
        ])
    }

    private func finishPendingLocation(error: String, code: String? = nil) {
        guard let call = pendingLocCall else { return }
        pendingLocCall = nil
        locTimer?.invalidate()
        locTimer = nil
        locationManager?.stopUpdatingLocation()
        call.reject(error, code)
    }

    @objc func saveDownload(_ call: CAPPluginCall) {
        let rawName = call.getString("fileName") ?? "run.fit"
        let base64 = call.getString("base64") ?? ""
        guard !base64.isEmpty, let data = Data(base64Encoded: base64) else {
            call.reject("文件内容为空")
            return
        }

        let invalidChars = CharacterSet(charactersIn: "\\/:*?\"<>|")
        let cleaned = rawName.components(separatedBy: invalidChars).joined(separator: "_").trimmingCharacters(in: .whitespacesAndNewlines)
        let finalName = cleaned.isEmpty ? "run.fit" : cleaned

        DispatchQueue.global(qos: .userInitiated).async {
            do {
                let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first!
                let outDir = docs.appendingPathComponent("FitTool", isDirectory: true)
                try FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)
                let fileUrl = outDir.appendingPathComponent(finalName)
                try data.write(to: fileUrl, options: .atomic)
                call.resolve([
                    "ok": true,
                    "fileName": finalName,
                    "displayPath": "文件 App / 我的 iPhone / FitTool / \(finalName)",
                    "uri": fileUrl.absoluteString
                ])
            } catch {
                call.reject("保存文件失败: \(error.localizedDescription)")
            }
        }
    }

    @objc func shareFile(_ call: CAPPluginCall) {
        let uriStr = call.getString("uri") ?? ""
        guard let fileUrl = URL(string: uriStr), FileManager.default.fileExists(atPath: fileUrl.path) else {
            call.reject("找不到要分享的文件")
            return
        }

        DispatchQueue.main.async { [weak self] in
            guard let vc = self?.bridge?.viewController else {
                call.reject("无法打开系统分享面板")
                return
            }
            let activity = UIActivityViewController(activityItems: [fileUrl], applicationActivities: nil)
            if let pop = activity.popoverPresentationController {
                pop.sourceView = vc.view
                pop.sourceRect = CGRect(x: vc.view.bounds.midX, y: vc.view.bounds.maxY - 80, width: 1, height: 1)
                pop.permittedArrowDirections = []
            }
            vc.present(activity, animated: true) {
                call.resolve(["ok": true])
            }
        }
    }
}
