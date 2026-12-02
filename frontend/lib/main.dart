import 'dart:async';

import 'package:flutter/material.dart';

import 'auth/account.dart';
import 'auth/auth_gate.dart';
import 'core/config/app_config.dart';
import 'core/theme/app_theme.dart';
import 'services/jennifer_local_engine.dart';
import 'services/notifications_service.dart';

/// 全局 ScaffoldMessenger：供没有 BuildContext 的地方弹出提示。
final _rootMessengerKey = GlobalKey<ScaffoldMessengerState>();

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  // 配置（后端地址等）由 .env + dart-define 控制。
  await AppConfig.instance.load();
  // CausallyID 账号：读出上次保存的登录状态（不触网；令牌快过期时首个请求会静默刷新）
  await Account.instance.load();
  await Appearance.local.load();
  // 本地通知初始化 + 通知内「别再提」动作 → 本地静默 + 同步后端
  NotificationsService.instance.onMuteAction = (itemId) => JenniferLocalEngine.instance.mute(itemId);
  unawaited(NotificationsService.instance.init());
  runApp(const JnifyApp());
}

class JnifyApp extends StatelessWidget {
  const JnifyApp({super.key});

  @override
  Widget build(BuildContext context) {
    return ValueListenableBuilder<bool>(
      valueListenable: Appearance.local,
      builder: (context, morning, child) => MaterialApp(
        title: 'JellIt',
        debugShowCheckedModeBanner: false,
        scaffoldMessengerKey: _rootMessengerKey,
        theme: familyTheme(true),
        darkTheme: familyTheme(false),
        themeMode: morning ? ThemeMode.light : ThemeMode.dark,
        home: const AuthGate(),
      ),
    );
  }
}
