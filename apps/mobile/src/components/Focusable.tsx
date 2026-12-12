import React, { useState } from 'react';
import { Pressable, StyleProp, StyleSheet, Text, ViewStyle } from 'react-native';
import { colors } from '../theme';

type Props = {
  onPress: () => void;
  children?: React.ReactNode;
  label?: string;
  sub?: string;
  active?: boolean;
  primary?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  hasTVPreferredFocus?: boolean;
  disabled?: boolean;
};

/** Button that works with touch, mouse and TV remotes (visible D-pad focus ring). */
export function Focusable({ onPress, children, label, sub, active, primary, style, testID, hasTVPreferredFocus, disabled }: Props) {
  const [focused, setFocused] = useState(false);
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      focusable
      {...({ hasTVPreferredFocus } as any)}
      style={({ pressed }) => [
        styles.base,
        primary && styles.primary,
        active && styles.active,
        (focused || pressed) && styles.focused,
        disabled && styles.disabled,
        style,
      ]}>
      {children}
      {label ? <Text style={styles.label} numberOfLines={1}>{label}</Text> : null}
      {sub ? <Text style={styles.sub} numberOfLines={1}>{sub}</Text> : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: { backgroundColor: colors.panel2, borderWidth: 2, borderColor: colors.line, borderRadius: 10, paddingVertical: 8, paddingHorizontal: 12, marginBottom: 8 },
  primary: { backgroundColor: colors.accent, borderColor: colors.accent },
  active: { backgroundColor: '#12325a', borderColor: colors.accent },
  focused: { borderColor: colors.focus },
  disabled: { opacity: 0.5 },
  label: { color: colors.text, fontSize: 14, fontWeight: '600' },
  sub: { color: colors.muted, fontSize: 11, marginTop: 2 },
});
