import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { Camera } from 'react-native-vision-camera';
import VLCPlayer from 'react-native-vlc-media-player/VLCPlayer';
import core from '@camera-finder/core';
import { Focusable } from '../components/Focusable';
import { colors } from '../theme';
import { connect, finder, startTlsRelay } from '../platform';
import { loadCreds, saveCreds } from '../storage';

const { vendors, details: detailsLib } = core;

// libVLC options: RTSP over TCP (works through NAT / firewalls), low latency, no audio.
// The Android wrapper ignores the LAST entry of initOptions, so a harmless option is kept last.
const VLC_OPTIONS = ['--rtsp-tcp', '--network-caching=300', '--live-caching=300', '--no-audio', '--no-stats'];

type Props = {
  camera: any;
  cameras: any[];
  usbDevice: any | null;
  onSwitch: (cam: any) => void;
  onBack: () => void;
  onCameraUpdate: (cam: any) => void;
};

function usbCapabilities(device: any) {
  if (!device) return {};
  let sizes: Array<{ width: number; height: number }> = [];
  try {
    sizes = device.getSupportedResolutions('video') || [];
  } catch {
    sizes = [];
  }
  const widths = sizes.map((s) => s.width);
  const heights = sizes.map((s) => s.height);
  const fps = (device.supportedFPSRanges || []) as Array<{ min: number; max: number }>;
  const uniq = Array.from(new Set(sizes.sort((a, b) => b.width * b.height - a.width * a.height).map((s) => `${s.width}×${s.height}`))).slice(0, 6);
  return {
    width: widths.length ? { min: Math.min(...widths), max: Math.max(...widths) } : undefined,
    height: heights.length ? { min: Math.min(...heights), max: Math.max(...heights) } : undefined,
    frameRate: fps.length ? { min: Math.min(...fps.map((r) => r.min)), max: Math.max(...fps.map((r) => r.max)) } : undefined,
    resolutions: uniq,
    formats: device.supportedPixelFormats,
    zoom: device.minZoom !== undefined ? { min: device.minZoom, max: device.maxZoom } : undefined,
    torch: device.hasTorch,
  };
}

export function ViewerScreen({ camera, cameras, usbDevice, onSwitch, onBack, onCameraUpdate }: Props) {
  const { width, height } = useWindowDimensions();
  const landscape = width >= height;
  const [cam, setCam] = useState<any>(camera);
  const [creds, setCreds] = useState({ username: 'admin', password: '' });
  const [details, setDetails] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [stream, setStream] = useState<any>(null);
  const [status, setStatus] = useState<{ text: string; kind: 'info' | 'warn' | 'error' }>({ text: '', kind: 'info' });
  const [stats, setStats] = useState<any>(null);
  const [showPw, setShowPw] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [customUrl, setCustomUrl] = useState('');
  const [userInput, setUserInput] = useState('admin');
  const [passInput, setPassInput] = useState('');
  // Incremented to invalidate in-flight getDetails() calls when the camera changes.
  const runId = useRef(0);

  const loadDetails = useCallback(
    async (c: any, cr: { username: string; password: string }) => {
      const id = ++runId.current;
      setLoading(true);
      setStatus({ text: 'Reading camera information…', kind: 'info' });
      let d: any;
      try {
        d = await finder.getDetails(c, cr);
      } catch (e: any) {
        d = { camera: c, streams: [], errors: [e.message] };
      }
      if (id !== runId.current) return;
      setLoading(false);
      setDetails(d);
      if (d.camera) {
        setCam(d.camera);
        onCameraUpdate(d.camera);
      }
      if (d.username && !cr.password) {
        setCreds({ username: d.username, password: d.password });
        setUserInput(d.username);
        setPassInput(d.password);
      }
      if (d.authRequired) {
        setStream(null);
        setStatus({ text: d.authError || 'Enter the camera username and password, then press Connect.', kind: 'warn' });
        return;
      }
      saveCreds(c.ip, cr);
      const streams = d.streams || [];
      if (!streams.length) {
        setStream(null);
        setStatus({ text: 'No stream URL found. Enter the RTSP URL in Camera Options.', kind: 'warn' });
        return;
      }
      setStream(streams[0]);
      setStatus({ text: 'Connecting…', kind: 'info' });
    },
    [onCameraUpdate],
  );

  useEffect(() => {
    setCam(camera);
    setDetails(null);
    setStream(null);
    setStats(null);
    setStatus({ text: '', kind: 'info' });
    if (camera.type === 'ip') {
      loadCreds(camera.ip).then((saved) => {
        const cr = saved || { username: 'admin', password: '' };
        setCreds(cr);
        setUserInput(cr.username);
        setPassInput(cr.password);
        loadDetails(camera, cr);
      });
    } else {
      setStats({ player: 'VisionCamera preview' });
    }
    const ids = runId;
    return () => {
      ids.current++;
    };
  }, [camera, loadDetails]);

  // URL handed to libVLC. RTSP over TLS (rtsps://) is not supported by libVLC, so those streams
  // go through a local relay: VLC plays rtsp://127.0.0.1:<port>/… and the relay speaks TLS.
  const [liveUrl, setLiveUrl] = useState('');
  useEffect(() => {
    const url = stream?.url || '';
    if (!url) {
      setLiveUrl('');
      return;
    }
    if (!/^rtsps:/i.test(url)) {
      setLiveUrl(vendors.withCredentials(url, creds.username, creds.password));
      return;
    }
    let relay: any = null;
    let cancelled = false;
    setLiveUrl('');
    startTlsRelay(url, creds.username, creds.password).then(
      (r: any) => {
        if (cancelled) r.close();
        else {
          relay = r;
          setLiveUrl(r.url);
        }
      },
      (e: any) => !cancelled && setStatus({ text: `Cannot open the TLS stream: ${e?.message || e}`, kind: 'error' }),
    );
    return () => {
      cancelled = true;
      relay?.close();
    };
  }, [stream?.url, creds.username, creds.password, reloadKey]);

  const sections = useMemo(() => {
    if (cam.type === 'usb') {
      return detailsLib.usbCameraSections({
        camera: { ...cam, streamUrl: 'Local capture stream (no network URL)' },
        settings: { facingMode: cam.position },
        capabilities: usbCapabilities(usbDevice),
        stats,
      });
    }
    return detailsLib.ipCameraSections({ camera: cam, details: details || {}, stream, stats, username: creds.username, password: creds.password });
  }, [cam, details, stream, stats, creds, usbDevice]);

  // libVLC is given the URL directly. If a plain rtsp:// URL fails, find out why: cameras with
  // "RTSP over TLS" (CP PLUS / Dahua) answer only TLS on their RTSP port -> retry as rtsps://.
  const onPlayerError = async () => {
    const s = stream;
    if (s && /^rtsp:/i.test(s.url)) {
      setStatus({ text: 'Checking the stream…', kind: 'info' });
      const r = await core.probeRtsp({ url: s.url, username: creds.username, password: creds.password, connect, timeout: 5000 });
      if (stream !== s) return;
      if (r.ok && r.tls) {
        const tlsStream = { ...s, url: vendors.toRtsps(s.url) };
        setDetails((d: any) => (d ? { ...d, streams: (d.streams || []).map((x: any) => (x.id === s.id ? tlsStream : x)) } : d));
        setStream(tlsStream);
        setStatus({ text: 'Connecting (RTSP over TLS)…', kind: 'info' });
        return;
      }
      if (r.authFailed || r.requiresAuth) {
        setStatus({ text: 'The camera rejected the username / password.', kind: 'error' });
        return;
      }
    }
    setStatus({ text: 'Cannot play the stream. Check the credentials or choose another profile.', kind: 'error' });
  };

  const connectCamera = () => {
    const cr = { username: userInput.trim(), password: passInput };
    setCreds(cr);
    loadDetails(cam, cr);
  };

  const playCustom = () => {
    const url = customUrl.trim();
    if (!/^(rtsps?|https?):\/\//i.test(url)) {
      setStatus({ text: 'Enter a valid rtsp:// or http:// URL', kind: 'error' });
      return;
    }
    const p = vendors.parseUrl(url);
    if (p?.username) {
      setCreds({ username: p.username, password: p.password });
      setUserInput(p.username);
      setPassInput(p.password);
    }
    const s = { id: 'custom:' + url, name: 'Custom URL', url: vendors.stripCredentials(url), source: 'manual' };
    setDetails((d: any) => ({ ...(d || {}), streams: [s, ...((d && d.streams) || []).filter((x: any) => !String(x.id).startsWith('custom:'))] }));
    setStream(s);
    setStatus({ text: 'Connecting…', kind: 'info' });
  };

  /* -------------------------------- live -------------------------------- */
  const live = (
    <View style={styles.liveWrap} testID="live-view">
      {cam.type === 'usb' ? (
        usbDevice ? (
          <Camera
            key={`usb-${usbDevice.id}-${reloadKey}`}
            style={StyleSheet.absoluteFill}
            device={usbDevice}
            isActive
            // TextureView-based preview: respects the grid's clipping (a SurfaceView draws over
            // neighbouring views on Android) and shows the whole frame like the IP streams.
            implementationMode="compatible"
            resizeMode="contain"
            onPreviewStarted={() => setStatus({ text: '', kind: 'info' })}
            onError={(e: any) => setStatus({ text: `Camera error: ${e?.message || e}`, kind: 'error' })}
          />
        ) : (
          <Text style={styles.statusText}>Camera is no longer connected.</Text>
        )
      ) : stream && liveUrl ? (
        <VLCPlayer
          key={`${liveUrl}-${reloadKey}`}
          testID="vlc-player"
          style={StyleSheet.absoluteFill}
          source={{ uri: liveUrl, initType: 2, initOptions: VLC_OPTIONS }}
          autoplay
          resizeMode="contain"
          videoAspectRatio={undefined}
          onPlaying={() => {
            setStatus({ text: '', kind: 'info' });
            const tls = /^rtsps:/i.test(stream?.url || '');
            setStats((s: any) => ({ ...(s || {}), player: 'libVLC (native RTSP)', tls, transport: tls ? 'RTSP over TLS (rtsps), TCP' : 'RTSP, TCP' }));
          }}
          onLoad={(e: any) => {
            const v = e?.videoSize || e?.target?.videoSize;
            if (v?.width) setStats((s: any) => ({ ...(s || {}), width: v.width, height: v.height, player: 'libVLC (native RTSP)' }));
          }}
          onError={onPlayerError}
          onEnd={() => setStatus({ text: 'Stream ended', kind: 'warn' })}
        />
      ) : null}
      {status.text ? (
        <View style={[styles.status, status.kind === 'error' && styles.statusErr, status.kind === 'warn' && styles.statusWarn]}>
          {status.text === 'Connecting…' || status.text.startsWith('Reading') ? <ActivityIndicator color={colors.accent2} style={styles.spinner} /> : null}
          <Text testID="live-status" style={styles.statusText}>{status.text}</Text>
        </View>
      ) : null}
      {fullscreen ? <Focusable testID="exit-full" label="Exit full screen" onPress={() => setFullscreen(false)} style={styles.exitFull} /> : null}
    </View>
  );

  if (fullscreen) return <View style={styles.full}>{live}</View>;

  /* ------------------------------- options ------------------------------- */
  const options = (
    <ScrollView style={styles.gridBody} contentContainerStyle={styles.scrollPad}>
      {cameras.length > 1 ? (
        <View style={styles.group}>
          <Text style={styles.groupTitle}>SWITCH CAMERA</Text>
          {cameras.map((c) => (
            <Focusable key={c.id} testID={`switch-${c.id}`} active={c.id === cam.id} label={(c.type === 'usb' ? '⌁ ' : '⌂ ') + (c.displayName || c.ip)} onPress={() => c.id !== cam.id && onSwitch(c)} />
          ))}
        </View>
      ) : null}
      {cam.type === 'ip' ? (
        <>
          <View style={[styles.group, details?.authRequired && styles.attention]}>
            <Text style={styles.groupTitle}>CREDENTIALS</Text>
            <Text style={styles.label}>Username</Text>
            <TextInput testID="opt-user" style={styles.input} value={userInput} onChangeText={setUserInput} autoCapitalize="none" autoCorrect={false} />
            <Text style={styles.label}>Password</Text>
            <TextInput testID="opt-pass" style={styles.input} value={passInput} onChangeText={setPassInput} secureTextEntry={!showPw} autoCapitalize="none" autoCorrect={false} />
            <View style={styles.row}>
              <Focusable testID="opt-connect" primary label="Connect" onPress={connectCamera} style={styles.gapRight} />
              <Focusable testID="opt-showpw" label={showPw ? 'Hide password' : 'Show password'} onPress={() => setShowPw(!showPw)} />
            </View>
            {details?.authError ? <Text style={styles.error}>{details.authError}</Text> : null}
          </View>
          <View style={styles.group}>
            <Text style={styles.groupTitle}>STREAM PROFILE</Text>
            {loading ? (
              <Text style={styles.muted}>Loading profiles…</Text>
            ) : (details?.streams || []).length ? (
              (details.streams as any[]).map((s) => (
                <Focusable
                  key={s.id}
                  testID={`st-${s.id}`}
                  active={stream?.id === s.id}
                  label={s.name}
                  sub={[s.encoding, s.width && s.height ? `${s.width}×${s.height}` : '', s.fps ? `${s.fps}fps` : ''].filter(Boolean).join(' · ') || (s.verified ? 'verified' : 'unverified')}
                  onPress={() => {
                    setStream(s);
                    setStats(null);
                    setStatus({ text: 'Connecting…', kind: 'info' });
                  }}
                />
              ))
            ) : (
              <Text style={styles.muted}>{details?.authRequired ? 'Connect with valid credentials to list profiles.' : 'No profiles found.'}</Text>
            )}
          </View>
          <View style={styles.group}>
            <Text style={styles.groupTitle}>CUSTOM STREAM URL</Text>
            <TextInput testID="opt-url" style={styles.input} value={customUrl} onChangeText={setCustomUrl} placeholder="rtsp://user:pass@ip:554/path" placeholderTextColor={colors.muted} autoCapitalize="none" autoCorrect={false} />
            <Focusable testID="opt-play-url" label="Play URL" onPress={playCustom} />
          </View>
        </>
      ) : (
        <View style={styles.group}>
          <Text style={styles.groupTitle}>CAMERA</Text>
          <Text style={styles.muted}>{usbDevice ? `${usbDevice.localizedName} (${cam.position})` : 'Disconnected'}</Text>
        </View>
      )}
      <View style={styles.group}>
        <Text style={styles.groupTitle}>ACTIONS</Text>
        <View style={styles.row}>
          <Focusable testID="act-full" label="Full screen" onPress={() => setFullscreen(true)} style={styles.gapRight} />
          <Focusable
            testID="act-reconnect"
            label="Reconnect"
            onPress={() => {
              if (cam.type === 'ip' && !stream) loadDetails(cam, creds);
              else setReloadKey((k) => k + 1);
            }}
          />
        </View>
      </View>
    </ScrollView>
  );

  /* ------------------------------- details ------------------------------- */
  const detailView = (
    <ScrollView style={styles.gridBody} testID="details-body" contentContainerStyle={styles.scrollPad}>
      {cam.type === 'ip' && loading && !details ? <Text style={styles.muted}>Reading camera information (ONVIF / RTSP)…</Text> : null}
      {sections.map((sec: any) => (
        <View key={sec.title} style={styles.group}>
          <Text style={styles.groupTitle}>{sec.title.toUpperCase()}</Text>
          {sec.rows.map((r: any) => (
            <View key={r.label} style={styles.detailRow}>
              <Text style={styles.dt}>{r.label}</Text>
              <Text style={styles.dd} selectable>{r.secret && !showPw ? r.masked || '••••••••' : r.value}</Text>
            </View>
          ))}
        </View>
      ))}
    </ScrollView>
  );

  const header = (
    <View style={styles.topbar}>
      <Focusable testID="back" label="← Cameras" onPress={onBack} style={styles.noMargin} />
      <View style={styles.titleWrap}>
        <Text style={styles.title} numberOfLines={1}>{cam.displayName || cam.name || cam.ip}</Text>
        <Text style={styles.sub} numberOfLines={1}>{cam.type === 'usb' ? cam.kind : `${cam.ip}${cam.manufacturer ? ' · ' + cam.manufacturer : ''}`}</Text>
      </View>
    </View>
  );

  const statsBar = (
    <View style={styles.statsBar}>
      {[stats?.width ? `${stats.width}×${stats.height}` : stream?.width ? `${stream.width}×${stream.height}` : null, stream?.encoding, stats?.player].filter(Boolean).map((t) => (
        <Text key={t} style={styles.statsText}>{t}</Text>
      ))}
    </View>
  );

  const panel = (title: string, body: React.ReactNode, style?: any) => (
    <View style={[styles.grid, style]}>
      <Text style={styles.gridTitle}>{title}</Text>
      {body}
    </View>
  );

  return (
    <View style={styles.screen}>
      {header}
      {landscape ? (
        <View style={styles.gridsRow}>
          {panel('1 · Camera options', options, { flex: 1 })}
          {panel('2 · Camera details', detailView, { flex: 1 })}
          {panel('3 · Live stream', <>{live}{statsBar}</>, { flex: 2 })}
        </View>
      ) : (
        <View style={styles.gridsCol}>
          {panel('3 · Live stream', <>{live}{statsBar}</>, { flex: 1.1 })}
          <View style={[styles.gridsRow, styles.gridsInner]}>
            {panel('1 · Camera options', options, { flex: 1 })}
            {panel('2 · Camera details', detailView, { flex: 1 })}
          </View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  full: { flex: 1, backgroundColor: '#000' },
  topbar: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 8, backgroundColor: colors.panel, borderBottomWidth: 1, borderBottomColor: colors.line },
  titleWrap: { marginLeft: 12, flex: 1 },
  title: { color: colors.text, fontSize: 18, fontWeight: '700' },
  sub: { color: colors.muted, fontSize: 12 },
  gridsRow: { flex: 1, flexDirection: 'row', padding: 4 },
  gridsCol: { flex: 1, flexDirection: 'column', padding: 4 },
  grid: { margin: 4, backgroundColor: colors.panel, borderRadius: 10, borderWidth: 1, borderColor: colors.line, overflow: 'hidden' },
  gridTitle: { color: colors.accent2, fontWeight: '700', fontSize: 14, paddingHorizontal: 12, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: colors.line },
  gridBody: { flex: 1, paddingHorizontal: 12, paddingTop: 8 },
  group: { marginBottom: 14 },
  attention: { borderWidth: 1, borderStyle: 'dashed', borderColor: colors.warn, borderRadius: 10, padding: 8 },
  groupTitle: { color: colors.muted, fontSize: 11, fontWeight: '700', letterSpacing: 0.5, marginBottom: 6 },
  label: { color: colors.muted, fontSize: 12, marginBottom: 4 },
  input: { borderWidth: 2, borderColor: colors.line, borderRadius: 8, color: colors.text, paddingHorizontal: 10, paddingVertical: 6, backgroundColor: colors.bg, marginBottom: 8 },
  row: { flexDirection: 'row', flexWrap: 'wrap' },
  muted: { color: colors.muted, fontSize: 12 },
  error: { color: colors.err, fontSize: 12, marginTop: 4 },
  detailRow: { flexDirection: 'row', paddingVertical: 4, borderBottomWidth: 1, borderBottomColor: '#202833' },
  dt: { color: colors.muted, fontSize: 12, width: '42%', paddingRight: 6 },
  dd: { color: colors.text, fontSize: 12, flex: 1 },
  liveWrap: { flex: 1, backgroundColor: '#000', alignItems: 'center', justifyContent: 'center' },
  status: { position: 'absolute', maxWidth: '85%', padding: 12, borderRadius: 10, backgroundColor: 'rgba(13,17,23,0.85)', borderWidth: 1, borderColor: colors.line, alignItems: 'center' },
  statusErr: { borderColor: colors.err },
  statusWarn: { borderColor: colors.warn },
  statusText: { color: colors.text, fontSize: 13, textAlign: 'center' },
  statsBar: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 12, paddingVertical: 6, minHeight: 28 },
  statsText: { color: colors.muted, fontSize: 12, marginRight: 14 },
  exitFull: { position: 'absolute', top: 12, right: 12 },
  spinner: { marginBottom: 6 },
  scrollPad: { paddingBottom: 20 },
  gapRight: { marginRight: 8 },
  noMargin: { marginBottom: 0 },
  gridsInner: { flex: 1, padding: 0 },
});
