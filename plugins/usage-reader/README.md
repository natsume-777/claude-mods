# usage-reader

Claude が 5 時間制限と週間制限の使用率を読むためのツール `usage` だけを足す、最小の mod です。
画面には何も出しません。クラウドのセッションやプロジェクトのスレッドで「週間制限を 10% 残す範囲で進めて」のように頼む使い方を想定しています。

`usage` は、そのセッションが最後に受け取った応答の値をそのまま返します。

```json
[{"kind":"five_hour","percentUsed":14,"resetsAt":"2026-12-27T10:40:00.000Z"},{"kind":"seven_day","percentUsed":76,"resetsAt":"2026-12-27T12:00:00.000Z"}]
```

値がないときは `No rate-limit figures in this session.` を返します。

クラウドで使うには、[claude.ai のプラグイン設定](https://claude.ai/customize/plugins)でこのリポジトリをマーケットプレイスとして追加し、usage-reader をオンにしてから、新しいセッションを始めます。
クラウドのセッションとプロジェクトのスレッドでの動作は未確認です。
