<div align="center">
  <img src="https://readme-typing-svg.demolab.com?font=Fira+Code&size=22&duration=1600&pause=500&color=2F81F7&center=true&vCenter=true&repeat=true&width=420&lines=Companion+Harness&v=3" alt="Typing animation: Companion Harness" />
</div>

# Companion Harness

**Companion Harness は、ローカル LLM を「交換可能なモデル」として扱い、会話・ツール実行・外部資料の参照・引用・実行状態を durable に管理するローカル AI ハーネスです。**

> **モデルは交換可能でよい。何を実行し、何を見て、何を信頼し、何を記録したかは Harness 側が所有する。**

ユーザーからは普通の会話として見える一方、裏側では RunEngine が実行ライフサイクルを所有し、すべての能力呼び出しを ToolBroker のポリシーと監査を通します。状態は SQLite に永続化され、プロセスやモデルが変わっても復元できます。

## 30 秒でわかる Companion Harness

- **実行状態はモデルの外にある** — Agent は交換可能な `RunStrategy` の一つ。Session / Turn / Run の状態機械と再開・キャンセル・冪等性は RunEngine が管理する。
- **モデルに直接能力を与えない** — ファイル・ネットワーク・カレンダー等へのアクセスは ToolBroker を必ず通す。既定 deny、明示スキーマ、予算・監査付き実行。
- **参照と引用の同一性を管理する** — 外部資料を CanonicalResource → ResourceSnapshot → SessionReference (`r1`, `r2`, …) として固定し、引用と回答の対応を記録する。
- **既定で閉じ、必要な機能だけ明示 opt-in** — loopback 限定、write action / Web / 学習 / AGORA は個別の設定と承認なしに有効にならない。モデル未設定時は偽回答せず fail-closed。
- **テストで挙動を担保する** — Vitest 315 テストファイル + Playwright 31 E2E ファイル。状態遷移・認可・再起動復元をテストで確認する。

## 何が違うか

```text
一般的なローカル LLM アプリ        Companion Harness
────────────────────────────      ─────────────────────────────────────
UI → LLM API → Answer             UI → Server → RunEngine → Agent
                                              ├─ ToolBroker（権限・監査）
                                              ├─ ModelGateway（provider 抽象）
                                              ├─ ReferenceManager（参照・引用）
                                              └─ SQLite（durable state）
```

- **状態の所有権**: 会話・実行・ツール呼び出し・モデル呼び出し・参照・引用を SQLite (WAL) に永続化。再起動後も同じ Turn を継続できる。
- **実行の境界**: Agent は Run を処理する戦略にすぎない。実行の開始・中断・終了・失敗の判定は RunEngine 側にある。
- **権限の境界**: モデル起因の能力呼び出しは ToolBroker が許可したものだけ。監査メタデータを残し、既定のログには本文・プロンプト・秘密を出さない。
- **モデルの交換可能性**: Ollama / OpenAI-compatible を ModelGateway の下に隠す。モデルを差し替えても会話と実行の記録は Harness に残る。

## 実装状況（2026-12 時点）

| 区分 | 範囲 | 根拠 |
| --- | --- | --- |
| **Implemented** | RunEngine / Session・Turn・Run / SQLite WAL / 冪等性 / restart recovery、ToolBroker、ReferenceManager（CanonicalResource・ResourceSnapshot・SessionReference・citation grant）、ModelGateway（Ollama / OpenAI-compatible）、Hono Server、Conversation UI + SSE、Markdown connector、MCP、読み取り専用 Calendar（opt-in）、private execution records、remote access（default-off） | `packages/kernel`、`packages/contracts`、`packages/model-local`、`apps/server`、各 `test/` |
| **Opt-in / 承認必須** | 書き込み Actions、Web ツール（明示承認）、会話学習、AGORA 参加、Calendar create、音声レイヤー、会話記憶（remind CLI）、remote 認証、自律系 supervisor / autonomy | `COMPANION_*_JSON` を明示設定した場合のみ有効。`docs/operations.md` |
| **Experimental** | autonomy / auto-dispatch、固定タスク比較 CLI、高度な UI / avatar / desktop 連携 | `apps/web`、`apps/desktop`、`apps/server/src/`、`docs/plan/` |
| **Non-goals** | Multi-user SaaS、分散実行、vector DB / semantic RAG、クラウド前提、自動外部書き込み | 本 README 下部 |

## 技術スタック

| 領域 | 技術 |
| --- | --- |
| 言語 / 実行 | TypeScript, Node.js 26 |
| パッケージ | pnpm workspace |
| HTTP | Hono |
| 検証 | Zod |
| 永続化 | SQLite (WAL), better-sqlite3, Drizzle |
| ローカル LLM | Ollama / OpenAI-compatible |
| 接続 | MCP SDK, Markdown, Google Calendar (read-only, opt-in), Web |
| UI | Svelte 5, Vite, three-vrm（avatar） |
| テスト | Vitest, Playwright |
| Lint / Format | Biome |

## 動かして確かめる

Requirements: Node.js `26.12.0`, pnpm `11.25.0`

```bash
git clone https://github.com/suiso11/companion_harness
cd companion_harness
pnpm install

pnpm typecheck
pnpm test          # Vitest
pnpm test:e2e      # Playwright
pnpm start         # http://127.0.0.1:3000
```

モデルは設定したときだけ有効になる。未設定でもサーバーは起動し、回答生成は fail-closed になる。

```bash
# 例: ローカルモデル（Ollama）
COMPANION_MODEL_JSON='{"adapter":"ollama","baseUrl":"http://127.0.0.1:11434","model":"llama3.1"}' pnpm start

# 例: OpenAI-compatible
COMPANION_MODEL_JSON='{"adapter":"openai-compatible","baseUrl":"http://127.0.0.1:8000","model":"local-model"}' pnpm start
```

## 設計の核

- **Conversation First**: ユーザーには会話として見せ、内部では Run / Tool / Reference / Citation を状態として管理する。
- **Default-deny**: ツール・接続・書き込みは明示設定と承認がない限り無効。サーバーは loopback 限定。
- **監査と秘密の分離**: 公開される監査メタデータと、明示 opt-in の private execution records を別管理にする。
- **壊れにくさを優先**: 失敗時に曖昧な成功を返さない。再起動・再試行・キャンセルを状態機械として扱う。

## ドキュメント

- [Operations / 環境変数・運用手順](docs/operations.md)
- [実装計画](docs/implementation_plan.md)
- [Google Calendar read-only 設計](docs/google_calendar_readonly_binding_design.md)
- [旧 README 全文（設計詳細・検証記録）](docs/README-full.md)

## ライセンス

リポジトリに LICENSE ファイルは置いていない。
