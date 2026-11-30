// What the Mac reports that the backend can't read itself (2026-11-30): the kernel's memory pressure (a dispatch
// source, which calls on each change of level and has no reading of the current one, so it starts at normal),
// the thermal state (ProcessInfo), and whether Synopia is the front app. The badge poll carries them to the
// backend as query items (Backend.swift); resources.ts decides what they mean. No product logic here.
import Cocoa

@MainActor
final class HostState {
  private var pressure = "normal"
  private var source: DispatchSourceMemoryPressure?

  init() {
    let s = DispatchSource.makeMemoryPressureSource(eventMask: [.normal, .warning, .critical], queue: .main)
    s.setEventHandler { [weak self] in
      let e = s.data
      let level = e.contains(.critical) ? "critical" : e.contains(.warning) ? "warning" : "normal"
      MainActor.assumeIsolated { self?.pressure = level }
    }
    s.resume()
    source = s
  }

  private var thermal: String {
    switch ProcessInfo.processInfo.thermalState {
    case .nominal: return "nominal"
    case .fair: return "fair"
    case .serious: return "serious"
    case .critical: return "critical"
    @unknown default: return "nominal"
    }
  }

  /// pressure=normal|warning|critical, thermal=nominal|fair|serious|critical, front=1|0
  var query: [URLQueryItem] {
    [URLQueryItem(name: "pressure", value: pressure), URLQueryItem(name: "thermal", value: thermal),
     URLQueryItem(name: "front", value: NSApp.isActive ? "1" : "0")]
  }
}
