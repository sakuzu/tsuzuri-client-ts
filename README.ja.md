# tsuzuri-client-ts

[English](README.md)

[Tsuzuri](https://github.com/sakuzu/tsuzuri) の TypeScript のクライアントです。Tsuzuri は、1 つの
ドキュメントを、多くの書き手の間で同期するプロトコルです。このパッケージは、どの書き手の編集も同じ順に
適用し、自分の編集をすぐに見せ、編集を取り消し、接続がない間は編集をためておきます。Tsuzuri が何か、どんな
時にほかの物を使うかは、
[Tsuzuri の README](https://github.com/sakuzu/tsuzuri/blob/main/README.ja.md) にあります。

このパッケージはクライアントの側だけです。使うには、
[プロトコル](https://github.com/sakuzu/tsuzuri/blob/main/spec/protocol.md) を話すサーバーが要ります。
サーバーは自分で用意します。書き方と、Node で動く例が、[サーバーを書く](docs/server.ja.md) にあります。
テスト用と、試しに動かすための、メモリーの中のシーケンサーも付いています。

## インストール

```sh
npm install @sakuzu/tsuzuri-client @sakuzu/tabane
```

Node 22 以上と、Web のページとその Worker で、ES2022 の ES モジュールとして動きます。型も入っていて、
TypeScript の `DOM` のライブラリーが要ります。Node で例を動かす時は、`package.json` に `"type": "module"` と
書きます。
依存は 2 つです。[`@sakuzu/tabane`](https://github.com/sakuzu/tabane-ts) は、レコードの値に使います。
[`@hpcc-js/wasm-zstd`](https://github.com/hpcc-systems/hpcc-js-wasm) は、大きさが約 250 KB 増えます。

## 最初のプログラム

2 人の書き手が、メモリーの中のシーケンサーを通して、1 つのドキュメントを編集します。

```ts
import { generateClientWriterId, keyBetween, recordId, type Schema } from '@sakuzu/tsuzuri-client';
import { MemoryClient, MemorySequencer, syncClients } from '@sakuzu/tsuzuri-client/testing';

// レコードの種類、置ける所、フィールドに名前を付けます
const schema: Schema = {
  name: 'example.board',
  version: '1.0',
  kinds: {
    note: {
      parents: ['$root'],
      fields: { text: { type: 'string' }, color: { type: 'string' } },
    },
  },
};

const sequencer = new MemorySequencer({ schema });
const a = new MemoryClient(sequencer, { schema, writer: generateClientWriterId() });
const b = new MemoryClient(sequencer, { schema, writer: generateClientWriterId() });

// A がメモを作り、B に届きます
const note = recordId(a.replica.writer, 1);
a.edit([
  {
    type: 'create',
    id: note,
    kind: 'note',
    place: { parent: null, key: keyBetween(null, null) },
    fields: { text: 'Buy paint', color: 'yellow' },
  },
]);
syncClients(a, b);
console.log(b.getShownValue(note, 'text')); // 'Buy paint'

// 2 人が同時に編集します。自分の編集はすぐに見えます
a.edit([{ type: 'set', id: note, field: 'text', value: 'Buy blue paint' }]);
b.edit([{ type: 'set', id: note, field: 'color', value: 'blue' }]);
console.log(b.getShownValue(note, 'text')); // 'Buy paint'

// 両方の編集が残り、2 人とも同じドキュメントを持ちます
syncClients(a, b);
console.log(b.getShownValue(note, 'text')); // 'Buy blue paint'
console.log(a.getShownValue(note, 'color')); // 'blue'

// A が自分の編集を取り消します。B の編集は残ります
a.history.undo();
syncClients(a, b);
console.log(b.getShownValue(note, 'text')); // 'Buy paint'
console.log(b.getShownValue(note, 'color')); // 'blue'
```

実際のプログラムでは、`MemoryClient` と `syncClients` の代わりに、WebSocket の上の `Connection` を使います。
書き方は [tsuzuri-client-ts の使い方](docs/usage.ja.md#接続する) にあります。

## 文書

- [tsuzuri-client-ts の使い方](docs/usage.ja.md): 接続、読み書き、図形の点の移動、取り消し、オフライン、
  多くのレコードの取り込み
- [サーバーを書く](docs/server.ja.md): サーバーの側がする事と、出発点にできる例と、製品にする時に足す物
- [API のリファレンス](https://sakuzu.github.io/tsuzuri-client-ts/) (英語のみ)
- [Tsuzuri の解説](https://github.com/sakuzu/tsuzuri/blob/main/GUIDE.ja.md) と、
  [仕様](https://github.com/sakuzu/tsuzuri/blob/main/spec/protocol.md) (英語のみ)
- [拡張の書き方](docs/extensions.ja.md): プロトコルに自分の操作を足す方だけが読む文書です

## 入口

- `@sakuzu/tsuzuri-client`: クライアントの本体。レプリカ、履歴、接続、presence、送信を待つ編集のストア、
  取り込みのブロック
- `@sakuzu/tsuzuri-client/testing`: メモリーの中のシーケンサー
- `@sakuzu/tsuzuri-client/sequencer-check`: 自分で書いたサーバーを確かめる関数。コマンド
  `tsuzuri-check-sequencer` と同じ事をします ([試験する](docs/server.ja.md#試験する))
- `@sakuzu/tsuzuri-client/socket-worker`: WebSocket を持つ Worker のスクリプト
- `@sakuzu/tsuzuri-client/rules`: 拡張を書く方のための入口。マイナーバージョンで変わる事があります

## 制限

- ドキュメントはメモリーに持ちます。レコードは列の形で持ち、フィールドの付いた小さな図形 10 万件で約 20 MB です。
  パッケージが保存するのは、シリアル番号の
  付いていない編集と、失敗した編集だけです。保存先のストアは、プログラムが渡します
- 取り込みのブロックを書き、スナップショットのブロックを読みます。スナップショットを作るのは、サーバーの
  仕事です
- 取り消せるのは、そのインスタンスで行った編集です。履歴は保存しません
- プロトコルにも上限があり、シーケンサーは編集の大きさに上限を付ける事があります

## エラー

パッケージは、受け付けられない物を `TsuzuriError` で拒みます。理由は `code`、詳しい事は `details` に
あります。`skipped` を投げた編集は、何も変えていません。ただし、1 つのバッチに収まらない大きな編集は別です
([読み書きする](docs/usage.ja.md#読み書きする))。

## 版

パッケージの版は semantic versioning に従い、プロトコルの版とは別に付けます。変更は
[CHANGELOG.md](CHANGELOG.md) に書きます (英語のみ)。1.1.0 は Tsuzuri 1.1.0 を実装し、そのテストベクトルを
通します。`@sakuzu/tsuzuri-client/rules` と、`@sakuzu/tsuzuri-client/testing` のうち拡張のテストのための名前
(`MessageSequencer` など) は、この約束に入りません。使う時は、マイナーバージョンを 1 つに固定してください
(`~1.1.0`)。

## 開発

テストは、隣に clone した `../tsuzuri` と `../tabane` のテストベクトルを読みます。

```sh
npm install
npm run typecheck
npm run lint
npm test
npm run build
npm run check:documents
```

問題の報告は、[CONTRIBUTING.md](CONTRIBUTING.md) と [SECURITY.md](SECURITY.md) (英語のみ) を見てください。

## ライセンス

Copyright 2026 SAKAIDA Atsushi。ライセンスは Apache License 2.0 です ([LICENSE](LICENSE))。

`@hpcc-js/wasm-zstd` (Apache License 2.0) の WebAssembly は、zstd のライブラリー (BSD-3-Clause、
Copyright (c) Meta Platforms, Inc. and affiliates) を含みます。zstd の著作権表示は、`@hpcc-js/wasm-zstd` にも
このパッケージにも入っていません。このパッケージを入れた製品を配る時は、
[zstd の著作権表示](https://github.com/facebook/zstd/blob/dev/LICENSE) を、製品の著作権表示に加えてください。
