import AsyncStorage from '@react-native-async-storage/async-storage';

export type Creds = { username: string; password: string };

const key = (ip: string) => `cf.creds.${ip}`;

/** Credentials are remembered per camera IP on this device only. */
export async function loadCreds(ip: string): Promise<Creds | null> {
  if (!ip) return null;
  try {
    const raw = await AsyncStorage.getItem(key(ip));
    if (!raw) return null;
    const v = JSON.parse(raw);
    return typeof v?.username === 'string' ? { username: v.username, password: String(v.password || '') } : null;
  } catch {
    return null;
  }
}

export async function saveCreds(ip: string, creds: Creds): Promise<void> {
  if (!ip) return;
  try {
    await AsyncStorage.setItem(key(ip), JSON.stringify(creds));
  } catch {
    // Storage failures only mean the credentials are not remembered next time.
  }
}
