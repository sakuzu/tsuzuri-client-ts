# tsuzuri-client-ts の使い方

[English](usage.md)

クライアントを接続し、レコードを読み書きし、図形の点を動かし、編集を取り消し、オフラインの編集を残し、多くの
レコードを一度に取り込むまでを説明します。コードは上から順につながっていて、全体で Node 22 以上で動く 1 つの
プログラムです。レプリカ、バッチ、シリアル番号、シーケンサーが何かは、
[Tsuzuri の README](https://github.com/sakuzu/tsuzuri/blob/main/README.ja.md) にあります。

## レコードを記述する

schema は、レコードの種類、それぞれの種類を置ける所、フィールドに名前を付けます。次の schema は、フロアと、その
上の壁を持つ図面の物です。

```ts
import { readRows } from '@sakuzu/tabane';
import {
  type Batch,
  type BlockRows,
  type BlockStore,
  blockRowFields,
  Connection,
  checkSchema,
  createSocketTransport,
  type DocumentRecord,
  dimensionsOfPage,
  elementId,
  generateClientWriterId,
  isLive,
  keyBetween,
  type LocalBatchStore,
  MemoryLocalBatchStore,
  type Operation,
  orderedChildren,
  Replica,
  Presence,
  type RecordRun,
  type Reshown,
  readStoreBlock,
  recordId,
  rowKey,
  type Schema,
  shapeValue,
  TsuzuriError,
  UndoHistory,
  writeImportBlocks,
  writeStoreBlock,
} from '@sakuzu/tsuzuri-client';
import { MemorySequencer, MessageSequencer } from '@sakuzu/tsuzuri-client/testing';

const schema: Schema = checkSchema({
  name: 'example.plan',
  version: '1.0',
  coordinateSystem: 'plan',
  kinds: {
    floor: { parents: ['$root'], fields: { name: { type: 'string' } } },
    wall: {
      parents: ['floor'],
      bulk: true, // 数が多くなる種類
      fields: {
        outline: { type: 'object', merge: 'shape', points: 'points' }, // 1 点ずつマージします
        material: { type: 'string' },
        height: { type: 'number' },
      },
      columns: {
        // 壁をブロックの行として書く形。「多くのレコードを取り込む」を参照
        outline: { type: 'shape', field: 'outline' },
        material: { type: 'value', field: 'material' },
        height: { type: 'value', field: 'height' },
      },
    },
  },
});
```

`checkSchema` は、schema の形が正しくなければエラーを投げます。schema に書ける物は
[schema の仕様](https://github.com/sakuzu/tsuzuri/blob/main/spec/schema.md) (英語) にあります。1 つの
ドキュメントのクライアントは、どれも同じ schema を使います。schema を変える時は、
[版の決まり](https://github.com/sakuzu/tsuzuri/blob/main/spec/schema.md#14-versions) に従います。

## 接続する

変わった所はリスナーで知らされ、描き直すのは利用者のコードです。ここでは、表示するレコードの `Map` を、画面の
代わりにします。

```ts
function createScreen(replica: Replica) {
  const shown = new Map<string, DocumentRecord>(); // 実際には画面です
  const draw = (ids: Iterable<string>) => {
    for (const id of ids) {
      const record = replica.shown.getRecord(id);
      if (record && isLive(replica.shown, id)) shown.set(id, record);
      else shown.delete(id);
      draw(orderedChildren(replica.shown, id)); // 削除のバッチは、入れ物だけを名指します
    }
  };
  const drawRows = (rows: readonly RecordRun[] = []) => {
    // rows は、書き手の番号の範囲です。多くの id を短く伝えます
    for (const { writer, first, count } of rows)
      for (let i = 0; i < count; i++) draw([recordId(writer, first + i)]);
  };
  const drawReshown = (reshown?: Reshown) => {
    draw(reshown?.records ?? []);
    drawRows(reshown?.rows);
  };
  const drawAll = () => {
    shown.clear();
    draw(orderedChildren(replica.shown, null));
  };
  const drawBatch = ({ operations }: Batch) => {
    for (const operation of operations) {
      if ('id' in operation) draw([operation.id]);
      else if (operation.type === 'attach') drawRows([operation]);
      else if (operation.type === 'detach') {
        const rows = replica.shown.getBlock(operation.attach);
        if (rows) drawRows([rows]);
      } else drawAll(); // 多くのレコードへの操作などです。大きな文書では、操作が名指す物だけを描きます
    }
  };
  return { shown, draw, drawRows, drawReshown, drawBatch, drawAll };
}
```

`draw` は、レコードの下の物も全部たどります。入れ物を削除、復元、移動するバッチは入れ物だけを名指しますが、
中の物も一緒に消えたり現れたりするためです。表示するかどうかは `isLive` で分かります。そのレコードか、上の
どれかのレコードが削除されているか、取り込みが取り消されていると `false` です。

クライアントは、部品を組み合わせて作ります。`Replica` はドキュメントを、`UndoHistory` は取り消せるステップを、
`Presence` は今いる人を持ち、`Connection` は送受信をします。

```ts
interface ClientOptions {
  createSocket: ReturnType<MessageSequencer['socketOf']>; // 下の、サーバーの代わりの物にだけ使います
  localBatches?: LocalBatchStore; // 「オフラインで編集する」を参照
  adopted?: readonly Batch[];
  blocks?: BlockStore; // 「多くのレコードを取り込む」を参照
}

function createClient({ createSocket, ...options }: ClientOptions) {
  // 書き手の id はインスタンスごとに作ります。保存して使い回さないでください
  const writer = generateClientWriterId();
  const replica = new Replica({ schema, writer, ...(options.blocks && { blocks: options.blocks }) });
  const screen = createScreen(replica);
  const presence = new Presence({
    getConfirmedSerial: () => replica.confirmed.serial,
    getWriter: () => replica.writer,
  });
  const history = new UndoHistory(replica);
  const connection = new Connection({
    replica,
    document: 'b6f7c1d0-0000-4000-8000-000000000001',
    transport: createSocketTransport({ url: 'wss://sync.example.com', createSocket }),
    getCredential: () => 'a token of yours', // 接続のたびに呼ばれます
    presence, // 「今いる人を見せる」を参照
    capabilities: ['blocks', 'presence'],
    ...options,
  });
  connection.onReceived((received) => {
    history.receive(received);
    screen.draw(received.applied.touched);
    screen.drawRows(received.applied.rows);
    screen.drawReshown(received.reshown); // 待っている編集のうち、表示が変わる物
    if (received.own && received.applied.skipped) {
      // 全体が飛ばされました。利用者に知らせます。バッチは replica.failed に残っています
    }
  });
  connection.onRefusal((refusal) => {
    if (refusal.retryable || refusal.writer !== replica.writer) return;
    history.forgetBatch(refusal.batchNumber);
    screen.drawReshown(refusal.reshown);
    // ここで、編集が受け付けられなかった事を利用者に知らせます。バッチは replica.failed に
    // 残っています
  });
  connection.onAdoptedSettled(({ outcome, batch, reason }) => {
    // 閉じたインスタンスの編集です。「オフラインで編集する」を参照
    if (outcome === 'failed' || outcome === 'partial') console.warn(outcome, reason, batch);
  });
  connection.onReset(() => {
    screen.drawAll(); // ドキュメントをスナップショットから開きました
  });
  connection.onAlreadyConfirmed(({ reshown }) => {
    screen.drawReshown(reshown); // 待っていた編集が、そのスナップショットにもう入っていました
  });
  connection.onError((error, source) => console.error(source, error));

  // 新しいレコードの id は、書き手と、まだ使っていない番号です
  let lastNumber = 0;
  connection.onWriterChange((change) => {
    history.changeWriter(change);
    lastNumber = change.lastRecordNumber;
    // シリアル番号のない編集が作ったレコードの id が変わりました。持っている id を
    // change.recordIds で置き換えます。change.failed は利用者に知らせます
    screen.drawAll();
  });
  const takeNumbers = (count: number) => {
    lastNumber += count;
    return lastNumber - count + 1; // 最初の番号
  };
  const newId = () => recordId(replica.writer, takeNumbers(1));

  // 自分が書いた時は、どのリスナーも呼ばれません。ここで描き直し、送ります
  const write = <T>(change: () => T): T => {
    const before = new Set(replica.waiting);
    try {
      return change();
    } finally {
      // 大きな編集は、初めの方のバッチを作った後で投げる事があります。まだ送っていない編集の
      // 取り消しは、そのバッチを取り除きます
      const after = new Set(replica.waiting);
      for (const batch of before) if (!after.has(batch)) screen.drawBatch(batch);
      for (const batch of after) if (!before.has(batch)) screen.drawBatch(batch);
      connection.sendWaiting();
    }
  };
  const edit = (operations: Operation[], purpose = 'edit') =>
    write(() => history.edit(operations, purpose));
  const undo = () => write(() => history.undo());
  const redo = () => write(() => history.redo());
  return { replica, presence, connection, screen, takeNumbers, newId, edit, undo, redo };
}
```

これらのリスナーは、どのプログラムにも要ります。履歴は届いたバッチを追います。拒否された編集は、履歴からも
画面からも外します。書き手の id が使用中だという理由でバッチが断られると、接続は、まず同じ id で一度だけ
つなぎ直します。その id を持っているのは、たいてい、切れる前の自分の接続だからです。もう一度断られるか、ほかの接続に id を取られると、自動で
新しい id に変えます。この時、
シリアル番号をまだもらっていない編集が作ったレコードの id も変わります。新しいレコードの番号は、この時に渡される
番号から続けます。id がほかの書き手と重なったために変わった時は、取り消しのステップが失われます。

このパッケージにサーバーはありません。実際のプログラムでは、
[プロトコルのメッセージ](https://github.com/sakuzu/tsuzuri/blob/main/spec/protocol.md#11-connection) を
WebSocket で話すシーケンサーを自分で書きます ([サーバーを書く](server.ja.md))。ここでは、メモリーの中のシーケンサーを `createSocket` でつないで、
サーバーの代わりにします。サーバーがある時は、`createSocket` を渡しません。

```ts
const memory = new MemorySequencer({ schema });
const server = new MessageSequencer(memory);

const a = createClient({ createSocket: server.socketOf('user-a') });
const b = createClient({ createSocket: server.socketOf('user-b') });
a.connection.connect();
b.connection.connect();

// この文書だけの物。クライアントがサーバーの全部を持つまで待ちます
type Client = ReturnType<typeof createClient>;
const isSettled = ({ connection, replica }: Client) =>
  connection.status === 'online' &&
  replica.waiting.length === 0 &&
  replica.confirmed.serial === memory.log.length;
async function settled(...clients: Client[]) {
  while (!clients.every(isSettled)) await new Promise((resolve) => setTimeout(resolve, 1));
}

await settled(a, b);
console.log(a.connection.status); // 'online'
```

`connection.status` は `connecting`、`catchingUp`、`online`、`offline`、`closed` のどれかで、変化は
`subscribeStatus` で受け取ります。切れた接続は自動でつなぎ直します。待つ時間は最初が 1 秒で、続けて切れると
30 秒まで延びます。`connection.close()` は、次に `connect()` を呼ぶまで接続を閉じます。

描画するスレッドの負荷を減らすために、WebSocket を Worker に持たせ、受信したバイト列も Worker で読めます。
`createSocketTransport` の代わりに `createWorkerTransport` を使います。

```js
import { createWorkerTransport } from '@sakuzu/tsuzuri-client';

const transport = createWorkerTransport({
  url: 'wss://sync.example.com',
  worker: new Worker(new URL('@sakuzu/tsuzuri-client/socket-worker', import.meta.url), {
    type: 'module',
  }),
});
```

Worker のアドレスの書き方は、使うバンドラーによって変わります。

## 読み書きする

編集は操作のリストで、1 つのバッチになり、まとめて適用されます。書き手のレプリカには、すぐに反映されます。

```ts
const floor = a.newId();
const wall = a.newId();
a.edit([
  {
    type: 'create',
    id: floor,
    kind: 'floor',
    place: { parent: null, key: keyBetween(null, null) },
    fields: { name: 'Ground floor' },
  },
  {
    type: 'create',
    id: wall,
    kind: 'wall',
    place: { parent: floor, key: keyBetween(null, null) },
    fields: { outline: { points: [[0, 0], [4, 0], [4, 3]] }, material: 'brick' },
  },
]);
console.log(a.replica.shown.getRecord(wall)?.fields.get('material')); // 'brick'
console.log(b.replica.shown.getRecord(wall)); // undefined

await settled(a, b);
console.log(b.replica.shown.getRecord(wall)?.fields.get('material')); // 'brick'
console.log(b.screen.shown.has(wall)); // true
```

- 描画には `replica.shown` を使います。ドキュメントに、シリアル番号をまだもらっていない
  自分の編集を重ねた状態です。`replica.confirmed` は、シーケンサーが番号を付けたところまでのドキュメントです
- `shape` としてマージするフィールドは、`fields` ではなく `shapes` に、点の木として入ります。`shapeValue` で
  元の値に戻せます
- 削除したレコードも読めて、`deleted` が立っています。`orderedChildren` は、親の下のレコードの id を、
  削除した物も含めて順に返します。どれを表示するかは `isLive` で分かります

1 つの親の下のレコードは、キーで並びます。`keyBetween` は 2 つのキーの間のキーを作ります。`null` は端を表します。

```ts
const second = a.newId();
const keyOf = (id: string) => a.replica.shown.getRecord(id)?.place?.key ?? null;
a.edit([
  {
    type: 'create',
    id: second,
    kind: 'wall',
    place: { parent: floor, key: keyBetween(keyOf(wall), null) },
    fields: { material: 'wood' },
  },
]);
console.log(orderedChildren(a.replica.shown, floor).indexOf(second)); // 1

// 最初のレコードの前へ移します
a.edit([{ type: 'place', id: second, parent: floor, key: keyBetween(null, keyOf(wall)) }]);
console.log(orderedChildren(a.replica.shown, floor).indexOf(second)); // 0

a.edit([
  { type: 'set', id: wall, field: 'height', value: 2.4 },
  { type: 'set', id: second, field: 'height', value: 2.4 },
]);
```

バッチの全体が飛ばされる編集は、エラーを投げて、何も作りません。

```ts
try {
  a.edit([{ type: 'set', id: 'no-such-record', field: 'height', value: 3 }]);
} catch (error) {
  if (!(error instanceof TsuzuriError)) throw error;
  console.log(error.code); // 'skipped'
  console.log(error.details?.reason); // 'missing'
}
```

シーケンサーは、バッチの大きさに上限を付ける事があります。上限を超える編集は、いくつかのバッチに分かれますが、
取り消しでは 1 つのステップです。後のバッチを適用できない時も、その前のバッチは作られています。作られた
バッチに入った操作の数は、`details.made` で分かります。

## 図形の点を動かす

図形の点は、それぞれ id を持ちます。2 人の書き手が 1 つの図形の違う点を動かすと、両方の編集が残ります。

```ts
await settled(a, b);
const pointsOf = (client: Client) =>
  (client.replica.shown.getRecord(wall)?.shapes.get('outline')?.root.children ?? []).filter(
    (point) => !point.deleted,
  );
const movePoint = (client: Client, index: number, at: number[]) => {
  const element = pointsOf(client)[index]?.id;
  if (!element) throw new Error('no such point');
  client.edit([{ type: 'vertexMove', id: wall, field: 'outline', element, at }]);
};
movePoint(a, 0, [1, 1]);
movePoint(b, 2, [5, 3]);
await settled(a, b);

const outline = b.replica.shown.getRecord(wall)?.shapes.get('outline');
if (!outline) throw new Error('the wall has no outline');
console.log(JSON.stringify(shapeValue(outline))); // '{"points":[[1,1],[4,0],[5,3]]}'
```

点は `vertexInsert` で足し、`vertexDelete` で消します。新しい点の id は自分で付けます。書き手、その点を作る
バッチの番号、そのバッチの中でまだ使っていない番号から作ります。入れる所は、`after` か `before` で隣の点を
指します。

```ts
const corner = pointsOf(a)[1]?.id;
if (!corner) throw new Error('no such point');
const element = elementId(a.replica.writer, a.replica.nextBatchNumber, 0);
a.edit([
  { type: 'vertexInsert', id: wall, field: 'outline', after: corner, element, at: [4, 1] },
]);
console.log(pointsOf(a).length); // 4
a.edit([{ type: 'vertexDelete', id: wall, field: 'outline', element }]);
console.log(pointsOf(a).length); // 3
```

フィールド全体を `set` で書くと、どの点の id も新しく
なります。その間にほかの書き手が動かした点の編集は失われるので、変えた所だけを書いてください。消した点は、
フィールド全体を書き直すまで、`deleted` が立ったまま木に残ります。

## 編集を取り消す

```ts
const heightOf = (client: Client) => client.replica.shown.getRecord(wall)?.fields.get('height');
a.edit([{ type: 'set', id: wall, field: 'height', value: 3 }]);
b.edit([{ type: 'set', id: wall, field: 'material', value: 'stone' }]);
await settled(a, b);

a.undo();
await settled(a, b);
console.log(heightOf(b)); // 2.4
console.log(b.replica.shown.getRecord(wall)?.fields.get('material')); // 'stone'

a.redo();
console.log(heightOf(a)); // 3
```

取り消しは、その書き手の最後のステップを戻し、ほかの書き手がほかのフィールドに書いた物には触れません。
`createClient` の `undo` と `redo` は、履歴の同じ名前のメソッドを呼び、変わった所を描き直して送ります。履歴の
メソッドは、作ったバッチの番号を返します。まだ送っていないバッチを取り除いた時は `'dropped'`、書く物がなかった
時は `'unchanged'`、ステップがない時は null です。1 回のドラッグのように、ひと続きの編集を 1 つのステップにするには、
2 つ目から `history.edit(operations, 'edit', { join: true })` と書きます。ステップがあるかは `canUndo` と
`canRedo` で分かります。`UndoHistory` の `maxSteps` と `maxBytes` で、残す量を制限できます。

## オフラインで編集する

接続がなくても編集でき、次につながった時に送られます。その間にプログラムが閉じても編集を残すには、待っている
バッチのストアを `localBatches` に渡します。後で開いたインスタンスが、ストアに残っているバッチを `adopted` に
渡すと、接続がそれを送ります。

```ts
const stored = new MemoryLocalBatchStore(); // Web では openIndexedDBLocalBatchStore
const c = createClient({ createSocket: server.socketOf('user-a'), localBatches: stored });
c.connection.connect();
await settled(c);

c.connection.close(); // ネットワークが切れました
c.edit([{ type: 'set', id: wall, field: 'height', value: 3.5 }]);
console.log(heightOf(c)); // 3.5
console.log(c.replica.waiting.length); // 1

// ここでプログラムを閉じ、開き直します
const left = await stored.list();
const d = createClient({
  createSocket: server.socketOf('user-a'),
  localBatches: stored,
  adopted: left.waiting,
});
d.connection.connect();
await settled(d);
while (d.connection.adoptedWaitingCount > 0) await new Promise((resolve) => setTimeout(resolve, 1));
await settled(b, d);
console.log(heightOf(b)); // 3.5
```

引き取った編集は、すぐには表示されず、シーケンサーが受け付けてから表示されます。どの履歴にも入りません。
それぞれの結果は `onAdoptedSettled` で分かります。`accepted` でも、表示されない事があります。その間にほかの
書き手が削除した入れ物の下に作ったレコードは、ドキュメントには入りますが、`isLive` は `false` です。
失敗した物は、`replica.failed` ではなく、ストアの `failed` に入ります。

Web では、バッチを IndexedDB に残します。残ったバッチを送ってよいインスタンスは 1 つだけなので、先にロックを
取ります。ロックを取れなかったインスタンスは、ストアなしで動くか、`{ wait: true }` を渡してロックが空くのを
待ちます。ストアとロックの名前には、利用者も入れてください。ある利用者が残した編集を、別の利用者の編集として
送らないためです。

```js
import { acquireInstanceLock, openIndexedDBLocalBatchStore } from '@sakuzu/tsuzuri-client';

const name = `plan-${userId}-${documentId}`;
const lock = await acquireInstanceLock(name); // 別のインスタンスが持っていると null です
const localBatches = lock ? await openIndexedDBLocalBatchStore({ name }) : undefined;
const left = await localBatches?.list();

// ドキュメントを閉じる時に放します。同じページでまた開けるようにするためです
connection.close();
await lock?.release();
```

`left.waiting` は `adopted` に渡します。閉じたインスタンス 1 つが書き手 1 人に当たり、約 1,000 を超えると、
シーケンサーが接続を断る事があります。残りのバッチは、後の接続に渡してください。`left.failed` は、
受け付けられなかったバッチと、その理由です。利用者に見せて、済んだ物は `deleteFailed` で消してください。
ストアに入るのは、シリアル番号の付いていない編集と、失敗した編集だけで、ドキュメントは入りません。

## 今いる人を見せる

presence は、カーソルや選択のように、書き手が自分について見せる物です。ほかの人に渡されるだけで、保存は
されません。名前は自由に決められ、値には JSON の値を使えます。

```ts
const e = createClient({ createSocket: server.socketOf('user-e') });
const f = createClient({ createSocket: server.socketOf('user-f') });
f.presence.subscribe((writer, shown) => {
  // ここで書き手が見せる物を描きます。いなくなると null です
});
e.connection.connect();
f.connection.connect();
await settled(e, f);

e.presence.set({ state: { selection: [wall] } });
while (f.presence.listOthers().size === 0) await new Promise((resolve) => setTimeout(resolve, 1));
const shown = f.presence.listOthers().get(e.replica.writer);
console.log(JSON.stringify(shown?.state) === JSON.stringify({ selection: [wall] })); // true
```

値を `null` にすると、その名前を消します。`set` は呼ぶたびにメッセージを送るので、カーソルのように 1 秒に何度も
変わる物は、間隔を決めて呼んでください。

## 多くのレコードを取り込む

何千件ものレコードは、ブロックで取り込みます。ブロックは行のファイルで、ブロックのストアに置き、それを付ける
バッチを 1 つ送ります。行がいくら多くても、バッチは短いままです。

接続は、利用者が書く `BlockStore` にブロックを求めます。`BlockStore` は、サーバーが持つファイルを取得します。
ブロックのあるドキュメントでは、どのクライアントにもこれが要ります。ないと、ブロックを付けるバッチを適用
できません。上のクライアントは持っていないので、先に閉じます。ここでは、サーバーの代わりに `Map` を使います。

```ts
for (const client of [a, b, d, e, f]) client.connection.close();

const files = new Map<string, Uint8Array>(); // サーバーのブロックのストア。名前で引きます

function createBlockStore(): BlockStore {
  const rows = new Map<string, BlockRows>();
  const read = async (name: string) => {
    const file = files.get(name); // GET .../blocks/{name}
    if (!file) throw new Error(`no block ${name}`);
    return file;
  };
  const report = (error: unknown): never => {
    console.error(error); // 接続は呼び直すだけで、どこにも知らせません
    throw error;
  };
  return {
    getRows: (name) => rows.get(name),
    has: (name) => rows.has(name),
    load: async (names) => {
      const loadBlock = async (name: string) => {
        const { pages } = await readStoreBlock(await read(name));
        const fields = pages.flatMap((page) => {
          const dimensions = dimensionsOfPage(page);
          return readRows(page).map((row) =>
            // columns のある種類は、ここでは 1 つです。ブロックに種類は入っていないので、複数ある時は、
            // PUT の時に渡した種類をサーバーが保存し、ファイルと一緒に返すようにします
            blockRowFields(schema, 'wall', { ...row, ...(dimensions && { dimensions }) }),
          );
        });
        const getRow = (index: number) => {
          const row = fields[index];
          if (!row) throw new RangeError(`no row ${index} in the block ${name}`);
          return row;
        };
        rows.set(name, { count: fields.length, getRow });
      };
      for (const name of names) await loadBlock(name).catch(report);
    },
    // スナップショットのファイル。「大きなドキュメントを開く」を参照
    readFiles: async (names, take) => {
      for (const name of names) await take(name, await read(name).catch(report), []);
    },
  };
}
```

`load` や `readFiles` が失敗すると、接続は時間を置いて呼び直します。待つ時間は最初が 1 秒で、30 秒まで延び、
その間ドキュメントは先に進みません。この失敗はどのリスナーにも届かないので、上の例のように、ストアの中で
記録してください。

スナップショットのあるサーバーでは、ストアに `readFiles` が要ります。無いと、接続はスナップショットを開けません。
`onError` に、`code` が `environment` の `TsuzuriError` が一度だけ届き、`connect` を呼ぶまで、接続は `closed` の
ままになります。

このストアは、行ごとにオブジェクトを作ります。行がとても多いプログラムでは、列のまま持ち、`getRow` で求められた
行だけを作ってください。

取り込む側は、ブロックを書き、ファイルを置き、1 つの親の下に行を付けます。

```ts
const importerBlocks = createBlockStore();
const importer = createClient({
  createSocket: server.socketOf('user-a'),
  blocks: importerBlocks,
});
const reader = createClient({
  createSocket: server.socketOf('user-b'),
  blocks: createBlockStore(),
});
importer.connection.connect();
reader.connection.connect();
await settled(importer, reader);

const walls = Array.from({ length: 10_000 }, (_, i) => ({
  outline: { points: [[i, 0], [i, 3]] },
  material: i % 2 ? 'brick' : 'wood',
}));
const blocks = writeImportBlocks(schema, 'wall', walls);
for (const { name, block } of blocks) {
  files.set(name, await writeStoreBlock(block)); // バッチの前に PUT .../blocks/{name}
  await importerBlocks.load?.([name]);
}

// ここから先は await しません。待つ間に書き手の id が変わる事があるためです
const upper = importer.newId();
importer.edit([
  {
    type: 'create',
    id: upper,
    kind: 'floor',
    place: { parent: null, key: keyBetween(null, null) },
  },
]);
const state = importer.replica.shown;
const last = orderedChildren(state, upper).at(-1);
const key = keyBetween(last ? (state.getRecord(last)?.place?.key ?? null) : null, null);
const attaches = blocks.map(
  ({ name, count }, i): Operation => ({
    type: 'attach',
    block: name,
    kind: 'wall',
    writer: importer.replica.writer,
    first: importer.takeNumbers(count), // 行の id は、書き手のこの番号になります
    count,
    parent: upper,
    key: rowKey(key, i),
  }),
);
importer.edit(attaches, 'import');
await settled(importer, reader);
console.log(orderedChildren(reader.replica.shown, upper).length); // 10000
```

取り込んだ行は、ほかのレコードと同じです。id を使って、フィールドを書き、点を動かし、削除できます。取り消しは、
取り込みの全体を戻します。ブロックは 4 MiB で区切られ、schema に `columns` のある種類だけを入れられます。
ポリゴンのリングのように、列に
[`closedDepth`](https://github.com/sakuzu/tsuzuri/blob/main/spec/schema.md#15-blocks) がある時は、リングを
開いた形で渡します。GeoJSON のリングなら、最後の点を除きます。行を書く時に閉じられます。
行にできないレコードがあると、`writeImportBlocks` はエラーを投げ、その番号を `details.record` に入れます。

## 大きなドキュメントを開く

初めて接続したクライアントには、ドキュメントの全部のバッチが届きます。これを短くするために、サーバーが時々
[スナップショット](https://github.com/sakuzu/tsuzuri/blob/main/spec/protocol.md#131-snapshots) を書き、最新の
物の名前を welcome で伝えます。ブロックのストアに `readFiles` があると、接続はスナップショットからドキュメントを
開き、その後のバッチだけを受け取ります。開いた時は `onReset` で知らされるので、全部のレコードを描き直してください。

このパッケージは、スナップショットを読みますが、そのファイルは書きません。TypeScript でサーバーを書く時は、
レコードの行を作る `snapshotRow` と、スナップショットに入れるダイジェストを計算する `snapshotSummaryDigest` と
`blockSummaryDigest` を使えます。ブロックを並べるマニフェストは Tabane の物で (`writeManifest`)、入れる物は
[プロトコル](https://github.com/sakuzu/tsuzuri/blob/main/spec/protocol.md#131-snapshots) にあります。

状態は、`Replica` の既定と同じくメモリーに持ちます。メモリーを小さく保つために、接続は、バッチで変わった
レコードを、1 ページずつ列の形にまとめます。まとめるのは、最後のバッチから 1 秒後か、まとめていないレコードが
8,192 を超えた時です。この処理も、バッチの適用も、スナップショットのファイルを読む処理も、50 ms ごとに中断し、
ページの描画に順番を譲ります。同じスレッドで動く自分の処理も、`taskSlicer` でこの時間を分け合えます。処理の区切りで
`await taskSlicer.pause()` を呼ぶと、50 ms を使い切った時だけ待ちます。接続を使わずにバッチを適用するプログラムは、
`MemoryRulesState` の `foldRecords(schema)` を自分で呼びます。1 回で 1 ページをまとめるので、`false` が返るまで
繰り返してください。

ドキュメントを自分の表に持つプログラムは、接続に
`openDocument` を渡します。`openDocument` は、届いたスナップショットのブロックを受け取り、自分の状態を返します
([DocumentOpening][document-opening]、[RulesState][rules-state])。

## うまくいかない時

- このインスタンスの編集のうち、拒否されて送り直せない物と、ほかの人の編集のために全体が飛ばされた物は、表示する
  状態から消えます。理由と一緒に `replica.failed` に残るので、利用者に知らせたり、もう一度行えるようにしたりできます
- 1 つのバッチに収まらない大きな編集は、いくつかのバッチに分かれます。その一部だけが拒否された時は、残りが
  ドキュメントと履歴に残り、取り消すと残りが元に戻ります
- 操作が 1 つだけ飛ばされる事もあります。ほかの書き手が消したレコードの移動などです。操作ごとの結果は、
  `onReceived` の `applied.operations` にあります
- `onClosing` は、シーケンサーが接続を終えた理由を知らせます。権限がなくなった時のように `retryable` が
  `false` なら、`connect()` を呼ぶまで閉じたままです
- `connection.readOnly` が `true` なら、シーケンサーはこの利用者の編集を受け付けません
- `onError` は、資格情報と端末のストアの失敗、ソケットのアドレスを得られなかった事、ソケットを作れなかった
  事、スナップショットを開けなかった事を受け取ります。Worker の中でソケットを作れなかった事は届きません。
  ブロックのストアがファイルを取得できなかった事と、接続が切れた事も届きませんが、どちらも接続がやり直します。
  切れた事は `subscribeStatus` で分かります

パッケージ自身は、受け付けられない物を `TsuzuriError` で拒みます。理由は `code` にあります。

```ts
for (const client of [importer, reader]) client.connection.close();
```

## プログラムをテストする

`@sakuzu/tsuzuri-client/testing` には、メモリーの中のシーケンサーがあります。`MemoryClient` は、接続を使わない
クライアントです。テストが指示するまで何も送受信しないので、編集がどの順に出会うかをテストで選べます。例は
[README](../README.ja.md#最初のプログラム) にあります。

この文書がサーバーの代わりに使った `MessageSequencer` は、メモリーの中のソケットで、本物のメッセージを話します。
テスト専用で、権限を確かめず、何も保存せず、名前はマイナーバージョンで変わる事があります。

[document-opening]: https://sakuzu.github.io/tsuzuri-client-ts/interfaces/index.DocumentOpening.html
[rules-state]: https://sakuzu.github.io/tsuzuri-client-ts/interfaces/index.RulesState.html
