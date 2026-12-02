import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jnify_app/core/theme/app_theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  testWidgets('appearance switch persists across fresh controllers', (tester) async {
    SharedPreferences.setMockInitialValues({Appearance.key: 'system'});
    await Appearance.local.load();
    await tester.pumpWidget(const MaterialApp(home: Scaffold(body: AppearanceSwitch())));
    expect(tester.widget<SwitchListTile>(find.byType(SwitchListTile)).value, isFalse);
    for (final next in [true, false]) {
      await tester.tap(find.text('晨光模式'));
      await tester.pumpAndSettle();
      expect(tester.widget<SwitchListTile>(find.byType(SwitchListTile)).value, next);
      final restarted = Appearance();
      await restarted.load();
      expect(restarted.value, next);
      expect(familyTheme(next).brightness, next ? Brightness.light : Brightness.dark);
    }
  });
}
