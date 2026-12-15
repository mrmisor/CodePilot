# CodePilot：第三方 MCP server 审批策略可配置（方案 B 实施手册）

- 目标仓库：`/home/xiaobing/workspace/CodePilot`
- 基线提交：`4ddcd1a0 chore(release): prepare v0.67.17 memory and chat fixes`
- 日期：2026-11-12
- 状态：**已实施（2026-11-12）**，实现与本文档的差异见文末「11. 实施记录」

## ⚠️ 执行前必读（2026-11-12 实施后补充）

本文档第 2–5 节的示例代码在本仓库**不能直接照抄**，以下三处会引入回归；实际实现已按修正版落地：

1. §3.4 的校验插入位置会让**所有**标量设置（`locale` / `theme_mode` /
   `default_panel` / `agent_runtime`）因 "必须是合法 JSON" 被 422 拒绝。
   校验必须先判断 `key === 'mcp_server_allowlist'` 再解析。
2. §2.3 的 `codexElicitationPolicy` 对**内置服务也读 DB**；`getSetting` 在
   DB 启动被阻断时抛错，会把内置服务的 "拒绝" 变成 RPC 错误。
   必须先 `getBuiltinMcpServer` 短路，且读取失败降级为空名单。
3. §1 的 `mcp_server_denylist` 没有任何写入入口（UI 只写 allowlist），
   是"配了也永不生效"的死配置；实际实现未引入。

**另一处事实修正**：§7 说两个 `handleCodexMcpElicitationApproval` 用例失败是
"没有 `~/.codepilot/codepilot.db` 的既有问题"。真实原因是 `better-sqlite3`
原生模块 ABI 与当前 Node 不匹配（`NODE_MODULE_VERSION 143` vs `137`）；
该用例在固化 DB 环境下原本是绿的，不要把它当作"可忽略的既有失败"。

---

## 0. 背景与结论

Codex runtime 在 `approvalPolicy: on-request` 下，把每次 MCP 工具调用作为
`mcpServer/elicitation/request` 发给客户端审批。CodePilot 用
`codexElicitationPolicy(serverName)` 分类：

```ts
// src/lib/codex/mcp-elicitation.ts:43-47（改动前）
export function codexElicitationPolicy(serverName) {
  if (!serverName) return 'decline';
  const entry = getBuiltinMcpServer(serverName);
  return entry ? entry.elicitationPolicy : 'decline';   // 未知 → 静默拒绝
}
```

`CODEX_BUILTIN_MCP_SERVERS`（`src/lib/codex/builtin-mcp-servers.ts:67`）是源码常量，
只有 8 个 CodePilot 自带服务。用户在 `~/.codex/config.toml` 里自配的 `workpanel`
等第三方 server 全部命中 `decline`，Codex 把它呈现为
`user rejected MCP tool call` —— 与真实用户拒绝无法区分。

**方案 B**：把"是否信任某个第三方 server"变成设置项，默认仍为 `decline`（升级不改变
任何现有安全姿态）。内置服务的策略**不可被覆盖**，防止用户把 `codepilot_tasks`
改成 auto_accept 绕过它自身的 user_approval 设计。

### 与方案 A 的区别

| | A：未知 → user_approval | B：可配置名单（本方案） |
|---|---|---|
| 默认行为 | 放宽（每次弹卡） | 不变（仍 decline） |
| 可用性 | 每次 MCP 调用弹一张卡 | 配置一次，按策略执行 |
| 安全性 | 中（人必须点） | 高（默认拒绝，显式授权） |

---

## 1. 设置项

存储位置：`codepilot.db` 的 `settings` 表（key-value），经 `lib/db.ts` 的
`getSetting` / `setSetting` 读写。**不要**用 `~/.claude/settings.json`
（那是 `src/app/api/settings/route.ts` 管的两一套存储，runtime 读不到）。

| key | 值 | 示例 |
|---|---|---|
| `mcp_server_allowlist` | JSON 对象，值只能是 `auto_accept` / `user_approval` | `{"workpanel":"user_approval","chrome-devtools":"auto_accept"}` |
| `mcp_server_denylist` | JSON 字符串数组 | `["sketchy-server"]` |

### 判定优先级（`resolveMcpElicitationPolicy`）

1. `serverName` 为空 → `decline`
2. 是 CodePilot 内置 server → 用内置 `elicitationPolicy`（**不可覆盖**）
3. 在 `denylist` → `decline`
4. 在 `allowlist` → 该值
5. 其他 → `decline`

任何解析失败都按"未配置"处理，**绝不因配置错误而放行**。

---

## 2. 改动一：策略纯函数

**文件**：`src/lib/codex/mcp-elicitation.ts`

### 2.1 替换文件头注释（第 1-18 行）

定位锚点：文件开头的块注释，含 `auto_accept` / `user_approval` / `decline` 三行说明。

替换为：

```ts
/**
 * Codex MCP elicitation policy + approval — Phase 8 (Phase 5 root-cause + #31).
 *
 * Under `approvalPolicy: on-request`, Codex sends an MCP tool-call APPROVAL
 * to the client as a `mcpServer/elicitation/request` (server→client). How we
 * answer depends on the originating server:
 *
 *   - CodePilot built-ins (`builtin-mcp-servers.ts`) use their declared
 *     `elicitationPolicy` and cannot be overridden by user settings.
 *   - Third-party servers (anything the user configured in their own
 *     `config.toml`) are resolved from the `mcp_server_allowlist` /
 *     `mcp_server_denylist` settings.
 *   - Anything unconfigured declines. This is the default: an upgrade must
 *     never widen what a third-party server may do without the user saying so.
 *
 * Resolution order lives in `resolveMcpElicitationPolicy` and is unit-tested.
 */
```

### 2.2 补一个 import

定位锚点：`import { createPermissionRequest, getPermissionRequest } from '@/lib/db';`（第 21 行）

改为：

```ts
import { createPermissionRequest, getPermissionRequest, getSetting } from '@/lib/db';
```

> **实际只改这一行**（第 21 行），把 `getSetting` 并入既有的 db import：
> ```ts
> import { createPermissionRequest, getPermissionRequest, getSetting } from '@/lib/db';
> ```
> 不要再新增一条 `import ... from '@/lib/db'`，否则 ESLint / TS 会报重复导入。

### 2.3 替换 `codexElicitationPolicy`

定位锚点：第 41-47 行的函数定义（含 `declines (the safe default` 注释）。

整体替换为：

```ts
/** Settings keys. Values are JSON strings; see the module doc. */
const ALLOWLIST_KEY = 'mcp_server_allowlist';
const DENYLIST_KEY = 'mcp_server_denylist';

export interface McpPolicyConfig {
  allowlist: Record<string, ElicitationPolicy>;
  denylist: readonly string[];
}

const POLICY_VALUES: readonly ElicitationPolicy[] = ['auto_accept', 'user_approval'];

/**
 * Parse the persisted allow/deny lists. A malformed value is treated as
 * "not configured" — configuration errors must never widen access, and they
 * must never break the approval path.
 */
export function readMcpPolicyConfig(
  read: (key: string) => string | undefined = getSetting,
): McpPolicyConfig {
  const allowlist: Record<string, ElicitationPolicy> = {};
  const denylist: string[] = [];

  const rawAllow = read(ALLOWLIST_KEY);
  if (rawAllow) {
    try {
      const parsed: unknown = JSON.parse(rawAllow);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [name, value] of Object.entries(parsed)) {
          if (typeof name !== 'string' || !name.trim()) continue;
          if (typeof value === 'string' && (POLICY_VALUES as readonly string[]).includes(value)) {
            allowlist[name.trim()] = value as ElicitationPolicy;
          }
        }
      }
    } catch {
      // Malformed allowlist → empty. Never fail open.
    }
  }

  const rawDeny = read(DENYLIST_KEY);
  if (rawDeny) {
    try {
      const parsed: unknown = JSON.parse(rawDeny);
      if (Array.isArray(parsed)) {
        for (const name of parsed) {
          if (typeof name === 'string' && name.trim()) denylist.push(name.trim());
        }
      }
    } catch {
      // Malformed denylist → ignored. Denylist only ever removes access.
    }
  }

  return { allowlist, denylist };
}

/**
 * Pure decision function — no DB access, so tests can pin every branch.
 *
 * Precedence: built-in > denylist > allowlist > decline.
 * Built-ins win deliberately: a user editing `codepilot_tasks` to
 * `auto_accept` must not silently disable the approval gate that server was
 * designed with.
 */
export function resolveMcpElicitationPolicy(
  serverName: string | null | undefined,
  config: McpPolicyConfig,
): CodexElicitationDecision {
  const name = serverName?.trim();
  if (!name) return 'decline';

  const builtin = getBuiltinMcpServer(name);
  if (builtin) return builtin.elicitationPolicy;

  if (config.denylist.includes(name)) return 'decline';
  return config.allowlist[name] ?? 'decline';
}

/**
 * Classify how to answer an elicitation by its originating MCP server name.
 * Reads the allow/deny settings on every call — the lists are tiny, and a
 * stale cache here would mean a revoked server keeps acting.
 */
export function codexElicitationPolicy(
  serverName: string | null | undefined,
): CodexElicitationDecision {
  return resolveMcpElicitationPolicy(serverName, readMcpPolicyConfig());
}
```

---

## 3. 改动二：设置 API 白名单与校验

**文件**：`src/app/api/settings/app/route.ts`

### 3.1 `ALLOWED_KEYS` 追加两项

定位锚点：`'dangerously_skip_permissions',` 那一行。

在其后插入：

```ts
  'mcp_server_allowlist',
  'mcp_server_denylist',
```

### 3.2 新增校验函数

定位锚点：`export async function GET()` 之前。

插入：

```ts
const MCP_SERVER_NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const MCP_POLICY_VALUES = ['auto_accept', 'user_approval'] as const;

/**
 * Validate a settings value before persisting. Returns an error string, or
 * null when the value is acceptable. Built-in server names are rejected:
 * their elicitation policy is a product decision, not a user preference.
 */
function validateMcpPolicySetting(key: string, raw: string): string | null {
  if (!raw) return null; // empty = clear the setting

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return `${key} 必须是合法 JSON`;
  }

  if (key === 'mcp_server_allowlist') {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return 'mcp_server_allowlist 必须是 JSON 对象';
    }
    for (const [name, policy] of Object.entries(parsed as Record<string, unknown>)) {
      if (!MCP_SERVER_NAME.test(name)) {
        return `服务名不合法：${name}`;
      }
      if (typeof policy !== 'string' || !MCP_POLICY_VALUES.includes(policy as never)) {
        return `${name} 的策略只能是 auto_accept 或 user_approval`;
      }
      if (getBuiltinMcpServer(name)) {
        return `${name} 是内置服务，策略不可覆盖`;
      }
    }
    return null;
  }

  if (key === 'mcp_server_denylist') {
    if (!Array.isArray(parsed)) return 'mcp_server_denylist 必须是 JSON 数组';
    for (const name of parsed) {
      if (typeof name !== 'string' || !MCP_SERVER_NAME.test(name)) {
        return `服务名不合法：${String(name)}`;
      }
    }
    return null;
  }

  return null;
}
```

### 3.3 新增 import

定位锚点：`import { getSetting, setSetting } from '@/lib/db';`

追加一行：

```ts
import { getBuiltinMcpServer } from '@/lib/codex/builtin-mcp-servers';
```

### 3.4 PUT 里调用校验

定位锚点：`for (const [key, value] of Object.entries(settings)) {` 循环内部，
`const strValue = String(value ?? '').trim();` 之后。

插入：

```ts
      const invalid = validateMcpPolicySetting(key, strValue);
      if (invalid) {
        return NextResponse.json({ error: invalid }, { status: 422 });
      }
```

---

## 4. 改动三：设置页 UI

**文件**：`src/components/settings/GeneralSection.tsx`

### 4.1 新增 state

定位锚点：`const [defaultPanel, setDefaultPanel] = useState('file_tree');`

其后插入：

```tsx
  const [mcpPolicy, setMcpPolicy] = useState('');
  const [mcpPolicySaving, setMcpPolicySaving] = useState(false);
  const [mcpPolicyStatus, setMcpPolicyStatus] = useState<'idle' | 'saved' | 'error'>('idle');
  const [mcpPolicyError, setMcpPolicyError] = useState('');
```

### 4.2 读取时回填

定位锚点：`setDefaultPanel(appSettings.default_panel || 'file_tree');`

其后插入：

```tsx
        // Allowlist JSON → compact "name=ask, name2=allow" for editing.
        try {
          const raw = appSettings.mcp_server_allowlist;
          const obj = raw ? JSON.parse(raw) : {};
          const parts = Object.entries(obj as Record<string, string>).map(
            ([name, policy]) => `${name}=${policy === 'auto_accept' ? 'allow' : 'ask'}`,
          );
          setMcpPolicy(parts.join(', '));
        } catch {
          setMcpPolicy('');
        }
```

### 4.3 新增保存函数

定位锚点：`const handleDefaultPanelChange` 函数之后（或 `saveSkipPermissions` 之后）。

插入：

```tsx
  const saveMcpPolicy = async () => {
    setMcpPolicySaving(true);
    setMcpPolicyStatus('idle');
    setMcpPolicyError('');

    // "name=ask|allow" entries → { name: 'user_approval' | 'auto_accept' }
    const allowlist: Record<string, string> = {};
    for (const chunk of mcpPolicy.split(',')) {
      const entry = chunk.trim();
      if (!entry) continue;
      const [name, mode] = entry.split('=').map((v) => v.trim());
      if (!name || !mode) {
        setMcpPolicyStatus('error');
        setMcpPolicyError(`无法解析：${entry}（格式 name=ask 或 name=allow）`);
        setMcpPolicySaving(false);
        return;
      }
      if (mode !== 'ask' && mode !== 'allow') {
        setMcpPolicyStatus('error');
        setMcpPolicyError(`${name} 的模式只能是 ask 或 allow`);
        setMcpPolicySaving(false);
        return;
      }
      allowlist[name] = mode === 'allow' ? 'auto_accept' : 'user_approval';
    }

    try {
      const res = await fetch('/api/settings/app', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: { mcp_server_allowlist: JSON.stringify(allowlist) },
        }),
      });
      if (res.ok) {
        setMcpPolicyStatus('saved');
      } else {
        const data = await res.json().catch(() => ({}));
        setMcpPolicyStatus('error');
        setMcpPolicyError(data.error || '保存失败');
      }
    } catch {
      setMcpPolicyStatus('error');
      setMcpPolicyError('保存失败');
    } finally {
      setMcpPolicySaving(false);
    }
  };
```

### 4.4 新增 UI 行

定位锚点：`{/* Error Reporting — last row, before the warning dialog */}` 之前。

插入：

```tsx
        {/* Third-party MCP servers — approval policy */}
        <FieldRow
          label={t('settings.mcpPolicyTitle')}
          description={t('settings.mcpPolicyDesc')}
          separator
        >
          <div className="flex items-center gap-2">
            <input
              className="w-[260px] rounded-md border border-border bg-background px-2 py-1 text-xs font-mono"
              placeholder={t('settings.mcpPolicyPlaceholder')}
              value={mcpPolicy}
              onChange={(e) => {
                setMcpPolicy(e.target.value);
                setMcpPolicyStatus('idle');
              }}
              disabled={mcpPolicySaving}
            />
            <button
              type="button"
              className="rounded-md border border-border px-2 py-1 text-xs hover:bg-muted"
              onClick={saveMcpPolicy}
              disabled={mcpPolicySaving}
            >
              {t('settings.save')}
            </button>
          </div>
        </FieldRow>
        {mcpPolicyStatus === 'error' && (
          <StatusBanner variant="warning">{mcpPolicyError}</StatusBanner>
        )}
        {mcpPolicyStatus === 'saved' && (
          <StatusBanner variant="success">{t('settings.mcpPolicySaved')}</StatusBanner>
        )}
```

> 已核实 `StatusBanner` 的 `variant` 联合类型为
> `"success" | "warning" | "error" | "info"`（`src/components/patterns/StatusBanner.tsx:12`），
> 直接用 `success` 即可。

---

## 5. 改动四：i18n

**文件**：`src/i18n/en.ts`

在 `'settings.autoApproveTrustWarning'` 之后插入：

```ts
  'settings.mcpPolicyTitle': 'Third-party MCP servers',
  'settings.mcpPolicyDesc': 'Approval policy for MCP servers you configured yourself. Built-in CodePilot servers are fixed. Format: name=ask, name=allow. Unlisted servers are denied.',
  'settings.mcpPolicyPlaceholder': 'workpanel=ask, chrome-devtools=allow',
  'settings.mcpPolicySaved': 'MCP policy saved.',
  'settings.save': 'Save',
```

**文件**：`src/i18n/zh.ts`

在 `'settings.autoApproveTrustWarning'` 之后插入：

```ts
  'settings.mcpPolicyTitle': '第三方 MCP 服务',
  'settings.mcpPolicyDesc': '为你在 config.toml 里自配的 MCP 服务指定审批策略；CodePilot 内置服务的策略固定，不可修改。格式：name=ask, name=allow。未列出的服务一律拒绝。',
  'settings.mcpPolicyPlaceholder': 'workpanel=ask, chrome-devtools=allow',
  'settings.mcpPolicySaved': 'MCP 策略已保存。',
  'settings.save': '保存',
```

> **硬约束**：`en.ts` 以 `as const` 结尾，`TranslationKey = keyof typeof en`；
> `zh.ts` 的类型是 `Record<TranslationKey, string>`。因此
> **en 里新增的每个键，zh 必须同时加**，否则 `npm run typecheck` 直接失败。
>
> 已确认 `settings.save` 在两个文件里都不存在，可以安全新增。

---

## 6. 改动五：测试

**文件**：`src/__tests__/unit/codex-mcp-events.test.ts`

### 6.1 更新 import

定位锚点：`codexElicitationPolicy,`（从 `../../lib/codex/mcp-elicitation` 导入）。

改为：

```ts
  codexElicitationPolicy,
  resolveMcpElicitationPolicy,
  readMcpPolicyConfig,
```

### 6.2 替换分类测试

定位锚点：`it('unknown server / null / undefined → decline (never blanket-accept)', ...)`

整体替换为：

```ts
  it('unconfigured third-party servers → decline (upgrade never widens access)', () => {
    const empty = { allowlist: {}, denylist: [] };
    for (const s of ['user_weather', 'chrome-devtools', 'workpanel']) {
      assert.equal(resolveMcpElicitationPolicy(s, empty), 'decline', `${s} must decline when unconfigured`);
    }
    assert.equal(resolveMcpElicitationPolicy(null, empty), 'decline');
    assert.equal(resolveMcpElicitationPolicy(undefined, empty), 'decline');
  });

  it('allowlist grants exactly the configured policy', () => {
    const cfg = { allowlist: { workpanel: 'user_approval' as const }, denylist: [] };
    assert.equal(resolveMcpElicitationPolicy('workpanel', cfg), 'user_approval');
    const auto = { allowlist: { 'chrome-devtools': 'auto_accept' as const }, denylist: [] };
    assert.equal(resolveMcpElicitationPolicy('chrome-devtools', auto), 'auto_accept');
  });

  it('denylist beats allowlist', () => {
    const cfg = { allowlist: { workpanel: 'auto_accept' as const }, denylist: ['workpanel'] };
    assert.equal(resolveMcpElicitationPolicy('workpanel', cfg), 'decline');
  });

  it('built-ins cannot be overridden by the allowlist', () => {
    const cfg = { allowlist: { codepilot_tasks: 'auto_accept' as const }, denylist: [] };
    assert.equal(resolveMcpElicitationPolicy('codepilot_tasks', cfg), 'user_approval');
    const cfg2 = { allowlist: { codepilot_memory: 'user_approval' as const }, denylist: [] };
    assert.equal(resolveMcpElicitationPolicy('codepilot_memory', cfg2), 'auto_accept');
  });

  it('malformed settings degrade to "not configured", never fail open', () => {
    const store: Record<string, string> = {
      mcp_server_allowlist: '{not json',
      mcp_server_denylist: 'also not json',
    };
    const cfg = readMcpPolicyConfig((k) => store[k]);
    assert.deepEqual(cfg.allowlist, {});
    assert.deepEqual(cfg.denylist, []);
    assert.equal(resolveMcpElicitationPolicy('workpanel', cfg), 'decline');
  });

  it('readMcpPolicyConfig ignores unknown policy values', () => {
    const store: Record<string, string> = {
      mcp_server_allowlist: JSON.stringify({ workpanel: 'always_yes', ok: 'user_approval' }),
    };
    const cfg = readMcpPolicyConfig((k) => store[k]);
    assert.equal(cfg.allowlist.workpanel, undefined);
    assert.equal(cfg.allowlist.ok, 'user_approval');
  });
```

---

## 7. 执行与验证

```bash
cd /home/xiaobing/workspace/CodePilot

# 环境里有 nvm 但 PATH 未包含 node
export PATH="$HOME/.nvm/versions/node/v24.16.0/bin:$PATH"

# 1. 类型检查
npm run typecheck

# 2. 目标单测（不需要数据库的纯函数部分应全绿）
npx tsx --test src/__tests__/unit/codex-mcp-events.test.ts

# 3. 全量单测
npm run test:unit
```

> 基线提醒：`handleCodexMcpElicitationApproval` 的两个用例在没有
> `~/.codepilot/codepilot.db` 的环境里会因 `CODEPILOT_DB_STARTUP_BLOCKED` 失败，
> 这是既有问题，与本次改动无关。其余用例必须全绿。

### 手工验收

1. 打开 设置 → 通用 → 第三方 MCP 服务
2. 输入 `workpanel=ask` 并保存
3. 新开一个会话，让模型调用 `mcp__workpanel__list_projects`
   - 预期：弹出权限卡，允许后返回项目列表
4. 改回空值保存，再调用
   - 预期：回到 `user rejected MCP tool call`（默认拒绝）
5. 试填 `codepilot_tasks=allow` 保存
   - 预期：422 拒绝，提示"内置服务，策略不可覆盖"

---

## 8. 风险与注意

| 风险 | 说明 | 缓解 |
|---|---|---|
| 配置误开放 | 用户把不可信 server 设为 `allow` | `allow` 只影响 MCP elicitation，不放宽文件/命令沙箱 |
| 内置被绕过 | 用户尝试覆盖内置策略 | `resolveMcpElicitationPolicy` 内置优先 + API 422 双保险 |
| 每次调用读 DB | `codexElicitationPolicy` 每次 `getSetting` 两次 | 设置表是本地 SQLite，单行查询；如需优化可加进程内失效缓存 |
| 配置损坏 | 手改 DB 写入非法 JSON | 解析失败回落为空名单 = 全部拒绝 |

### 不做的事

- 不改 `~/.claude/settings.json`（另一套存储，runtime 读不到）
- 不引入"未知 server 一律 user_approval"的兜底：那会让每次 MCP 调用都弹卡，本方案已用显式名单替代（方案 A 已弃用，补丁文件已删除）
- 不加"每次弹卡记住本次会话"的缓存：Codex elicitation 无会话上下文，
  需要额外状态机，本期不做

---

## 9. 本文档代码的验证记录

本文档中的三段核心逻辑已在 2026-11-12 用 Node 24.16 独立复现并跑通：

| 验证项 | 用例数 | 结果 |
|---|---|---|
| `resolveMcpElicitationPolicy` / `readMcpPolicyConfig` | 17 | 全部 PASS |
| UI 文本解析（`name=ask, name2=allow`） | 8 | 全部 PASS |
| 设置 API 校验（`validateMcpPolicySetting`） | 9 | 全部 PASS |

覆盖的边界：未配置时拒绝、null/undefined/空白名、allow 两种模式、
denylist 优先于 allowlist、内置不可覆盖、坏 JSON 回落为空、非法策略值丢弃、
服务名 trim、数组形式被拒、内置名被 API 拒绝、空值清除设置。

**注意**：验证是在独立脚本中注入桩函数完成的（`getBuiltinMcpServer` 用假注册表、
`getSetting` 用内存 Map），未在 CodePilot 进程内运行。因此它证明的是
**逻辑正确**，不能替代 `npm run typecheck` 与仓库内单测。

---

## 10. 文件清单

| 文件 | 改动 |
|---|---|
| `src/lib/codex/mcp-elicitation.ts` | 新增 `readMcpPolicyConfig` / `resolveMcpElicitationPolicy`，改写 `codexElicitationPolicy` |
| `src/app/api/settings/app/route.ts` | 白名单 +2，新增 `validateMcpPolicySetting`，PUT 调用校验 |
| `src/components/settings/GeneralSection.tsx` | 新增 state / 读取回填 / 保存函数 / 一行 UI |
| `src/i18n/en.ts` | +5 条 |
| `src/i18n/zh.ts` | +5 条 |
| `src/__tests__/unit/codex-mcp-events.test.ts` | 替换分类用例，新增 5 组纯函数用例 |

---

## 11. 实施记录（2026-11-12，与上文示例代码的差异）

### 实际文件清单

| 文件 | 改动 |
|---|---|
| `src/lib/codex/mcp-elicitation.ts` | 内置优先短路 + `readMcpPolicyConfig` / `resolveMcpElicitationPolicy`；DB 读取失败降级为空名单；第三方 server 的 `message` 加来源前缀；审批处理器对 DB 故障 fail-closed |
| `src/lib/mcp-approval-policy.ts` | **新增**：纯解析/校验（`parseAllowlist` / `readPolicyForServer` / `withPolicyForServer` / `validateMcpPolicySetting`） |
| `src/lib/codex/mcp-server-names.ts` | **新增**：8 个内置服务名的轻量镜像（避免设置路由引入 MCP 工厂链） |
| `src/app/api/settings/app/route.ts` | 白名单 +1（`mcp_server_allowlist`），PUT 调用窄校验 |
| `src/components/plugins/McpApprovalPolicyControl.tsx` | **新增**：详情弹窗内的 per-server「拒绝 / 每次询问 / 自动批准」 |
| `src/components/plugins/McpServerDetailDialog.tsx` | 第三方 server 详情页插入审批策略控件（内置不显示） |
| `src/i18n/en.ts` / `src/i18n/zh.ts` | 各 +6 条 |
| `src/__tests__/unit/codex-mcp-events.test.ts` | 分类用例改为纯函数 + 新增 `readMcpPolicyConfig` 边界 |
| `src/__tests__/unit/mcp-policy-settings.test.ts` | **新增**：设置校验回归、名清单漂移、读写合并 |

### 与上文不同的设计取舍

1. **未引入 denylist**。denylist 只能"从 allowlist 里减"，而 allowlist 本身就是默认拒绝；
   没有写入入口时它是死配置。当前语义已用"删除条目 = 拒绝"覆盖。
2. **UI 从自由文本改为 per-server 下拉**。`name=ask, name2=allow` 无法表达含 `=` / `,`
   的服务名，且拼错即静默变成"拒绝"。控件放在 MCP 详情弹窗，用户看到的是真实服务名。
3. **`settings.save` 未新增**，复用已存在的 `common.save`；错误文案全部走 i18n，
   不显示服务端英文校验串。
4. **未改 `GeneralSection.tsx`**：该文件头注释明确要求不往里加横切设置。

### 验证结果

**运行环境的关键坑**：本机 `better-sqlite3` 是按 Electron ABI 143 编译的，而 Node 24.15/24.16
都是 ABI 137；直接 `npm run test:unit` 会得到大量 `ERR_DLOPEN_FAILED` /
`database_unavailable`，看起来像改动引入的回归。另外环境变量已被预设
`CLAUDE_GUI_DATA_DIR=~/.codepilot` + `CODEX_HOME`，而 `db-isolation.setup.ts`
只在变量缺失时才建临时库，于是测试会去写只读的真实目录，报
`database_migration_failed`。

可用跑法（已验证）：

```bash
export ELECTRON_RUN_AS_NODE=1
env -u CLAUDE_GUI_DATA_DIR -u CODEX_HOME -u CODEX_SQLITE_HOME \
  node_modules/electron/dist/electron --import tsx --test \
  --import ./src/__tests__/db-isolation.setup.ts <test files...>
```

| 检查 | 结果 |
|---|---|
| `npm run typecheck` | pass |
| `eslint`（全部改动文件 + 新增测试） | 0 error（`McpManager.tsx` max-lines 为基线已有 warning） |
| `lint-docs-drift` | pass |
| `codex-mcp-events` 24 / `mcp-policy-settings` 22 / `mcp-settings-api` 12 / `codex-mcp-servers-route` 5 | **63/63 pass**（真实 route handler + 真实隔离 DB） |
| MCP/设置相关批次（含权限、i18n、harness） | 632/632 pass |
| 全量 `test:unit` | 环境受限：仍会有测试拉起真实 Codex app-server 并访问外网，在沙箱内会挂起；未作为本次门禁 |

### 测试过程中发现并修复的真实缺陷

1. **空镜像错误回落**：`config.toml` 发现逻辑最初在「隔离 home 存在但没有任何
   server」时继续回落到用户真实 home，UI 会列出 Codex 实际并未加载的服务，
   用户为一个永远不会发生的调用配置策略。已改为「第一个存在的候选文件即为准」，
   并加了回归用例。
2. **审批处理器抛错**：`getPermissionRequest` 在 DB 启动被阻断时抛错，违反该函数
   「Never throws」的契约，Codex 会把它显示成工具失败而不是拒绝。已改为 fail-closed
   并让原本失败的两个既有用例转绿。

### 剩余风险

- **未做真实 smoke**：需要在可写 `CODEX_HOME` 的桌面环境里，实测
  `workpanel=ask` 时是否弹出审批卡。当前结论止于 `Tests pass`。
- **Codex 原生字段共存**：Codex 自身有
  `mcp_servers.<name>.default_tools_approval_mode`（合法值 `auto | prompt | approve`）。
  本方案的 allowlist 只作用于 CodePilot 客户端对 elicitation 的应答，无法覆盖
  Codex 内部已按 `auto` 放行的调用；UI 文案未承诺「唯一闸门」。
- **配置镜像时效**：用户改完 `~/.codex/config.toml` 后，隔离 home 的镜像由
  app-server 启动时刷新；在那之前列表反映的是上一次镜像，这是有意的（与实际生效一致）。
