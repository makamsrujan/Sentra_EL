# SENTRA Closed-Loop Assistive Navigation Upgrade

This document records the architectural upgrades implemented to evolve SENTRA into a continuous, closed-loop, obstacle-aware assistive navigation system while preserving all existing functionality and the main user interface.

---

## 1. Implemented Functionality

### 1.1 Independent Safety Engine (ESP32-S3 Firmware)
- **MPU6500 & MPU6050 Compatibility**: Updated [`firmware/esp32s3/src/mpu6050.c`](../firmware/esp32s3/src/mpu6050.c) to accept MPU6500 (`WHO_AM_I = 0x70`) alongside MPU6050 (`0x68`/`0x98`) and `0x74` variants in register-compatible 6-axis mode.
- **IMU-Integrated Obstacle Evaluation**: Added `sentra_imu_context_t` and `sentra_obstacle_evaluate_with_imu(...)` in [`firmware/esp32s3/include/obstacle_awareness.h`](../firmware/esp32s3/include/obstacle_awareness.h) and [`firmware/esp32s3/src/obstacle_awareness.c`](../firmware/esp32s3/src/obstacle_awareness.c) to evaluate VL53L0X distance alongside IMU pitch (`steep_pitch_detected`) and motion magnitude (`rapid_motion_detected`) while preserving backwards compatibility for `sentra_obstacle_evaluate(...)`.
- **Non-Blocking High-Priority Hazard Transmission**: `sensor_safety_task` (Core 0, priority 10) reads VL53L0X + IMU and calls `sentra_telemetry_notify_hazard_event()` ([`firmware/esp32s3/src/device_telemetry.c`](../firmware/esp32s3/src/device_telemetry.c)), immediately waking `sentra_telemetry_task` via `xTaskNotifyGive` / `ulTaskNotifyTake` without blocking sensor monitoring on Wi-Fi, camera streaming, or cloud processing.

### 1.2 Persistent Navigation Engine
- Implemented [`src/utils/navigationEngine.ts`](../src/utils/navigationEngine.ts) (`PersistentNavigationEngine`) with states:
  - `IDLE`, `NAVIGATING`, `HAZARD_STOP`, `REASSESSING`, `PAUSED`, `ARRIVED`
- Maintains the user's destination across hazard stops, pauses, and fail-safe interruptions.
- Never assumes an unobserved path is safe: starting or resuming navigation enters `REASSESSING` and requires a fresh visual frame captured *after* entering `REASSESSING` with sufficient perception confidence before promoting to `NAVIGATING`.
- Wired end-to-end into [`server/liveVoiceGateway.ts`](../server/liveVoiceGateway.ts) (via `start_navigation`, `stop_navigation`, `navigation_control`, and the 1-second closed-loop supervision loop) and mirrored into [`src/App.tsx`](../src/App.tsx) via `navigation_event` WebSocket messages and continuous local supervision.

### 1.3 Real-Time Camera Optimization
- Implemented [`src/utils/cameraStreamOptimizer.ts`](../src/utils/cameraStreamOptimizer.ts):
  - `LatestFrameProcessor`: enforces latest-frame-only processing (single frame slot, no unbounded queue), tracks capture timestamps and sequence numbers, and discards stale, out-of-order, and duplicate frames.
  - `computeAdaptiveStreamParams`: adapts JPEG quality, frame interval, and resolution tier (`high`, `medium`, `low`) based on upload latency and consecutive failures.
- Wired `LatestFrameProcessor` and `computeAdaptiveStreamParams` directly into [`src/hooks/useGeminiLiveVoice.ts`](../src/hooks/useGeminiLiveVoice.ts) (adaptive browser frame capture with WebSocket backpressure protection) and [`server/liveVoiceGateway.ts`](../server/liveVoiceGateway.ts) (server-side ingestion deduplication & freshness gating).
- Propagated optional capture timestamps (`X-Capture-Timestamp-Ms`) through [`server.ts`](../server.ts) and [`server/deviceGateway.ts`](../server/deviceGateway.ts).
- Wired `sentra_cam_adapt_stream_params(...)` and `X-Capture-Timestamp-Ms` directly into the ESP32-CAM capture/upload loop in [`firmware/esp32cam/main/main.c`](../firmware/esp32cam/main/main.c).

### 1.4 Priority-Based Audio
- Implemented [`src/utils/priorityAudio.ts`](../src/utils/priorityAudio.ts) (`PriorityAudioManager`) with 5 priority levels:
  - `emergency` (5) > `safety` (4) > `navigation` (3) > `user_query` (2) > `general_description` (1)
- Immediately interrupts Gemini Live audio playback (`stopPlaybackQueue`) and lower-priority local speech for `emergency` and `safety` alerts.
- Plays low-latency local Web Audio warning chimes (`playChime('hazard')`) and enforces per-key cooldown deduplication to prevent repeated unnecessary warnings.

### 1.5 Confidence-Aware Perception
- Implemented [`src/utils/confidencePerception.ts`](../src/utils/confidencePerception.ts) (`evaluatePerceptionConfidence`):
  - Evaluates forward ToF validity, camera frame freshness, IMU head motion level, and sensor-vision agreement.
  - Enforces conservative decision-making (`allowDirectionalGuidance = false`) whenever frames are stale, rapid head movement is detected, or sensors disagree with vision.
- Actively gates continuous walking guidance ticks in [`server/liveVoiceGateway.ts`](../server/liveVoiceGateway.ts) and navigation transitions in [`src/App.tsx`](../src/App.tsx); when perception confidence is insufficient, directional guidance is suppressed and the user is asked to pause briefly.

### 1.6 Fail-Safe Mechanisms
- Implemented [`src/utils/failSafeManager.ts`](../src/utils/failSafeManager.ts) (`FailSafeManager`):
  - Detects Wi-Fi/network disconnection, sensor failure (when wearable sensors are required/connected), camera failure, and Gemini Live session interruption.
  - Wired into [`src/App.tsx`](../src/App.tsx)'s 1-second supervision loop to announce degraded mode via priority audio, pause active directional navigation (`navigation_control`), and preserve local proximity emergency alerts whenever wearable telemetry and audio output remain available.

### 1.7 Research Instrumentation & Developer Diagnostics Mode
- Implemented [`src/utils/researchLogger.ts`](../src/utils/researchLogger.ts) (`ResearchInstrumentationLogger`):
  - Automatically logs hazard events, audio warning latencies, navigation state transitions/interruptions, fail-safe triggers, sensor timestamps, and camera frame age.
  - Provides `exportCsv()` for experimental analysis.
- Added a toggleable **Developer Diagnostics Mode** card inside [`src/components/SettingsDiagnosticsView.tsx`](../src/components/SettingsDiagnosticsView.tsx) (hidden by default; main user interface unchanged) showing live perception confidence, active navigation state, fail-safe status, frame stream counts (`accepted / stale / duplicate`), false-alert flagging, and CSV export.

---

## 2. Proposed / Future Functionality & Physical Validation Status

The following items remain to be validated on physical hardware or are proposed for future iterations, and are intentionally not claimed as field-verified yet:
- **Physical ESP32-S3 + ESP32-CAM flashing & live bench trials**: Both C firmware suites compile with zero warnings under `gcc -Wall -Wextra -Werror` in host tests, while flashing and field testing on physical ESP32-S3 (VL53L0X + MPU6500) and ESP32-CAM hardware remain to be run by the user.
- **Multi-zone / downward drop-off protection**: The current baseline headband uses a single forward-facing VL53L0X; downward stair/drop-off detection requires an additional downward ToF or VL53L5CX sensor.
- **Visual-inertial SLAM / metric localization**: Not implemented on the current ESP32-S3 + 6-axis IMU hardware.
- **End-to-end physical latency benchmarks**: No field latency numbers are fabricated or reported here; use the Developer Diagnostics CSV export during physical hardware trials to collect empirical measurements.
