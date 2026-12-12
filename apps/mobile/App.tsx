/**
 * Camera Finder (React Native CLI) for Android / iOS phones, tablets, TVs and monitors.
 *
 * Lists USB / built-in cameras (VisionCamera) and IP cameras (ONVIF WS-Discovery,
 * subnet scan, manual entry through the shared @camera-finder/core). Selecting a
 * camera opens the 3-grid viewer: options, details, live stream.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BackHandler, Platform, StatusBar, StyleSheet, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { useCameraDevices, useCameraPermission } from 'react-native-vision-camera';
import core from '@camera-finder/core';
import { ListScreen } from './src/screens/ListScreen';
import { ViewerScreen } from './src/screens/ViewerScreen';
import { finder } from './src/platform';
import { colors } from './src/theme';

const POSITION_LABEL: Record<string, string> = { external: 'USB camera', front: 'Built-in camera (front)', back: 'Built-in camera (back)' };

function toUsbCamera(d: any) {
  const external = d.position === 'external';
  return {
    id: 'usb:' + d.id,
    type: 'usb',
    deviceId: d.id,
    displayName: d.localizedName || (external ? 'USB camera' : 'Camera'),
    position: d.position,
    kind: POSITION_LABEL[d.position] || 'Camera',
    connection: external ? 'USB / external' : 'Built-in',
    manufacturer: d.manufacturer || '',
    model: d.modelID || '',
  };
}

export default function App() {
  const devices = useCameraDevices();
  const { hasPermission, canRequestPermission, requestPermission } = useCameraPermission();
  const [ip, setIp] = useState<any[]>([]);
  const [scanning, setScanning] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0, message: '' });
  const [selected, setSelected] = useState<any>(null);
  const abortRef = useRef<any>(null);

  useEffect(() => {
    if (!hasPermission && canRequestPermission) requestPermission();
  }, [hasPermission, canRequestPermission, requestPermission]);

  const usb = useMemo(() => {
    if (!hasPermission) return [];
    return [...(devices || [])]
      .sort((a: any, b: any) => (a.position === 'external' ? 0 : 1) - (b.position === 'external' ? 0 : 1))
      .map(toUsbCamera);
  }, [devices, hasPermission]);

  const usbMessage = !hasPermission
    ? canRequestPermission
      ? 'Waiting for camera permission…'
      : 'Camera permission denied. Allow camera access in Settings to list USB cameras.'
    : usb.length
      ? ''
      : 'No USB or built-in camera connected.';

  const upsert = useCallback((cam: any) => {
    setIp((list) => {
      const i = list.findIndex((c) => c.id === cam.id);
      const next = i >= 0 ? list.map((c, k) => (k === i ? { ...c, ...cam } : c)) : [...list, cam];
      return next.sort((a, b) => core.subnet.compareIp(a.ip, b.ip));
    });
  }, []);

  const scan = useCallback(() => {
    abortRef.current?.abort();
    const signal = core.createAbort();
    abortRef.current = signal;
    setScanning(true);
    setIp(finder.list ? finder.list() : []);
    setProgress({ done: 0, total: 0, message: 'Looking for IP cameras…' });
    finder
      .discover({
        signal,
        onCamera: (cam: any) => !signal.aborted && upsert(cam),
        onProgress: (p: any) => {
          console.log('[CameraFinder] scan', p.phase, p.message || '', p.done ?? '', p.total ?? '');
          if (signal.aborted) return;
          setProgress((prev) => ({
            done: p.done ?? prev.done,
            total: p.total ?? prev.total,
            message: p.message || prev.message,
          }));
        },
      })
      .catch((e: any) => !signal.aborted && setProgress((p) => ({ ...p, message: `Scan failed: ${e.message}` })))
      .finally(() => {
        if (!signal.aborted) setScanning(false);
      });
  }, [upsert]);

  useEffect(() => {
    scan();
    return () => abortRef.current?.abort();
  }, [scan]);

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (selected) {
        setSelected(null);
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [selected]);

  const onAddManual = (form: { ip: string; httpPort: string; rtspUrl: string; name: string }) => {
    const ipText = form.ip.trim();
    const url = form.rtspUrl.trim();
    if (ipText && !core.subnet.isIPv4(ipText)) return 'Enter a valid IPv4 address (e.g. 192.168.1.64)';
    if (url && !/^rtsps?:\/\//i.test(url)) return 'The stream URL must start with rtsp://';
    if (form.httpPort && !/^\d{1,5}$/.test(form.httpPort.trim())) return 'HTTP port must be a number';
    try {
      const cam = finder.addManual({ ip: ipText, httpPort: form.httpPort.trim(), rtspUrl: url, name: form.name.trim() });
      upsert(cam);
      setSelected(cam);
      return null;
    } catch (e: any) {
      return e.message;
    }
  };

  const usbDevice = selected?.type === 'usb' ? (devices || []).find((d: any) => d.id === selected.deviceId) || null : null;

  return (
    <SafeAreaProvider>
      <StatusBar barStyle="light-content" hidden={Platform.isTV} />
      <SafeAreaView style={styles.root} edges={['top', 'bottom', 'left', 'right']}>
        <View style={styles.root}>
          {selected ? (
            <ViewerScreen
              camera={selected}
              cameras={[...usb, ...ip]}
              usbDevice={usbDevice}
              onSwitch={setSelected}
              onBack={() => setSelected(null)}
              onCameraUpdate={upsert}
            />
          ) : (
            <ListScreen
              usb={usb}
              usbMessage={usbMessage}
              ip={ip}
              scanning={scanning}
              progress={progress}
              platformName={Platform.isTV ? `${Platform.OS} TV` : Platform.OS}
              onRescan={scan}
              onSelect={setSelected}
              onAddManual={onAddManual}
            />
          )}
        </View>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
});
