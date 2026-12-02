import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

import 'package:jnify_app/auth/account.dart';
import 'package:jnify_app/auth/auth_gate.dart';
import 'package:jnify_app/core/api/api_client.dart';
import 'package:jnify_app/core/api/api_exception.dart';
import 'package:jnify_app/screens/login_screen.dart';

void main() {
  test('410 清除本机会话并提示「账号已删除/已注销」', () async {
    Account.instance.debugSet(access: 'token', refresh: 'refresh');
    expect(Account.instance.signedIn, isTrue);

    expect(
      () => ApiClient.instance.decodeResponse(
        http.Response('{"detail":"account deleted"}', 410),
      ),
      throwsA(
        isA<ApiException>()
            .having((e) => e.statusCode, 'statusCode', 410)
            .having((e) => e.message, 'message', '账号已删除/已注销'),
      ),
    );

    await Future<void>.delayed(Duration.zero);
    expect(Account.instance.signedIn, isFalse);
    expect(Account.instance.authNotice, '账号已删除/已注销');
  });

  testWidgets('410 清会话后 AuthGate 切回登录页，删除提示在页面上可见', (tester) async {
    SharedPreferences.setMockInitialValues({'tour_onboarding': '1:completed'});
    Account.instance.debugSet(access: 'token', refresh: 'refresh');

    await tester.pumpWidget(MaterialApp(home: AuthGate(account: Account.instance)));
    await tester.pump();
    expect(find.byType(LoginScreen), findsNothing);

    expect(
      () => ApiClient.instance.decodeResponse(
        http.Response('{"detail":"account deleted"}', 410),
      ),
      throwsA(isA<ApiException>().having((e) => e.statusCode, 'statusCode', 410)),
    );
    // 不用 pumpAndSettle：HomeShell 的加载态有持续动画，这里只需要一次重建。
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));

    expect(find.byType(LoginScreen), findsOneWidget);
    expect(find.text('账号已删除/已注销'), findsOneWidget);
  });
}
