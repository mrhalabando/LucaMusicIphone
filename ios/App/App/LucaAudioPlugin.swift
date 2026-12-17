import Foundation
import UIKit
import AVFoundation
import CoreMedia
import AudioToolbox
import MediaPlayer
import Accelerate
import WebKit
import os.lock
import Capacitor

/// Pre-allocated, lock-safe vDSP FFT spectrum analyzer (zero heap allocations on the audio tap thread).
final class LucaSpectrumAnalyzer {
    private let binCount = 16
    private let fftSize = 256
    private let halfFFT = 128
    private let fftLog2n: vDSP_Length = 8

    private var fftSetup: FFTSetup?
    private let monoIn: UnsafeMutablePointer<Float>
    private let hannWindow: UnsafeMutablePointer<Float>
    private let realBuf: UnsafeMutablePointer<Float>
    private let imagBuf: UnsafeMutablePointer<Float>
    private let mags: UnsafeMutablePointer<Float>
    private let smoothedSpectrum: UnsafeMutablePointer<Float>
    private let latestSpectrum: UnsafeMutablePointer<Float>
    private let spectrumLock: UnsafeMutablePointer<os_unfair_lock_s>

    init() {
        monoIn = UnsafeMutablePointer<Float>.allocate(capacity: fftSize)
        monoIn.initialize(repeating: 0, count: fftSize)

        hannWindow = UnsafeMutablePointer<Float>.allocate(capacity: fftSize)
        hannWindow.initialize(repeating: 0, count: fftSize)
        vDSP_hann_window(hannWindow, vDSP_Length(fftSize), Int32(vDSP_HANN_NORM))

        realBuf = UnsafeMutablePointer<Float>.allocate(capacity: halfFFT)
        realBuf.initialize(repeating: 0, count: halfFFT)

        imagBuf = UnsafeMutablePointer<Float>.allocate(capacity: halfFFT)
        imagBuf.initialize(repeating: 0, count: halfFFT)

        mags = UnsafeMutablePointer<Float>.allocate(capacity: halfFFT)
        mags.initialize(repeating: 0, count: halfFFT)

        smoothedSpectrum = UnsafeMutablePointer<Float>.allocate(capacity: binCount)
        smoothedSpectrum.initialize(repeating: 0, count: binCount)

        latestSpectrum = UnsafeMutablePointer<Float>.allocate(capacity: binCount)
        latestSpectrum.initialize(repeating: 0, count: binCount)

        spectrumLock = UnsafeMutablePointer<os_unfair_lock_s>.allocate(capacity: 1)
        spectrumLock.initialize(to: os_unfair_lock_s())

        fftSetup = vDSP_create_fftsetup(fftLog2n, FFTRadix(kFFTRadix2))
    }

    deinit {
        if let setup = fftSetup {
            vDSP_destroy_fftsetup(setup)
        }
        monoIn.deinitialize(count: fftSize)
        monoIn.deallocate()
        hannWindow.deinitialize(count: fftSize)
        hannWindow.deallocate()
        realBuf.deinitialize(count: halfFFT)
        realBuf.deallocate()
        imagBuf.deinitialize(count: halfFFT)
        imagBuf.deallocate()
        mags.deinitialize(count: halfFFT)
        mags.deallocate()
        smoothedSpectrum.deinitialize(count: binCount)
        smoothedSpectrum.deallocate()
        latestSpectrum.deinitialize(count: binCount)
        latestSpectrum.deallocate()
        spectrumLock.deinitialize(count: 1)
        spectrumLock.deallocate()
    }

    func process(buffer: AVAudioPCMBuffer) {
        let frameCount = Int(buffer.frameLength)
        guard frameCount > 0, let setup = fftSetup else { return }

        let captureFrames = min(frameCount, fftSize)
        if captureFrames < fftSize {
            for i in captureFrames..<fftSize {
                monoIn[i] = 0
            }
        }

        let channels = Int(buffer.format.channelCount)
        if let chData = buffer.floatChannelData {
            let ch0 = chData[0]
            if channels >= 2 {
                let ch1 = chData[1]
                for i in 0..<captureFrames {
                    monoIn[i] = 0.5 * (ch0[i] + ch1[i])
                }
            } else {
                for i in 0..<captureFrames {
                    monoIn[i] = ch0[i]
                }
            }
        } else {
            let abl = UnsafeMutableAudioBufferListPointer(buffer.mutableAudioBufferList)
            guard abl.count > 0, let rawPtr = abl[0].mData else { return }
            let samples = rawPtr.assumingMemoryBound(to: Float.self)
            let stride = max(1, channels)
            let count = min(captureFrames, Int(abl[0].mDataByteSize) / (MemoryLayout<Float>.size * stride))
            for i in 0..<count {
                let base = i * stride
                if stride >= 2 {
                    monoIn[i] = 0.5 * (samples[base] + samples[base + 1])
                } else {
                    monoIn[i] = samples[base]
                }
            }
        }

        vDSP_vmul(monoIn, 1, hannWindow, 1, monoIn, 1, vDSP_Length(fftSize))
        monoIn.withMemoryRebound(to: DSPComplex.self, capacity: halfFFT) { complexPtr in
            var split = DSPSplitComplex(realp: realBuf, imagp: imagBuf)
            vDSP_ctoz(complexPtr, 2, &split, 1, vDSP_Length(halfFFT))
            vDSP_fft_zrip(setup, &split, 1, fftLog2n, FFTDirection(FFT_FORWARD))
            vDSP_zvmags(&split, 1, mags, 1, vDSP_Length(halfFFT))
        }

        let normScale: Float = 1.0 / Float(fftSize * fftSize)
        for band in 0..<binCount {
            let startBin = 1 + Int(powf(Float(band) / Float(binCount), 1.35) * 44.0)
            let endBin = min(halfFFT - 1, max(startBin, 1 + Int(powf(Float(band + 1) / Float(binCount), 1.35) * 44.0)))
            var peakMag: Float = 0.0
            for k in startBin...endBin {
                if mags[k] > peakMag { peakMag = mags[k] }
            }
            let rms = sqrtf(peakMag * normScale)
            let db = 20.0 * log10f(max(rms, 1e-5))
            let normalized = max(0.0, min(1.0, (db + 48.0) / 44.0))
            smoothedSpectrum[band] = smoothedSpectrum[band] * 0.62 + normalized * 0.38
        }

        if os_unfair_lock_trylock(spectrumLock) {
            for i in 0..<binCount {
                latestSpectrum[i] = smoothedSpectrum[i]
            }
            os_unfair_lock_unlock(spectrumLock)
        }
    }

    func clear() {
        os_unfair_lock_lock(spectrumLock)
        for i in 0..<binCount {
            latestSpectrum[i] = 0
            smoothedSpectrum[i] = 0
        }
        os_unfair_lock_unlock(spectrumLock)
    }

    func readSpectrum() -> [Float] {
        var out = [Float](repeating: 0, count: binCount)
        os_unfair_lock_lock(spectrumLock)
        for i in 0..<binCount {
            out[i] = latestSpectrum[i]
        }
        os_unfair_lock_unlock(spectrumLock)
        return out
    }
}

private struct LucaSoftClipState {
    var targetBoostGain: Float = 1.0
    var smoothedBoostGain: Float = 1.0
}

/// Zero-allocation, zero-pumping post-EQ loudness boost and soft-knee tanh saturator.
private let lucaSoftClipRenderNotify: AURenderCallback = { (
    inRefCon: UnsafeMutableRawPointer,
    ioActionFlags: UnsafeMutablePointer<AudioUnitRenderActionFlags>,
    inTimeStamp: UnsafePointer<AudioTimeStamp>,
    inBusNumber: UInt32,
    inNumberFrames: UInt32,
    ioData: UnsafeMutablePointer<AudioBufferList>?
) -> OSStatus in
    guard inBusNumber == 0,
          ioActionFlags.pointee.contains(.unitRenderAction_PostRender),
          !ioActionFlags.pointee.contains(.unitRenderAction_PostRenderError),
          let ablPtr = ioData else {
        return noErr
    }
    let state = inRefCon.assumingMemoryBound(to: LucaSoftClipState.self)
    let targetGain = state.pointee.targetBoostGain
    let startGain = state.pointee.smoothedBoostGain
    let frames = Int(inNumberFrames)
    guard frames > 0 else { return noErr }

    let knee: Float = 0.72
    let ceiling: Float = 0.99
    let headroom: Float = ceiling - knee
    let invHeadroom: Float = 1.0 / headroom
    let rampCoeff: Float = 0.004
    let needsSmooth = fabsf(targetGain - startGain) > 0.0002

    let buffers = UnsafeMutableAudioBufferListPointer(ablPtr)
    var endGain = startGain
    for buf in buffers {
        guard let rawPtr = buf.mData else { continue }
        let ch = max(1, Int(buf.mNumberChannels))
        let totalSamples = min(frames * ch, Int(buf.mDataByteSize) / MemoryLayout<Float>.size)
        let samples = rawPtr.assumingMemoryBound(to: Float.self)
        var g = startGain
        for i in 0..<totalSamples {
            if needsSmooth && (ch == 1 || (i % ch) == 0) {
                g += (targetGain - g) * rampCoeff
            } else if !needsSmooth {
                g = targetGain
            }
            let x = samples[i] * g
            let ax = fabsf(x)
            if ax > knee {
                let shaped = knee + headroom * tanhf((ax - knee) * invHeadroom)
                samples[i] = x >= 0.0 ? shaped : -shaped
            } else if g != 1.0 {
                samples[i] = x
            }
        }
        endGain = g
    }
    state.pointee.smoothedBoostGain = needsSmooth ? endGain : targetGain
    return noErr
}

// MARK: - Weak WKScriptMessageHandler & Native YouTube Sign-In Controller

private final class LucaWeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var delegate: WKScriptMessageHandler?

    init(delegate: WKScriptMessageHandler) {
        self.delegate = delegate
        super.init()
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        delegate?.userContentController(userContentController, didReceive: message)
    }
}

private final class LucaYouTubeSignInController: UIViewController, WKNavigationDelegate, UIAdaptivePresentationControllerDelegate {
    private let userAgent: String
    private let completion: (_ signedIn: Bool, _ cancelled: Bool) -> Void
    private var webView: WKWebView?
    private var pollTimer: Timer?
    private var didComplete = false
    private let loginURLString = "https://accounts.google.com/ServiceLogin?service=youtube&passive=true&continue=https%3A%2F%2Fm.youtube.com%2F&hl=en"

    init(userAgent: String, completion: @escaping (_ signedIn: Bool, _ cancelled: Bool) -> Void) {
        self.userAgent = userAgent
        self.completion = completion
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        overrideUserInterfaceStyle = .dark
        view.backgroundColor = UIColor(red: 13.0 / 255.0, green: 14.0 / 255.0, blue: 18.0 / 255.0, alpha: 1.0)
        title = "Sign in to YouTube"

        navigationItem.leftBarButtonItem = UIBarButtonItem(
            title: "Cancel",
            style: .plain,
            target: self,
            action: #selector(cancelTapped)
        )
        navigationItem.rightBarButtonItem = UIBarButtonItem(
            title: "Done",
            style: .done,
            target: self,
            action: #selector(doneTapped)
        )

        let config = WKWebViewConfiguration()
        config.websiteDataStore = WKWebsiteDataStore.default()
        config.allowsInlineMediaPlayback = true

        let wv = WKWebView(frame: .zero, configuration: config)
        wv.customUserAgent = userAgent
        wv.navigationDelegate = self
        wv.translatesAutoresizingMaskIntoConstraints = false
        wv.backgroundColor = view.backgroundColor
        view.addSubview(wv)
        NSLayoutConstraint.activate([
            wv.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            wv.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            wv.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            wv.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        ])
        webView = wv

        if let url = URL(string: loginURLString) {
            wv.load(URLRequest(url: url))
        }

        pollTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            self?.checkAuthStatus(autoFinishIfSignedIn: true)
        }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        pollTimer?.invalidate()
        pollTimer = nil
    }

    deinit {
        pollTimer?.invalidate()
        pollTimer = nil
    }

    @objc private func cancelTapped() {
        finish(signedIn: false, cancelled: true, dismissModal: true)
    }

    @objc private func doneTapped() {
        checkAuthStatus(autoFinishIfSignedIn: false, forceDismiss: true)
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        checkAuthStatus(autoFinishIfSignedIn: false, forceDismiss: false, cancelledIfNotSignedIn: true)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        checkAuthStatus(autoFinishIfSignedIn: true)
    }

    private func checkAuthStatus(autoFinishIfSignedIn: Bool, forceDismiss: Bool = false, cancelledIfNotSignedIn: Bool = false) {
        guard !didComplete else { return }
        let currentHost = (webView?.url?.host ?? "").lowercased()
        let onYouTube = currentHost == "m.youtube.com" || currentHost == "www.youtube.com" || currentHost.hasSuffix(".youtube.com")

        WKWebsiteDataStore.default().httpCookieStore.getAllCookies { [weak self] cookies in
            DispatchQueue.main.async {
                guard let self = self, !self.didComplete else { return }
                var names = Set<String>()
                for cookie in cookies {
                    let dom = cookie.domain.lowercased()
                    if dom.contains("youtube.com") {
                        names.insert(cookie.name)
                    }
                }
                let hasAuth = names.contains("LOGIN_INFO") && (
                    names.contains("SAPISID") ||
                    names.contains("__Secure-3PAPISID") ||
                    names.contains("__Secure-1PAPISID")
                )

                if hasAuth && (onYouTube || !autoFinishIfSignedIn) {
                    self.finish(signedIn: true, cancelled: false, dismissModal: true)
                } else if forceDismiss {
                    self.finish(signedIn: false, cancelled: false, dismissModal: true)
                } else if cancelledIfNotSignedIn {
                    self.finish(signedIn: false, cancelled: true, dismissModal: false)
                }
            }
        }
    }

    private func finish(signedIn: Bool, cancelled: Bool, dismissModal: Bool) {
        guard !didComplete else { return }
        didComplete = true
        pollTimer?.invalidate()
        pollTimer = nil
        let cb = completion
        if dismissModal {
            dismiss(animated: true) {
                cb(signedIn, cancelled)
            }
        } else {
            cb(signedIn, cancelled)
        }
    }
}

// MARK: - Capacitor Native AVAudioEngine + 3-Band EQ + Varispeed + Disk Cache Plugin

@objc(LucaAudioPlugin)
public class LucaAudioPlugin: CAPPlugin, CAPBridgedPlugin, WKScriptMessageHandler {
    public let identifier = "LucaAudioPlugin"
    public let jsName = "LucaAudio"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "loadTrack", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "prefetchTrack", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "play", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pause", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "seek", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setRate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setEqualizer", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setVolume", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setVisualizerActive", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "haptic", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "httpRequest", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "hasCachedTrack", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getYouTubeAuthStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "signInYouTube", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "signOutYouTube", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resolveYouTubeStream", returnType: CAPPluginReturnPromise)
    ]

    // Persistent Single-Graph AVAudioEngine Pipeline (never torn down on track change, speed, or EQ)
    private let engine = AVAudioEngine()
    private let playerNode = AVAudioPlayerNode()
    private let varispeedNode = AVAudioUnitVarispeed()
    private let eqNode = AVAudioUnitEQ(numberOfBands: 3)
    private let volumeBoostThreshold: Float = 0.67 // 100% / 150%
    private let maxVolumeBoostDb: Float = 8.5      // ~150% clean perceived loudness via soft-knee saturation
    private let softClipState: UnsafeMutablePointer<LucaSoftClipState> = {
        let ptr = UnsafeMutablePointer<LucaSoftClipState>.allocate(capacity: 1)
        ptr.initialize(to: LucaSoftClipState())
        return ptr
    }()
    private var isSoftClipInstalled = false
    private let graphFormat = AVAudioFormat(standardFormatWithSampleRate: 44100.0, channels: 2)!
    private var isEngineConfigured = false
    private var isVisualizerTapInstalled = false
    private let spectrumAnalyzer = LucaSpectrumAnalyzer()

    // Tap-Free AVPlayer Fallback (ONLY for HLS .m3u8 or >35 MB streams or download failure)
    private var fallbackPlayer: AVPlayer?
    private var fallbackItem: AVPlayerItem?
    private var fallbackStatusObs: NSKeyValueObservation?
    private var fallbackRateObs: NSKeyValueObservation?
    private var fallbackTimeToken: Any?
    private var fallbackEndObs: NSObjectProtocol?
    private var fallbackFailObs: NSObjectProtocol?
    private var usingFallbackPlayer = false

    // Serial Decode Queue + Reader State (synchronized strictly on decodeQueue)
    private let decodeQueue = DispatchQueue(label: "com.luca.lucamusic.decode", qos: .userInitiated)
    private var currentAsset: AVURLAsset?
    private var currentAudioTrack: AVAssetTrack?
    private var assetReader: AVAssetReader?
    private var trackOutput: AVAssetReaderTrackOutput?
    private var readerReachedEOF = false
    private var scheduledBufferCount = 0
    private var queuedFrames = 0
    private let targetQueuedFrames = 66150 // ~1.5s @ 44.1kHz
    private let maxScheduledBuffers = 18
    private var playbackToken: Int = 0

    // Cache & Networking (strictly ephemeral, zero shared cookie/cache persistence)
    private lazy var downloadSession: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 15
        cfg.timeoutIntervalForResource = 45
        cfg.httpMaximumConnectionsPerHost = 6
        cfg.urlCache = nil
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.httpCookieStorage = nil
        return URLSession(configuration: cfg)
    }()
    private lazy var ephemeralHttpSession: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 12
        cfg.timeoutIntervalForResource = 20
        cfg.httpMaximumConnectionsPerHost = 6
        cfg.urlCache = nil
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.httpCookieStorage = nil
        return URLSession(configuration: cfg)
    }()
    private let cacheDir: URL = {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        let dir = base.appendingPathComponent("LucaAudioCache", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()
    private let cacheQueue = DispatchQueue(label: "com.luca.lucamusic.cache", qos: .utility)
    private var activeDownloadTask: URLSessionTask?
    private var activeDownloadCancelled = false
    private var prefetchTasks: [String: URLSessionTask] = [:]

    // Main-Thread Playback State
    private var currentLocalFileURL: URL?
    private var assetDurationSeconds: Double = 0.0
    private var expectedDuration: Double = 0.0
    private var segmentStartSeconds: Double = 0.0
    private var lastKnownPositionSeconds: Double = 0.0
    private var pendingSeekTime: Double? = nil
    private var playbackRate: Float = 1.0
    private var eqBass: Float = 0.0
    private var eqMid: Float = 0.0
    private var eqTreble: Float = 0.0
    private var currentVolume: Float = 0.8
    private let defaultUserAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15"
    private let safariMobileUA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1"
    private let ytSignedInDefaultsKey = "lucamusic_yt_signed_in_v1"
    private var hlsFallbackUrl: String = ""
    private var streamUrlString: String = ""
    private var streamUserAgent: String = ""
    private var streamUseCookies: Bool = false
    private var cachedYouTubeCookieHeader: String = ""
    private var didTryFallback = false
    private var endedEmitted = false
    private var autoPlayPending = true
    private var isPlayingState = false
    private var loadGeneration: Int = 0
    private var visualizerActive = false
    private var lastNowPlayingPushAt: TimeInterval = 0
    private var suppressHardwareVolumeEventUntil: TimeInterval = 0

    // Signed-In Native WKWebView Resolver State
    private var resolverWebView: WKWebView?
    private var resolverGeneration: Int = 0
    private var pendingResolveCall: CAPPluginCall?
    private var pendingResolveTimeout: DispatchWorkItem?
    private var pendingResolveVideoId: String = ""
    private var pendingResolveWantVideo: Bool = false
    private var pendingResolveCookieHeader: String = ""

    // Timers & System Observers
    private var progressTimer: Timer?
    private var spectrumTimer: Timer?
    private var volumeObservation: NSKeyValueObservation?
    private var interruptionObserver: NSObjectProtocol?
    private var routeChangeObserver: NSObjectProtocol?
    private var engineConfigObserver: NSObjectProtocol?
    private var hiddenVolumeView: MPVolumeView?

    private var lightImpactGen: UIImpactFeedbackGenerator?
    private var mediumImpactGen: UIImpactFeedbackGenerator?
    private var selectionGen: UISelectionFeedbackGenerator?

    private var nowPlayingTitle: String = "LucaMusic"
    private var nowPlayingArtist: String = ""
    private var nowPlayingAlbum: String = "LucaMusic"
    private var nowPlayingArtwork: MPMediaItemArtwork?
    private var lastArtworkUrl: String = ""

    // MARK: - Lifecycle

    override public func load() {
        // Purge any poisoned YouTube/Google cookies left by CapacitorHttp / URLSession.shared
        if let cookies = HTTPCookieStorage.shared.cookies {
            for cookie in cookies {
                let dom = cookie.domain.lowercased()
                if dom.contains("youtube") || dom.contains("googlevideo") || dom.contains("google.") {
                    HTTPCookieStorage.shared.deleteCookie(cookie)
                }
            }
        }
        configureAudioSession()
        let initialHwVol = max(0.0, min(1.0, AVAudioSession.sharedInstance().outputVolume))
        currentVolume = initialHwVol * volumeBoostThreshold
        setupPersistentAudioEngine()
        setupRemoteCommands()

        let nc = NotificationCenter.default
        let session = AVAudioSession.sharedInstance()

        interruptionObserver = nc.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: session,
            queue: .main
        ) { [weak self] note in
            guard let self = self,
                  let info = note.userInfo,
                  let typeRaw = info[AVAudioSessionInterruptionTypeKey] as? UInt,
                  let type = AVAudioSession.InterruptionType(rawValue: typeRaw) else {
                return
            }
            if type == .began {
                self.pauseInternal(emitEvent: true)
            } else if type == .ended {
                let optRaw = info[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
                let opts = AVAudioSession.InterruptionOptions(rawValue: optRaw)
                if opts.contains(.shouldResume), self.isPlayingState || self.autoPlayPending {
                    self.playInternal()
                }
            }
        }

        routeChangeObserver = nc.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: session,
            queue: .main
        ) { [weak self] note in
            guard let self = self,
                  let info = note.userInfo,
                  let reasonRaw = info[AVAudioSessionRouteChangeReasonKey] as? UInt,
                  let reason = AVAudioSession.RouteChangeReason(rawValue: reasonRaw) else {
                return
            }
            if reason == .oldDeviceUnavailable {
                self.pauseInternal(emitEvent: true)
            }
        }

        engineConfigObserver = nc.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: engine,
            queue: .main
        ) { [weak self] _ in
            self?.handleEngineConfigurationChange()
        }

        DispatchQueue.main.async { [weak self] in
            self?.setupVolumeBridge()
        }
    }

    deinit {
        progressTimer?.invalidate()
        spectrumTimer?.invalidate()
        volumeObservation?.invalidate()
        pendingResolveTimeout?.cancel()
        pendingResolveTimeout = nil
        resolverWebView?.configuration.userContentController.removeScriptMessageHandler(forName: "lucaResolve")
        resolverWebView?.removeFromSuperview()
        resolverWebView = nil
        let nc = NotificationCenter.default
        if let obs = interruptionObserver { nc.removeObserver(obs) }
        if let obs = routeChangeObserver { nc.removeObserver(obs) }
        if let obs = engineConfigObserver { nc.removeObserver(obs) }
        cancelActiveDownload()
        removeVisualizerTapIfNeeded()
        teardownFallbackPlayer()
        playerNode.stop()
        engine.stop()
        if isSoftClipInstalled {
            AudioUnitRemoveRenderNotify(
                eqNode.audioUnit,
                lucaSoftClipRenderNotify,
                UnsafeMutableRawPointer(softClipState)
            )
            isSoftClipInstalled = false
        }
        softClipState.deinitialize(count: 1)
        softClipState.deallocate()
    }

    // MARK: - Persistent AVAudioEngine Graph Setup

    private func setupPersistentAudioEngine() {
        guard !isEngineConfigured else { return }
        isEngineConfigured = true

        engine.attach(playerNode)
        engine.attach(varispeedNode)
        engine.attach(eqNode)

        if eqNode.bands.count >= 3 {
            let bass = eqNode.bands[0]
            bass.filterType = .lowShelf
            bass.frequency = 120.0
            bass.gain = eqBass
            bass.bypass = false

            let mid = eqNode.bands[1]
            mid.filterType = .parametric
            mid.frequency = 1000.0
            mid.bandwidth = 1.2
            mid.gain = eqMid
            mid.bypass = false

            let treble = eqNode.bands[2]
            treble.filterType = .highShelf
            treble.frequency = 8000.0
            treble.gain = eqTreble
            treble.bypass = false
        }
        applyEQHeadroom()

        varispeedNode.rate = playbackRate

        // Connect Player -> Varispeed -> EQ -> MainMixer using fixed graphFormat;
        // MainMixer -> Output remains auto-managed by CoreAudio across 44.1kHz <-> 48kHz hardware route changes.
        engine.connect(playerNode, to: varispeedNode, format: graphFormat)
        engine.connect(varispeedNode, to: eqNode, format: graphFormat)
        engine.connect(eqNode, to: engine.mainMixerNode, format: graphFormat)

        engine.prepare()
        if !isSoftClipInstalled {
            let status = AudioUnitAddRenderNotify(
                eqNode.audioUnit,
                lucaSoftClipRenderNotify,
                UnsafeMutableRawPointer(softClipState)
            )
            if status == noErr {
                isSoftClipInstalled = true
            }
        }
        applyVolumeToOutput(updateHardware: false)
    }

    private func ensureEngineRunning() {
        setupPersistentAudioEngine()
        if !engine.isRunning {
            do {
                try engine.start()
            } catch {
                CAPLog.print("LucaAudio engine start error:", error.localizedDescription)
            }
        }
    }

    private func handleEngineConfigurationChange() {
        if isVisualizerTapInstalled {
            engine.mainMixerNode.removeTap(onBus: 0)
            isVisualizerTapInstalled = false
        }
        guard !usingFallbackPlayer, currentLocalFileURL != nil else {
            if visualizerActive {
                installVisualizerTapIfNeeded()
            }
            return
        }

        let snapshotPos = isPlayingState ? computeCurrentTime() : lastKnownPositionSeconds
        let shouldResume = isPlayingState || autoPlayPending
        lastKnownPositionSeconds = snapshotPos

        configureAudioSession()
        ensureEngineRunning()
        applyVolumeToOutput(updateHardware: false)
        if visualizerActive {
            installVisualizerTapIfNeeded()
        }
        seekEngine(to: snapshotPos, shouldPlay: shouldResume, emitSeekEvent: false)
    }

    private func applyEQHeadroom() {
        if eqNode.bands.count >= 3 {
            eqNode.bands[0].gain = eqBass
            eqNode.bands[1].gain = eqMid
            eqNode.bands[2].gain = eqTreble
        }
        let maxBoost = max(0.0, max(eqBass, max(eqMid, eqTreble)))
        eqNode.globalGain = -maxBoost * 0.25
    }

    private func installVisualizerTapIfNeeded() {
        guard visualizerActive, !isVisualizerTapInstalled else { return }
        ensureEngineRunning()
        engine.mainMixerNode.installTap(onBus: 0, bufferSize: 1024, format: nil) { [weak self] buffer, _ in
            self?.spectrumAnalyzer.process(buffer: buffer)
        }
        isVisualizerTapInstalled = true
    }

    private func removeVisualizerTapIfNeeded() {
        if isVisualizerTapInstalled {
            engine.mainMixerNode.removeTap(onBus: 0)
            isVisualizerTapInstalled = false
        }
        spectrumAnalyzer.clear()
    }

    // MARK: - Audio Session, Hardware Volume & Remote Commands

    private func configureAudioSession() {
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .default, options: [])
            try session.setActive(true)
        } catch {
            CAPLog.print("LucaAudio audio session setup error:", error.localizedDescription)
        }
    }

    private func setupVolumeBridge() {
        let session = AVAudioSession.sharedInstance()
        currentVolume = max(0.0, min(1.0, session.outputVolume)) * volumeBoostThreshold
        applyVolumeToOutput(updateHardware: false)

        if hiddenVolumeView == nil, let hostView = self.bridge?.viewController?.view {
            let mv = MPVolumeView(frame: CGRect(x: -2000, y: -2000, width: 120, height: 40))
            mv.alpha = 0.01
            mv.isUserInteractionEnabled = false
            hostView.addSubview(mv)
            hiddenVolumeView = mv
        }

        volumeObservation?.invalidate()
        volumeObservation = session.observe(\.outputVolume, options: [.new]) { [weak self] _, change in
            guard let self = self, let newVol = change.newValue else { return }
            if Date().timeIntervalSince1970 < self.suppressHardwareVolumeEventUntil {
                return
            }
            DispatchQueue.main.async {
                if newVol >= 0.985 && self.currentVolume > self.volumeBoostThreshold {
                    return
                }
                let mapped = max(0.0, min(1.0, newVol)) * self.volumeBoostThreshold
                if self.currentVolume > 0.005 || newVol > 0.06 {
                    self.currentVolume = mapped
                    self.applyVolumeToOutput(updateHardware: false)
                    self.notifyListeners("volumeChange", data: ["volume": Double(mapped)])
                }
            }
        }
    }

    private func applyVolumeToOutput(updateHardware: Bool = true) {
        let v = max(0.0, min(1.0, currentVolume))
        let threshold = volumeBoostThreshold
        let quietEdge: Float = 0.12
        let gain: Float
        let boostGain: Float
        let targetHw: Float

        if v <= 0.005 {
            gain = 0.0
            boostGain = 1.0
            targetHw = 0.06
        } else if v < quietEdge {
            // Smooth whisper-quiet bottom curve below the lowest physical iOS volume notch
            gain = Float(0.06 + (Double(v) / Double(quietEdge)) * 0.94)
            boostGain = 1.0
            targetHw = max(0.06, min(1.0, v / threshold))
        } else if v <= threshold {
            gain = 1.0
            boostGain = 1.0
            targetHw = max(0.06, min(1.0, v / threshold))
        } else {
            // 100%..150% clean preamp loudness boost via zero-pumping soft-knee saturation
            let boostFrac = max(0.0, min(1.0, (v - threshold) / max(0.001, 1.0 - threshold)))
            gain = 1.0
            boostGain = powf(10.0, (boostFrac * maxVolumeBoostDb) / 20.0)
            targetHw = 1.0
        }

        engine.mainMixerNode.outputVolume = gain
        softClipState.pointee.targetBoostGain = boostGain
        if let fp = fallbackPlayer {
            fp.isMuted = gain <= 0.0001
            fp.volume = gain
        }

        if updateHardware, let mv = hiddenVolumeView {
            for sub in mv.subviews {
                if let slider = sub as? UISlider {
                    if abs(slider.value - targetHw) >= 0.015 {
                        slider.setValue(targetHw, animated: false)
                    }
                    break
                }
            }
        }
    }

    private func setupRemoteCommands() {
        DispatchQueue.main.async {
            UIApplication.shared.beginReceivingRemoteControlEvents()
            let cmd = MPRemoteCommandCenter.shared()
            cmd.playCommand.isEnabled = true
            cmd.pauseCommand.isEnabled = true
            cmd.togglePlayPauseCommand.isEnabled = true
            cmd.nextTrackCommand.isEnabled = true
            cmd.previousTrackCommand.isEnabled = true
            cmd.changePlaybackPositionCommand.isEnabled = true

            cmd.playCommand.removeTarget(nil)
            cmd.pauseCommand.removeTarget(nil)
            cmd.togglePlayPauseCommand.removeTarget(nil)
            cmd.nextTrackCommand.removeTarget(nil)
            cmd.previousTrackCommand.removeTarget(nil)
            cmd.changePlaybackPositionCommand.removeTarget(nil)

            cmd.playCommand.addTarget { [weak self] _ in
                self?.playInternal()
                return .success
            }
            cmd.pauseCommand.addTarget { [weak self] _ in
                self?.pauseInternal(emitEvent: true)
                return .success
            }
            cmd.togglePlayPauseCommand.addTarget { [weak self] _ in
                guard let self = self else { return .commandFailed }
                if self.isPlayingState {
                    self.pauseInternal(emitEvent: true)
                } else {
                    self.playInternal()
                }
                return .success
            }
            cmd.nextTrackCommand.addTarget { [weak self] _ in
                self?.notifyListeners("remoteCommand", data: ["action": "next"])
                return .success
            }
            cmd.previousTrackCommand.addTarget { [weak self] _ in
                self?.notifyListeners("remoteCommand", data: ["action": "previous"])
                return .success
            }
            cmd.changePlaybackPositionCommand.addTarget { [weak self] event in
                guard let self = self,
                      let posEvent = event as? MPChangePlaybackPositionCommandEvent else {
                    return .commandFailed
                }
                self.seekInternal(seconds: posEvent.positionTime)
                return .success
            }
        }
    }

    // MARK: - Duration, Now Playing & Timers

    private func effectiveDuration() -> Double {
        let raw = usingFallbackPlayer ? (fallbackItem?.duration.seconds ?? 0.0) : assetDurationSeconds
        if expectedDuration > 1.0 {
            if !raw.isFinite || raw <= 0.0 || raw > expectedDuration * 1.35 || raw < expectedDuration * 0.65 {
                return expectedDuration
            }
        }
        return (raw.isFinite && raw > 0.0) ? raw : expectedDuration
    }

    private func computeCurrentTime() -> Double {
        let dur = effectiveDuration()
        if usingFallbackPlayer {
            let rawCur = fallbackPlayer?.currentTime().seconds ?? lastKnownPositionSeconds
            let clean = rawCur.isFinite ? max(0.0, rawCur) : lastKnownPositionSeconds
            if isPlayingState {
                lastKnownPositionSeconds = dur > 0 ? min(clean, dur) : clean
            }
            return lastKnownPositionSeconds
        }

        if isPlayingState && playerNode.isPlaying,
           let nodeTime = playerNode.lastRenderTime,
           nodeTime.isSampleTimeValid,
           let playerTime = playerNode.playerTime(forNodeTime: nodeTime),
           playerTime.sampleRate > 0 {
            let elapsed = max(0.0, Double(playerTime.sampleTime)) / playerTime.sampleRate
            let pos = max(0.0, segmentStartSeconds + elapsed)
            let clamped = dur > 0 ? min(pos, dur) : pos
            lastKnownPositionSeconds = clamped
            return clamped
        }

        return dur > 0 ? min(max(0.0, lastKnownPositionSeconds), dur) : max(0.0, lastKnownPositionSeconds)
    }

    private func startTimers() {
        stopTimers()

        progressTimer = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { [weak self] _ in
            guard let self = self else { return }
            guard self.isPlayingState || self.usingFallbackPlayer else { return }
            let dur = self.effectiveDuration()
            let cur = self.computeCurrentTime()

            if !self.endedEmitted && self.isPlayingState && self.expectedDuration > 1.0 {
                let rawDur = self.usingFallbackPlayer ? (self.fallbackItem?.duration.seconds ?? 0.0) : self.assetDurationSeconds
                if rawDur > self.expectedDuration * 1.25 && cur >= self.expectedDuration - 0.15 {
                    self.handleTrackEnded(generation: self.loadGeneration)
                    return
                }
            }

            self.notifyListeners("timeUpdate", data: [
                "currentTime": cur,
                "duration": dur,
                "isPlaying": self.isPlayingState,
                "rate": Double(self.playbackRate)
            ])
            let now = Date().timeIntervalSince1970
            if now - self.lastNowPlayingPushAt >= 1.0 {
                self.updateNowPlayingInfo()
            }
        }

        spectrumTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 24.0, repeats: true) { [weak self] _ in
            guard let self = self else { return }
            guard self.visualizerActive,
                  !self.usingFallbackPlayer,
                  self.isPlayingState,
                  UIApplication.shared.applicationState == .active else { return }
            let bins = self.spectrumAnalyzer.readSpectrum().map { Double($0) }
            self.notifyListeners("spectrum", data: ["bins": bins])
        }
    }

    private func stopTimers() {
        progressTimer?.invalidate()
        progressTimer = nil
        spectrumTimer?.invalidate()
        spectrumTimer = nil
    }

    private func updateNowPlayingInfo() {
        lastNowPlayingPushAt = Date().timeIntervalSince1970
        let dur = effectiveDuration()
        let cur = computeCurrentTime()
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: nowPlayingTitle,
            MPMediaItemPropertyArtist: nowPlayingArtist,
            MPMediaItemPropertyAlbumTitle: nowPlayingAlbum,
            MPMediaItemPropertyPlaybackDuration: dur,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: cur,
            MPNowPlayingInfoPropertyPlaybackRate: isPlayingState ? Double(playbackRate) : 0.0,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: Double(playbackRate)
        ]
        if let art = nowPlayingArtwork {
            info[MPMediaItemPropertyArtwork] = art
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func fetchArtworkIfNeeded(_ urlStr: String, generation: Int) {
        guard !urlStr.isEmpty, urlStr != lastArtworkUrl, let url = URL(string: urlStr) else { return }
        lastArtworkUrl = urlStr
        nowPlayingArtwork = nil
        URLSession.shared.dataTask(with: url) { [weak self] data, _, _ in
            guard let self = self, let data = data, let image = UIImage(data: data) else { return }
            let art = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
            DispatchQueue.main.async {
                guard self.loadGeneration == generation else { return }
                self.nowPlayingArtwork = art
                self.updateNowPlayingInfo()
            }
        }.resume()
    }

    private func handleTrackEnded(generation: Int) {
        guard loadGeneration == generation, !endedEmitted else { return }
        endedEmitted = true
        isPlayingState = false
        autoPlayPending = false
        let dur = effectiveDuration()
        if dur > 0 { lastKnownPositionSeconds = dur }

        decodeQueue.async { [weak self] in
            guard let self = self else { return }
            self.playbackToken += 1
            self.assetReader?.cancelReading()
            self.assetReader = nil
            self.trackOutput = nil
        }
        playerNode.stop()
        playerNode.reset()
        stopTimers()
        updateNowPlayingInfo()
        notifyListeners("ended", data: [:])
    }

    // MARK: - Chunked Downloader & Disk LRU Cache

    private func cacheKey(videoId: String, urlStr: String) -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "_-"))
        let cleanedChars: [Character] = videoId.unicodeScalars.map { scalar -> Character in
            return allowed.contains(scalar) ? Character(scalar) : Character("_")
        }
        let cleaned = String(cleanedChars)
        if !cleaned.isEmpty && cleaned.count >= 4 {
            return cleaned
        }
        var hash: UInt64 = 14695981039346656037
        for b in urlStr.utf8 {
            hash ^= UInt64(b)
            hash = hash &* 1099511628211
        }
        return "trk_\(String(hash, radix: 16))"
    }

    private func cachedFileURL(forKey key: String) -> URL {
        return cacheDir.appendingPathComponent("\(key).m4a")
    }

    private func isCacheValid(at fileURL: URL, expectedLength: Int64 = 0) -> Bool {
        guard FileManager.default.fileExists(atPath: fileURL.path),
              let attrs = try? FileManager.default.attributesOfItem(atPath: fileURL.path),
              let size = attrs[.size] as? NSNumber else {
            return false
        }
        let byteSize = size.int64Value
        guard byteSize > 8192 else { return false }
        if expectedLength > 0 && byteSize < Int64(Double(expectedLength) * 0.90) {
            return false
        }
        if let fh = try? FileHandle(forReadingFrom: fileURL) {
            defer { try? fh.close() }
            if let head = try? fh.read(upToCount: 16), let first = head.first {
                // Reject cached HTML error pages ("<") or JSON error payloads ("{")
                if first == 0x3C || first == 0x7B {
                    return false
                }
            }
        }
        return true
    }

    private func touchCacheFile(_ fileURL: URL) {
        cacheQueue.async {
            try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: fileURL.path)
        }
    }

    private func pruneCacheIfNeeded() {
        cacheQueue.async { [cacheDir] in
            let fm = FileManager.default
            guard let urls = try? fm.contentsOfDirectory(
                at: cacheDir,
                includingPropertiesForKeys: [.contentModificationDateKey, .fileSizeKey],
                options: [.skipsHiddenFiles]
            ) else { return }

            let m4aFiles = urls.filter { $0.pathExtension == "m4a" }
            var entries: [(url: URL, date: Date, size: Int64)] = []
            var totalBytes: Int64 = 0

            for u in m4aFiles {
                let vals = try? u.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey])
                let d = vals?.contentModificationDate ?? Date.distantPast
                let s = Int64(vals?.fileSize ?? 0)
                totalBytes += s
                entries.append((u, d, s))
            }

            guard entries.count > 25 || totalBytes > 100 * 1024 * 1024 else { return }
            entries.sort { $0.date < $1.date } // oldest first
            var remainingCount = entries.count
            for entry in entries {
                if remainingCount <= 20 && totalBytes <= 80 * 1024 * 1024 { break }
                try? fm.removeItem(at: entry.url)
                totalBytes -= entry.size
                remainingCount -= 1
            }
        }
    }

    private func cancelActiveDownload() {
        activeDownloadCancelled = true
        activeDownloadTask?.cancel()
        activeDownloadTask = nil
    }

    private func shouldStreamViaFallback(url: URL, contentLength: Int64) -> Bool {
        let lower = url.absoluteString.lowercased()
        if url.pathExtension.lowercased() == "m3u8" || lower.contains(".m3u8") || lower.contains("/manifest/") {
            return true
        }
        if contentLength > 35_000_000 {
            return true
        }
        return false
    }

    private func makeRangeQueryURL(baseUrlStr: String, start: Int64, end: Int64) -> URL? {
        if baseUrlStr.contains("range=") {
            return URL(string: baseUrlStr)
        }
        let sep = baseUrlStr.contains("?") ? "&" : "?"
        return URL(string: "\(baseUrlStr)\(sep)range=\(start)-\(end)")
    }

    private func downloadAudioToCache(
        urlStr: String,
        videoId: String,
        contentLength: Int64,
        userAgent: String,
        cookieHeader: String = "",
        isActiveTrack: Bool,
        generation: Int,
        completion: @escaping (Result<URL, Error>) -> Void
    ) {
        let key = cacheKey(videoId: videoId, urlStr: urlStr)
        let destURL = cachedFileURL(forKey: key)
        let ua = userAgent.isEmpty ? defaultUserAgent : userAgent

        if isCacheValid(at: destURL, expectedLength: contentLength) {
            touchCacheFile(destURL)
            completion(.success(destURL))
            return
        } else if FileManager.default.fileExists(atPath: destURL.path) {
            try? FileManager.default.removeItem(at: destURL)
        }

        let partURL = cacheDir.appendingPathComponent("\(key)_\(UUID().uuidString.prefix(8)).part")
        FileManager.default.createFile(atPath: partURL.path, contents: nil)

        let finishWithSuccess: () -> Void = { [weak self] in
            do {
                if FileManager.default.fileExists(atPath: destURL.path) {
                    try? FileManager.default.removeItem(at: destURL)
                }
                try FileManager.default.moveItem(at: partURL, to: destURL)
                self?.pruneCacheIfNeeded()
                completion(.success(destURL))
            } catch {
                try? FileManager.default.removeItem(at: partURL)
                completion(.failure(error))
            }
        }

        // YouTube googlevideo: MUST use &range=start-end query params when contentLength > 0 (never HTTP Range header, never unchunked GET > ~4MB)
        let canUseRangeQuery = contentLength > 0 && !urlStr.contains("range=")
        if canUseRangeQuery {
            let chunkSize: Int64 = 4_194_304
            var ranges: [(Int64, Int64)] = []
            if contentLength <= chunkSize {
                ranges.append((0, contentLength - 1))
            } else {
                var s: Int64 = 0
                while s < contentLength {
                    let e = min(contentLength - 1, s + chunkSize - 1)
                    ranges.append((s, e))
                    s = e + 1
                }
            }

            fetchRangeChunk(
                ranges: ranges,
                idx: 0,
                attempt: 0,
                expectedLength: contentLength,
                urlStr: urlStr,
                userAgent: ua,
                cookieHeader: cookieHeader,
                partURL: partURL,
                isActiveTrack: isActiveTrack,
                key: key,
                generation: generation,
                finishWithSuccess: finishWithSuccess,
                completion: completion
            )
            return
        }

        // Plain GET fallback when contentLength wasn't supplied
        try? FileManager.default.removeItem(at: partURL)
        fallbackPlainDownload(
            urlStr: urlStr,
            userAgent: ua,
            cookieHeader: cookieHeader,
            expectedLength: contentLength,
            partURL: partURL,
            isActiveTrack: isActiveTrack,
            key: key,
            generation: generation
        ) { res in
            switch res {
            case .success: finishWithSuccess()
            case .failure(let err): completion(.failure(err))
            }
        }
    }

    private func fetchRangeChunk(
        ranges: [(Int64, Int64)],
        idx: Int,
        attempt: Int,
        expectedLength: Int64,
        urlStr: String,
        userAgent: String,
        cookieHeader: String = "",
        partURL: URL,
        isActiveTrack: Bool,
        key: String,
        generation: Int,
        finishWithSuccess: @escaping () -> Void,
        completion: @escaping (Result<URL, Error>) -> Void
    ) {
        if isActiveTrack {
            guard !activeDownloadCancelled, loadGeneration == generation else {
                try? FileManager.default.removeItem(at: partURL)
                completion(.failure(NSError(domain: "LucaAudio", code: -999, userInfo: [NSLocalizedDescriptionKey: "Cancelled"])))
                return
            }
        }
        if idx >= ranges.count {
            if isCacheValid(at: partURL, expectedLength: expectedLength) {
                finishWithSuccess()
            } else {
                try? FileManager.default.removeItem(at: partURL)
                fallbackPlainDownload(
                    urlStr: urlStr,
                    userAgent: userAgent,
                    cookieHeader: cookieHeader,
                    expectedLength: expectedLength,
                    partURL: partURL,
                    isActiveTrack: isActiveTrack,
                    key: key,
                    generation: generation
                ) { res in
                    switch res {
                    case .success: finishWithSuccess()
                    case .failure(let err): completion(.failure(err))
                    }
                }
            }
            return
        }

        let (startByte, endByte) = ranges[idx]
        guard let chunkURL = makeRangeQueryURL(baseUrlStr: urlStr, start: startByte, end: endByte) else {
            try? FileManager.default.removeItem(at: partURL)
            completion(.failure(NSError(domain: "LucaAudio", code: -10, userInfo: [NSLocalizedDescriptionKey: "Bad chunk URL"])))
            return
        }

        var req = URLRequest(url: chunkURL)
        req.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        if !cookieHeader.isEmpty {
            req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        }

        let task = downloadSession.dataTask(with: req) { [weak self] data, response, error in
            guard let self = self else { return }
            if isActiveTrack {
                guard !self.activeDownloadCancelled, self.loadGeneration == generation else {
                    try? FileManager.default.removeItem(at: partURL)
                    completion(.failure(NSError(domain: "LucaAudio", code: -999, userInfo: [NSLocalizedDescriptionKey: "Cancelled"])))
                    return
                }
            } else if idx + 1 >= ranges.count || error != nil {
                DispatchQueue.main.async { self.prefetchTasks.removeValue(forKey: key) }
            }

            let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
            if (200...299).contains(statusCode), let data = data, !data.isEmpty, error == nil {
                do {
                    let handle = try FileHandle(forWritingTo: partURL)
                    defer { try? handle.close() }
                    _ = try handle.seekToEnd()
                    try handle.write(contentsOf: data)
                    self.fetchRangeChunk(
                        ranges: ranges,
                        idx: idx + 1,
                        attempt: 0,
                        expectedLength: expectedLength,
                        urlStr: urlStr,
                        userAgent: userAgent,
                        cookieHeader: cookieHeader,
                        partURL: partURL,
                        isActiveTrack: isActiveTrack,
                        key: key,
                        generation: generation,
                        finishWithSuccess: finishWithSuccess,
                        completion: completion
                    )
                } catch {
                    try? FileManager.default.removeItem(at: partURL)
                    completion(.failure(error))
                }
                return
            }

            // Auth/expiry 403/410: fail fast immediately so HLS fallback or fresh visitorData retry happens in <400ms
            if statusCode == 403 || statusCode == 410 {
                if !isActiveTrack {
                    DispatchQueue.main.async { self.prefetchTasks.removeValue(forKey: key) }
                }
                try? FileManager.default.removeItem(at: partURL)
                completion(.failure(NSError(domain: "LucaAudio", code: statusCode, userInfo: [NSLocalizedDescriptionKey: "Stream HTTP \(statusCode)"])))
                return
            }

            // Transient glitch / empty chunk: retry the same chunk once after 250ms before falling back
            if attempt < 1 {
                DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.25) { [weak self] in
                    guard let self = self else { return }
                    self.fetchRangeChunk(
                        ranges: ranges,
                        idx: idx,
                        attempt: attempt + 1,
                        expectedLength: expectedLength,
                        urlStr: urlStr,
                        userAgent: userAgent,
                        cookieHeader: cookieHeader,
                        partURL: partURL,
                        isActiveTrack: isActiveTrack,
                        key: key,
                        generation: generation,
                        finishWithSuccess: finishWithSuccess,
                        completion: completion
                    )
                }
                return
            }

            try? FileManager.default.removeItem(at: partURL)
            self.fallbackPlainDownload(
                urlStr: urlStr,
                userAgent: userAgent,
                cookieHeader: cookieHeader,
                expectedLength: expectedLength,
                partURL: partURL,
                isActiveTrack: isActiveTrack,
                key: key,
                generation: generation
            ) { res in
                switch res {
                case .success: finishWithSuccess()
                case .failure(let err): completion(.failure(err))
                }
            }
        }

        if isActiveTrack {
            DispatchQueue.main.async {
                guard self.loadGeneration == generation, !self.activeDownloadCancelled else {
                    task.cancel()
                    return
                }
                self.activeDownloadTask = task
            }
        } else {
            DispatchQueue.main.async {
                self.prefetchTasks[key] = task
            }
        }
        task.resume()
    }

    private func fallbackPlainDownload(
        urlStr: String,
        userAgent: String,
        cookieHeader: String = "",
        expectedLength: Int64,
        partURL: URL,
        isActiveTrack: Bool,
        key: String,
        generation: Int,
        completion: @escaping (Result<Void, Error>) -> Void
    ) {
        guard let url = URL(string: urlStr) else {
            completion(.failure(NSError(domain: "LucaAudio", code: -11, userInfo: [NSLocalizedDescriptionKey: "Invalid download URL"])))
            return
        }
        var req = URLRequest(url: url)
        req.setValue(userAgent.isEmpty ? defaultUserAgent : userAgent, forHTTPHeaderField: "User-Agent")
        if !cookieHeader.isEmpty {
            req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        }

        let task = downloadSession.downloadTask(with: req) { [weak self] tmpURL, response, error in
            guard let self = self else { return }
            if isActiveTrack {
                guard !self.activeDownloadCancelled, self.loadGeneration == generation else {
                    completion(.failure(NSError(domain: "LucaAudio", code: -999, userInfo: [NSLocalizedDescriptionKey: "Cancelled"])))
                    return
                }
            } else {
                DispatchQueue.main.async { self.prefetchTasks.removeValue(forKey: key) }
            }

            if let error = error {
                completion(.failure(error))
                return
            }
            if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
                completion(.failure(NSError(domain: "LucaAudio", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: "HTTP \(http.statusCode)"])))
                return
            }
            guard let tmpURL = tmpURL else {
                completion(.failure(NSError(domain: "LucaAudio", code: -12, userInfo: [NSLocalizedDescriptionKey: "Empty download"])))
                return
            }
            do {
                if FileManager.default.fileExists(atPath: partURL.path) {
                    try? FileManager.default.removeItem(at: partURL)
                }
                try FileManager.default.moveItem(at: tmpURL, to: partURL)
                guard self.isCacheValid(at: partURL, expectedLength: expectedLength) else {
                    try? FileManager.default.removeItem(at: partURL)
                    completion(.failure(NSError(domain: "LucaAudio", code: -13, userInfo: [NSLocalizedDescriptionKey: "Downloaded file invalid or incomplete"])))
                    return
                }
                completion(.success(()))
            } catch {
                completion(.failure(error))
            }
        }

        if isActiveTrack {
            DispatchQueue.main.async {
                guard self.loadGeneration == generation, !self.activeDownloadCancelled else {
                    task.cancel()
                    return
                }
                self.activeDownloadTask = task
            }
        } else {
            DispatchQueue.main.async {
                self.prefetchTasks[key] = task
            }
        }
        task.resume()
    }

    // MARK: - AVAssetReader Streaming Decoder -> AVAudioPlayerNode

    private func openAndPlayLocalFile(_ fileURL: URL, generation: Int) {
        let asset = AVURLAsset(url: fileURL, options: [AVURLAssetPreferPreciseDurationAndTimingKey: true])
        Task { [weak self] in
            let tracks = try? await asset.loadTracks(withMediaType: .audio)
            let durTime: CMTime?
            if #available(iOS 16.0, *) {
                durTime = try? await asset.load(.duration)
            } else {
                let loadedDur: CMTime = await withCheckedContinuation { (cont: CheckedContinuation<CMTime, Never>) in
                    asset.loadValuesAsynchronously(forKeys: ["duration"]) {
                        cont.resume(returning: asset.duration)
                    }
                }
                durTime = loadedDur
            }
            DispatchQueue.main.async {
                guard let self = self, self.loadGeneration == generation else { return }
                guard let audioTrack = tracks?.first else {
                    // Corrupted or unsupported cache file: delete and try HLS fallback if present
                    try? FileManager.default.removeItem(at: fileURL)
                    if !self.didTryFallback, !self.hlsFallbackUrl.isEmpty, let hls = URL(string: self.hlsFallbackUrl) {
                        self.didTryFallback = true
                        self.startFallbackPlayer(hls, generation: generation)
                    } else {
                        self.notifyListeners("error", data: ["message": "No decodable audio track"])
                    }
                    return
                }

                self.usingFallbackPlayer = false
                self.teardownFallbackPlayer()
                self.currentLocalFileURL = fileURL
                let rawSec = durTime?.seconds ?? 0.0
                self.assetDurationSeconds = (rawSec.isFinite && rawSec > 0) ? rawSec : 0.0

                let dur = self.effectiveDuration()
                self.notifyListeners("loadedmetadata", data: ["duration": dur])

                let startPos = self.pendingSeekTime ?? 0.0
                self.pendingSeekTime = nil
                let shouldAutoPlay = self.autoPlayPending

                self.configureAudioSession()
                self.ensureEngineRunning()
                self.applyVolumeToOutput(updateHardware: false)
                self.varispeedNode.rate = self.playbackRate
                self.applyEQHeadroom()
                if self.visualizerActive {
                    self.installVisualizerTapIfNeeded()
                }

                self.startEngineStream(
                    asset: asset,
                    track: audioTrack,
                    startSeconds: startPos,
                    generation: generation,
                    shouldPlay: shouldAutoPlay
                )
            }
        }
    }

    private func startEngineStream(
        asset: AVURLAsset,
        track: AVAssetTrack,
        startSeconds: Double,
        generation: Int,
        shouldPlay: Bool
    ) {
        let clampedStart = max(0.0, startSeconds)
        segmentStartSeconds = clampedStart
        lastKnownPositionSeconds = clampedStart

        playerNode.stop()
        playerNode.reset()

        decodeQueue.sync {
            playbackToken += 1
            assetReader?.cancelReading()
            assetReader = nil
            trackOutput = nil
            currentAsset = asset
            currentAudioTrack = track
            scheduledBufferCount = 0
            queuedFrames = 0
            readerReachedEOF = false
        }

        let tokenSnapshot = decodeQueue.sync { () -> Int in
            let myToken = playbackToken
            do {
                let reader = try AVAssetReader(asset: asset)
                if clampedStart > 0.005 {
                    let startCM = CMTime(seconds: clampedStart, preferredTimescale: 600)
                    reader.timeRange = CMTimeRange(start: startCM, duration: CMTime.positiveInfinity)
                }
                let outputSettings: [String: Any] = [
                    AVFormatIDKey: kAudioFormatLinearPCM,
                    AVSampleRateKey: 44100.0,
                    AVNumberOfChannelsKey: 2,
                    AVLinearPCMBitDepthKey: 32,
                    AVLinearPCMIsFloatKey: true,
                    AVLinearPCMIsBigEndianKey: false,
                    AVLinearPCMIsNonInterleaved: false
                ]
                let output = AVAssetReaderTrackOutput(track: track, outputSettings: outputSettings)
                output.alwaysCopiesSampleData = false
                guard reader.canAdd(output) else {
                    return -1
                }
                reader.add(output)
                guard reader.startReading() else {
                    return -1
                }
                self.assetReader = reader
                self.trackOutput = output
                self.fillBuffersLocked(token: myToken, generation: generation)
                return myToken
            } catch {
                CAPLog.print("LucaAudio AVAssetReader init error:", error.localizedDescription)
                return -1
            }
        }

        if tokenSnapshot < 0 {
            if !didTryFallback, !hlsFallbackUrl.isEmpty, let hls = URL(string: hlsFallbackUrl) {
                didTryFallback = true
                startFallbackPlayer(hls, generation: generation)
            } else {
                notifyListeners("error", data: ["message": "Failed to decode audio"])
            }
            return
        }

        if shouldPlay {
            ensureEngineRunning()
            playerNode.play()
            isPlayingState = true
            startTimers()
            notifyListeners("play", data: [:])
        } else {
            isPlayingState = false
            stopTimers()
            notifyListeners("pause", data: [:])
        }
        updateNowPlayingInfo()
    }

    private func seekEngine(to seconds: Double, shouldPlay: Bool, emitSeekEvent: Bool) {
        let dur = effectiveDuration()
        let maxSeek = dur > 0.35 ? dur - 0.25 : max(0.0, dur)
        let target = max(0.0, min(seconds, maxSeek))

        let media = decodeQueue.sync { () -> (AVURLAsset?, AVAssetTrack?) in
            return (self.currentAsset, self.currentAudioTrack)
        }
        if let asset = media.0, let track = media.1 {
            let gen = loadGeneration
            startEngineStream(
                asset: asset,
                track: track,
                startSeconds: target,
                generation: gen,
                shouldPlay: shouldPlay
            )
        } else {
            pendingSeekTime = target
            lastKnownPositionSeconds = target
        }

        if emitSeekEvent {
            notifyListeners("seeked", data: ["currentTime": target])
            notifyListeners("timeUpdate", data: [
                "currentTime": target,
                "duration": dur,
                "isPlaying": shouldPlay,
                "rate": Double(playbackRate)
            ])
        }
        updateNowPlayingInfo()
    }

    /// Runs strictly on decodeQueue.
    private func fillBuffersLocked(token: Int, generation: Int) {
        guard playbackToken == token,
              let reader = assetReader,
              let output = trackOutput else {
            return
        }

        while playbackToken == token
                && !readerReachedEOF
                && queuedFrames < targetQueuedFrames
                && scheduledBufferCount < maxScheduledBuffers
                && reader.status == .reading {
            guard let sampleBuffer = output.copyNextSampleBuffer() else {
                readerReachedEOF = true
                break
            }
            guard let pcm = convertSampleBufferToPCM(sampleBuffer) else {
                continue
            }
            let frameLen = Int(pcm.frameLength)
            guard frameLen > 0 else { continue }

            scheduledBufferCount += 1
            queuedFrames += frameLen

            playerNode.scheduleBuffer(pcm, at: nil, options: [], completionCallbackType: .dataPlayedBack) { [weak self] _ in
                guard let self = self else { return }
                self.decodeQueue.async { [weak self] in
                    guard let self = self, self.playbackToken == token else { return }
                    self.scheduledBufferCount = max(0, self.scheduledBufferCount - 1)
                    self.queuedFrames = max(0, self.queuedFrames - frameLen)
                    self.fillBuffersLocked(token: token, generation: generation)
                }
            }
        }

        if playbackToken == token && readerReachedEOF && scheduledBufferCount == 0 {
            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                let stillValid = self.decodeQueue.sync { () -> Bool in
                    return self.playbackToken == token
                }
                guard stillValid else { return }
                self.handleTrackEnded(generation: generation)
            }
        } else if playbackToken == token && reader.status == .failed && scheduledBufferCount == 0 {
            let errMsg = reader.error?.localizedDescription ?? "Decoder failed"
            DispatchQueue.main.async { [weak self] in
                guard let self = self, self.loadGeneration == generation else { return }
                self.isPlayingState = false
                self.stopTimers()
                self.notifyListeners("error", data: ["message": errMsg])
            }
        }
    }

    private func convertSampleBufferToPCM(_ sampleBuffer: CMSampleBuffer) -> AVAudioPCMBuffer? {
        let numSamples = CMSampleBufferGetNumSamples(sampleBuffer)
        guard numSamples > 0 else { return nil }

        var blockBuffer: CMBlockBuffer?
        var abl = AudioBufferList()
        let status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sampleBuffer,
            bufferListSizeNeededOut: nil,
            bufferListOut: &abl,
            bufferListSize: MemoryLayout<AudioBufferList>.size,
            blockBufferAllocator: nil,
            blockBufferMemoryAllocator: nil,
            flags: UInt32(kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment),
            blockBufferOut: &blockBuffer
        )
        guard status == noErr else { return nil }

        return withExtendedLifetime(blockBuffer) { () -> AVAudioPCMBuffer? in
            guard abl.mNumberBuffers >= 1, let rawPtr = abl.mBuffers.mData else { return nil }
            let byteCount = Int(abl.mBuffers.mDataByteSize)
            let channelCount = Int(abl.mBuffers.mNumberChannels)
            guard channelCount >= 1 else { return nil }

            let floatPtr = rawPtr.assumingMemoryBound(to: Float.self)
            let totalFloats = byteCount / MemoryLayout<Float>.size
            let frames = min(Int(numSamples), totalFloats / channelCount)
            guard frames > 0 else { return nil }

            guard let pcm = AVAudioPCMBuffer(pcmFormat: graphFormat, frameCapacity: AVAudioFrameCount(frames)),
                  let dstChannels = pcm.floatChannelData else {
                return nil
            }
            pcm.frameLength = AVAudioFrameCount(frames)

            let dstL = dstChannels[0]
            let dstR = dstChannels[1]
            if channelCount == 1 {
                for i in 0..<frames {
                    let s = floatPtr[i]
                    dstL[i] = s
                    dstR[i] = s
                }
            } else {
                for i in 0..<frames {
                    let base = i * channelCount
                    dstL[i] = floatPtr[base]
                    dstR[i] = floatPtr[base + 1]
                }
            }
            return pcm
        }
    }

    // MARK: - Tap-Free AVPlayer Fallback (HLS / Very Long Streams)

    private func teardownFallbackPlayer() {
        if let token = fallbackTimeToken, let fp = fallbackPlayer {
            fp.removeTimeObserver(token)
        }
        fallbackTimeToken = nil
        fallbackStatusObs?.invalidate()
        fallbackStatusObs = nil
        fallbackRateObs?.invalidate()
        fallbackRateObs = nil
        if let obs = fallbackEndObs {
            NotificationCenter.default.removeObserver(obs)
            fallbackEndObs = nil
        }
        if let obs = fallbackFailObs {
            NotificationCenter.default.removeObserver(obs)
            fallbackFailObs = nil
        }
        let oldPlayer = fallbackPlayer
        let oldItem = fallbackItem
        fallbackPlayer = nil
        fallbackItem = nil
        if let p = oldPlayer {
            p.pause()
            p.rate = 0.0
            p.isMuted = true
            p.volume = 0.0
            p.replaceCurrentItem(with: nil)
        }
        oldItem?.cancelPendingSeeks()
    }

    private func startFallbackPlayer(_ url: URL, generation: Int) {
        teardownFallbackPlayer()
        playerNode.stop()
        playerNode.reset()
        decodeQueue.async { [weak self] in
            guard let self = self else { return }
            self.playbackToken += 1
            self.assetReader?.cancelReading()
            self.assetReader = nil
            self.trackOutput = nil
        }

        usingFallbackPlayer = true
        let ua = streamUserAgent.isEmpty ? defaultUserAgent : streamUserAgent
        var headers: [String: String] = [
            "User-Agent": ua
        ]
        if streamUseCookies && !cachedYouTubeCookieHeader.isEmpty {
            headers["Cookie"] = cachedYouTubeCookieHeader
        }
        let asset = AVURLAsset(url: url, options: ["AVURLAssetHTTPHeaderFieldsKey": headers])
        let item = AVPlayerItem(asset: asset)
        // Set ONCE at creation (never reassigned in setRate)
        item.audioTimePitchAlgorithm = .varispeed

        let fp = AVPlayer(playerItem: item)
        fp.automaticallyWaitsToMinimizeStalling = true
        if #available(iOS 16.0, *) {
            fp.defaultRate = playbackRate
        }
        fallbackItem = item
        fallbackPlayer = fp
        applyVolumeToOutput(updateHardware: false)

        fallbackStatusObs = item.observe(\.status, options: [.new]) { [weak self] observed, _ in
            DispatchQueue.main.async {
                guard let self = self, self.loadGeneration == generation, self.usingFallbackPlayer else { return }
                switch observed.status {
                case .readyToPlay:
                    let dur = self.effectiveDuration()
                    self.notifyListeners("loadedmetadata", data: ["duration": dur])
                    if let pending = self.pendingSeekTime {
                        self.pendingSeekTime = nil
                        self.seekInternal(seconds: pending)
                    }
                    if self.autoPlayPending {
                        self.playInternal()
                    }
                    self.updateNowPlayingInfo()
                case .failed:
                    let msg = observed.error?.localizedDescription ?? "Fallback playback failed"
                    self.notifyListeners("error", data: ["message": msg])
                default:
                    break
                }
            }
        }

        fallbackRateObs = fp.observe(\.timeControlStatus, options: [.new]) { [weak self] _, _ in
            DispatchQueue.main.async {
                guard let self = self,
                      self.loadGeneration == generation,
                      self.usingFallbackPlayer,
                      let currentFP = self.fallbackPlayer else { return }
                let playing = (currentFP.timeControlStatus != .paused) || (currentFP.rate > 0.01)
                self.isPlayingState = playing
                self.notifyListeners(playing ? "play" : "pause", data: [:])
                self.updateNowPlayingInfo()
            }
        }

        fallbackEndObs = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            guard let self = self else { return }
            self.handleTrackEnded(generation: generation)
        }

        fallbackFailObs = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemFailedToPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] note in
            guard let self = self, self.loadGeneration == generation else { return }
            let errObj = note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? NSError
            self.notifyListeners("error", data: ["message": errObj?.localizedDescription ?? "Playback stalled"])
        }

        startTimers()
        if autoPlayPending {
            configureAudioSession()
            fp.rate = playbackRate
            isPlayingState = true
            notifyListeners("play", data: [:])
        }
        updateNowPlayingInfo()
    }

    // MARK: - Unified Internal Transport Controls (Must Run on Main Queue)

    private func playInternal() {
        autoPlayPending = true
        configureAudioSession()
        applyVolumeToOutput(updateHardware: false)

        if usingFallbackPlayer {
            if #available(iOS 16.0, *) {
                fallbackPlayer?.defaultRate = playbackRate
            }
            fallbackPlayer?.rate = playbackRate
            isPlayingState = true
            startTimers()
            notifyListeners("play", data: [:])
            updateNowPlayingInfo()
            return
        }

        guard currentLocalFileURL != nil else {
            // Still downloading: autoPlayPending = true will start playback the instant download finishes
            isPlayingState = false
            notifyListeners("play", data: [:])
            return
        }

        ensureEngineRunning()
        if visualizerActive {
            installVisualizerTapIfNeeded()
        }
        let needsReschedule = decodeQueue.sync { () -> Bool in
            return self.scheduledBufferCount == 0 && !self.readerReachedEOF
        }
        if needsReschedule {
            seekEngine(to: lastKnownPositionSeconds, shouldPlay: true, emitSeekEvent: false)
            return
        }
        playerNode.play()
        isPlayingState = true
        startTimers()
        notifyListeners("play", data: [:])
        updateNowPlayingInfo()
    }

    private func pauseInternal(emitEvent: Bool) {
        autoPlayPending = false
        if usingFallbackPlayer {
            lastKnownPositionSeconds = computeCurrentTime()
            isPlayingState = false
            fallbackPlayer?.pause()
            fallbackPlayer?.rate = 0.0
            fallbackPlayer?.isMuted = true
            stopTimers()
            if emitEvent { notifyListeners("pause", data: [:]) }
            updateNowPlayingInfo()
            return
        }

        lastKnownPositionSeconds = computeCurrentTime()
        isPlayingState = false
        playerNode.pause()
        stopTimers()
        if emitEvent { notifyListeners("pause", data: [:]) }
        updateNowPlayingInfo()
    }

    private func stopInternal() {
        loadGeneration += 1
        cancelActiveDownload()
        autoPlayPending = false
        isPlayingState = false
        pendingSeekTime = nil
        endedEmitted = false
        segmentStartSeconds = 0.0
        lastKnownPositionSeconds = 0.0
        assetDurationSeconds = 0.0
        currentLocalFileURL = nil
        usingFallbackPlayer = false

        stopTimers()
        teardownFallbackPlayer()
        playerNode.stop()
        playerNode.reset()

        decodeQueue.async { [weak self] in
            guard let self = self else { return }
            self.playbackToken += 1
            self.assetReader?.cancelReading()
            self.assetReader = nil
            self.trackOutput = nil
            self.currentAsset = nil
            self.currentAudioTrack = nil
            self.scheduledBufferCount = 0
            self.queuedFrames = 0
            self.readerReachedEOF = false
        }

        removeVisualizerTapIfNeeded()
        notifyListeners("pause", data: [:])
        updateNowPlayingInfo()
    }

    private func seekInternal(seconds: Double) {
        if usingFallbackPlayer {
            let dur = effectiveDuration()
            let maxSeek = dur > 0.35 ? dur - 0.25 : max(0.0, dur)
            let target = max(0.0, min(seconds, maxSeek))
            guard fallbackItem?.status == .readyToPlay else {
                pendingSeekTime = target
                lastKnownPositionSeconds = target
                notifyListeners("seeked", data: ["currentTime": target])
                updateNowPlayingInfo()
                return
            }
            fallbackItem?.cancelPendingSeeks()
            let cm = CMTime(seconds: target, preferredTimescale: 600)
            let tol = CMTime(seconds: 0.15, preferredTimescale: 600)
            fallbackPlayer?.seek(to: cm, toleranceBefore: tol, toleranceAfter: tol) { [weak self] _ in
                DispatchQueue.main.async {
                    guard let self = self else { return }
                    self.lastKnownPositionSeconds = target
                    self.notifyListeners("seeked", data: ["currentTime": target])
                    self.notifyListeners("timeUpdate", data: [
                        "currentTime": target,
                        "duration": self.effectiveDuration(),
                        "isPlaying": self.isPlayingState,
                        "rate": Double(self.playbackRate)
                    ])
                    self.updateNowPlayingInfo()
                }
            }
            return
        }

        guard currentLocalFileURL != nil else {
            let dur = effectiveDuration()
            let maxSeek = dur > 0.35 ? dur - 0.25 : max(0.0, dur)
            let target = max(0.0, min(seconds, maxSeek))
            pendingSeekTime = target
            lastKnownPositionSeconds = target
            notifyListeners("seeked", data: ["currentTime": target])
            updateNowPlayingInfo()
            return
        }

        seekEngine(to: seconds, shouldPlay: isPlayingState || autoPlayPending, emitSeekEvent: true)
    }

    // MARK: - CAPPlugin Methods

    @objc func loadTrack(_ call: CAPPluginCall) {
        guard let urlStr = call.getString("url"), let url = URL(string: urlStr) else {
            call.reject("Missing or invalid stream URL")
            return
        }
        let hls = call.getString("hlsUrl") ?? ""
        let userAgent = call.getString("userAgent") ?? ""
        let useCookies = call.getBool("useCookies") ?? false
        let bypassCache = call.getBool("bypassCache") ?? false
        let videoId = call.getString("videoId") ?? ""
        let contentLen = Int64(call.getDouble("contentLength") ?? 0.0)
        let dur = call.getDouble("duration") ?? 0.0
        let title = call.getString("title") ?? "Unknown Title"
        let artist = call.getString("artist") ?? "Unknown Artist"
        let album = call.getString("album") ?? "LucaMusic"
        let artworkUrl = call.getString("artworkUrl") ?? ""
        let autoPlay = call.getBool("autoPlay") ?? true
        let initialRate = call.getDouble("rate")
        let initialBass = call.getDouble("bass")
        let initialMid = call.getDouble("mid")
        let initialTreble = call.getDouble("treble")

        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }

            // Immediately halt anything previously playing before loading the new track
            self.stopInternal()

            if let r = initialRate {
                self.playbackRate = max(0.5, min(2.0, Float(r)))
                self.varispeedNode.rate = self.playbackRate
            }
            if let b = initialBass { self.eqBass = max(-12.0, min(12.0, Float(b))) }
            if let m = initialMid { self.eqMid = max(-12.0, min(12.0, Float(m))) }
            if let t = initialTreble { self.eqTreble = max(-12.0, min(12.0, Float(t))) }
            self.applyEQHeadroom()

            self.loadGeneration += 1
            let gen = self.loadGeneration
            self.expectedDuration = dur > 0 ? dur : 0.0
            self.hlsFallbackUrl = hls
            self.streamUrlString = urlStr
            self.streamUserAgent = userAgent
            self.streamUseCookies = useCookies
            self.didTryFallback = false
            self.endedEmitted = false
            self.autoPlayPending = autoPlay
            self.activeDownloadCancelled = false
            self.nowPlayingTitle = title
            self.nowPlayingArtist = artist
            self.nowPlayingAlbum = album.isEmpty ? "LucaMusic" : album

            let key = self.cacheKey(videoId: videoId, urlStr: urlStr)
            if let pendingPrefetch = self.prefetchTasks.removeValue(forKey: key) {
                pendingPrefetch.cancel()
            }
            if bypassCache {
                try? FileManager.default.removeItem(at: self.cachedFileURL(forKey: key))
            }

            self.fetchArtworkIfNeeded(artworkUrl, generation: gen)
            self.updateNowPlayingInfo()

            call.resolve([
                "ok": true,
                "duration": self.effectiveDuration()
            ])

            if urlStr == "cached://local" {
                let localURL = self.cachedFileURL(forKey: key)
                if self.isCacheValid(at: localURL) {
                    self.touchCacheFile(localURL)
                    self.openAndPlayLocalFile(localURL, generation: gen)
                } else {
                    self.notifyListeners("error", data: ["message": "Cached track missing"])
                }
                return
            }

            let startDownloadOrFallback: () -> Void = { [weak self] in
                guard let self = self, self.loadGeneration == gen else { return }
                let cookieHdr = self.streamUseCookies ? self.cachedYouTubeCookieHeader : ""

                if self.shouldStreamViaFallback(url: url, contentLength: contentLen) {
                    self.startFallbackPlayer(url, generation: gen)
                    return
                }

                self.downloadAudioToCache(
                    urlStr: urlStr,
                    videoId: videoId,
                    contentLength: contentLen,
                    userAgent: userAgent,
                    cookieHeader: cookieHdr,
                    isActiveTrack: true,
                    generation: gen
                ) { [weak self] result in
                    DispatchQueue.main.async {
                        guard let self = self, self.loadGeneration == gen else { return }
                        switch result {
                        case .success(let localURL):
                            self.activeDownloadTask = nil
                            self.openAndPlayLocalFile(localURL, generation: gen)
                        case .failure(let err):
                            self.activeDownloadTask = nil
                            let nsErr = err as NSError
                            if nsErr.code == -999 { return } // cancelled intentionally
                            if !self.didTryFallback, !self.hlsFallbackUrl.isEmpty, let hlsURL = URL(string: self.hlsFallbackUrl) {
                                self.didTryFallback = true
                                self.startFallbackPlayer(hlsURL, generation: gen)
                            } else {
                                self.notifyListeners("error", data: ["message": err.localizedDescription])
                            }
                        }
                    }
                }
            }

            if useCookies && self.cachedYouTubeCookieHeader.isEmpty {
                self.fetchYouTubeCookies { _, _ in
                    DispatchQueue.main.async {
                        startDownloadOrFallback()
                    }
                }
            } else {
                startDownloadOrFallback()
            }
        }
    }

    @objc func prefetchTrack(_ call: CAPPluginCall) {
        guard let urlStr = call.getString("url"), let url = URL(string: urlStr) else {
            call.resolve(["ok": false])
            return
        }
        let videoId = call.getString("videoId") ?? ""
        let userAgent = call.getString("userAgent") ?? ""
        let contentLen = Int64(call.getDouble("contentLength") ?? 0.0)
        if shouldStreamViaFallback(url: url, contentLength: contentLen) {
            call.resolve(["ok": false])
            return
        }

        let key = cacheKey(videoId: videoId, urlStr: urlStr)
        let destURL = cachedFileURL(forKey: key)
        if isCacheValid(at: destURL, expectedLength: contentLen) {
            call.resolve(["ok": true, "cached": true])
            return
        }

        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if self.prefetchTasks[key] != nil {
                call.resolve(["ok": true, "inProgress": true])
                return
            }
            call.resolve(["ok": true])
            self.downloadAudioToCache(
                urlStr: urlStr,
                videoId: videoId,
                contentLength: contentLen,
                userAgent: userAgent,
                isActiveTrack: false,
                generation: -1
            ) { _ in }
        }
    }

    @objc func play(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            self?.playInternal()
            call.resolve(["ok": true])
        }
    }

    @objc func pause(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            self?.pauseInternal(emitEvent: true)
            call.resolve(["ok": true])
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            self?.stopInternal()
            call.resolve(["ok": true])
        }
    }

    @objc func seek(_ call: CAPPluginCall) {
        let time = call.getDouble("time") ?? 0.0
        DispatchQueue.main.async { [weak self] in
            self?.seekInternal(seconds: time)
            call.resolve(["ok": true])
        }
    }

    @objc func setRate(_ call: CAPPluginCall) {
        let rawRate = Float(call.getDouble("rate") ?? 1.0)
        let clamped = max(0.5, min(2.0, rawRate))
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.playbackRate = clamped
            self.varispeedNode.rate = clamped
            if self.usingFallbackPlayer {
                if #available(iOS 16.0, *) {
                    self.fallbackPlayer?.defaultRate = clamped
                }
                if self.isPlayingState || self.autoPlayPending {
                    self.fallbackPlayer?.rate = clamped
                }
            }
            self.updateNowPlayingInfo()
            call.resolve(["ok": true, "rate": Double(clamped)])
        }
    }

    @objc func setEqualizer(_ call: CAPPluginCall) {
        let bass = max(-12.0, min(12.0, Float(call.getDouble("bass") ?? 0.0)))
        let mid = max(-12.0, min(12.0, Float(call.getDouble("mid") ?? 0.0)))
        let treble = max(-12.0, min(12.0, Float(call.getDouble("treble") ?? 0.0)))
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.eqBass = bass
            self.eqMid = mid
            self.eqTreble = treble
            self.applyEQHeadroom()
            call.resolve(["ok": true])
        }
    }

    @objc func setVolume(_ call: CAPPluginCall) {
        let rawVol = Float(call.getDouble("volume") ?? 0.8)
        let clamped = max(0.0, min(1.0, rawVol))
        let isDragging = call.getBool("isDragging") ?? false
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.currentVolume = clamped
            self.suppressHardwareVolumeEventUntil = Date().timeIntervalSince1970 + (isDragging ? 0.9 : 0.55)
            self.applyVolumeToOutput(updateHardware: true)
            call.resolve(["ok": true, "volume": Double(clamped)])
        }
    }

    @objc func setVisualizerActive(_ call: CAPPluginCall) {
        let active = call.getBool("active") ?? false
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.visualizerActive = active
            if active && !self.usingFallbackPlayer && self.currentLocalFileURL != nil {
                self.installVisualizerTapIfNeeded()
            } else if !active {
                self.removeVisualizerTapIfNeeded()
            }
            call.resolve(["ok": true])
        }
    }

    @objc func getState(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            let dur = self.effectiveDuration()
            let cur = self.computeCurrentTime()
            call.resolve([
                "currentTime": dur > 0 ? min(cur, dur) : cur,
                "duration": dur,
                "isPlaying": self.isPlayingState,
                "rate": Double(self.playbackRate),
                "volume": Double(self.currentVolume)
            ])
        }
    }

    @objc func haptic(_ call: CAPPluginCall) {
        let style = call.getString("style") ?? "light"
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if style == "selection" {
                if self.selectionGen == nil {
                    self.selectionGen = UISelectionFeedbackGenerator()
                }
                self.selectionGen?.prepare()
                self.selectionGen?.selectionChanged()
            } else if style == "medium" {
                if self.mediumImpactGen == nil {
                    self.mediumImpactGen = UIImpactFeedbackGenerator(style: .medium)
                }
                self.mediumImpactGen?.prepare()
                self.mediumImpactGen?.impactOccurred()
            } else {
                if self.lightImpactGen == nil {
                    self.lightImpactGen = UIImpactFeedbackGenerator(style: .light)
                }
                self.lightImpactGen?.prepare()
                self.lightImpactGen?.impactOccurred()
            }
            call.resolve(["ok": true])
        }
    }

    @objc func httpRequest(_ call: CAPPluginCall) {
        guard let urlStr = call.getString("url"), let url = URL(string: urlStr) else {
            call.reject("Invalid URL")
            return
        }
        let method = (call.getString("method") ?? "GET").uppercased()
        let timeoutMs = call.getDouble("timeoutMs") ?? 10000.0
        let headersObj = call.getObject("headers") ?? [:]
        let bodyStr = call.getString("data")

        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = max(2.0, min(30.0, timeoutMs / 1000.0))
        req.httpShouldHandleCookies = false
        for (k, v) in headersObj {
            if let strVal = v as? String {
                req.setValue(strVal, forHTTPHeaderField: k)
            }
        }
        if let bodyStr = bodyStr {
            req.httpBody = bodyStr.data(using: .utf8)
        }

        let task = ephemeralHttpSession.dataTask(with: req) { data, response, error in
            if let error = error {
                call.reject(error.localizedDescription)
                return
            }
            guard let http = response as? HTTPURLResponse else {
                call.reject("No HTTP response")
                return
            }
            let rawData = data ?? Data()
            let textBody = String(data: rawData, encoding: .utf8) ?? ""
            call.resolve([
                "status": http.statusCode,
                "data": textBody
            ])
        }
        task.resume()
    }

    @objc func hasCachedTrack(_ call: CAPPluginCall) {
        let videoId = call.getString("videoId") ?? ""
        guard !videoId.isEmpty else {
            call.resolve(["cached": false])
            return
        }
        let key = cacheKey(videoId: videoId, urlStr: "")
        let valid = isCacheValid(at: cachedFileURL(forKey: key))
        call.resolve(["cached": valid])
    }

    // MARK: - YouTube Cookie Auth & Signed-In 5G WKWebView Resolver

    private func fetchYouTubeCookies(completion: @escaping (_ signedIn: Bool, _ cookieHeader: String) -> Void) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                completion(false, "")
                return
            }
            WKWebsiteDataStore.default().httpCookieStore.getAllCookies { [weak self] cookies in
                DispatchQueue.main.async {
                    guard let self = self else {
                        completion(false, "")
                        return
                    }
                    var byName: [String: HTTPCookie] = [:]
                    for cookie in cookies {
                        let dom = cookie.domain.lowercased()
                        let cleanDom = dom.hasPrefix(".") ? String(dom.dropFirst()) : dom
                        guard cleanDom == "youtube.com" || cleanDom.hasSuffix(".youtube.com") else { continue }
                        if let existing = byName[cookie.name] {
                            if cookie.domain == ".youtube.com" || existing.domain != ".youtube.com" {
                                byName[cookie.name] = cookie
                            }
                        } else {
                            byName[cookie.name] = cookie
                        }
                    }

                    let hasLogin = byName["LOGIN_INFO"] != nil
                    let hasSid = byName["SAPISID"] != nil
                        || byName["__Secure-3PAPISID"] != nil
                        || byName["__Secure-1PAPISID"] != nil
                    let signedIn = hasLogin && hasSid
                    let cookieHeader = byName.values
                        .sorted { $0.name < $1.name }
                        .map { "\($0.name)=\($0.value)" }
                        .joined(separator: "; ")

                    self.cachedYouTubeCookieHeader = cookieHeader
                    UserDefaults.standard.set(signedIn, forKey: self.ytSignedInDefaultsKey)
                    completion(signedIn, cookieHeader)
                }
            }
        }
    }

    @objc func getYouTubeAuthStatus(_ call: CAPPluginCall) {
        fetchYouTubeCookies { signedIn, _ in
            call.resolve(["signedIn": signedIn])
        }
    }

    @objc func signInYouTube(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.reject("Plugin deallocated")
                return
            }
            guard let presenter = self.bridge?.viewController else {
                call.reject("No view controller available")
                return
            }
            let signInVC = LucaYouTubeSignInController(userAgent: self.safariMobileUA) { [weak self] signedIn, cancelled in
                guard let self = self else {
                    call.resolve(["signedIn": signedIn, "cancelled": cancelled])
                    return
                }
                self.fetchYouTubeCookies { verifiedSignedIn, _ in
                    let finalSignedIn = signedIn || verifiedSignedIn
                    UserDefaults.standard.set(finalSignedIn, forKey: self.ytSignedInDefaultsKey)
                    call.resolve([
                        "signedIn": finalSignedIn,
                        "cancelled": cancelled && !finalSignedIn
                    ])
                }
            }
            let nav = UINavigationController(rootViewController: signInVC)
            nav.overrideUserInterfaceStyle = .dark
            nav.modalPresentationStyle = .pageSheet
            nav.presentationController?.delegate = signInVC
            presenter.present(nav, animated: true)
        }
    }

    @objc func signOutYouTube(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.resolve(["signedIn": false])
                return
            }
            self.pendingResolveTimeout?.cancel()
            self.pendingResolveTimeout = nil
            if let oldCall = self.pendingResolveCall {
                self.pendingResolveCall = nil
                oldCall.reject("Signed out")
            }
            self.resolverWebView?.stopLoading()
            self.resolverWebView?.loadHTMLString("", baseURL: nil)
            self.resolverWebView?.configuration.userContentController.removeScriptMessageHandler(forName: "lucaResolve")
            self.resolverWebView?.removeFromSuperview()
            self.resolverWebView = nil

            let store = WKWebsiteDataStore.default().httpCookieStore
            store.getAllCookies { [weak self] cookies in
                let group = DispatchGroup()
                for cookie in cookies {
                    let dom = cookie.domain.lowercased()
                    if dom.contains("youtube") || dom.contains("google.") || dom.contains("googlevideo") {
                        group.enter()
                        store.delete(cookie) {
                            group.leave()
                        }
                    }
                }
                group.notify(queue: .main) {
                    guard let self = self else {
                        call.resolve(["signedIn": false])
                        return
                    }
                    self.cachedYouTubeCookieHeader = ""
                    UserDefaults.standard.set(false, forKey: self.ytSignedInDefaultsKey)
                    call.resolve(["signedIn": false])
                }
            }
        }
    }

    private func ensureResolverWebView() -> WKWebView? {
        if let existing = resolverWebView {
            if existing.superview == nil, let hostView = bridge?.viewController?.view {
                existing.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
                hostView.insertSubview(existing, at: 0)
            }
            return existing
        }
        guard let hostView = bridge?.viewController?.view else { return nil }

        let config = WKWebViewConfiguration()
        config.websiteDataStore = WKWebsiteDataStore.default()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []

        let ucc = WKUserContentController()
        ucc.add(LucaWeakScriptMessageHandler(delegate: self), name: "lucaResolve")

        let resolverScript = #"""
(function() {
  if (window.__lucaResolverInstalled) return;
  window.__lucaResolverInstalled = true;

  try { window.MediaSource = undefined; } catch (_) {}
  try { window.ManagedMediaSource = undefined; } catch (_) {}
  try {
    Object.defineProperty(window, 'MediaSource', { configurable: true, get: function() { return undefined; } });
  } catch (_) {}
  try {
    Object.defineProperty(window, 'ManagedMediaSource', { configurable: true, get: function() { return undefined; } });
  } catch (_) {}

  function getTargetVid() {
    try {
      var u = new URL(location.href);
      return u.searchParams.get('v') || '';
    } catch (_) {
      return '';
    }
  }

  var targetVid = getTargetVid();
  if (!targetVid || location.hostname.indexOf('youtube.com') === -1) return;

  var done = false;
  var latestPr = null;
  var playNudged = false;
  var startedAt = Date.now();
  var timer = null;

  function silenceEl(el) {
    if (!el) return;
    try { el.muted = true; } catch (_) {}
    try { el.defaultMuted = true; } catch (_) {}
    try { el.volume = 0; } catch (_) {}
    try { el.playsInline = true; } catch (_) {}
    try { el.setAttribute('playsinline', ''); el.setAttribute('muted', ''); } catch (_) {}
  }

  function clearEl(el) {
    if (!el) return;
    try { el.pause(); } catch (_) {}
    try { el.removeAttribute('src'); } catch (_) {}
    try {
      while (el.firstChild) el.removeChild(el.firstChild);
    } catch (_) {}
    try { el.load(); } catch (_) {}
  }

  function cleanupAllMedia() {
    try {
      var els = document.querySelectorAll('video, audio');
      for (var i = 0; i < els.length; i++) clearEl(els[i]);
    } catch (_) {}
  }

  function finish(payload) {
    if (done) return;
    done = true;
    if (timer) { clearInterval(timer); timer = null; }
    cleanupAllMedia();
    try {
      window.webkit.messageHandlers.lucaResolve.postMessage(payload);
    } catch (_) {}
  }

  try {
    var proto = HTMLMediaElement.prototype;
    var origPlay = proto.play;
    proto.play = function() {
      silenceEl(this);
      return origPlay ? origPlay.apply(this, arguments) : Promise.resolve();
    };
    var desc = Object.getOwnPropertyDescriptor(proto, 'src');
    if (desc && desc.set) {
      var origSet = desc.set;
      Object.defineProperty(proto, 'src', {
        configurable: true,
        get: desc.get,
        set: function(val) {
          silenceEl(this);
          origSet.call(this, val);
          if (typeof val === 'string' && val.indexOf('https://') === 0) {
            setTimeout(checkNow, 20);
          }
        }
      });
    }
  } catch (_) {}

  try {
    var mo = new MutationObserver(function(muts) {
      if (done) return;
      for (var i = 0; i < muts.length; i++) {
        var nodes = muts[i].addedNodes || [];
        for (var j = 0; j < nodes.length; j++) {
          var n = nodes[j];
          if (!n || n.nodeType !== 1) continue;
          if (n.tagName === 'VIDEO' || n.tagName === 'AUDIO') {
            silenceEl(n);
          } else if (n.querySelectorAll) {
            var sub = n.querySelectorAll('video, audio');
            for (var k = 0; k < sub.length; k++) silenceEl(sub[k]);
          }
        }
      }
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });
  } catch (_) {}

  function ingestPlayerResponse(obj) {
    try {
      if (!obj || typeof obj !== 'object') return;
      var st = obj.playabilityStatus && obj.playabilityStatus.status;
      var vd = obj.videoDetails || {};
      if (vd.videoId && vd.videoId !== targetVid) return;
      latestPr = obj;
      if (st === 'LOGIN_REQUIRED') {
        finish({ ok: false, videoId: targetVid, reason: 'YT_LOGIN_REQUIRED' });
      }
    } catch (_) {}
  }

  try {
    var origFetch = window.fetch;
    if (origFetch) {
      window.fetch = function() {
        var p = origFetch.apply(this, arguments);
        try {
          var reqUrl = typeof arguments[0] === 'string' ? arguments[0] : (arguments[0] && arguments[0].url) || '';
          if (reqUrl.indexOf('/youtubei/v1/player') !== -1) {
            p.then(function(r) {
              try {
                r.clone().json().then(ingestPlayerResponse).catch(function() {});
              } catch (_) {}
            }).catch(function() {});
          }
        } catch (_) {}
        return p;
      };
    }
  } catch (_) {}

  try {
    var origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function() {
      this.addEventListener('load', function() {
        try {
          var u = this.responseURL || '';
          if (u.indexOf('/youtubei/v1/player') !== -1 && typeof this.responseText === 'string' && this.responseText.charAt(0) === '{') {
            ingestPlayerResponse(JSON.parse(this.responseText));
          }
        } catch (_) {}
      });
      return origSend.apply(this, arguments);
    };
  } catch (_) {}

  function extractFromPlayerResponse() {
    var pr = latestPr || window.ytInitialPlayerResponse;
    if (!pr || typeof pr !== 'object') return null;
    var vd = pr.videoDetails || {};
    if (vd.videoId && vd.videoId !== targetVid) return null;
    var st = pr.playabilityStatus && pr.playabilityStatus.status;
    if (st === 'LOGIN_REQUIRED') {
      return { error: 'YT_LOGIN_REQUIRED' };
    }
    var sd = pr.streamingData || {};
    var directAudio = '';
    var directLen = 0;
    var af = sd.adaptiveFormats || [];
    for (var i = 0; i < af.length; i++) {
      var f = af[i];
      if (f && f.url && (f.mimeType || '').indexOf('audio/mp4') !== -1) {
        if (!directAudio || (f.bitrate || 0) > 100000) {
          directAudio = f.url;
          directLen = Number(f.contentLength || 0) || 0;
        }
      }
    }
    var hls = sd.hlsManifestUrl || '';
    if (!directAudio && !hls) {
      var fmts = sd.formats || [];
      for (var j = 0; j < fmts.length; j++) {
        if (fmts[j] && fmts[j].url) {
          directAudio = fmts[j].url;
          break;
        }
      }
    }
    if (!directAudio && !hls) return null;
    return {
      ok: true,
      videoId: targetVid,
      streamUrl: hls || directAudio,
      hlsUrl: hls,
      contentLength: directLen,
      duration: Number(vd.lengthSeconds || 0) || 0,
      title: vd.title || '',
      artist: vd.author || '',
      source: 'player_json'
    };
  }

  function isAdPlaying() {
    var p = document.getElementById('movie_player') || document.querySelector('.html5-video-player');
    if (p && p.classList) {
      if (p.classList.contains('ad-showing') || p.classList.contains('ad-interrupting')) return true;
      try {
        if (typeof p.getVideoData === 'function') {
          var vdata = p.getVideoData();
          if (vdata && vdata.video_id && vdata.video_id !== targetVid) return true;
        }
      } catch (_) {}
    }
    return false;
  }

  function checkNow() {
    if (done) return;
    if (window.ytInitialPlayerResponse && !latestPr) {
      ingestPlayerResponse(window.ytInitialPlayerResponse);
    }

    var els = document.querySelectorAll('video');
    var adActive = isAdPlaying();
    for (var i = 0; i < els.length; i++) {
      var v = els[i];
      silenceEl(v);
      var src = v.currentSrc || v.src || '';
      if (!adActive && src && src.indexOf('https://') === 0 && (src.indexOf('googlevideo.com') !== -1 || src.indexOf('/api/manifest/') !== -1)) {
        var jsonInfo = extractFromPlayerResponse() || {};
        finish({
          ok: true,
          videoId: targetVid,
          streamUrl: src,
          hlsUrl: jsonInfo.hlsUrl || (src.indexOf('.m3u8') !== -1 || src.indexOf('/api/manifest/') !== -1 ? src : ''),
          contentLength: 0,
          duration: jsonInfo.duration || (Number.isFinite(v.duration) && v.duration > 1 ? v.duration : 0),
          title: jsonInfo.title || '',
          artist: jsonInfo.artist || '',
          source: 'video_src'
        });
        return;
      }
    }

    var elapsed = Date.now() - startedAt;
    if (elapsed > 500 && !playNudged && !adActive) {
      playNudged = true;
      try {
        var p = document.getElementById('movie_player') || document.querySelector('.html5-video-player');
        if (p && typeof p.playVideo === 'function') p.playVideo();
      } catch (_) {}
      for (var k = 0; k < els.length; k++) {
        silenceEl(els[k]);
        try { if (els[k].paused) els[k].play().catch(function() {}); } catch (_) {}
      }
    }

    if (elapsed > 3800) {
      var prRes = extractFromPlayerResponse();
      if (prRes && prRes.error) {
        finish({ ok: false, videoId: targetVid, reason: prRes.error });
        return;
      }
      if (prRes && prRes.ok) {
        finish(prRes);
        return;
      }
    }
  }

  timer = setInterval(checkNow, 180);
  document.addEventListener('DOMContentLoaded', checkNow);
  window.addEventListener('load', checkNow);
})();
"""#

        let userScript = WKUserScript(source: resolverScript, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        ucc.addUserScript(userScript)
        config.userContentController = ucc

        let wv = WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 844), configuration: config)
        wv.customUserAgent = safariMobileUA
        wv.alpha = 0.001
        wv.isUserInteractionEnabled = false
        wv.isOpaque = false
        wv.backgroundColor = .clear
        wv.scrollView.backgroundColor = .clear
        hostView.insertSubview(wv, at: 0)
        resolverWebView = wv
        return wv
    }

    private func unloadResolverWebView() {
        resolverWebView?.stopLoading()
        resolverWebView?.loadHTMLString("", baseURL: nil)
        if isPlayingState || autoPlayPending {
            configureAudioSession()
        }
    }

    @objc func resolveYouTubeStream(_ call: CAPPluginCall) {
        guard let videoId = call.getString("videoId"), !videoId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            call.reject("Missing videoId")
            return
        }
        let cleanId = videoId.trimmingCharacters(in: .whitespacesAndNewlines)
        let wantVideo = call.getBool("wantVideo") ?? false

        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.reject("Plugin deallocated")
                return
            }

            self.resolverGeneration += 1
            let gen = self.resolverGeneration

            self.pendingResolveTimeout?.cancel()
            self.pendingResolveTimeout = nil
            if let oldCall = self.pendingResolveCall {
                self.pendingResolveCall = nil
                oldCall.reject("Superseded")
            }

            self.fetchYouTubeCookies { [weak self] signedIn, cookieHeader in
                DispatchQueue.main.async {
                    guard let self = self, self.resolverGeneration == gen else { return }
                    guard signedIn else {
                        call.reject("YT_LOGIN_REQUIRED")
                        return
                    }
                    guard let wv = self.ensureResolverWebView() else {
                        call.reject("Resolver view unavailable")
                        return
                    }

                    self.pendingResolveCall = call
                    self.pendingResolveVideoId = cleanId
                    self.pendingResolveWantVideo = wantVideo
                    self.pendingResolveCookieHeader = cookieHeader

                    let timeoutWork = DispatchWorkItem { [weak self] in
                        guard let self = self, self.resolverGeneration == gen, let timedOutCall = self.pendingResolveCall else { return }
                        self.pendingResolveCall = nil
                        self.pendingResolveTimeout = nil
                        self.unloadResolverWebView()
                        timedOutCall.reject("Signed-in stream timeout")
                    }
                    self.pendingResolveTimeout = timeoutWork
                    DispatchQueue.main.asyncAfter(deadline: .now() + 13.0, execute: timeoutWork)

                    let encoded = cleanId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? cleanId
                    if let url = URL(string: "https://m.youtube.com/watch?v=\(encoded)&hl=en") {
                        wv.stopLoading()
                        wv.load(URLRequest(url: url))
                    } else {
                        timeoutWork.cancel()
                        self.pendingResolveTimeout = nil
                        self.pendingResolveCall = nil
                        call.reject("Invalid watch URL")
                    }
                }
            }
        }
    }

    private func extractAudioPlaylistFromMasterHls(
        masterUrl: String,
        userAgent: String,
        cookieHeader: String,
        completion: @escaping (String?) -> Void
    ) {
        guard let url = URL(string: masterUrl) else {
            completion(nil)
            return
        }
        var req = URLRequest(url: url)
        req.timeoutInterval = 4.0
        req.httpShouldHandleCookies = false
        req.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        if !cookieHeader.isEmpty {
            req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        }

        ephemeralHttpSession.dataTask(with: req) { data, response, _ in
            guard let http = response as? HTTPURLResponse,
                  (200...299).contains(http.statusCode),
                  let data = data,
                  let manifestText = String(data: data, encoding: .utf8) else {
                completion(nil)
                return
            }

            var audioUris: [String] = []
            let lines = manifestText.components(separatedBy: .newlines)
            for line in lines where line.contains("#EXT-X-MEDIA") && line.contains("TYPE=AUDIO") {
                if let uriRange = line.range(of: "URI=\""),
                   let endRange = line.range(of: "\"", range: uriRange.upperBound..<line.endIndex) {
                    let rawUri = String(line[uriRange.upperBound..<endRange.lowerBound])
                    if !rawUri.isEmpty {
                        let resolved = URL(string: rawUri, relativeTo: url)?.absoluteString ?? rawUri
                        audioUris.append(resolved)
                    }
                }
            }
            completion(audioUris.last)
        }.resume()
    }

    public func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "lucaResolve",
              let body = message.body as? [String: Any] else {
            return
        }
        let msgVid = body["videoId"] as? String ?? ""
        DispatchQueue.main.async { [weak self] in
            guard let self = self,
                  let call = self.pendingResolveCall,
                  msgVid == self.pendingResolveVideoId else {
                return
            }

            let gen = self.resolverGeneration
            let wantVideo = self.pendingResolveWantVideo
            let cookieHeader = self.pendingResolveCookieHeader
            self.pendingResolveTimeout?.cancel()
            self.pendingResolveTimeout = nil
            self.pendingResolveCall = nil
            self.unloadResolverWebView()

            let ok = body["ok"] as? Bool ?? false
            if !ok {
                let reason = body["reason"] as? String ?? "Signed-in playback unavailable"
                if reason == "YT_LOGIN_REQUIRED" {
                    UserDefaults.standard.set(false, forKey: self.ytSignedInDefaultsKey)
                }
                call.reject(reason)
                return
            }

            let rawStreamUrl = body["streamUrl"] as? String ?? ""
            guard !rawStreamUrl.isEmpty else {
                call.reject("Empty signed-in stream URL")
                return
            }

            let rawHlsUrl = body["hlsUrl"] as? String ?? ""
            let duration = (body["duration"] as? NSNumber)?.doubleValue ?? 0.0
            let title = body["title"] as? String ?? ""
            let artist = body["artist"] as? String ?? ""
            let source = body["source"] as? String ?? "webview"
            let contentLength = (body["contentLength"] as? NSNumber)?.doubleValue ?? 0.0
            let ua = self.safariMobileUA

            let finishResolve: (_ finalUrl: String, _ fallbackHls: String) -> Void = { finalUrl, fallbackHls in
                call.resolve([
                    "stream_url": finalUrl,
                    "hls_url": fallbackHls,
                    "user_agent": ua,
                    "use_cookies": true,
                    "contentLength": contentLength,
                    "duration": duration,
                    "title": title,
                    "artist": artist,
                    "source": source
                ])
            }

            let isHls = rawStreamUrl.lowercased().contains(".m3u8") || rawStreamUrl.lowercased().contains("/api/manifest/")
            if !wantVideo && isHls {
                let masterHls = rawHlsUrl.isEmpty ? rawStreamUrl : rawHlsUrl
                self.extractAudioPlaylistFromMasterHls(
                    masterUrl: masterHls,
                    userAgent: ua,
                    cookieHeader: cookieHeader
                ) { [weak self] audioOnlyUrl in
                    DispatchQueue.main.async {
                        guard self == nil || self?.resolverGeneration == gen else {
                            finishResolve(rawStreamUrl, masterHls)
                            return
                        }
                        if let audioOnlyUrl = audioOnlyUrl, !audioOnlyUrl.isEmpty {
                            finishResolve(audioOnlyUrl, masterHls)
                        } else {
                            finishResolve(rawStreamUrl, masterHls)
                        }
                    }
                }
            } else {
                finishResolve(rawStreamUrl, rawHlsUrl)
            }
        }
    }
}
