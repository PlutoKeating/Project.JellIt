import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;

import 'package:jnify_app/auth/account.dart';
import 'package:jnify_app/core/api/api_client.dart';
import 'package:jnify_app/core/api/api_exception.dart';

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
  });
}
