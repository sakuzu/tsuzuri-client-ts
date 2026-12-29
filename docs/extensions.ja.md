# 拡張の書き方

[English](extensions.md)

拡張は、製品に固有の操作など、一部の製品だけに要る物をプロトコルに足します。プロトコルをそのまま使う
プログラムには、この文書は要りません。拡張が足せる物は、プロトコルの
[22 章](https://github.com/sakuzu/tsuzuri/blob/main/spec/protocol.md#22-extensions) (英語) にあります。
どのレプリカもシーケンサーも同じ決め方をしなければならないので、拡張には自分の仕様書が要ります。

`@sakuzu/tsuzuri-client/rules` は、拡張を書く方のための入口です。名前はマイナーバージョンで変わる事があるので、
マイナーバージョンを 1 つに固定してください (`~1.0.0`)。

## 自分の操作を足す

次の操作は、数に値を足します。`set` では、2 人が 1 ずつ足すと、片方が失われます。

```ts
import {
  type Batch,
  checkSchema,
  type Extension,
  MemoryRulesState,
  type Operation,
  type SequencedBatch,
} from '@sakuzu/tsuzuri-client';
import {
  type AddedOperation,
  applyBatchWithRules,
  type BatchRules,
} from '@sakuzu/tsuzuri-client/rules';

const increase: AddedOperation = {
  apply(op, context) {
    const { id, field, by } = op;
    if (typeof id !== 'string' || typeof field !== 'string' || typeof by !== 'number') {
      return { skip: 'invalid' }; // バッチの全体を飛ばします
    }
    const record = context.state.getRecord(id);
    if (!record) return { skip: 'missing' };
    if (record.deleted) return { alone: 'notLive' }; // この操作だけを飛ばします
    const value = record.fields.get(field);
    const copy = context.writeWhole(id); // 変更してよい、このバッチのコピー
    copy.fields.set(field, (typeof value === 'number' ? value : 0) + by);
    copy.writes.set(field, context.revision); // フィールドを最後に書いた人
    return { status: 'applied' };
  },
};
const rules: BatchRules = { operations: new Map([['increase', increase]]) };
```

`applyBatchWithRules` は、`applyBatch` と同じようにバッチを適用し、自分の規則も使います。

```ts
const extension: Extension = {
  name: 'example.increase', // capability の名前で、schema に書く名前
  major: 1,
  operations: { increase: { ids: [['id', 'record']] } }, // id を持つメンバー
  memberNumbers: { by: 69 }, // 足すメンバーの、コンパクト形式での番号
};
const schema = checkSchema(
  {
    name: 'example.votes',
    version: '1.0',
    extensions: { 'example.increase': 1 }, // 拡張のないクライアントは、ドキュメントを開きません
    kinds: { item: { parents: ['$root'], fields: { votes: { type: 'number' } } } },
  },
  { extensions: [extension] },
);

const state = new MemoryRulesState();
const [a, b] = ['1AAAAAAAAAAAA', '1BBBBBBBBBBBB'];
const apply = (
  serial: number,
  writer: string,
  batchNumber: number,
  seen: number,
  operation: object,
) => {
  const operations = [operation as Operation];
  const batch: Batch = { writer, batchNumber, seen, purpose: 'edit', operations };
  const sequenced: SequencedBatch = { ...batch, serial };
  return applyBatchWithRules(state, sequenced, { schema }, rules);
};
const id = `${a}-1`;
apply(1, a, 1, 0, { type: 'create', id, kind: 'item', place: { parent: null, key: 'V' } });
apply(2, a, 2, 1, { type: 'increase', id, field: 'votes', by: 1 });
apply(3, b, 1, 1, { type: 'increase', id, field: 'votes', by: 1 }); // B は A の increase をまだ見ていません
console.log(state.getRecord(id)?.fields.get('votes')); // 2
```

操作が読んでよいのは、その前の状態、バッチ、schema だけです。時計、乱数、設定を読むと、レプリカの状態が
食い違います。

## 規則が決める事

`BatchRules` は、バッチごとに 1 つのオブジェクトです。足した操作のほかに、次の事を決めます。

- 操作の検査の前に決まる結果 (`settled`) と、後に決まる結果 (`afterChecks`)
- フィールドへの書き込みを有効にするか (`writes`)
- 書き込みが図形に入れる点 (`points`)
- `replace` が入れる物 (`replace`)
- バッチを適用し直すレコード (`only`) と、検査が通らない時にその操作だけを飛ばすか (`skipAlone`)
- バッチを丸ごと飛ばすかと、その理由 (`skipsWhole`)

バッチの中でただ 1 つの操作は、コンテキストの `giveUp` で、生きていないレコードの値を捨てる事もできます。
拡張がそこに渡した物 (少なくとも id) を、状態が `givenUp` に持ちます。その id へのプロトコルの操作の結果は、
生きていないレコードへの操作と同じになります。

規則を組み立てる部品も、この入口にあります。別の状態に重ねる状態 (`OverlayRulesState`)、前の値を記録する状態
(`RecordingState`)、レコードの集合 (`RecordSet`、`union`、`subtract` など) です。

## クライアントに渡す

- `checkSchema(schema, { extensions })` は、拡張が schema に足した物を確かめ、持っていない拡張が要る schema を
  拒みます。レプリカと接続は、返された schema から拡張を読みます
- メッセージを読むのは通信路なので、通信路にも拡張を `Extensions` のオブジェクトで渡します。
  `checkSchema` が返した schema を使って、
  `createSocketTransport({ url, extensions: extensionsOf(schema) })` と書きます。Worker では、
  `@sakuzu/tsuzuri-client/socket-worker` の代わりに、
  `startSocketWorker(self, { extensions: new Extensions([extension]) })` を呼ぶスクリプトを自分で書きます
- `useReplicaRules` は、レプリカに自分の規則を渡します。バッチを適用する前に呼びます。`ReplicaRules` は表示する
  状態も受け持つので、ほかのバッチが届いた時に、待っているバッチを適用し直します。`members` がバッチに
  足す物は、書き手が編集を始めた時に見ていた物で決められます。`view` がそれを覚え、`Replica.viewNow` が
  製品に渡し、製品が `write` に返します
- `useStepNaming` は、拡張が 1 つの操作でステップを名指して取り消す方法を、履歴に渡します
- 書いたバッチに印を付ける拡張は、`ExtensionMarks` の declaration merging で `WriteMark` に印を足します。操作の
  結果は、`ExtensionStatuses` の declaration merging で `OperationStatus` に足します。バッチを丸ごと飛ばす
  理由は、同じように `ExtensionReasons` に足します

## 自分のメッセージを使う

`Connection` は、プロトコルが拡張に任せている物を渡します。

- `sendMessage` はメッセージを送り、`onMessage` はプロトコルが使わない型のメッセージを受け取ります
- `onPassedBatches` は、もう持っているために適用しなかったバッチを受け取ります
- レプリカが何かを待っていてバッチでエラーを投げると、接続はそこで止まり、後のバッチを持っておきます。止まった事は
  `stall` と `subscribeStall` で分かり、`applyDue` で続けます
- `resetFrom` は、拡張が名指したスナップショットからドキュメントを開き直します
- `Replica.checkSnapshot` と `Replica.resetFromSnapshot` を上書きすると、拡張がスナップショットに足した物を
  読めます。値を手放した記録の id を持っておく拡張は、`Replica.givenUpOf` も上書きします。接続がメモリーに
  作る状態に、その id が入ります

この入口の `readStoreFile` は、ブロックのストアにある、行のブロックではないファイルを読みます。
