import 'package:flutter/services.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jnify_app/auth/account.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('login and refresh use the registered public native client', () async {
    const channel = MethodChannel('crossingthestreams.io/flutter_appauth');
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    final calls = <MethodCall>[];
    FlutterSecureStorage.setMockInitialValues({});
    messenger.setMockMethodCallHandler(channel, (call) async {
      calls.add(call);
      // Without an expiry the next accessToken() must refresh.
      return {'accessToken': 'test-access', 'refreshToken': 'test-refresh'};
    });
    addTearDown(() => messenger.setMockMethodCallHandler(channel, null));

    final account = Account.instance;
    await account.signIn();
    await account.accessToken();
    await account.signOutLocal();
    expect(account.signedIn, isFalse);
    // Local logout must not end the shared CausallyID browser session.
    expect(calls.map((c) => c.method), ['authorizeAndExchangeCode', 'token']);
    expect(calls.map((c) => c.arguments['grantType']),
        ['authorization_code', 'refresh_token']);
    for (final call in calls) {
      final args = call.arguments as Map;
      expect(args['clientId'], 'jellit-app');
      expect(args['redirectUrl'], 'xyz.causally.jellit://auth');
      expect(
          args['scopes'],
          unorderedEquals([
            'openid',
            'profile',
            'email',
            'offline_access',
            'jellit.items.read',
            'jellit.items.write',
          ]));
      expect(args['clientSecret'], isNull);
    }
  });
}
