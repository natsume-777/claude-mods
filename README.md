# codingway-claude-mods

Claude Code の mod 集です。
このリポジトリ自体が plugin marketplace になっています。

## mod 一覧

| mod | 内容 |
| --- | --- |
| [usage-band](plugins/usage-band/README.md) | プロンプト入力欄の上に、コンテキストと 5 時間制限・週間制限の使用率を表示する。Claude がツールで同じ値を読める。使用率をファイルに記録することもできる |
| [usage-reader](plugins/usage-reader/README.md) | Claude が 5 時間制限と週間制限の使用率をツールで読めるようにするだけの最小版。画面には何も出さない |
| [ui-sampler](plugins/ui-sampler/README.md) | mod が描ける場所、呼べる API、受け取れる値を一通り試す見本。表示はすべて出どころの名前付き |
| [cache-timer](plugins/cache-timer/README.md) | プロンプトキャッシュが切れるまでの残り時間を、フッターのモデル名の左に表示する |
| [usage-ledger](plugins/usage-ledger/README.md) | このセッションのトークンが何に使われているかを表示し、新しいセッションにしたほうが安くなる時期を知らせる。集計はファイルに書き出して Claude と相談できる |
| [whiteboard](plugins/whiteboard/README.md) | Claude が書き込む作業ボード。手順・並行処理・リンクなど、チャットで流れてしまう情報をカードにして残す |
| [usage-audit](plugins/usage-audit/README.md) | 過去のセッションの記録から、利用枠を重くしている箇所を見つけ、節約の見込みが大きい順に改善策を提案する |

## インストール

Claude Code のプロンプトで、次の 3 つを順に実行します。

```text
/plugin marketplace add natsume-777/claude-mods
/plugin install usage-band@codingway-claude-mods
/reload-plugins
```

mod には、mod に対応した Claude Code が必要です。
各 mod の README に、動作を確認したバージョンを書いています。

## 注意

mod は Claude Code と同じ権限で、サンドボックスなしに手元のマシンで動きます。
インストールする前に、`plugins/` 以下のコードに目を通してください。

## ライセンス

[MIT](LICENSE)
