import Foundation
import UIKit
import AVFoundation
import MediaToolbox
import MediaPlayer
import Accelerate
import os.lock
import Capacitor

/// Cross-thread shared state using heap-allocated storage for ARM64 safety.
final class LucaEQSharedState {
    private let eqGains: UnsafeMutablePointer<Float>
    private let latestSpectrum: UnsafeMutablePointer<Float>
    private let activeGeneration: UnsafeMutablePointer<Int32>
    private let spectrumLock: UnsafeMutablePointer<os_unfair_lock_s>
    private let binCount = 16

    init() {
        eqGains = UnsafeMutablePointer<Float>.allocate(capacity: 3)
        eqGains.initialize(repeating: 0, count: 3)

        latestSpectrum = UnsafeMutablePointer<Float>.allocate(capacity: binCount)
        latestSpectrum.initialize(repeating: 0, count: binCount)

        activeGeneration = UnsafeMutablePointer<Int32>.allocate(capacity: 1)
        activeGeneration.initialize(to: 0)

        spectrumLock = UnsafeMutablePointer<os_unfair_lock_s>.allocate(capacity: 1)
        spectrumLock.initialize(to: os_unfair_lock_s())
    }

    deinit {
        eqGains.deinitialize(count: 3)
        eqGains.deallocate()
        latestSpectrum.deinitialize(count: binCount)
        latestSpectrum.deallocate()
        activeGeneration.deinitialize(count: 1)
        activeGeneration.deallocate()
        spectrumLock.deinitialize(count: 1)
        spectrumLock.deallocate()
    }

    func setGains(bass: Float, mid: Float, treble: Float) {
        eqGains[0] = max(-12.0, min(12.0, bass))
        eqGains[1] = max(-12.0, min(12.0, mid))
        eqGains[2] = max(-12.0, min(12.0, treble))
    }

    @inline(__always)
    func getGains() -> (Float, Float, Float) {
        return (eqGains[0], eqGains[1], eqGains[2])
    }

    func isEQActive() -> Bool {
        return abs(eqGains[0]) >= 0.05 || abs(eqGains[1]) >= 0.05 || abs(eqGains[2]) >= 0.05
    }

    func setActiveGeneration(_ gen: Int32) {
        activeGeneration.pointee = gen
    }

    @inline(__always)
    func isGenerationActive(_ gen: Int32) -> Bool {
        return activeGeneration.pointee == gen
    }

    func publishSpectrum(from ptr: UnsafePointer<Float>, generation: Int32) {
        guard isGenerationActive(generation) else { return }
        if os_unfair_lock_trylock(spectrumLock) {
            for i in 0..<binCount {
                latestSpectrum[i] = ptr[i]
            }
            os_unfair_lock_unlock(spectrumLock)
        }
    }

    func clearSpectrum() {
        os_unfair_lock_lock(spectrumLock)
        for i in 0..<binCount {
            latestSpectrum[i] = 0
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

/// Per-item isolated DSP + vDSP FFT context owned exclusively by one MTAudioProcessingTap.
final class LucaTapDSP {
    private let shared: LucaEQSharedState
    private let generation: Int32

    private var appliedBass: Float = 999.0
    private var appliedMid: Float = 999.0
    private var appliedTreble: Float = 999.0
    private var sampleRate: Float = 44100.0

    // Biquad coefficients: (b0, b1, b2, a1, a2) normalized by a0
    private var bassC: (Float, Float, Float, Float, Float) = (1, 0, 0, 0, 0)
    private var midC: (Float, Float, Float, Float, Float) = (1, 0, 0, 0, 0)
    private var trebleC: (Float, Float, Float, Float, Float) = (1, 0, 0, 0, 0)

    // Per-channel DF2T filter delay states (up to 2 channels)
    private var bassZ1: (Float, Float) = (0, 0)
    private var bassZ2: (Float, Float) = (0, 0)
    private var midZ1: (Float, Float) = (0, 0)
    private var midZ2: (Float, Float) = (0, 0)
    private var trebleZ1: (Float, Float) = (0, 0)
    private var trebleZ2: (Float, Float) = (0, 0)

    // Pre-allocated FFT resources (zero heap allocations on the audio thread)
    private let fftSize = 256
    private let halfFFT = 128
    private let fftLog2n: vDSP_Length = 8
    private let binCount = 16
    private var fftSetup: FFTSetup?
    private let monoIn: UnsafeMutablePointer<Float>
    private let hannWindow: UnsafeMutablePointer<Float>
    private let realBuf: UnsafeMutablePointer<Float>
    private let imagBuf: UnsafeMutablePointer<Float>
    private let mags: UnsafeMutablePointer<Float>
    private let smoothedSpectrum: UnsafeMutablePointer<Float>

    init(shared: LucaEQSharedState, generation: Int32) {
        self.shared = shared
        self.generation = generation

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

        fftSetup = vDSP_create_fftsetup(fftLog2n, FFTRadix(kFFTRadix2))
        recalcIfNeeded(force: true)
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
    }

    func configure(sampleRate: Float) {
        self.sampleRate = sampleRate > 8000 ? sampleRate : 44100.0
        resetLocalStates()
        recalcIfNeeded(force: true)
    }

    func resetLocalStates() {
        bassZ1 = (0, 0); bassZ2 = (0, 0)
        midZ1 = (0, 0); midZ2 = (0, 0)
        trebleZ1 = (0, 0); trebleZ2 = (0, 0)
        for i in 0..<binCount {
            smoothedSpectrum[i] = 0
        }
    }

    private func recalcIfNeeded(force: Bool = false) {
        let (targetBass, targetMid, targetTreble) = shared.getGains()
        let b = max(-12.0, min(12.0, targetBass))
        let m = max(-12.0, min(12.0, targetMid))
        let t = max(-12.0, min(12.0, targetTreble))

        if !force && b == appliedBass && m == appliedMid && t == appliedTreble {
            return
        }
        appliedBass = b
        appliedMid = m
        appliedTreble = t

        bassC = makeLowShelf(freq: 120.0, dbGain: b)
        midC = makePeaking(freq: 1000.0, q: 0.85, dbGain: m)
        trebleC = makeHighShelf(freq: 8000.0, dbGain: t)
    }

    // RBJ Audio EQ Cookbook: Low-Shelf (S = 1.0)
    private func makeLowShelf(freq: Float, dbGain: Float) -> (Float, Float, Float, Float, Float) {
        if abs(dbGain) < 0.01 { return (1, 0, 0, 0, 0) }
        let a = powf(10.0, dbGain / 40.0)
        let w0 = 2.0 * Float.pi * min(freq, sampleRate * 0.45) / sampleRate
        let cosW0 = cosf(w0)
        let sinW0 = sinf(w0)
        let alpha = sinW0 / sqrtf(2.0)
        let twoSqrtAAlpha = 2.0 * sqrtf(a) * alpha

        let b0 = a * ((a + 1.0) - (a - 1.0) * cosW0 + twoSqrtAAlpha)
        let b1 = 2.0 * a * ((a - 1.0) - (a + 1.0) * cosW0)
        let b2 = a * ((a + 1.0) - (a - 1.0) * cosW0 - twoSqrtAAlpha)
        let a0 = (a + 1.0) + (a - 1.0) * cosW0 + twoSqrtAAlpha
        let a1 = -2.0 * ((a - 1.0) + (a + 1.0) * cosW0)
        let a2 = (a + 1.0) + (a - 1.0) * cosW0 - twoSqrtAAlpha
        return (b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0)
    }

    // RBJ Audio EQ Cookbook: Peaking EQ
    private func makePeaking(freq: Float, q: Float, dbGain: Float) -> (Float, Float, Float, Float, Float) {
        if abs(dbGain) < 0.01 { return (1, 0, 0, 0, 0) }
        let a = powf(10.0, dbGain / 40.0)
        let w0 = 2.0 * Float.pi * min(freq, sampleRate * 0.45) / sampleRate
        let cosW0 = cosf(w0)
        let sinW0 = sinf(w0)
        let alpha = sinW0 / (2.0 * q)

        let b0 = 1.0 + alpha * a
        let b1 = -2.0 * cosW0
        let b2 = 1.0 - alpha * a
        let a0 = 1.0 + alpha / a
        let a1 = -2.0 * cosW0
        let a2 = 1.0 - alpha / a
        return (b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0)
    }

    // RBJ Audio EQ Cookbook: High-Shelf (S = 1.0)
    private func makeHighShelf(freq: Float, dbGain: Float) -> (Float, Float, Float, Float, Float) {
        if abs(dbGain) < 0.01 { return (1, 0, 0, 0, 0) }
        let a = powf(10.0, dbGain / 40.0)
        let w0 = 2.0 * Float.pi * min(freq, sampleRate * 0.45) / sampleRate
        let cosW0 = cosf(w0)
        let sinW0 = sinf(w0)
        let alpha = sinW0 / sqrtf(2.0)
        let twoSqrtAAlpha = 2.0 * sqrtf(a) * alpha

        let b0 = a * ((a + 1.0) + (a - 1.0) * cosW0 + twoSqrtAAlpha)
        let b1 = -2.0 * a * ((a - 1.0) + (a + 1.0) * cosW0)
        let b2 = a * ((a + 1.0) + (a - 1.0) * cosW0 - twoSqrtAAlpha)
        let a0 = (a + 1.0) - (a - 1.0) * cosW0 + twoSqrtAAlpha
        let a1 = 2.0 * ((a - 1.0) - (a + 1.0) * cosW0)
        let a2 = (a + 1.0) - (a - 1.0) * cosW0 - twoSqrtAAlpha
        return (b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0)
    }

    @inline(__always)
    private func biquadStep(x: Float, c: (Float, Float, Float, Float, Float), z1: inout Float, z2: inout Float) -> Float {
        let y = c.0 * x + z1
        z1 = c.1 * x - c.3 * y + z2
        z2 = c.2 * x - c.4 * y
        return y
    }

    @inline(__always)
    private func softLimit(_ x: Float) -> Float {
        let ax = abs(x)
        if ax <= 0.92 { return x }
        let excess = (ax - 0.92) / 0.08
        let shaped = 0.92 + 0.08 * tanhf(excess)
        return x >= 0 ? shaped : -shaped
    }

    func process(bufferList: UnsafeMutablePointer<AudioBufferList>, frameCount: Int) {
        guard shared.isGenerationActive(generation) else { return }
        if frameCount <= 0 { return }
        recalcIfNeeded(force: false)

        let eqActive = abs(appliedBass) >= 0.01 || abs(appliedMid) >= 0.01 || abs(appliedTreble) >= 0.01
        let abl = UnsafeMutableAudioBufferListPointer(bufferList)
        let bufCount = abl.count
        if bufCount == 0 { return }

        // Clear mono FFT input buffer
        let captureFrames = min(frameCount, fftSize)
        if captureFrames < fftSize {
            for i in captureFrames..<fftSize {
                monoIn[i] = 0
            }
        }

        if bufCount > 1 {
            // Non-interleaved Float32 (standard AVPlayer output format on iOS)
            let channels = min(bufCount, 2)
            for ch in 0..<channels {
                guard let rawPtr = abl[ch].mData else { continue }
                let samples = rawPtr.assumingMemoryBound(to: Float.self)
                let count = min(frameCount, Int(abl[ch].mDataByteSize) / MemoryLayout<Float>.size)

                for i in 0..<count {
                    var s = samples[i]
                    if eqActive {
                        if ch == 0 {
                            s = biquadStep(x: s, c: bassC, z1: &bassZ1.0, z2: &bassZ2.0)
                            s = biquadStep(x: s, c: midC, z1: &midZ1.0, z2: &midZ2.0)
                            s = biquadStep(x: s, c: trebleC, z1: &trebleZ1.0, z2: &trebleZ2.0)
                        } else {
                            s = biquadStep(x: s, c: bassC, z1: &bassZ1.1, z2: &bassZ2.1)
                            s = biquadStep(x: s, c: midC, z1: &midZ1.1, z2: &midZ2.1)
                            s = biquadStep(x: s, c: trebleC, z1: &trebleZ1.1, z2: &trebleZ2.1)
                        }
                        s = softLimit(s)
                        samples[i] = s
                    }
                    if i < captureFrames {
                        if ch == 0 {
                            monoIn[i] = s
                        } else {
                            monoIn[i] = 0.5 * (monoIn[i] + s)
                        }
                    }
                }
            }
        } else {
            // Interleaved Float32 buffer
            guard let rawPtr = abl[0].mData else { return }
            let channels = max(1, Int(abl[0].mNumberChannels))
            let totalFloats = Int(abl[0].mDataByteSize) / MemoryLayout<Float>.size
            let count = min(frameCount, totalFloats / channels)
            let samples = rawPtr.assumingMemoryBound(to: Float.self)

            for i in 0..<count {
                let baseIdx = i * channels
                var s0 = samples[baseIdx]
                if eqActive {
                    s0 = biquadStep(x: s0, c: bassC, z1: &bassZ1.0, z2: &bassZ2.0)
                    s0 = biquadStep(x: s0, c: midC, z1: &midZ1.0, z2: &midZ2.0)
                    s0 = biquadStep(x: s0, c: trebleC, z1: &trebleZ1.0, z2: &trebleZ2.0)
                    s0 = softLimit(s0)
                    samples[baseIdx] = s0
                }
                if channels >= 2 {
                    var s1 = samples[baseIdx + 1]
                    if eqActive {
                        s1 = biquadStep(x: s1, c: bassC, z1: &bassZ1.1, z2: &bassZ2.1)
                        s1 = biquadStep(x: s1, c: midC, z1: &midZ1.1, z2: &midZ2.1)
                        s1 = biquadStep(x: s1, c: trebleC, z1: &trebleZ1.1, z2: &trebleZ2.1)
                        s1 = softLimit(s1)
                        samples[baseIdx + 1] = s1
                    }
                    if i < captureFrames {
                        monoIn[i] = 0.5 * (s0 + s1)
                    }
                } else if i < captureFrames {
                    monoIn[i] = s0
                }
            }
        }

        // Compute real-time 16-band spectrum via Accelerate vDSP
        guard let setup = fftSetup else { return }
        vDSP_vmul(monoIn, 1, hannWindow, 1, monoIn, 1, vDSP_Length(fftSize))
        monoIn.withMemoryRebound(to: DSPComplex.self, capacity: halfFFT) { complexPtr in
            var split = DSPSplitComplex(realp: realBuf, imagp: imagBuf)
            vDSP_ctoz(complexPtr, 2, &split, 1, vDSP_Length(halfFFT))
            vDSP_fft_zrip(setup, &split, 1, fftLog2n, FFTDirection(FFT_FORWARD))
            vDSP_zvmags(&split, 1, mags, 1, vDSP_Length(halfFFT))
        }

        // Map bins 1..48 into 16 smooth normalized bands (0..1)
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
            // Map -48 dB .. -4 dB cleanly to 0.0 .. 1.0
            let normalized = max(0.0, min(1.0, (db + 48.0) / 44.0))
            smoothedSpectrum[band] = smoothedSpectrum[band] * 0.62 + normalized * 0.38
        }

        shared.publishSpectrum(from: smoothedSpectrum, generation: generation)
    }
}

// MARK: - C-Convention MTAudioProcessingTap Callbacks

private func lucaTapInit(
    tap: MTAudioProcessingTap,
    clientInfo: UnsafeMutableRawPointer?,
    tapStorageOut: UnsafeMutablePointer<UnsafeMutableRawPointer?>
) {
    guard let info = clientInfo else { return }
    _ = Unmanaged<LucaTapDSP>.fromOpaque(info).retain()
    tapStorageOut.pointee = info
}

private func lucaTapFinalize(tap: MTAudioProcessingTap) {
    let storage: UnsafeMutableRawPointer? = MTAudioProcessingTapGetStorage(tap)
    guard let ptr = storage else { return }
    Unmanaged<LucaTapDSP>.fromOpaque(ptr).release()
}

private func lucaTapPrepare(
    tap: MTAudioProcessingTap,
    maxFrames: CMItemCount,
    processingFormat: UnsafePointer<AudioStreamBasicDescription>
) {
    let storage: UnsafeMutableRawPointer? = MTAudioProcessingTapGetStorage(tap)
    guard let ptr = storage else { return }
    let ctx = Unmanaged<LucaTapDSP>.fromOpaque(ptr).takeUnretainedValue()
    let asbd = processingFormat.pointee
    ctx.configure(sampleRate: Float(asbd.mSampleRate))
}

private func lucaTapUnprepare(tap: MTAudioProcessingTap) {
    let storage: UnsafeMutableRawPointer? = MTAudioProcessingTapGetStorage(tap)
    guard let ptr = storage else { return }
    let ctx = Unmanaged<LucaTapDSP>.fromOpaque(ptr).takeUnretainedValue()
    ctx.resetLocalStates()
}

private func lucaTapProcess(
    tap: MTAudioProcessingTap,
    numberFrames: CMItemCount,
    flags: MTAudioProcessingTapFlags,
    bufferListInOut: UnsafeMutablePointer<AudioBufferList>,
    numberFramesOut: UnsafeMutablePointer<CMItemCount>,
    flagsOut: UnsafeMutablePointer<MTAudioProcessingTapFlags>
) {
    var timeRange = CMTimeRange.zero
    let status = MTAudioProcessingTapGetSourceAudio(
        tap,
        numberFrames,
        bufferListInOut,
        flagsOut,
        &timeRange,
        numberFramesOut
    )
    if status != noErr || numberFramesOut.pointee <= 0 {
        return
    }
    let storage: UnsafeMutableRawPointer? = MTAudioProcessingTapGetStorage(tap)
    guard let ptr = storage else { return }
    let ctx = Unmanaged<LucaTapDSP>.fromOpaque(ptr).takeUnretainedValue()
    if (flags & kMTAudioProcessingTapFlag_StartOfStream) != 0 ||
       (flagsOut.pointee & kMTAudioProcessingTapFlag_StartOfStream) != 0 {
        ctx.resetLocalStates()
    }
    ctx.process(bufferList: bufferListInOut, frameCount: Int(numberFramesOut.pointee))
}

// MARK: - Capacitor Native Audio + EQ + System Volume Plugin

@objc(LucaAudioPlugin)
public class LucaAudioPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "LucaAudioPlugin"
    public let jsName = "LucaAudio"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "loadTrack", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "play", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pause", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "seek", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setRate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setEqualizer", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setVolume", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setVisualizerActive", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "haptic", returnType: CAPPluginReturnPromise)
    ]

    private var player: AVPlayer?
    private var currentItem: AVPlayerItem?
    private let eqShared = LucaEQSharedState()

    private var expectedDuration: Double = 0.0
    private var playbackRate: Float = 1.0
    private var currentVolume: Float = 0.8
    private var hlsFallbackUrl: String = ""
    private var didTryHlsFallback: Bool = false
    private var endedEmittedForItem: Bool = false
    private var autoPlayPending: Bool = true
    private var loadGeneration: Int = 0
    private var pendingSeekTime: Double? = nil
    private var tapAttachedForGeneration: Int = -1
    private var visualizerActive: Bool = false
    private var lastNowPlayingPushAt: TimeInterval = 0
    private var suppressHardwareVolumeEventUntil: TimeInterval = 0

    private var timeObserverToken: Any?
    private var statusObservation: NSKeyValueObservation?
    private var rateObservation: NSKeyValueObservation?
    private var volumeObservation: NSKeyValueObservation?
    private var endObserver: NSObjectProtocol?
    private var failObserver: NSObjectProtocol?
    private var interruptionObserver: NSObjectProtocol?
    private var spectrumTimer: Timer?
    private var hiddenVolumeView: MPVolumeView?

    private var lightImpactGen: UIImpactFeedbackGenerator?
    private var mediumImpactGen: UIImpactFeedbackGenerator?
    private var selectionGen: UISelectionFeedbackGenerator?

    private var nowPlayingTitle: String = "LucaMusic"
    private var nowPlayingArtist: String = ""
    private var nowPlayingAlbum: String = "LucaMusic"
    private var nowPlayingArtwork: MPMediaItemArtwork?
    private var lastArtworkUrl: String = ""

    override public func load() {
        configureAudioSession()
        setupRemoteCommands()
        interruptionObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] note in
            guard let self = self,
                  let info = note.userInfo,
                  let typeRaw = info[AVAudioSessionInterruptionTypeKey] as? UInt,
                  let type = AVAudioSession.InterruptionType(rawValue: typeRaw) else {
                return
            }
            if type == .began {
                self.autoPlayPending = false
                self.player?.pause()
                self.player?.rate = 0.0
                self.player?.isMuted = true
                self.emitPlayState()
            }
        }
        DispatchQueue.main.async { [weak self] in
            self?.setupVolumeBridge()
        }
    }

    deinit {
        teardownPlayer()
        volumeObservation?.invalidate()
        if let intObs = interruptionObserver {
            NotificationCenter.default.removeObserver(intObs)
        }
    }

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
        currentVolume = session.outputVolume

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
                // Only sync upward/downward from side buttons if not muted by app
                if self.currentVolume > 0.005 || newVol > 0.06 {
                    self.currentVolume = newVol
                    self.applyVolumeToPlayer(updateHardware: false)
                    self.notifyListeners("volumeChange", data: ["volume": Double(newVol)])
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
                guard let self = self else { return .commandFailed }
                self.autoPlayPending = true
                self.configureAudioSession()
                self.applyVolumeToPlayer(updateHardware: false)
                if #available(iOS 16.0, *) {
                    self.player?.defaultRate = self.playbackRate
                }
                self.player?.rate = self.playbackRate
                self.emitPlayState()
                return .success
            }
            cmd.pauseCommand.addTarget { [weak self] _ in
                guard let self = self else { return .commandFailed }
                self.autoPlayPending = false
                self.player?.pause()
                self.player?.rate = 0.0
                self.player?.isMuted = true
                self.emitPlayState()
                return .success
            }
            cmd.togglePlayPauseCommand.addTarget { [weak self] _ in
                guard let self = self else { return .commandFailed }
                if let p = self.player, p.timeControlStatus != .paused || p.rate > 0 {
                    self.autoPlayPending = false
                    p.pause()
                    p.rate = 0.0
                    p.isMuted = true
                } else {
                    self.autoPlayPending = true
                    self.configureAudioSession()
                    self.applyVolumeToPlayer(updateHardware: false)
                    if #available(iOS 16.0, *) {
                        self.player?.defaultRate = self.playbackRate
                    }
                    self.player?.rate = self.playbackRate
                }
                self.emitPlayState()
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

    private func teardownPlayer() {
        spectrumTimer?.invalidate()
        spectrumTimer = nil

        if let token = timeObserverToken, let p = player {
            p.removeTimeObserver(token)
        }
        timeObserverToken = nil

        statusObservation?.invalidate()
        statusObservation = nil
        rateObservation?.invalidate()
        rateObservation = nil

        if let endObs = endObserver {
            NotificationCenter.default.removeObserver(endObs)
            endObserver = nil
        }
        if let failObs = failObserver {
            NotificationCenter.default.removeObserver(failObs)
            failObserver = nil
        }

        let oldPlayer = player
        let oldItem = currentItem
        player = nil
        currentItem = nil
        pendingSeekTime = nil
        tapAttachedForGeneration = -1

        if let p = oldPlayer {
            p.pause()
            p.rate = 0.0
            p.isMuted = true
            p.volume = 0.0
            p.replaceCurrentItem(with: nil)
        }

        // Detach audioMix strictly AFTER replaceCurrentItem(with: nil) so CoreMedia never wedges on live render
        if let item = oldItem {
            item.cancelPendingSeeks()
            item.audioMix = nil
        }

        eqShared.clearSpectrum()
    }

    private func effectiveDuration() -> Double {
        let raw = currentItem?.duration.seconds ?? 0.0
        if expectedDuration > 1.0 {
            if !raw.isFinite || raw <= 0.0 || raw > expectedDuration * 1.35 || raw < expectedDuration * 0.65 {
                return expectedDuration
            }
        }
        return (raw.isFinite && raw > 0.0) ? raw : expectedDuration
    }

    private func isCurrentlyPlaying() -> Bool {
        guard let p = player else { return false }
        return p.timeControlStatus != .paused || p.rate > 0.01
    }

    private func emitPlayState() {
        let playing = isCurrentlyPlaying()
        notifyListeners(playing ? "play" : "pause", data: [:])
        updateNowPlayingInfo()
    }

    private func updateNowPlayingInfo() {
        lastNowPlayingPushAt = Date().timeIntervalSince1970
        let dur = effectiveDuration()
        let rawCur = player?.currentTime().seconds ?? 0.0
        let cur = min(max(0.0, rawCur.isFinite ? rawCur : 0.0), dur > 0 ? dur : max(0.0, rawCur))
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: nowPlayingTitle,
            MPMediaItemPropertyArtist: nowPlayingArtist,
            MPMediaItemPropertyAlbumTitle: nowPlayingAlbum,
            MPMediaItemPropertyPlaybackDuration: dur,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: cur,
            MPNowPlayingInfoPropertyPlaybackRate: isCurrentlyPlaying() ? Double(playbackRate) : 0.0,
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

    private func applyVolumeToPlayer(updateHardware: Bool = true) {
        let v = max(0.0, min(1.0, currentVolume))
        if v <= 0.005 {
            player?.isMuted = true
            player?.volume = 0.0
            return
        }

        player?.isMuted = false
        // Soft curve below 18% so user can go quieter than the lowest physical iOS notch cleanly
        if v < 0.18 {
            player?.volume = Float(0.08 + (Double(v) / 0.18) * 0.92)
        } else {
            player?.volume = 1.0
        }

        if updateHardware, let mv = hiddenVolumeView {
            let targetHw = max(0.06, v)
            suppressHardwareVolumeEventUntil = Date().timeIntervalSince1970 + 0.35
            for sub in mv.subviews {
                if let slider = sub as? UISlider {
                    slider.setValue(targetHw, animated: false)
                    break
                }
            }
        }
    }

    private func attachEQTapIfNeeded(to item: AVPlayerItem, generation: Int) {
        guard loadGeneration == generation,
              currentItem === item,
              item.status == .readyToPlay,
              item.audioMix == nil,
              tapAttachedForGeneration != generation,
              !didTryHlsFallback,
              eqShared.isEQActive() else {
            return
        }
        tapAttachedForGeneration = generation

        Task { [weak self] in
            guard let audioTrack = try? await item.asset.loadTracks(withMediaType: .audio).first else {
                return
            }
            DispatchQueue.main.async {
                guard let self = self,
                      self.loadGeneration == generation,
                      self.currentItem === item,
                      item.status == .readyToPlay,
                      item.audioMix == nil,
                      !self.didTryHlsFallback,
                      self.eqShared.isEQActive() else {
                    return
                }
                let tapDsp = LucaTapDSP(shared: self.eqShared, generation: Int32(generation))
                let mixBuilt = withExtendedLifetime(tapDsp) { () -> AVMutableAudioMix? in
                    var callbacks = MTAudioProcessingTapCallbacks(
                        version: kMTAudioProcessingTapCallbacksVersion_0,
                        clientInfo: Unmanaged.passUnretained(tapDsp).toOpaque(),
                        init: lucaTapInit,
                        finalize: lucaTapFinalize,
                        prepare: lucaTapPrepare,
                        unprepare: lucaTapUnprepare,
                        process: lucaTapProcess
                    )
                    var tap: MTAudioProcessingTap?
                    let err = MTAudioProcessingTapCreate(
                        kCFAllocatorDefault,
                        &callbacks,
                        kMTAudioProcessingTapCreationFlag_PreEffects,
                        &tap
                    )
                    guard err == noErr, let createdTap = tap else { return nil }
                    let params = AVMutableAudioMixInputParameters(track: audioTrack)
                    params.audioTapProcessor = createdTap
                    let mix = AVMutableAudioMix()
                    mix.inputParameters = [params]
                    return mix
                }
                if let mix = mixBuilt {
                    item.audioMix = mix
                }
            }
        }
    }

    private func startAsset(_ url: URL, attachTap: Bool, generation: Int) {
        teardownPlayer()
        endedEmittedForItem = false
        eqShared.setActiveGeneration(Int32(generation))

        let headers: [String: String] = [
            "User-Agent": "AppleCoreMedia/1.0.0.24A5264n (iPhone; U; CPU OS 27_3 like Mac OS X; en_us)"
        ]
        let asset = AVURLAsset(url: url, options: ["AVURLAssetHTTPHeaderFieldsKey": headers])
        let item = AVPlayerItem(asset: asset)
        item.audioTimePitchAlgorithm = .varispeed

        let p = AVPlayer(playerItem: item)
        p.automaticallyWaitsToMinimizeStalling = true
        if #available(iOS 16.0, *) {
            p.defaultRate = playbackRate
        }
        currentItem = item
        player = p

        applyVolumeToPlayer(updateHardware: false)

        statusObservation = item.observe(\.status, options: [.new]) { [weak self] observedItem, _ in
            DispatchQueue.main.async {
                guard let self = self, self.loadGeneration == generation else { return }
                switch observedItem.status {
                case .readyToPlay:
                    let dur = self.effectiveDuration()
                    self.notifyListeners("loadedmetadata", data: ["duration": dur])
                    if attachTap && self.eqShared.isEQActive() {
                        self.attachEQTapIfNeeded(to: observedItem, generation: generation)
                    }
                    if let pending = self.pendingSeekTime {
                        self.pendingSeekTime = nil
                        self.seekInternal(seconds: pending)
                    }
                    if self.autoPlayPending {
                        self.configureAudioSession()
                        self.applyVolumeToPlayer(updateHardware: false)
                        if #available(iOS 16.0, *) {
                            self.player?.defaultRate = self.playbackRate
                        }
                        self.player?.rate = self.playbackRate
                        self.emitPlayState()
                    }
                    self.updateNowPlayingInfo()
                case .failed:
                    if !self.didTryHlsFallback, !self.hlsFallbackUrl.isEmpty, let hls = URL(string: self.hlsFallbackUrl) {
                        self.didTryHlsFallback = true
                        self.startAsset(hls, attachTap: false, generation: generation)
                        return
                    }
                    let msg = observedItem.error?.localizedDescription ?? "Playback failed"
                    self.notifyListeners("error", data: ["message": msg])
                default:
                    break
                }
            }
        }

        rateObservation = p.observe(\.timeControlStatus, options: [.new, .old]) { [weak self] _, _ in
            DispatchQueue.main.async {
                guard let self = self, self.loadGeneration == generation else { return }
                self.emitPlayState()
            }
        }

        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            guard let self = self, self.loadGeneration == generation, !self.endedEmittedForItem else { return }
            self.endedEmittedForItem = true
            self.notifyListeners("ended", data: [:])
        }

        failObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemFailedToPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] note in
            guard let self = self, self.loadGeneration == generation else { return }
            if !self.didTryHlsFallback, !self.hlsFallbackUrl.isEmpty, let hls = URL(string: self.hlsFallbackUrl) {
                self.didTryHlsFallback = true
                self.startAsset(hls, attachTap: false, generation: generation)
                return
            }
            let errObj = note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? NSError
            self.notifyListeners("error", data: ["message": errObj?.localizedDescription ?? "Playback stalled"])
        }

        let interval = CMTime(seconds: 0.2, preferredTimescale: 600)
        timeObserverToken = p.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] cmTime in
            guard let self = self, self.loadGeneration == generation else { return }
            let rawCur = cmTime.seconds
            let cur = rawCur.isFinite ? max(0.0, rawCur) : 0.0
            let rawDur = self.currentItem?.duration.seconds ?? 0.0
            let dur = self.effectiveDuration()
            let playing = self.isCurrentlyPlaying()

            // Fix YouTube fMP4 doubled-duration metadata bug: stop & advance when actual song ends!
            if !self.endedEmittedForItem && playing && self.expectedDuration > 1.0 && rawDur > self.expectedDuration * 1.25 {
                if cur >= self.expectedDuration - 0.15 {
                    self.endedEmittedForItem = true
                    self.player?.pause()
                    self.player?.rate = 0.0
                    self.notifyListeners("ended", data: [:])
                    return
                }
            }

            let clampedCur = dur > 0 ? min(cur, dur) : cur
            self.notifyListeners("timeUpdate", data: [
                "currentTime": clampedCur,
                "duration": dur,
                "isPlaying": playing,
                "rate": Double(self.playbackRate)
            ])
            let now = Date().timeIntervalSince1970
            if now - self.lastNowPlayingPushAt >= 1.0 {
                self.updateNowPlayingInfo()
            }
        }

        spectrumTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 24.0, repeats: true) { [weak self] _ in
            guard let self = self, self.loadGeneration == generation else { return }
            guard self.visualizerActive, self.isCurrentlyPlaying(), UIApplication.shared.applicationState == .active else { return }
            let bins = self.eqShared.readSpectrum().map { Double($0) }
            self.notifyListeners("spectrum", data: ["bins": bins])
        }

        if autoPlayPending {
            configureAudioSession()
            applyVolumeToPlayer(updateHardware: false)
            p.rate = playbackRate
            emitPlayState()
        }
        updateNowPlayingInfo()
    }

    private func seekInternal(seconds: Double) {
        let dur = effectiveDuration()
        let maxSeek = dur > 0.35 ? dur - 0.25 : max(0.0, dur)
        let target = max(0.0, min(seconds, maxSeek))
        if currentItem?.status != .readyToPlay {
            pendingSeekTime = target
            notifyListeners("seeked", data: ["currentTime": target])
            notifyListeners("timeUpdate", data: [
                "currentTime": target,
                "duration": dur,
                "isPlaying": isCurrentlyPlaying(),
                "rate": Double(playbackRate)
            ])
            updateNowPlayingInfo()
            return
        }
        currentItem?.cancelPendingSeeks()
        let cm = CMTime(seconds: target, preferredTimescale: 600)
        let tol = CMTime(seconds: 0.15, preferredTimescale: 600)
        player?.seek(to: cm, toleranceBefore: tol, toleranceAfter: tol) { [weak self] _ in
            guard let self = self else { return }
            DispatchQueue.main.async {
                self.notifyListeners("seeked", data: ["currentTime": target])
                self.notifyListeners("timeUpdate", data: [
                    "currentTime": target,
                    "duration": self.effectiveDuration(),
                    "isPlaying": self.isCurrentlyPlaying(),
                    "rate": Double(self.playbackRate)
                ])
                self.updateNowPlayingInfo()
            }
        }
    }

    // MARK: - CAPPlugin Methods

    @objc func loadTrack(_ call: CAPPluginCall) {
        guard let urlStr = call.getString("url"), let url = URL(string: urlStr) else {
            call.reject("Missing or invalid stream URL")
            return
        }
        let hls = call.getString("hlsUrl") ?? ""
        let dur = call.getDouble("duration") ?? 0.0
        let title = call.getString("title") ?? "Unknown Title"
        let artist = call.getString("artist") ?? "Unknown Artist"
        let album = call.getString("album") ?? "LucaMusic"
        let artworkUrl = call.getString("artworkUrl") ?? ""
        let autoPlay = call.getBool("autoPlay") ?? true

        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.loadGeneration += 1
            let gen = self.loadGeneration
            self.expectedDuration = dur > 0 ? dur : 0.0
            self.hlsFallbackUrl = hls
            self.didTryHlsFallback = false
            self.autoPlayPending = autoPlay
            self.nowPlayingTitle = title
            self.nowPlayingArtist = artist
            self.nowPlayingAlbum = album.isEmpty ? "LucaMusic" : album

            self.fetchArtworkIfNeeded(artworkUrl, generation: gen)
            self.startAsset(url, attachTap: true, generation: gen)
            call.resolve([
                "ok": true,
                "duration": self.effectiveDuration()
            ])
        }
    }

    @objc func play(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.autoPlayPending = true
            self.configureAudioSession()
            self.applyVolumeToPlayer(updateHardware: false)
            if #available(iOS 16.0, *) {
                self.player?.defaultRate = self.playbackRate
            }
            self.player?.rate = self.playbackRate
            self.emitPlayState()
            call.resolve(["ok": true])
        }
    }

    @objc func pause(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.autoPlayPending = false
            self.player?.pause()
            self.player?.rate = 0.0
            self.player?.isMuted = true
            self.emitPlayState()
            call.resolve(["ok": true])
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.loadGeneration += 1
            self.eqShared.setActiveGeneration(Int32(self.loadGeneration))
            self.autoPlayPending = false
            self.teardownPlayer()
            self.notifyListeners("pause", data: [:])
            self.updateNowPlayingInfo()
            call.resolve(["ok": true])
        }
    }

    @objc func setVisualizerActive(_ call: CAPPluginCall) {
        let active = call.getBool("active") ?? false
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.visualizerActive = active
            if !active {
                self.eqShared.clearSpectrum()
            }
            call.resolve(["ok": true])
        }
    }

    @objc func seek(_ call: CAPPluginCall) {
        let time = call.getDouble("time") ?? 0.0
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.seekInternal(seconds: time)
            call.resolve(["ok": true])
        }
    }

    @objc func setRate(_ call: CAPPluginCall) {
        let rawRate = Float(call.getDouble("rate") ?? 1.0)
        let clamped = max(0.5, min(2.0, rawRate))
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.playbackRate = clamped
            self.currentItem?.audioTimePitchAlgorithm = .varispeed
            if #available(iOS 16.0, *) {
                self.player?.defaultRate = clamped
            }
            if self.isCurrentlyPlaying() || self.autoPlayPending {
                self.player?.rate = clamped
            }
            self.updateNowPlayingInfo()
            call.resolve(["ok": true, "rate": Double(clamped)])
        }
    }

    @objc func setEqualizer(_ call: CAPPluginCall) {
        let bass = Float(call.getDouble("bass") ?? 0.0)
        let mid = Float(call.getDouble("mid") ?? 0.0)
        let treble = Float(call.getDouble("treble") ?? 0.0)
        eqShared.setGains(bass: bass, mid: mid, treble: treble)
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if self.eqShared.isEQActive(),
               let item = self.currentItem,
               item.status == .readyToPlay,
               item.audioMix == nil,
               !self.didTryHlsFallback {
                self.attachEQTapIfNeeded(to: item, generation: self.loadGeneration)
            }
        }
        call.resolve(["ok": true])
    }

    @objc func setVolume(_ call: CAPPluginCall) {
        let rawVol = Float(call.getDouble("volume") ?? 0.8)
        let clamped = max(0.0, min(1.0, rawVol))
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.currentVolume = clamped
            self.applyVolumeToPlayer(updateHardware: true)
            call.resolve(["ok": true, "volume": Double(clamped)])
        }
    }

    @objc func getState(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            let rawCur = self.player?.currentTime().seconds ?? 0.0
            let cur = rawCur.isFinite ? max(0.0, rawCur) : 0.0
            let dur = self.effectiveDuration()
            call.resolve([
                "currentTime": dur > 0 ? min(cur, dur) : cur,
                "duration": dur,
                "isPlaying": self.isCurrentlyPlaying(),
                "rate": Double(self.playbackRate),
                "volume": Double(AVAudioSession.sharedInstance().outputVolume)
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
}
