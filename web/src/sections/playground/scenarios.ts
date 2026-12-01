/**
 * 三个一键场景（BRAND.md 第 1 节）：手滑 rm -rf、AI Agent 暴走、勒索软件来袭。
 * 脚本只用 `session.call()` 与终端命令；解说里出现的数量都来自内核返回的结果，不写死。
 */
import type { Attr } from '../../api/types';
import { RewindError } from '../../api/types';
import type { Scenario, StageCtx } from '../../core/player';
import type { Session } from '../../core/session';
import { randomBytes, toBase64 } from '../../lib/bytes';
import { joinPath } from '../../lib/format';
import { ui } from './state';

/** 列出某个目录下的全部文件（深度优先，目录在前）。 */
async function listFiles(session: Session, root: string): Promise<{ path: string; attr: Attr }[]> {
  const out: { path: string; attr: Attr }[] = [];
  const walk = async (dir: string) => {
    const { entries } = await session.call('tree', { path: dir });
    for (const e of entries.filter((x) => x.attr.kind === 'dir')) await walk(joinPath(dir, e.name));
    for (const e of entries.filter((x) => x.attr.kind === 'file')) out.push({ path: joinPath(dir, e.name), attr: e.attr });
  };
  await walk(root);
  return out;
}

// ============================================================================ 场景一：手滑
interface SlipVars {
  files: number;
  dirs: number;
  beforeSeq: number;
  restored: number;
}

const slip: Scenario<SlipVars> = {
  id: 'slip',
  name: '手滑 rm -rf',
  blurb: '一条命令删光整个项目，再把它原样拿回来',
  icon: 'Trash',
  vars: () => ({ files: 0, dirs: 0, beforeSeq: 0, restored: 0 }),
  beats: [
    {
      title: '一个普通的下午',
      body: 'alice 在这个项目里已经工作了十分钟。下面时间轴上的每一个刻度都是一次操作：向上是新建和写入，向下是删除。现在她想清掉一个临时目录。',
      spot: ['timeline', 'term'],
      run: async (c) => {
        await c.type('cd /');
        await c.sleep(350);
        await c.type('ls');
      },
    },
    {
      title: '回车之前没看清',
      body: (v) =>
        `她敲下的是 \`rm -rf project\`。\`rm\` 逐个删掉了 ${v.files} 个文件、${v.dirs} 个目录——时间轴上那一排向下的红色刻度就是它们。`,
      spot: ['timeline', 'tree'],
      run: async (c) => {
        const before = await listFiles(c.session, '/project');
        const stats = await c.session.call('stats', {});
        c.set({ beforeSeq: c.session.head.value });
        await c.sleep(300);
        await c.type('rm -rf project');
        const after = await c.session.call('stats', {});
        c.set({ files: before.length, dirs: stats.dirs_live - after.dirs_live });
      },
    },
    {
      title: '没了',
      body: '在普通的文件系统上，故事到这里就结束了：`rm` 不经过回收站，没有备份就什么都没有。',
      spot: ['term', 'tree'],
      run: async (c) => {
        await c.tick(6000);
        await c.type('ls');
      },
    },
    {
      title: '但 RewindFS 记得每一刻',
      body: '把橙色游标拖回删除之前，文件树立刻变回那一刻的样子：绿色的是“那时有、现在没有”的文件。这里没有任何快照被创建过，只是换了一个 seq 去看同一份数据。',
      spot: ['timeline', 'tree'],
      hold: 6200,
      run: async (c) => {
        await c.sleep(500);
        await c.scrub(c.vars.beforeSeq, 1500);
      },
    },
    {
      title: '把它拿回来',
      body: '`--at 10s` 的意思是“十秒钟之前的样子”。恢复本身也是一次普通的事务，留在时间轴上（那条橙色弧线），所以连“恢复”都可以再撤销。',
      spot: ['term', 'timeline'],
      run: async (c) => {
        await c.scrub(null, 700);
        await c.sleep(300);
        await c.type('rewind restore project --at 10s');
        c.set({ restored: c.session.lastRestore.value?.changes.length ?? 0 });
      },
    },
    {
      title: '全部回来了',
      body: (v) =>
        `${v.files} 个文件、${v.dirs} 个目录，内容一字不差。它们还是原来的 inode：看文件查看器里的版本列表，只是多了“删除”和“恢复”两个版本。`,
      spot: ['tree', 'viewer'],
      run: async (c) => {
        await c.type('ls project/src');
        await c.session.select('/project/src/main.rs');
        ui.viewerTab.value = 'content';
      },
    },
  ],
};

// ============================================================================ 场景二：AI Agent
interface AgentVars {
  pid: number;
  touched: number;
  created: number;
  modified: number;
  deleted: number;
  ops: number;
  /** 撤销的结果：完全撤销的操作数、至少有一处没能撤销的操作数（内核的 undone_ops / skipped_ops） */
  undone: number;
  kept: number;
  humanLines: number;
}

const AGENT_PID = 4242;

/** Agent 生成的新文件：路径 → 内容。内容不重要，像那么回事即可。 */
function agentNewFiles(): [string, string][] {
  const rs = (name: string, body: string) => `//! ${name}（由 agent 生成）\n\n${body}\n`;
  const handler = (n: string) =>
    rs(`${n} 接口`, `use crate::{errors::ApiError, state::AppState};\n\npub async fn list(state: &AppState) -> Result<Vec<String>, ApiError> {\n    let _ = state;\n    Ok(Vec::new())\n}\n\npub async fn get(state: &AppState, id: i64) -> Result<String, ApiError> {\n    let _ = (state, id);\n    Err(ApiError::NotFound)\n}`);
  const model = (n: string, fields: string) => rs(`${n} 模型`, `#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]\npub struct ${n} {\n${fields}\n}`);
  return [
    ['src/auth/mod.rs', rs('鉴权', 'pub mod claims;\npub mod jwt;\npub mod middleware;\n\npub use claims::Claims;\npub use jwt::{decode, encode};')],
    ['src/auth/jwt.rs', rs('JWT 编解码', 'use super::claims::Claims;\n\npub fn encode(claims: &Claims, key: &[u8]) -> String {\n    let _ = (claims, key);\n    todo!("sign with HS256")\n}\n\npub fn decode(token: &str, key: &[u8]) -> Option<Claims> {\n    let _ = (token, key);\n    None\n}')],
    ['src/auth/claims.rs', model('Claims', '    pub sub: i64,\n    pub exp: u64,\n    pub iat: u64,\n    pub scope: Vec<String>,')],
    ['src/auth/middleware.rs', rs('鉴权中间件', 'use super::jwt;\n\npub fn authenticate(header: Option<&str>, key: &[u8]) -> Option<i64> {\n    let token = header?.strip_prefix("Bearer ")?;\n    jwt::decode(token, key).map(|c| c.sub)\n}')],
    ['src/handlers/mod.rs', rs('请求处理', 'pub mod health;\npub mod orders;\npub mod users;')],
    ['src/handlers/orders.rs', handler('订单')],
    ['src/handlers/users.rs', handler('用户')],
    ['src/handlers/health.rs', rs('健康检查', 'pub fn health() -> &\'static str {\n    "ok"\n}')],
    ['src/models/mod.rs', rs('数据模型', 'pub mod order;\npub mod user;')],
    ['src/models/order.rs', model('Order', '    pub id: i64,\n    pub user_id: i64,\n    pub amount_cents: i64,\n    pub status: String,')],
    ['src/models/user.rs', model('User', '    pub id: i64,\n    pub name: String,\n    pub email: String,')],
    ['src/errors.rs', rs('错误类型', '#[derive(Debug, thiserror::Error)]\npub enum ApiError {\n    #[error("unauthorized")]\n    Unauthorized,\n    #[error("not found")]\n    NotFound,\n    #[error("database: {0}")]\n    Db(#[from] rusqlite::Error),\n}')],
    ['src/routes.rs', rs('路由表', 'pub const ROUTES: &[(&str, &str)] = &[\n    ("GET", "/health"),\n    ("GET", "/orders"),\n    ("POST", "/orders"),\n    ("GET", "/users"),\n];')],
    ['src/state.rs', rs('共享状态', 'use crate::{config::Config, db::Db};\n\npub struct AppState {\n    pub cfg: Config,\n    pub db: Db,\n}')],
    ['src/telemetry.rs', rs('日志与指标', 'pub fn init() {\n    // 预留：接入 tracing\n}')],
    ['tests/jwt.rs', '#[test]\nfn encode_then_decode() {\n    // TODO(agent): 等 jwt::encode 实现后补上\n}\n'],
    ['tests/handlers.rs', '#[test]\nfn health_is_ok() {\n    assert_eq!(orderd::handlers::health::health(), "ok");\n}\n'],
    ['tests/common/mod.rs', 'pub fn test_key() -> &\'static [u8] {\n    b"test-key"\n}\n'],
    ['docs/jwt.md', '# 迁移到 JWT\n\n- 令牌格式由自定义的三段式改为标准 JWT（HS256）。\n- 旧令牌在一个过期周期内继续有效。\n'],
    ['docs/migration.md', '# 迁移步骤\n\n1. 部署新版本，双格式并行。\n2. 观察一个过期周期。\n3. 移除旧格式的校验代码。\n'],
    ['scripts/migrate.sh', '#!/bin/sh\nset -e\ncargo build --release\n./target/release/orderd --migrate\n'],
    ['scripts/gen-key.sh', '#!/bin/sh\nhead -c 32 /dev/urandom | xxd -p -c 64\n'],
    ['.github/workflows/ci.yml', 'name: ci\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: cargo test\n'],
    ['CHANGELOG.md', '# 变更记录\n\n## 未发布\n\n- 鉴权改为 JWT。\n- 代码按 handlers / models / auth 拆分。\n'],
    ['Makefile', 'test:\n\tcargo test\n\nfmt:\n\tcargo fmt\n'],
    ['rustfmt.toml', 'max_width = 100\nedition = "2021"\n'],
    ['clippy.toml', 'cognitive-complexity-threshold = 20\n'],
    ['.editorconfig', 'root = true\n\n[*]\nindent_style = space\nindent_size = 4\n'],
    ['src/bin/migrate.rs', rs('迁移工具', 'fn main() {\n    println!("nothing to migrate yet");\n}')],
  ];
}

/** alice 和 Agent 都改了的那个文件（相对 /project） */
const SHARED_DOC = 'docs/design.md';

/**
 * Agent 改写的已有文件。mock 与真实内核的种子工程内容不同，所以改写不依赖原文里的具体字句：
 * 在开头加一行说明，并把缩进从 4 个空格改成 2 个（一次“顺手的格式化”），保证每个文件确实被改动。
 */
const comment = (rel: string, text: string) =>
  rel.endsWith('.rs') ? `// ${text}\n` : rel.endsWith('.md') ? `<!-- ${text} -->\n` : `# ${text}\n`;
const AGENT_EDITS: [string, (old: string) => string][] = (
  [
    ['src/main.rs', '启动时初始化 telemetry'],
    ['src/lib.rs', '导出 handlers / models / routes / state'],
    ['src/auth.rs', '鉴权逻辑已拆分到 src/auth/ 目录'],
    // alice 正在写的那个文件，Agent 也顺手改了：这一次发生在她第一次保存之前（见下面的 AGENT_TAIL）
    [SHARED_DOC, '鉴权一节待更新为 JWT'],
    ['src/config.rs', '新增 jwt_issuer 配置项'],
    ['src/db.rs', '错误类型改为 ApiError（进行中）'],
    ['tests/auth.rs', '测试改用 JWT 接口'],
    ['tests/basic.rs', '补充路由表测试'],
    ['Cargo.toml', '新增依赖 jsonwebtoken、tracing'],
    ['README.md', '鉴权迁移到 JWT（进行中）'],
    ['docs/api.md', '令牌格式改为标准 JWT'],
    ['.env', 'ORDERD_JWT_ISSUER=orderd.local'],
  ] as [string, string][]
).map(([rel, note]) => [rel, (old: string) => comment(rel, `agent: ${note}`) + old.replace(/^ {4}/gm, '  ')]);

/**
 * Agent 第二次改 design.md：在 alice 的三次保存之后，往末尾追加一节。
 * 于是这个文件的历史是 Agent → alice ×3 → Agent。撤销 Agent 时内核只退到“别人最后留下的状态”为止：
 * 末尾这一节被撤掉；最早那一行压在 alice 的版本下面，撤掉它就得覆盖 alice 的工作，所以保留并报告（SPEC 4.6）。
 */
const AGENT_TAIL = '\n## 迁移到 JWT（agent 生成）\n\n- 旧令牌在一个过期周期内继续有效。\n';

const HUMAN_NOTES = [
  '\n## 评审意见（alice）\n\n- 导出功能先做成单独的命令行工具，服务里不加。\n',
  '- 令牌过期时间保持一小时，不做成每用户可配。\n',
  '- 周五演示前只合并已经有测试的改动。\n',
];

const agent: Scenario<AgentVars> = {
  id: 'agent',
  name: 'AI Agent 暴走',
  blurb: '只撤销 Agent 做的事，人同时做的修改原样保留',
  icon: 'Bot',
  vars: () => ({ pid: AGENT_PID, touched: 0, created: 0, modified: 0, deleted: 0, ops: 0, undone: 0, kept: 0, humanLines: 0 }),
  beats: [
    {
      title: '把活交给 AI Agent',
      body: 'alice 让一个 AI 编程 Agent 去重构鉴权模块，自己回头继续写文档。`rewind run` 只是给这次会话起个名字——即使不用它，每个操作也都会记到发起它的进程名下。',
      spot: ['term'],
      run: async (c) => {
        await c.type('cd /project');
        await c.sleep(300);
        await c.con.type('rewind run --name agent -- ai-agent "把鉴权改成 JWT，顺便整理目录"', { run: false, cps: 46 });
        const id = await c.session.spawn('ai-agent', 'ai-agent "把鉴权改成 JWT，顺便整理目录"', { label: 'agent', pid: AGENT_PID });
        (c.vars as AgentVars & { _agent: number })._agent = id;
        await c.session.flush();
        c.say([{ t: '▶ 会话 ', c: 'dim' }, { t: 'agent', c: 'actor' }, { t: ` 开始（pid ${AGENT_PID}）`, c: 'dim' }]);
        c.say([{ t: '[agent] 正在阅读代码库…', c: 'dim' }]);
      },
    },
    {
      title: '它干得很起劲',
      body: (v) =>
        `紫色轨道是 Agent 的进程树：已经新建 ${v.created} 个文件、改写 ${v.modified} 个。上面那条轨道是 alice——她同时在写 \`docs/design.md\`（黄色刻度）。这个文件 Agent 也会碰两次：一次在她动笔之前，一次在她写完之后。`,
      spot: ['timeline', 'ops'],
      hold: 5200,
      run: async (c) => {
        const s = c.session;
        const root = (c.vars as AgentVars & { _agent: number })._agent;
        const codemod = await s.spawn('python3', 'python3 /opt/agent/tools/apply_patch.py', { parent: root });
        const vim = await s.spawn('vim', 'vim docs/design.md');
        const made = new Set<string>(['/project']);
        const ensureDir = async (path: string) => {
          const dir = path.slice(0, path.lastIndexOf('/'));
          if (made.has(dir)) return;
          made.add(dir);
          const st = await s.call('stat', { path: dir });
          if (!st.exists) await s.call('fs.mkdir', { path: dir, parents: true, actor: codemod });
        };
        const news = agentNewFiles();
        const jobs: (() => Promise<void>)[] = [];
        let created = 0;
        let modified = 0;
        for (const [rel, edit] of AGENT_EDITS) {
          jobs.push(async () => {
            const path = `/project/${rel}`;
            const old = (await s.call('read', { path, length: 1 << 20 })).text ?? '';
            await s.call('fs.write', { path, text: edit(old), actor: codemod });
            c.set({ modified: ++modified, touched: created + modified });
          });
        }
        for (const [rel, text] of news) {
          jobs.push(async () => {
            const path = `/project/${rel}`;
            await ensureDir(path);
            await s.call('fs.write', { path, text, actor: codemod });
            c.set({ created: ++created, touched: created + modified });
          });
        }
        // Agent 第二次改 design.md：排在最后（alice 的三次保存都在它之前）
        jobs.push(async () => {
          await s.call('fs.write', { path: `/project/${SHARED_DOC}`, text: AGENT_TAIL, append: true, actor: codemod });
        });
        // 先改几个老文件（其中有 design.md），再大量新建，中间穿插 alice 的三次保存，最后是剩下的老文件
        const tail = jobs.length - 1;
        const order = [...jobs.slice(0, 4), ...jobs.slice(AGENT_EDITS.length, tail), ...jobs.slice(4, AGENT_EDITS.length), jobs[tail]];
        const humanAt = new Map([[6, 0], [19, 1], [33, 2]]);
        const logs = new Map([
          [3, '[agent] 拆分 src/auth.rs → src/auth/{mod,jwt,claims,middleware}.rs'],
          [14, '[agent] 新增 handlers/ 与 models/，按职责整理目录'],
          [27, '[agent] 补充测试与文档'],
          [36, '[agent] 更新依赖：jsonwebtoken、tracing'],
        ]);
        let human = 0;
        for (let i = 0; i < order.length; i++) {
          await c.gate();
          await c.tick(180);
          await order[i]();
          const h = humanAt.get(i);
          if (h != null) {
            await c.tick(120);
            await s.call('fs.write', { path: `/project/${SHARED_DOC}`, text: HUMAN_NOTES[h], append: true, actor: vim });
            human += HUMAN_NOTES[h].trim().split('\n').filter(Boolean).length;
            c.set({ humanLines: human });
          }
          const log = logs.get(i);
          if (log) c.say([{ t: log, c: 'dim' }]);
          await c.sleep(i < 6 ? 150 : 70);
        }
        await s.flush();
      },
    },
    {
      title: '然后它决定“重新来过”',
      body: (v) =>
        `测试没有通过。它删掉了整个 \`src/\` 打算重新生成——${v.deleted} 个文件和目录——然后会话中断了。alice 这十分钟写的代码，连同它刚生成的全部文件，都不在了。`,
      spot: ['timeline', 'tree'],
      run: async (c) => {
        const s = c.session;
        const root = (c.vars as AgentVars & { _agent: number })._agent;
        await c.tick(900);
        c.say([{ t: '[agent] cargo test：编译失败，23 个错误', c: 'warn' }]);
        await c.sleep(700);
        c.say([{ t: '[agent] 换个思路：清空 src/ 后整体重新生成', c: 'dim' }]);
        await c.sleep(500);
        const sh = await s.spawn('sh', 'sh -c "rm -rf src && mkdir src"', { parent: root });
        const rm = await s.spawn('rm', 'rm -rf src', { parent: sh });
        let deleted = 0;
        const rmTree = async (path: string, isDir: boolean) => {
          if (isDir) {
            const { entries } = await s.call('tree', { path });
            for (const e of entries) await rmTree(joinPath(path, e.name), e.attr.kind === 'dir');
          }
          await c.gate();
          await c.tick(25);
          await s.call('fs.rm', { path, recursive: isDir, actor: rm });
          c.set({ deleted: ++deleted });
          await c.sleep(28);
        };
        await rmTree('/project/src', true);
        await s.flush();
        await c.sleep(400);
        c.say([{ t: '[agent] 会话中断：超出上下文长度上限', c: 'err' }]);
        c.say([{ t: '■ 会话结束', c: 'dim' }]);
        await c.tick(4000);
        await c.sleep(500);
        await c.type('ls src');
      },
    },
    {
      title: '谁干的，一目了然',
      body: (v) =>
        `每个操作都记着是哪个进程做的，子进程归在父进程名下。在操作流里筛出 Agent 这棵进程树：${v.ops} 个操作，一个不落。`,
      spot: ['ops', 'term'],
      run: async (c) => {
        const root = (c.vars as AgentVars & { _agent: number })._agent;
        await c.type('rewind actors');
        await c.session.flush();
        ui.filterActor.value = root;
        const actors = c.session.actors.value;
        c.set({ ops: c.session.subtree(root).reduce((n, id) => n + (actors[id]?.ops ?? 0), 0) });
      },
    },
    {
      title: '只撤销它做的事',
      body: (v) => `轮到你了：点操作流里 Agent 旁边的“撤销它做的一切”。它等价于在终端里敲 \`rewind undo --actor ${v.pid}\`。`,
      spot: ['ops'],
      waitFor: { selector: `[data-act="undo-actor"][data-pid="${AGENT_PID}"]`, hint: '撤销它做的一切' },
    },
    {
      title: 'Agent 的改动撤掉了，alice 的还在',
      body: (v) =>
        v.kept > 0
          ? `撤销 ${v.undone} 个操作，保留 ${v.kept} 个。\`src/\` 回来了，它新建的文件都没了；保留的是 \`design.md\` 里它最早加的一行——压在 alice 后来写的 ${v.humanLines} 行下面，撤掉就得覆盖她的版本，所以只报告、不动手。`
          : `${v.undone} 个操作被撤销：它新建的文件消失了，改过的文件回到它动手之前，\`src/\` 回来了。而 alice 在同一时间写进 \`docs/design.md\` 的 ${v.humanLines} 行——就在右边的差异视图里——原封未动。`,
      spot: ['viewer', 'tree', 'term'],
      run: async (c) => {
        const r = c.session.lastUndo.value;
        c.set({ undone: r?.undone_ops || c.vars.ops, kept: r?.skipped_ops ?? r?.conflicts.length ?? 0 });
        ui.filterActor.value = null;
        const doc = `/project/${SHARED_DOC}`;
        await c.session.select(doc);
        // 对比 Agent 第一次动它之前的版本：差异里是 alice 写的几行，以及 Agent 留下的那一行
        const root = (c.vars as AgentVars & { _agent: number })._agent;
        const mine = new Set(c.session.subtree(root));
        const versions = (await c.session.call('versions', { path: doc })).versions;
        const first = versions.findIndex((x) => mine.has(x.actor));
        ui.diffBase.value = versions[Math.max(0, first - 1)]?.seq ?? 'prev';
        ui.viewerTab.value = 'diff';
        await c.sleep(300);
        await c.type('ls src');
      },
    },
  ],
};

// ============================================================================ 场景三：勒索软件
interface RansomVars {
  total: number;
  encrypted: number;
  frozen: boolean;
  denied: number;
  alert: number;
  firstVictim: string;
}

const ransom: Scenario<RansomVars> = {
  id: 'ransom',
  name: '勒索软件来袭',
  blurb: '批量加密在几个文件内被识别、冻结，一键回滚',
  icon: 'Lock',
  vars: () => ({ total: 0, encrypted: 0, frozen: false, denied: 0, alert: 0, firstVictim: '' }),
  beats: [
    {
      title: '一个看起来无害的脚本',
      body: 'alice 从网上下载了一个“字体安装脚本”，没多看就运行了。脚本一边假装安装字体，一边在后台启动了另一个进程。',
      spot: ['term'],
      run: async (c) => {
        await c.session.call('guardian.config', { mode: 'freeze' });
        await c.session.refreshGuard();
        ui.rightTab.value = 'guard';
        await c.type('cd /');
        await c.sleep(300);
        await c.con.type('./fonts-setup.sh', { run: false });
        const root = await c.session.spawn('fonts-setup.sh', './fonts-setup.sh', { pid: 6660 });
        const locker = await c.session.spawn('locker', '/tmp/.cache/locker --all /', { parent: root, pid: 6661 });
        Object.assign(c.vars, { _root: root, _locker: locker });
        await c.session.flush();
        c.say('正在下载字体包… 完成');
        c.say('正在安装（1/3）…');
      },
    },
    {
      title: '它开始逐个加密文件',
      body: (v) =>
        `每个文件都被整体覆写成看上去像随机字节的内容，再改名为 \`.locked\`。已有 ${v.encrypted} 个文件中招。看右边的评分条：新内容的熵接近 8 bit/byte，与旧版本的共享率是 0，而且一个接一个。`,
      spot: ['guard', 'timeline'],
      hold: 1500,
      run: async (c) => {
        const s = c.session;
        const locker = (c.vars as RansomVars & { _locker: number })._locker;
        const victims = [
          ...(await listFiles(s, '/project/data')),
          ...(await listFiles(s, '/project/src')),
          ...(await listFiles(s, '/project/docs')),
          ...(await listFiles(s, '/project/tests')),
          ...(await listFiles(s, '/notes')),
        ];
        c.set({ total: victims.length });
        let encrypted = 0;
        for (const v of victims) {
          await c.gate();
          await c.tick(170);
          try {
            // 密文 = 随机字节，长度与原文相同再加一段头部
            const size = Math.min(v.attr.size, 48 * 1024) + 96;
            await s.call('fs.write', { path: v.path, base64: toBase64(randomBytes(size)), actor: locker });
            encrypted++;
            c.set({ encrypted, firstVictim: c.vars.firstVictim || `${v.path}.locked` });
            await c.sleep(210);
            await c.tick(60);
            await s.call('fs.mv', { from: v.path, to: `${v.path}.locked`, actor: locker });
          } catch (e) {
            if (e instanceof RewindError && e.code === 'EROFS') {
              c.set({ frozen: true, denied: 1 });
              break;
            }
            throw e;
          }
          await s.flush();
          await c.sleep(230);
        }
        await s.flush();
        const alert = s.alerts.value.find((a) => a.state === 'active');
        c.set({ alert: alert?.id ?? 0, frozen: c.vars.frozen || !!alert });
      },
    },
    {
      title: '熔断',
      body: (v) =>
        v.frozen
          ? `第 ${v.encrypted} 个文件之后，评分越过阈值：Guardian 冻结了整棵进程树。它之后又试了 ${v.denied} 次写入，全部被拒绝（EROFS）。剩下的 ${Math.max(0, v.total - v.encrypted)} 个文件毫发无损。`
          : `这一次 Guardian 没有冻结进程（当前模式不是“冻结”）。${v.encrypted} 个文件被加密，但它们的旧版本都还在。`,
      spot: ['guard', 'timeline'],
      run: async (c) => {
        const s = c.session;
        const locker = (c.vars as RansomVars & { _locker: number })._locker;
        if (!c.vars.frozen) return;
        c.say([{ t: './fonts-setup.sh: 第 14 行: 写入错误: 只读文件系统', c: 'err' }]);
        const rest = [...(await listFiles(s, '/project')), ...(await listFiles(s, '/notes'))].filter((f) => !f.path.endsWith('.locked')).slice(0, 3);
        let denied = c.vars.denied;
        for (const v of rest) {
          await c.gate();
          await c.tick(190);
          try {
            await s.call('fs.write', { path: v.path, base64: toBase64(randomBytes(256)), actor: locker });
          } catch (e) {
            if (!(e instanceof RewindError && e.code === 'EROFS')) throw e;
            c.set({ denied: ++denied });
          }
          await s.flush();
          await c.sleep(260);
        }
        c.say([{ t: './fonts-setup.sh: 第 14 行: 写入错误: 只读文件系统', c: 'err' }]);
        c.say('安装失败。');
      },
    },
    {
      title: '被加密的文件长什么样',
      body: '打开其中一个：内容已经是一片乱码。但看右边的版本列表——加密只是给它添了一个新版本，上一个版本一个字节都没少。',
      spot: ['viewer'],
      run: async (c) => {
        ui.viewerTab.value = 'content';
        if (c.vars.firstVictim) await c.session.select(c.vars.firstVictim);
        await c.tick(3000);
      },
    },
    {
      title: '一键回滚',
      body: () => '轮到你了：点告警卡片上的“一键回滚”。',
      spot: ['guard'],
      waitFor: { selector: '[data-act="guard-rollback"]', hint: '一键回滚' },
      run: async () => {
        ui.rightTab.value = 'guard';
      },
    },
    {
      title: '丢失文件：0',
      body: (v) =>
        `${v.encrypted} 个被加密的文件全部回到被攻击之前的版本，文件名也改了回来。恶意进程树仍然冻结着，可以从容地去查它到底是什么。`,
      spot: ['guard', 'tree'],
      run: async (c) => {
        await c.sleep(400);
        await c.type('ls project/data');
        await c.session.select('/project/data/users.csv');
      },
    },
  ],
};

export const SCENARIOS: Scenario<any>[] = [slip, agent, ransom];
