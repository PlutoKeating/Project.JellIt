import '../auth/account.dart';
import '../core/api/api_client.dart';
import '../models/item_commitment.dart';
import 'api_service.dart';
import 'local_mute_store.dart';
import 'local_window_engine.dart';
import 'metrics_reporter.dart';
import 'notifications_service.dart';
import 'signal_collectors.dart';

Map<String, RhythmPolicy> parseRhythmPolicies(Map<String, dynamic> data) {
  final policies = <String, RhythmPolicy>{};
  data.forEach((category, raw) {
    if (raw is! Map<String, dynamic>) return;
    final offsets = (raw['due_offsets'] as List<dynamic>? ?? const [])
        .whereType<Map<String, dynamic>>()
        .map((offset) => (offset['days_before'] as num?)?.toInt() ?? 0)
        .where((days) => days > 0)
        .toList();
    final cooldown = (raw['cooldown_hours'] as num?)?.toInt() ?? 72;
    policies[category] = RhythmPolicy(
      dueOffsets: offsets,
      cooldownHours: cooldown,
    );
  });
  return policies;
}

/// 执行层本地优先（F7/Q3 定案）：App 拉取事项 → 本地信号 → 本地窗口评估 → 本地通知。
class JenniferLocalEngine {
  JenniferLocalEngine._();

  static final JenniferLocalEngine instance = JenniferLocalEngine._();

  static const _active = {'parked', 'window_candidate', 'nudged'};

  /// 本地缓存 agent 写入的节奏策略（P2：本地引擎按类目消费，避免硬编码 72h）。
  Map<String, RhythmPolicy>? _rhythmCache;
  DateTime? _rhythmFetchedAt;

  Future<RhythmPolicy> _rhythmFor(String category) async {
    final now = DateTime.now();
    if (_rhythmCache == null ||
        now
                .difference(
                    _rhythmFetchedAt ?? DateTime.fromMillisecondsSinceEpoch(0))
                .inMinutes >
            15) {
      try {
        final data = await ApiService(ApiClient.instance).fetchRhythm();
        final map = parseRhythmPolicies(data);
        if (map.isNotEmpty) {
          _rhythmCache = map;
          _rhythmFetchedAt = now;
        }
      } catch (_) {
        // 拉取失败回退默认策略
      }
    }
    final cached = _rhythmCache?[category];
    return cached ?? const RhythmPolicy(dueOffsets: [], cooldownHours: 72);
  }

  Future<void> maybeNotify() async {
    var accountChanged = false;
    void invalidate() {
      accountChanged = true;
    }

    Account.instance.addListener(invalidate);
    try {
      final api = ApiService(ApiClient.instance);
      final items = await api.listItems();
      final active = items.where((i) => _active.contains(i.status)).toList();
      if (active.isEmpty) return;

      final muted = await LocalMuteStore.instance.mutedIds();
      final signalAge = Stopwatch()..start();
      final usage =
          await SignalCollectors.instance.usageStats(sinceMinutes: 60);
      final usageMinutes =
          (usage['totalForegroundMinutes'] as num?)?.toInt() ?? 0;
      final loc = await SignalCollectors.instance.locate();
      final sunny = loc != null
          ? await SignalCollectors.instance.isSunny(loc.lat, loc.lon)
          : false;
      const engine = LocalWindowEngine();

      final candidates = <({ItemCommitment item, LocalWindow window})>[];
      for (final item in active) {
        if (muted.contains(item.id)) continue;
        final w = engine.compute(
          category: item.category,
          dueAt: item.dueAt,
          sunny: sunny,
          usageMinutes: usageMinutes,
          rhythm: await _rhythmFor(item.category),
        );
        // 只对"真实理由"窗口打扰（B8：无信号不得编造理由）
        if (w.reasonCode != 'manual_window') {
          candidates.add((item: item, window: w));
        }
      }
      candidates.sort((a, b) => b.window.fitScore.compareTo(a.window.fitScore));
      if (candidates.isEmpty) return;
      // Permission dialogs must precede the short-lived claim.
      await NotificationsService.instance.init();
      for (final candidate in candidates) {
        if (accountChanged || signalAge.elapsed >= const Duration(minutes: 1)) {
          return;
        }
        final bestItem = candidate.item;
        final sent = await notifyIfClaimed(
          bestItem.id,
          claim: () => api.claimWindow(bestItem, candidate.window.reasonCode),
          muted: () async =>
              (await LocalMuteStore.instance.mutedIds())
                  .contains(bestItem.id) ||
              accountChanged,
          show: (title, body) => NotificationsService.instance
              .showWindowNotification(
                  title: title, body: body, itemId: bestItem.id),
        );
        if (!sent) continue;
        await MetricsReporter.instance.report(
            eventType: 'nudge_sent',
            itemId: bestItem.id,
            category: bestItem.category);
        break;
      }
    } catch (_) {
      // 本地评估失败不影响主流程
    } finally {
      Account.instance.removeListener(invalidate);
    }
  }

  /// 静默事项（"别再提"）：本地记录 + 同步后端 muted
  Future<void> mute(String itemId) async {
    await LocalMuteStore.instance.add(itemId);
    try {
      await ApiService(ApiClient.instance).patchItem(itemId, muted: true);
    } catch (_) {
      // 离线时静默失败，下次同步 muted 状态
    }
  }
}

/// No cached titles, replay queue or offline fallback at the OS notification boundary.
Future<bool> notifyIfClaimed(
  String id, {
  required Future<Map<String, dynamic>> Function() claim,
  required Future<bool> Function() muted,
  required Future<void> Function(String, String) show,
}) async {
  final age = Stopwatch()..start();
  final reply = await claim();
  final d = reply['delivery'];
  if (reply['schema_version'] != 'jellit.window.claim.v1' ||
      d is! Map ||
      d['item_id'] != id ||
      d['title'] is! String ||
      d['body'] is! String ||
      await muted() ||
      age.elapsed >= const Duration(seconds: 4)) {
    return false;
  }
  await show(d['title'] as String, d['body'] as String);
  return true;
}
