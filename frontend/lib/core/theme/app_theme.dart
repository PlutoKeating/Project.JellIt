import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'palette.g.dart';

class Appearance extends ValueNotifier<bool> {
  Appearance() : super(false);
  static final local = Appearance();
  static const key = 'jellit.theme.v1';

  Future<void> load() async {
    try {
      value = (await SharedPreferences.getInstance()).get(key) == 'morning';
    } on PlatformException {
      value = false;
    } on MissingPluginException {
      value = false;
    }
  }

  Future<void> choose(bool morning) async {
    value = morning;
    try {
      await (await SharedPreferences.getInstance()).setString(key, morning ? 'morning' : 'dark');
    } on PlatformException {
      // Keep the session choice if platform storage is unavailable.
    } on MissingPluginException {
      // A host without a preferences plugin still supports live switching.
    }
  }
}

class AppearanceSwitch extends StatelessWidget {
  const AppearanceSwitch({super.key});

  @override
  Widget build(BuildContext context) => ValueListenableBuilder<bool>(
    valueListenable: Appearance.local,
    builder: (context, morning, child) => SwitchListTile(
      title: const Text('晨光模式'),
      value: morning,
      onChanged: Appearance.local.choose,
    ),
  );
}

ThemeData familyTheme(bool morning) {
  final p = morning ? morningPalette : darkPalette;
  final scheme = ColorScheme.fromSeed(
    seedColor: p.ice,
    brightness: morning ? Brightness.light : Brightness.dark,
    primary: p.ink, onPrimary: p.inverse,
    primaryContainer: p.well, onPrimaryContainer: p.ink,
    secondary: p.ice, onSecondary: p.inverse,
    secondaryContainer: p.well, onSecondaryContainer: p.ink,
    tertiary: p.amber, onTertiary: p.inverse,
    error: p.amber, onError: p.inverse,
    surface: p.surface, onSurface: p.ink, onSurfaceVariant: p.support,
    surfaceContainerLowest: p.canvas, surfaceContainerLow: p.surface,
    surfaceContainer: p.well, surfaceContainerHigh: p.well,
    surfaceContainerHighest: p.well, surfaceTint: Colors.transparent,
    outline: p.outline, outlineVariant: p.outline,
  );
  return ThemeData(useMaterial3: true, colorScheme: scheme, scaffoldBackgroundColor: p.canvas);
}
