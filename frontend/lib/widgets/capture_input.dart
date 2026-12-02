import 'package:flutter/material.dart';

typedef CaptureSubmit = void Function(String text, String category, DateTime? dueAt, int estMinutes);

const _categories = [
  ('life', '生活'),
  ('chore', '杂事'),
  ('bill', '账单'),
  ('return', '退货'),
  ('study', '作业'),
  ('social', '社交'),
];

const _dueOptions = [(null, '无期限'), (1, '明天'), (7, '一周'), (14, '两周')];
const _durationOptions = [(1, '30秒'), (5, '5分钟'), (15, '15分钟'), (30, '30分钟')];

/// 录入输入框（SPEC §4.3 Capture）：分类 chips + 可选期限 + 黑底「记下」按钮。
class CaptureInput extends StatefulWidget {
  const CaptureInput({super.key, required this.onSubmit});

  final CaptureSubmit onSubmit;

  @override
  State<CaptureInput> createState() => _CaptureInputState();
}

class _CaptureInputState extends State<CaptureInput> {
  final _controller = TextEditingController();
  String _category = 'life';
  int? _dueDays;
  int _estMinutes = 5;

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  void _submit() {
    final text = _controller.text.trim();
    if (text.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('一句话就够'), behavior: SnackBarBehavior.floating, duration: Duration(milliseconds: 1500)),
      );
      return;
    }
    final dueAt = _dueDays == null
        ? null
        : DateTime.now().add(Duration(days: _dueDays!));
    widget.onSubmit(text, _category, dueAt, _estMinutes);
    _controller.clear();
    setState(() => _dueDays = null);
  }

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Wrap(
          spacing: 6,
          children: [
            for (final (code, label) in _categories)
              ChoiceChip(
                label: Text(label),
                selected: _category == code,
                onSelected: (_) => setState(() => _category = code),
                visualDensity: VisualDensity.compact,
              ),
          ],
        ),
        const SizedBox(height: 8),
        Row(
          children: [
            Expanded(
              child: TextField(
                controller: _controller,
                onSubmitted: (_) => _submit(),
                decoration: InputDecoration(
                  hintText: '交给 Jennifer…',
                  filled: true,
                  fillColor: Theme.of(context).colorScheme.surfaceContainer,
                  contentPadding:
                      const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
                  border: OutlineInputBorder(
                    borderRadius: BorderRadius.circular(20),
                    borderSide: BorderSide.none,
                  ),
                ),
              ),
            ),
            const SizedBox(width: 8),
            FilledButton(
              style: FilledButton.styleFrom(
                minimumSize: const Size(72, 50),
              ),
              onPressed: _submit,
              child: const Text('记下'),
            ),
          ],
        ),
        const SizedBox(height: 8),
        Wrap(
          spacing: 6,
          children: [
            for (final (days, label) in _dueOptions)
              ChoiceChip(
                label: Text(label),
                selected: _dueDays == days,
                onSelected: (_) => setState(() => _dueDays = days),
                visualDensity: VisualDensity.compact,
            ),
          ],
        ),
        const SizedBox(height: 8),
        Wrap(
          spacing: 6,
          children: [
            for (final (minutes, label) in _durationOptions)
              ChoiceChip(
                label: Text(label),
                selected: _estMinutes == minutes,
                onSelected: (_) => setState(() => _estMinutes = minutes),
                visualDensity: VisualDensity.compact,
              ),
          ],
        ),
      ],
    );
  }
}
