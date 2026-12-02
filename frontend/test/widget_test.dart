import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:jnify_app/auth/account.dart';
import 'package:jnify_app/core/config/app_config.dart';
import 'package:jnify_app/screens/home_shell.dart';
import 'package:jnify_app/screens/login_screen.dart';
import 'package:jnify_app/screens/me_screen.dart';
import 'package:jnify_app/screens/onboarding_screen.dart';
import 'package:jnify_app/screens/settings_screen.dart';

/// 纯 widget 冒烟测试：不触网（登录状态在 main() 里从安全存储读出，登录本身走系统浏览器，由真机验证）。
void main() {
  group('LoginScreen', () {
    testWidgets('只有一个「登录」按钮，没有邮箱密码表单', (tester) async {
      await tester.pumpWidget(const MaterialApp(home: LoginScreen()));

      expect(find.text('JellIt · Jennifer'), findsOneWidget);
      expect(find.widgetWithText(FilledButton, '登录'), findsOneWidget);
      expect(find.byType(TextField), findsNothing);
      expect(find.text('使用 CausallyID 账号，第一次用会自动创建'), findsOneWidget);
    });
  });

  group('OnboardingScreen', () {
    testWidgets('首屏使用 JellIt 品牌名', (tester) async {
      await tester.pumpWidget(
        MaterialApp(home: OnboardingScreen(onFinished: () {})),
      );

      expect(find.text('JellIt · Jennifer'), findsOneWidget);
    });
  });

  group('品牌与工程标识', () {
    test('iOS 显示名使用 JellIt，CFBundleName 保持 jnify_app', () {
      final plist = File('ios/Runner/Info.plist').readAsStringSync();
      expect(
        plist,
        contains('<key>CFBundleDisplayName</key>\n\t<string>JellIt</string>'),
      );
      expect(
        plist,
        contains('<key>CFBundleName</key>\n\t<string>jnify_app</string>'),
      );
    });

    test('Android App 名使用 JellIt', () {
      final strings = File(
        'android/app/src/main/res/values/strings.xml',
      ).readAsStringSync();
      expect(strings, contains('<string name="app_name">JellIt</string>'));
    });

    test('OIDC client ID 使用 jellit-app，scope 使用 jellit.items', () {
      expect(Account.clientId, 'jellit-app');
      expect(
        Account.scopes,
        containsAll(<String>['jellit.items.read', 'jellit.items.write']),
      );
    });

    test('Web 显示名使用 JellIt，不再是默认 Flutter 文案', () {
      final html = File('web/index.html').readAsStringSync();
      expect(html, contains('<title>JellIt</title>'));
      expect(
        html,
        contains('name="apple-mobile-web-app-title" content="JellIt"'),
      );
      expect(html, isNot(contains('A new Flutter project.')));

      final manifest = File('web/manifest.json').readAsStringSync();
      expect(manifest, contains('"name": "JellIt"'));
      expect(manifest, contains('"short_name": "JellIt"'));
      expect(manifest, isNot(contains('A new Flutter project.')));
    });

    test('pubspec 包名保持 jnify_app，描述使用 JellIt', () {
      final pubspec = File('pubspec.yaml').readAsStringSync();
      expect(pubspec, contains('name: jnify_app'));
      expect(pubspec, contains('description: "JellIt — 懂 P 人的 J 人助理'));
    });

    test('未来 GitHub Release 模板使用 JellIt', () {
      final workflow = File(
        '../.github/workflows/release-frontend.yml',
      ).readAsStringSync();
      expect(workflow, contains(r'name: JellIt ${{ github.ref_name }}'));
      expect(workflow, contains(r'## JellIt ${{ github.ref_name }}'));
      expect(workflow, isNot(contains(r'name: J-nify ${{ github.ref_name }}')));
    });
  });

  group('HomeShell', () {
    testWidgets('renders the three-tab bottom navigation bar', (tester) async {
      await tester.pumpWidget(const MaterialApp(home: HomeShell()));

      final navBar = find.byType(NavigationBar);
      expect(navBar, findsOneWidget);
      // 用 descendant 限定，避免与各页面的标题文案撞名。
      expect(
        find.descendant(of: navBar, matching: find.text('现在')),
        findsOneWidget,
      );
      expect(
        find.descendant(of: navBar, matching: find.text('全部')),
        findsOneWidget,
      );
      expect(
        find.descendant(of: navBar, matching: find.text('我的')),
        findsOneWidget,
      );
    });
  });

  group('MeScreen', () {
    testWidgets('renders the logout entry without network', (tester) async {
      // 纯渲染断言：不点按按钮，避免触发 signOut 网络调用。
      // initState 的 guardrails 请求在测试绑定下返回 mock 400 并被吞掉。
      // 真实使用中 MeScreen 位于 HomeShell 的 Scaffold body 内，测试同样
      // 包一层 Scaffold 以提供 ListTile 所需的 Material 祖先。
      await tester
          .pumpWidget(const MaterialApp(home: Scaffold(body: MeScreen())));
      await tester.pumpAndSettle();

      expect(find.text('退出登录'), findsOneWidget);
      // 资料卡 + 设置入口 + 可折叠区块（默认折叠）
      expect(find.byIcon(Icons.settings_outlined), findsOneWidget);
      expect(find.text('未设置昵称'), findsOneWidget);
      expect(find.byKey(const ValueKey('privacy')), findsOneWidget);
      expect(find.byKey(const ValueKey('about')), findsOneWidget);
    });

    testWidgets('隐私说明/关于 JellIt 默认折叠，点击后展开', (tester) async {
      tester.view.physicalSize = const Size(800, 1800);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      await tester
          .pumpWidget(const MaterialApp(home: Scaffold(body: MeScreen())));
      await tester.pumpAndSettle();

      // 折叠：正文不可见
      expect(find.textContaining('jell 表示事情与计划渐渐清晰、成形'), findsNothing);
      expect(find.textContaining('原始信号'), findsNothing);

      await tester.ensureVisible(find.text('关于 JellIt'));
      await tester.tap(find.text('关于 JellIt'));
      await tester.pumpAndSettle();
      expect(find.textContaining('jell 表示事情与计划渐渐清晰、成形'), findsOneWidget);
      expect(find.textContaining('只留在 JellIt'), findsOneWidget);
      expect(
        find.textContaining('JellIt 曾用名 J-nify；Jennifer 的名字与产品承诺保留。'),
        findsOneWidget,
      );
      expect(find.text(AppConfig.publicSiteUrl), findsOneWidget);

      await tester.ensureVisible(find.text('隐私说明'));
      await tester.tap(find.text('隐私说明'));
      await tester.pumpAndSettle();
      expect(find.textContaining('原始信号'), findsOneWidget);
      expect(find.textContaining('Cloudflare 的每用户 Durable Object'), findsOneWidget);
      expect(find.textContaining('只有 JellIt 后端能访问'), findsOneWidget);
      expect(find.textContaining('您授权 GleanIt 的运行时后'), findsOneWidget);
    });
  });

  group('SettingsScreen', () {
    testWidgets('删除确认文案使用 JellIt', (tester) async {
      await tester.pumpWidget(const MaterialApp(home: SettingsScreen()));
      await tester.pumpAndSettle();

      expect(find.text('永久删除在 JellIt 的全部事项与记录'), findsOneWidget);

      await tester.ensureVisible(find.text('删除我的数据'));
      await tester.tap(find.text('删除我的数据'));
      await tester.pumpAndSettle();

      expect(
        find.text('将永久删除您在 JellIt 的全部事项与记录，且无法恢复。请输入「删除」确认。'),
        findsOneWidget,
      );
    });
  });

  group('窄屏渲染', () {
    testWidgets('登录/引导/三个 Tab/设置与删除确认在 320×640 下不溢出', (tester) async {
      tester.view.physicalSize = const Size(320, 640);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      await tester.pumpWidget(const MaterialApp(home: LoginScreen()));
      expect(tester.takeException(), isNull);

      await tester.pumpWidget(
        MaterialApp(home: OnboardingScreen(onFinished: () {})),
      );
      expect(tester.takeException(), isNull);

      await tester.pumpWidget(const MaterialApp(home: HomeShell()));
      expect(tester.takeException(), isNull);

      await tester.tap(find.text('全部'));
      await tester.pump();
      expect(tester.takeException(), isNull);

      await tester.tap(find.text('我的'));
      await tester.pump();
      expect(tester.takeException(), isNull);

      await tester.pumpWidget(const MaterialApp(home: SettingsScreen()));
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.text('删除我的数据'));
      await tester.tap(find.text('删除我的数据'));
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
    });
  });
}
