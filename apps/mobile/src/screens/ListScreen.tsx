import React, { useState } from 'react';
import { Modal, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Focusable } from '../components/Focusable';
import { colors } from '../theme';

type Props = {
  usb: any[];
  usbMessage: string;
  ip: any[];
  scanning: boolean;
  progress: { done: number; total: number; message: string };
  platformName: string;
  onRescan: () => void;
  onSelect: (cam: any) => void;
  onAddManual: (info: { ip: string; httpPort: string; rtspUrl: string; name: string }) => string | null;
};

export function ListScreen({ usb, usbMessage, ip, scanning, progress, platformName, onRescan, onSelect, onAddManual }: Props) {
  const [manual, setManual] = useState(false);
  const [form, setForm] = useState({ ip: '', httpPort: '', rtspUrl: '', name: '' });
  const [error, setError] = useState('');
  const pct = progress.total ? progress.done / progress.total : scanning ? 0.05 : 1;

  const card = (c: any, first: boolean) => (
    <Focusable
      key={c.id}
      testID={`cam-${c.id}`}
      onPress={() => onSelect(c)}
      hasTVPreferredFocus={first}
      style={styles.card}>
      <View style={styles.cardRow}>
        <View style={[styles.icon, c.type === 'usb' && styles.iconUsb]}>
          <Text style={[styles.iconText, c.type === 'usb' && { color: colors.ok }]}>{c.type === 'usb' ? '⌁' : '⌂'}</Text>
        </View>
        <View style={styles.cardText}>
          <Text style={styles.cardTitle} numberOfLines={1}>{c.displayName || c.name || c.ip}</Text>
          <Text style={styles.cardSub} numberOfLines={1}>
            {c.type === 'usb' ? c.connection : [c.ip, c.manufacturer || c.vendor, c.model || c.hardware].filter(Boolean).join(' · ')}
          </Text>
          <View style={styles.tags}>
            {(c.type === 'usb' ? [c.kind] : [c.onvif ? 'ONVIF' : null, c.rtspPort ? `RTSP :${c.rtspPort}` : null]).filter(Boolean).map((t: string) => (
              <Text key={t} style={styles.tag}>{t}</Text>
            ))}
          </View>
        </View>
      </View>
    </Focusable>
  );

  return (
    <View style={styles.screen}>
      <View style={styles.topbar}>
        <View style={styles.brand}>
          <Text style={styles.logo}>◉</Text>
          <View>
            <Text style={styles.title}>Camera Finder</Text>
            <Text style={styles.sub}>{platformName}</Text>
          </View>
        </View>
        <View style={styles.actions}>
          <Focusable testID="rescan" primary onPress={onRescan} label={scanning ? 'Scanning…' : 'Rescan'} style={styles.topBtn} />
          <Focusable testID="add-manual" onPress={() => setManual(true)} label="+ Add IP camera" style={styles.topBtn} />
        </View>
      </View>
      <View style={styles.progressWrap}>
        <View style={styles.bar}>
          <View style={[styles.barFill, { width: `${Math.round(pct * 100)}%` }]} />
        </View>
        <Text testID="progress-text" style={styles.progressText}>{progress.message}</Text>
      </View>
      <ScrollView contentContainerStyle={styles.body}>
        <Text style={styles.section}>USB cameras ({usb.length})</Text>
        {usb.length ? <View style={styles.grid}>{usb.map((c, i) => card(c, i === 0))}</View> : <Text style={styles.empty}>{usbMessage || 'No USB camera connected.'}</Text>}
        <Text style={styles.section}>IP cameras ({ip.length})</Text>
        {ip.length ? (
          <View style={styles.grid}>{ip.map((c, i) => card(c, !usb.length && i === 0))}</View>
        ) : (
          <Text style={styles.empty}>{scanning ? 'Searching the local network (ONVIF WS-Discovery + RTSP/ONVIF port scan)…' : 'No IP camera found. Make sure it is on the same network, or add it manually.'}</Text>
        )}
      </ScrollView>

      <Modal visible={manual} transparent animationType="fade" onRequestClose={() => setManual(false)}>
        <View style={styles.backdrop}>
          <View style={styles.modal}>
            <Text style={styles.modalTitle}>Add IP camera</Text>
            <Text style={styles.muted}>Enter the camera IP address (ONVIF) or a full RTSP URL.</Text>
            {(
              [
                ['ip', 'IP address', '192.168.1.64'],
                ['httpPort', 'ONVIF / HTTP port (optional)', '80'],
                ['rtspUrl', 'RTSP URL (optional)', 'rtsp://user:pass@192.168.1.64:554/stream1'],
                ['name', 'Name (optional)', 'Front door'],
              ] as const
            ).map(([k, label, ph]) => (
              <View key={k}>
                <Text style={styles.label}>{label}</Text>
                <TextInput
                  testID={`manual-${k}`}
                  style={styles.input}
                  placeholder={ph}
                  placeholderTextColor={colors.muted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  value={form[k]}
                  onChangeText={(v) => setForm({ ...form, [k]: v })}
                />
              </View>
            ))}
            {error ? <Text style={styles.error}>{error}</Text> : null}
            <View style={styles.modalActions}>
              <Focusable
                testID="manual-add"
                primary
                label="Add camera"
                onPress={() => {
                  const err = onAddManual(form);
                  if (err) setError(err);
                  else {
                    setError('');
                    setManual(false);
                    setForm({ ip: '', httpPort: '', rtspUrl: '', name: '' });
                  }
                }}
              />
              <Focusable testID="manual-cancel" label="Cancel" onPress={() => setManual(false)} style={styles.gapLeft} />
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  gapLeft: { marginLeft: 10 },
  screen: { flex: 1, backgroundColor: colors.bg },
  topbar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 10, backgroundColor: colors.panel, borderBottomWidth: 1, borderBottomColor: colors.line, flexWrap: 'wrap' },
  brand: { flexDirection: 'row', alignItems: 'center' },
  logo: { fontSize: 28, color: colors.accent2, marginRight: 10 },
  title: { color: colors.text, fontSize: 20, fontWeight: '700' },
  sub: { color: colors.muted, fontSize: 12 },
  actions: { flexDirection: 'row' },
  topBtn: { marginLeft: 8, marginBottom: 0 },
  progressWrap: { paddingHorizontal: 16, paddingTop: 8 },
  bar: { height: 6, backgroundColor: colors.panel2, borderRadius: 3, overflow: 'hidden' },
  barFill: { height: 6, backgroundColor: colors.accent },
  progressText: { color: colors.muted, fontSize: 12, marginTop: 4 },
  body: { padding: 16 },
  section: { color: colors.accent2, fontSize: 16, fontWeight: '700', marginTop: 12, marginBottom: 8 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', marginHorizontal: -5 },
  card: { flexGrow: 1, flexBasis: 280, maxWidth: 520, margin: 5, padding: 12, backgroundColor: colors.panel },
  cardRow: { flexDirection: 'row', alignItems: 'center' },
  icon: { width: 44, height: 44, borderRadius: 22, backgroundColor: colors.panel2, alignItems: 'center', justifyContent: 'center', marginRight: 12 },
  iconUsb: {},
  iconText: { color: colors.accent2, fontSize: 22 },
  cardText: { flex: 1 },
  cardTitle: { color: colors.text, fontSize: 15, fontWeight: '600' },
  cardSub: { color: colors.muted, fontSize: 12, marginTop: 2 },
  tags: { flexDirection: 'row', flexWrap: 'wrap', marginTop: 6 },
  tag: { color: colors.accent2, backgroundColor: '#1c2d44', fontSize: 11, paddingHorizontal: 8, paddingVertical: 2, borderRadius: 10, marginRight: 6, overflow: 'hidden' },
  empty: { color: colors.muted, fontSize: 13, paddingVertical: 4 },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.65)', alignItems: 'center', justifyContent: 'center' },
  modal: { width: '90%', maxWidth: 520, backgroundColor: colors.panel, borderRadius: 10, padding: 18, borderWidth: 1, borderColor: colors.line },
  modalTitle: { color: colors.text, fontSize: 18, fontWeight: '700', marginBottom: 4 },
  muted: { color: colors.muted, fontSize: 12 },
  label: { color: colors.muted, fontSize: 12, marginTop: 10, marginBottom: 4 },
  input: { borderWidth: 2, borderColor: colors.line, borderRadius: 8, color: colors.text, paddingHorizontal: 10, paddingVertical: 6, backgroundColor: colors.bg },
  error: { color: colors.err, marginTop: 8 },
  modalActions: { flexDirection: 'row', justifyContent: 'flex-end', marginTop: 14 },
});
