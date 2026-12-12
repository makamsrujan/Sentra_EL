import { useCallback, useEffect, useRef, useState } from 'react';
import { readCameraStream } from '../services/mjpeg';
import type { DeviceSourceMode } from '../types/deviceProtocol';

export function validateWearableFramePayload(params: {
  expectedDeviceId: string;
  responseDeviceIdHeader: string | null;
  mimeType: string;
  byteSize: number;
  frameAgeMs: number | null;
  staleFlag: boolean;
}): { ok: boolean; reason?: string } {
  if (
    params.responseDeviceIdHeader &&
    params.responseDeviceIdHeader.trim() !== params.expectedDeviceId.trim()
  ) {
    return {
      ok: false,
      reason: `Mismatched frame device ID (${params.responseDeviceIdHeader} != ${params.expectedDeviceId})`,
    };
  }
  if (params.byteSize <= 0 || !params.mimeType.toLowerCase().startsWith('image/')) {
    return {
      ok: false,
      reason: `Invalid wearable image payload (${params.mimeType || 'unknown type'}, ${params.byteSize} bytes)`,
    };
  }
  return { ok: true };
}

function verifyImageUrlDecodes(objectUrl: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        resolve({ width: img.naturalWidth, height: img.naturalHeight });
      } else {
        reject(new Error('Decoded wearable frame had zero dimensions.'));
      }
    };
    img.onerror = () => reject(new Error('Corrupted wearable image payload failed to decode.'));
    img.src = objectUrl;
  });
}

interface UseWearableFramesOptions {
  deviceId: string;
  enabled: boolean;
  pollIntervalMs?: number;
}

export function useWearableFrames({
  deviceId,
  enabled,
  pollIntervalMs = 1000,
}: UseWearableFramesOptions) {
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [sequence, setSequence] = useState<number | null>(null);
  const [lastReceivedTimestamp, setLastReceivedTimestamp] = useState<number | null>(null);
  const [frameAgeMs, setFrameAgeMs] = useState<number | null>(null);
  const [isStale, setIsStale] = useState<boolean>(true);
  const [connectionStatus, setConnectionStatus] = useState<DeviceSourceMode>('disconnected');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);

  const objectUrlRef = useRef<string | null>(null);
  const latestBlobRef = useRef<Blob | null>(null);
  const lastArrivalLocalMsRef = useRef<number | null>(null);
  const revokeCurrentUrl = useCallback(() => {
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
    latestBlobRef.current = null;
    lastArrivalLocalMsRef.current = null;
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let retry: ReturnType<typeof setTimeout>;
    revokeCurrentUrl();
    setImageUrl(null);
    setSequence(null);
    setLastReceivedTimestamp(null);
    setFrameAgeMs(null);
    setIsStale(true);
    setDimensions(null);
    setConnectionStatus('disconnected');
    setErrorMessage(null);
    if (!enabled) return;

    const connect = async () => {
      let streamActive = true;
      try {
        const response = await fetch(`/api/device/frame/stream?deviceId=${encodeURIComponent(deviceId)}`, {
          signal: controller.signal, cache: 'no-store',
        });
        if (!response.ok || !response.body) throw new Error('Camera stream unavailable');
        // Continue reading while decoding and retain only the newest pending frame.
        // Otherwise slow image decoding can build up seconds of obsolete frames.
        let pending: Awaited<ReturnType<ReturnType<typeof readCameraStream>['next']>>['value'] | null = null;
        let decoding = false;
        const displayNewest = async () => {
          if (decoding) return;
          decoding = true;
          try {
            while (pending && streamActive && !controller.signal.aborted) {
              const frame = pending;
              pending = null;
              const url = URL.createObjectURL(frame.blob);
              try {
                const size = await verifyImageUrlDecodes(url);
                if (controller.signal.aborted || !streamActive) {
                  URL.revokeObjectURL(url);
                  continue;
                }
                const old = objectUrlRef.current;
                const arrivalMs = Date.now();
                objectUrlRef.current = url;
                latestBlobRef.current = frame.blob;
                lastArrivalLocalMsRef.current = arrivalMs;
                setDimensions(size);
                setImageUrl(url);
                setSequence(frame.sequence);
                setLastReceivedTimestamp(frame.timestamp);
                setFrameAgeMs(0);
                setIsStale(false);
                setConnectionStatus(deviceId.startsWith('SIM-') ? 'simulator' : 'hardware');
                setErrorMessage(null);
                if (old) URL.revokeObjectURL(old);
              } catch {
                URL.revokeObjectURL(url);
              }
            }
          } finally {
            decoding = false;
          }
        };
        for await (const frame of readCameraStream(response.body)) {
          if (controller.signal.aborted) break;
          pending = frame;
          void displayNewest();
        }
      } catch (error) {
        if (!controller.signal.aborted) setErrorMessage(error instanceof Error ? error.message : 'Camera stream interrupted');
      } finally {
        streamActive = false;
        if (!controller.signal.aborted) {
          const ageSinceArrival =
            lastArrivalLocalMsRef.current !== null ? Date.now() - lastArrivalLocalMsRef.current : Infinity;
          if (ageSinceArrival > 5000) {
            setIsStale(true);
            setConnectionStatus('disconnected');
          }
          retry = setTimeout(connect, pollIntervalMs);
        }
      }
    };
    void connect();
    return () => {
      controller.abort();
      clearTimeout(retry);
      revokeCurrentUrl();
    };
  }, [deviceId, enabled, pollIntervalMs, revokeCurrentUrl]);

  // Update age & staleness locally every second when frame exists
  useEffect(() => {
    if (!enabled || lastReceivedTimestamp === null) return;
    const interval = setInterval(() => {
      const refTime = lastArrivalLocalMsRef.current ?? lastReceivedTimestamp;
      const age = Math.max(0, Date.now() - refTime);
      setFrameAgeMs(age);
      setIsStale(age > 5000);
      if (age > 5000) {
        setConnectionStatus('disconnected');
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [enabled, lastReceivedTimestamp]);

  // Revoke object URL on unmount
  useEffect(() => {
    return () => {
      revokeCurrentUrl();
    };
  }, [revokeCurrentUrl]);

  const captureLatestFrameDataUrl = useCallback(async (): Promise<{
    dataUrl: string | null;
    timestamp: number | null;
    width: number;
    height: number;
  }> => {
    if (!enabled) {
      return { dataUrl: null, timestamp: null, width: 0, height: 0 };
    }
    let blob = latestBlobRef.current;
    let ts = lastReceivedTimestamp;
    const arrivalAge =
      lastArrivalLocalMsRef.current !== null ? Date.now() - lastArrivalLocalMsRef.current : Infinity;
    if (!blob || isStale || arrivalAge > 5000) {
      try {
        const res = await fetch(
          `/api/device/frame/latest?deviceId=${encodeURIComponent(deviceId)}&rejectStale=true`,
          { cache: 'no-store' }
        );
        if (res.ok) {
          const freshBlob = await res.blob();
          const hdrTs = Number(res.headers.get('x-frame-timestamp'));
          blob = freshBlob;
          ts = Number.isFinite(hdrTs) && hdrTs > 0 ? hdrTs : Date.now();
          lastArrivalLocalMsRef.current = Date.now();
          latestBlobRef.current = freshBlob;
          setIsStale(false);
          setFrameAgeMs(0);
        } else {
          return { dataUrl: null, timestamp: null, width: 0, height: 0 };
        }
      } catch {
        return { dataUrl: null, timestamp: null, width: 0, height: 0 };
      }
    }
    const dataUrl = await new Promise<string | null>((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
    return {
      dataUrl,
      timestamp: ts,
      width: dimensions?.width ?? 640,
      height: dimensions?.height ?? 480,
    };
  }, [deviceId, enabled, isStale, lastReceivedTimestamp, dimensions]);

  return {
    imageUrl,
    sequence,
    lastReceivedTimestamp,
    frameAgeMs,
    isStale,
    connectionStatus,
    errorMessage,
    dimensions,
    setDimensions,
    captureLatestFrameDataUrl,
  };
}
