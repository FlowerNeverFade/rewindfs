# RewindFS 展示网页 / 实时仪表盘

同一套前端有两种用途：

- **展示网页**：`dist/index.html` 是一个**单文件、离线、双击即可打开**的页面（`file://` 可用，运行时不请求任何外网资源；
  导航栏与页脚的 GitHub 链接、各处“资料来源”里的链接都只在点击时才会访问）。
  页面里内联了真实的 RewindFS 内核（`rewind-core` 编译成的 WebAssembly），终端、时间轴、三个一键场景都直接驱动它。
- **实时仪表盘**：由守护进程（`rewind mount … --http`）托管时，同一个页面通过同源的 `POST /api` 显示真实挂载点的状态，
  “恢复 / 撤销 / 回滚”按钮作用于真实数据。此时页面换成仪表盘的排版：打开就是驾驶舱，没有首屏和一键场景。

技术栈：Vite 7 + TypeScript + Preact + `@preact/signals`，`vite-plugin-singlefile` 把脚本、样式、字体、图标、wasm 全部内联进一个 HTML。

## 快速开始

需要 Node 20+。验证与截图脚本另外需要本机装有 Chrome（路径不是默认位置时设置环境变量 `CHROME_PATH`）。

```
npm install
npm run dev        # 开发服务器 http://127.0.0.1:5173
npm run build      # 字体子集化 → 类型检查 → 产出 dist/index.html
npm test           # 单元测试 + 契约测试（mock 与真实 wasm 各跑一遍）
npm run verify     # 用真实 Chrome 以 file:// 打开 dist/index.html，做一遍完整自检（约 2 分钟）
npm run shots      # 产出 1920×1080 截图到 shots/（不入库），并生成清单 README.md
npm run verify:live -- "<带令牌的仪表盘地址>"   # 对着真实的守护进程验收实时模式（见“检查实时模式”）
```

| 脚本 | 作用 |
|---|---|
| `npm run build` | `scripts/subset-fonts.mjs --if-available`（见“字体”）→ `tsc --noEmit` → `vite build` |
| `npm run verify` | `scripts/verify.mjs`：内核就绪、七个部分、“实测证据”（页面上的结论与数据一致、没定稿的组只显示“等待数据”、表格视图、四种宽度下不溢出）、页面上不留小字附注（见“设计约定”）、终端命令、键盘拖时间轴、三个场景的最终状态、mock 兜底、1366 / 390 宽度、减少动效、实时模式。控制台有任何报错或出现任何外网请求都算失败。`--only notes` 之类可以只跑其中一组 |
| `npm run verify:live` | `scripts/verify-live.mjs`：对着**真实挂载**验收实时模式——在挂载点里制造真实操作，再检查页面的每个面板与按钮（见“检查实时模式”） |
| `npm run shots` | `scripts/shots.mjs`：按固定清单截图（含三个场景的关键帧） |
| `npm run daemon` | `scripts/mock-daemon.ts`：模拟守护进程，用来在没有 Linux / FUSE 的机器上检查实时模式（见下） |
| `npm run brand` | `scripts/make-brand.mjs`：重新生成 `../assets/brand/` 的 logo 套件 |
| `npm run results` | `scripts/convert-results.mjs`：把 `../bench/results/summary.json` 转成 `src/data/results.json`。summary 的 `status` 不是 `complete` 时拒绝写入（见“数据与事实从哪里来”） |
| `npm run check:glyphs` | `scripts/check-glyphs.mjs`：真机录制与内核（wasm）里出现的每个字符，内联的字体有没有它的字形；录制里一格宽的符号是不是由等宽字体提供（见“字体”） |
| `node scripts/snap.mjs <url\|file> <out.png> […]` | 打开一个地址、执行若干步骤、截图并汇报控制台问题（开发时用） |
| `node scripts/check-overflow.mjs <index.html> [宽度,宽度,…]` | “实测证据”一节在各种宽度下有没有内容溢出自己的分区、表格要不要横向滚动（改图表版式时用） |
| `node scripts/play.mjs <url\|file> <slip\|agent\|ransom> <目录>` | 演一个场景并逐拍截图 |
| `node scripts/probe-wasm.mjs [method] [json]` | 在 Node 里直接调用 `public/rewind_core.wasm`，核对内核的真实返回 |
| `node scripts/probe-blindspot.mjs` | 在真实内核上把“新内容开头两个字节”的 65,536 种取值各做一次整体改写，数出其中多少种不计分（页面“已知的盲区”里的 98 / 65,536 就是它数出来的；约十几秒） |

## 三种驱动

页面的所有数据都经过同一个入口 `call(method, params)`（`src/api/types.ts` 的 `Driver`，方法与类型逐条对应 `docs/SPEC.md` 第 4 节）。
场景脚本、终端、各面板都不知道背后是哪种驱动。

| 驱动 | 是什么 | 何时使用 |
|---|---|---|
| `wasm` | 真实内核：构建时把 `public/rewind_core.wasm` 以 base64 内联，运行时按 SPEC 第 5 节的方式调用（`rw_alloc` / `rw_call` / `rw_free`） | 默认 |
| `mock` | `src/mock/mockfs.ts`：用 TypeScript 写的同接口内核（真正的版本链与生存区间、去重统计为近似） | 构建时没有 wasm，或 wasm 加载失败时兜底 |
| `live` | 同源 `POST /api`，请求头 `Authorization: Bearer <token>` | 页面由守护进程托管，且地址带 `?token=` |

选择规则（`src/drivers/index.ts` 的 `chooseDriver`）：

1. `?driver=mock|wasm|live` 强制指定；
2. 否则：http(s) 打开且地址里带 `?token=` → 带着令牌问一次同源 `/api` 的 `info`，答得上来就是 `live`；
3. 否则 `wasm`；没有内联 wasm 或加载失败 → `mock`。

页面右上角的角标始终如实标明当前驱动；没用上想要的驱动时，点开角标能看到原因。

**不冒充实时模式**：守护进程对没带或带错令牌的请求回 HTTP 401（`EACCES`）。这说明“守护进程在，只是令牌不对”，
页面此时退回浏览器里的演示内核，并在最上方和驾驶舱上方用黄色提示条写明“下面不是你的挂载点”以及怎么拿到正确的地址（`rewind dashboard`）。
地址里完全没带令牌时不会去碰 `/api`（静态托管下探测一个不存在的接口只会在控制台留下报错）；只在回环地址上问一次不需要令牌的
`GET /healthz`，问到了同样给出这条提示。

### 更新真实内核

把新的 `rewind_core.wasm` 放到 `public/`，然后：

```
npm test          # tests/contract.test.ts 会在新内核上重跑三个场景依赖的全部性质
npm run build && npm run verify
```

开发服务器会监视这个文件，替换后页面自动刷新。

### 实时模式下页面是什么样

- **排版**：仪表盘优先——驾驶舱顶到导航栏下面，一屏放完；首屏和“为什么需要它”不出现，原理、实测、架构留在下面。
- **状态栏**（`LiveBar.tsx`）：“实时模式 · 已连接到 `<挂载点>`”、守护进程的进程号与已运行时长、最近一分钟每秒的 FUSE 请求数、容量概况。
  连不上守护进程时整条变红并说明原因，页面每半秒重试，恢复后自动继续。
- **全部面板用真实数据**：文件树、版本列表、diff、操作流（真实的进程名与进程号）、时间轴、存储、Guardian。
  时间轴的轨道：`rewind run --name X` 的会话、被 Guardian 判定的范围各占一条（最多三条，优先留被判定的），其余都在“其它进程”。
  没起名字、也没被盯上的作业在仪表盘上不单独占轨道——M2.3 的作业规则下几乎每条命令都是一个带子进程的作业，轨道会跟着最近的命令不停地换；
  浏览器演示里就那么几条命令，所以那里“派生了子进程的命令”仍然各占一条。规则与各版本内核的实际进程表见 `src/core/lanes.ts` 与 `tests/lanes.test.ts`。
- **登录会话不是进程**：M2.3 起进程树最上面多一层 pid 为 0 的条目（`comm` 形如 `session-250095.scope`，代表一次登录）。
  页面把它显示成“登录会话 250095”，不带进程号，也不给它单独的轨道（除非告警恰好落在这一层）。
- **Guardian 面板的评分条只列最里层的作业**：M2.3 起证据沿“作业 → 启动它的作业 → …”向外累计，外层（比如发起命令的那个 shell）在里层触发之前
  带着同一批证据的评分；它不是另一个嫌疑人，所以只有当外层的评分高于它下面每一个作业时才单独列出。
- **时延面板**（`Latency.tsx`，右下角第三个标签页）：`stats.perf` 里每种 FUSE 请求的次数、p50、p99（对数横轴）。
  `commit` 与 `write.buffer` 不是 FUSE 请求，而是守护进程在请求内部单独计时的阶段，单独列在下面，统计请求速率时不计入。
- **按钮真的生效，并且要点两次**：“把一切恢复到这一刻”“恢复到此版本”“撤销它做的一切”“一键回滚”“放行 / 解除冻结”作用于真实数据，
  第一次点击只是上膛（按钮变黄），几秒内再点一次才执行。浏览器演示里不需要确认。
- **没有模拟的文件操作**：没有一键场景；控制台可以只读地浏览（`ls` / `cat` / `tree` / `cd .rewind/at/…`）和执行 `rewind …` 命令，
  `rm` / `echo >` / `rewind run` 会提示“请到挂载点里用真正的 shell”。
- **轮询**：每 0.5 s 问一次 `events {since_seq}`；统计（含时延）每 1 s 一次；完整的进程表只在有变化时重取（真实挂载点上每条命令都是一个新进程，
  进程表可能很长）。首次只载入最近 4000 个操作。

### 检查实时模式

**对着真实的守护进程**（需要一台能 ssh 上去的 Linux 服务器，`rewind` 的发布版放在 `/dev/shm/rewindfs-oscourse/stable/bin/` 下；
仓库的 `scripts/live-demo.sh` 负责在上面起一个带示例内容的真实挂载，用法见它开头的说明）：

```
npm run build
export REWIND_HOST=<服务器的 ssh 主机名>            # live-demo.sh 要求先设置它
bash ../scripts/live-demo.sh up web 17878          # 把 dist/index.html 传上去并挂载，打印隧道命令和带令牌的地址
ssh -N -L 17878:127.0.0.1:17878 $REWIND_HOST       # 另开一个终端保持隧道
npm run verify:live -- "http://127.0.0.1:17878/?token=…" --shots shots
bash ../scripts/live-demo.sh down web              # 用完务必卸载并删除服务器上的目录，再关掉隧道
```

`verify-live.mjs` 会真的在那个挂载点里写文件、`rm -rf` 目录、用 `rewind run` 跑一个会话、把一批文件覆写成随机字节，
然后逐项检查页面：操作 2 秒内出现、版本与 diff、存储与自检、时延计数随只读请求增长、控制台（含“登录会话”的显示）、
“恢复到这一刻”把目录找回来（并在挂载点里 `ls` 核对）、按会话撤销而保留别人的修改、
会话与人交错修改同一个文件时“只退到别人最后留下的状态”并如实报告“保留 1 个”、Guardian 告警 → 一键回滚（与攻击前零差异）→ 放行、
断线提示与恢复、没带 / 带错令牌时不冒充实时模式。共 53 项；`--shots` 同时把各阶段的画面存成截图，清单里记下守护进程二进制的 md5。
**不要对着有用的数据跑**：它会改动那个挂载点里的文件。

**没有服务器时**可以用模拟守护进程检查页面这一侧：

```
npm run build
npm run daemon -- --port 7878 --token demo            # 打开它打印的地址
npm run daemon -- --port 7878 --token demo --attack 15   # 15 秒后模拟一次批量加密，检查告警与一键回滚
```

它托管 `dist/index.html`，HTTP 行为与真实守护进程保持一致（令牌可放在请求头或 `/api?token=`，不对则 401 + `EACCES`；`GET /healthz`；
`fs.*` / `sim.*` 回 `EPERM`；`info` 带 `mode:"live"`、`mountpoint`、`endpoint`、`uptime_s`、`pid`；`stats.perf` 的形状相同），
背后是同一个 wasm 内核，并有一个后台负载持续做文件操作。**它不是真实挂载**：没有 FUSE，`stats.perf` 里的数是它处理调用的耗时，只用来让时延面板有东西可画。
`npm run verify` 的 live 一组就是对着它跑的。

## 地址参数

| 参数 | 作用 |
|---|---|
| `?driver=mock\|wasm\|live` | 强制驱动 |
| `?token=…` | 守护进程的令牌（实时模式） |
| `?scenario=slip\|agent\|ransom` | 打开后直接演一个场景（录屏用） |
| `?speed=2` | 场景播放速度倍率 |
| `?only=playground,how` | 只渲染指定的部分：`hero problem playground how evidence arch footer`（开发、截图用；不显示导航栏） |

页面还暴露了两个调试入口：`window.rewind`（当前 Session，`await rewind.call('stats', {})`）和 `window.rewindDemo`（`start(id)` / `reset()` / `state()`）。

## 目录

```
src/
  api/types.ts          SPEC 第 4 节的 TypeScript 转写：全部方法、参数、结果、错误码
  drivers/              mock / wasm / live 三种驱动与选择逻辑；createSandbox() 给各实验台一个独立内核
  mock/                 JS 模拟内核（mockfs.ts）与它的种子工程（seed.ts）
  core/
    session.ts          状态中枢：操作日志、进程表、告警、时间游标；restore / undo / rollback
    shell.ts            模拟终端的命令解释器（ls cd cat echo rm mv cp tree … 与 rewind 子命令、.rewind/at/<时刻>）
    console.ts          终端的输出与输入队列（界面上的按钮也通过它执行等价的 rewind 命令）
    player.ts           场景播放器：自动 / 暂停 / 单步 / 重置，等用户亲手点关键按钮
    lanes.ts            时间轴的轨道划分（按进程树）
  sections/
    hero/               首屏
    problem/            三类事故（事实取自 src/data/background.ts）
    playground/         驾驶舱：时间轴、文件树、文件查看器、终端、操作流、Guardian、存储；scenarios.ts 是三个场景的脚本；
                        LiveBar / Latency / perf.ts / DaemonNotice 只在实时模式下用到
    how/                原理五章：一次 write() 的处理过程、写入流水线、CDC 实验台、版本链、Guardian 实验台（四种正常的工作 + 四种攻击手法；GuardRules 是它下面的计分规则表）
    evidence/           实测证据（全部数据驱动）：charts/ 里是正确性账本（Checks）、时间旅行折线（LineChart）、资源表（Resources）、
                        分块方式对比（MethodBars）、逐版本增长（Growth）、Guardian 的写法表与良性负载表，
                        “发现、修复、复测”证据带（Fixes），
                        以及性能几块：开销分解（Overhead）、写入流水线小表（Micro）、真实负载（RatioBars；图下那段守护进程的常驻内存是 DaemonMemory）、线程数与调度提示（Threads）
    replay/             真机回放：asciicast v2 播放器（内置一个小型终端模拟器 vt.ts）
    arch/               架构与代码地图、相关工作对比表
    footer/             页脚：课程、学院与专业、小组成员、源码仓库、技术栈、致谢
  data/
    results.json        评测数据：由 scripts/convert-results.mjs 生成，不要手改（见下）；results.ts 是它的契约与规整函数
    background.ts       “问题”一节引用的事实（带出处）
    architecture.ts     架构图的模块、职责、源码位置
    project.json        课程、学院、专业、小组成员与源码仓库地址（页脚与导航栏用；verify 也读它核对页面）；project.ts 是它的类型与写法。
                        网页随仓库公开，不放指导教师的姓名
    related.ts          相关工作
    guardian.ts         Guardian 的计分规则与默认触发条件（来自内核源码，由 tests/guardian-rules.test.ts 在真实内核上核对）
  styles/               设计令牌（BRAND.md 的色板）与公共样式
  brand/logo.ts         logo 的几何定义（页面与 assets/brand 共用）
scripts/                构建、验证、截图、品牌资产等脚本
tests/                  mockfs / shell / 终端模拟器的单元测试；contract.test.ts（mock 与真实内核各跑一遍）；
                        guardian-rules.test.ts（把计分规则表逐行钉在真实内核上）；lanes.test.ts（时间轴轨道的归组规则）；
                        convert-results.test.ts（评测汇总 → 页面数据的映射）；
                        results-consistency.test.ts（仓库里的 results.json 就是从 summary.json 转换出来的那一份）
public/rewind_core.wasm 真实内核（`../scripts/build-wasm.sh` 的产物）
```

## 数据与事实从哪里来

页面上的数字分三类，来源各不相同：

1. **驾驶舱、原理实验台里的数字**（版本数、去重率、熵、评分、块布局……）是页面里的内核当场算出来的，不是写死的。
   浏览器演示用的是小分块（`info.config`：256 B / 1 KiB / 4 KiB），真实挂载默认 4 KiB / 16 KiB / 64 KiB，页面上有注明。
2. **“实测证据”的图表**读 `src/data/results.json`（契约见 `src/data/results.ts` 的注释）。结论句里的每个数都是页面从这份数据里当场算的，
   没有一个写死在组件里。唯一的数字来源是 `../bench/results/summary.json`（SPEC 8.4）；`results.json` 由它转换而来，**不要手填**：
   `npm run results`（`scripts/convert-results.mjs`）。

   | 页面上的一组 | 取自 summary 的 | 画成什么 |
   |---|---|---|
   | 正确性与崩溃一致性 | `correctness.difftest`、`correctness.undotest`、`coretest`、`crash`（含负载自己统计的操作数，以及两类针对测试本身的检查） | 账本：每项测试的规模、核对次数、各类不一致之和 |
   | 发现、修复、复测 | `fixes.items[]`：同一个复现脚本 / 同一项测试，在修复之前的版本与当前版本上各量到多少（Guardian 各项的“修复之前”只取告警条数与被改写的文件数） | 一排紧凑的小卡片：两边各一个最要紧的数和所用的版本；性能类的修复列出指标的之前与之后 |
   | 时间旅行的耗时 | `timetravel.sizes.<N>`（各取中位数） | 双对数折线：恢复整棵树 / 按进程撤销 / 列出差异 / 打标签 |
   | 资源开销 | `resources.by_files` 与 `timetravel.sizes.<N>` 的 `build`、`remount`、`walk`；“怎么测的”里的块缓存默认上限取自 `resources._doc` 里的那句话 | 表（规模横着排）；正文里另点出真实负载那一轮结束时的内存（数据见下一行） |
   | 分块方式对比 | `space.offline.<语料>.methods` | 每份语料一格、每种方式一条（合计倍数），按“一棵目录树 / 单个大文件”分两栏 |
   | 逐版本增长 | `space.live.<语料>.growth` | 小折线图（哪几份语料画进图里见 `GROWTH_CORPORA`，其余只进表格） |
   | Guardian | `guardian.detect.forms`（含告警落在哪一层、一次试验最多几条告警）、`guardian.benign.workloads`、`guardian.multi_alert`（多条告警逐条回滚的专项检查）、`guardian.weak_signature`（两字节文件头盲区的专项检查）、`guardian.cost`（只取“开 ÷ 关”的比值） | 每种写法一行，加一张良性负载表 |
   | 开销分解 | `metrics[]` 里 `perf.seq` / `perf.rand` / `perf.meta` 的中位数；取哪十行见 `PERF_OVERVIEW`：评测报告 `perf-overview` 一图的九行，外加报告第 3 节表里“每次写都 fsync 的随机写”（最吃亏的一项，页面上不藏它）；分内存组、磁盘组 | 每项操作一行：对数轴上“原生 → 透传 → RewindFS”两段，另有一栏按每次操作多花的时间算 FUSE 机制占多少 |
   | 写入流水线各阶段的吞吐 | `micro.rows[]`（内核库的单线程微基准；取哪几行见 `MICRO_ROWS`，每行各次重复取中位数——这是转换脚本里唯一的一处计算） | 小表：阶段 × 两种数据，每列最慢的单独阶段标出来 |
   | 真实负载耗时 | `realworld.ratios`（`all_checks_pass` / `crosscheck_consistent` 不是 true 时转换脚本拒绝写入）；`realworld.daemon_memory`（这一轮里守护进程的常驻内存——历史全部留着，一路涨，是一个不利的数字，照样放） | 相对原生的横条；图下一段写守护进程的常驻内存 |
   | 线程数与调度提示 | `threads.rewind.<配置>` 与 `threads.findings.rewind`（summary 里没有这一节时，页面上整块不出现） | 三张小折线图：核心频率、单路顺序读、8 路随机读，各分提示开 / 关 |

   **哪些数字可以进页面**由转换脚本把关，页面只管显示：

   - summary 的 `status` 是 `complete`：全部取用（`npm run results`）。仓库里的 `results.json` 就是这样生成的。
   - 下面两个选项只在评测还没有全部定稿时使用，发布版用不到：
     `--final <节,节,…>` 只取列出的那些已经定稿的节，其余的组写进 `results.json` 的 `pending`，页面上显示“等待数据”和醒目的占位标记（一个 TODO 记号，括号里写着欠的是 bench 的数字），不放任何数字；
     `--provisional "<说明>"` 表示取到的数字是真实的测量、但已经知道还会被整体替换（比如内核升了版本、评测正在重跑），
     数字照常显示，页面顶部原样写出这段说明，每张图上都带“临时数据”和同样的占位标记（`status` 是 `complete` 时不接受这个选项）。
   - 不管哪种情况，每一节的版本戳（`section_versions` / `_version`）都必须与 summary 当前的内核版本一致，否则不取。
   - 转换完会拿 `summary.headline` 里的十几个数与转出来的结果逐项核对，对不上就拒绝写入（防止取错字段）。
   - 每张图的测法（各组的 `note`，页面上点标题旁的“怎么测的”才展开）里引用的几个参数（“4 KiB 的文件”“每块 46 字节的记录头”等）必须能在 summary 对应那一节的 `_doc` 里找到，找不到同样拒绝写入：测法变了，说明文字得跟着改。
     `note` 里只放测法；结果（一个数、一句结论）作为数据字段交给页面，由页面写在正文里——比如“三类对象完全一致”（`workloads.consistent`）、LZ4 的压缩率（`micro.lz4_ratio`）。
     块缓存的默认上限（`--cache-mb`）在 summary 里只写在说明文字里，转换脚本从那句话里取（“块缓存默认上限 N MiB”），不在脚本里写死；取不到、或者两节写得不一样，同样拒绝写入。
   - 比率、倍数一律由页面从字节数算（定义同 summary 的 `space._doc.ratios`），脚本只搬运、不推算。
   - 被测版本照记录原样写（`environment.rewindfs`，如“M2.5（rewind 0.1.0，git 5679424）”）。仓库公开前改写过一次历史，记录里的提交号在公开仓库里查不到；
     转换脚本用一张小对照表（`REPO_TAGS`，与仓库 `docs/CHANGELOG.md` 末尾的“提交号对照”一致）另给出 `environment.rewindfs_tag`，页面写成“……（仓库标签 m2.5）”。

   每一组有三种状态：有数据 → 画图；列在 `pending` 里 → “等待数据”；两者都不是 → “这组数据没有测”。
   没拦住的写法、误报的负载、不为 0 的不一致都会照样显示：组件里没有“全部通过”一类写死的文案。
   `npm run verify` 的 evidence 一组检查页面上的结论与数据一致，并检查没有出现“全部拦截 / 零误报”这类说法。
   映射逻辑有测试（`tests/convert-results.test.ts`，用的是手写的夹具，不是实测数字）。

   **仓库里这份 `results.json`** 由 `npm run results` 从 `status = complete` 的 summary 转换而来（所用 summary 的生成时间记在它的 `generated_at` 里，各节全部出自 M2.5 / git 5679424）：
   十一组数据全部有数，`pending` 为空，与 `summary.headline` 的 15 项核对一致。`tests/results-consistency.test.ts` 会把 summary 重新转换一遍、与仓库里的文件逐字段比对，
   并把“开销分解”的行与评测报告总览图的数据（`bench/figures/data/perf-overview-*.csv`）逐行比对——手改过，或者 summary 更新后忘了重新转换，测试就不过。

   **终版构建不带占位界面**：`vite.config.ts` 在构建时算一个常量 `__FINAL_BUILD__`——`results.json` 全部定稿（status 为 complete、没有等待中的组、不是临时数据或示例数据），
   并且几段真机录制都在、都能回放时为 true。“等待数据 / 示例数据 / 临时数据 / 待录制”这些界面的代码都写成 `!__FINAL_BUILD__ && …`，终版里打包器会把它们连同里面的占位标记一起去掉。
   所以**产物的原文里有没有评测数字的占位标记，就等于页面上还有没有没填的数字**：对 `dist/index.html` 直接搜索就能验收（命令见下）。数据没定稿时常量是 false，占位界面照常打进去、照常显示。
   （问题背景一节另有一个“调研事实待补”的空状态，不受这个常量控制：它只在某一类事实一条都没有时才显示，现在三类都有。）

   **以后评测数据再更新时**：

   ```
   bash ../scripts/build-wasm.sh    # 内核有改动时：重新编译 wasm（产物直接放到 public/），再 npm test
   npm run results        # 列出每一组取到了什么、缺什么；有带 ! 的问题就不会写入
   npm test && npm run build && npm run check:glyphs && npm run verify && npm run shots
   grep -cE "TODO.bench." dist/index.html    # 评测数字的占位标记（TODO 后面括号里的 bench）；终版应为 0
   ```

   转换脚本会逐条列出“没取到”的行（性能那十行是按 `metrics[].labels` 匹配的）；有的话核对一下标签。

   **想看还没定稿的数据排出来是什么样**：把转换结果写到别处，再用 `REWIND_RESULTS` 指给构建，产物也放到别处——不要动 `src/data/results.json` 和 `dist/`：

   ```
   node scripts/convert-results.mjs --allow-incomplete --out .preview/results.preview.json
   REWIND_RESULTS=.preview/results.preview.json npx vite build --outDir .preview/dist --emptyOutDir
   ```

   这样构建出来的页面带“示例数据”和占位标记（`placeholder` 为 true），结论句里的数字位也显示成占位标记。`.preview/` 与 `shots/` 不入库（见 `.gitignore`）。
3. **撤销结果的两个数**：“撤销 N 个，保留 M 个”取自内核 `undo` 返回的 `undone_ops` / `skipped_ops`，冲突列表（`conflicts`）原样显示。
   场景二特意让 Agent 与 alice 交错修改同一个文件（Agent → alice ×3 → Agent），所以结果是“撤销 104 个，保留 1 个”而不是“全部撤销”：
   压在 alice 版本下面的那次修改撤不掉（撤掉它就得覆盖她的工作），内核只报告、不动手（SPEC 4.6，M2.3）。
4. **Guardian 的计分规则表**（“它是怎么工作的”最后一章）里的分值是内核源码 `crates/rewind-core/src/guardian.rs` 里的常量，
   抄在 `src/data/guardian.ts`。为了不让页面和内核悄悄脱节，`tests/guardian-rules.test.ts` 在真实内核（wasm）上把每一行实际做一遍，
   读回内核算出的评分与表里的分值比对；阈值、窗口、最少文件数则直接读内核的 `guardian.status().config`。换内核后测试不过，就来改这张表。
   “实测证据”里 Guardian 那张图上“至少 5 个不同的文件才触发”的参考线不连着内核，用的是同一个文件里的 `GUARD_DEFAULTS`，由同一份测试核对它与内核的默认配置一致。
   规则表下面“已知的盲区”一段同样逐条在真实内核上核对过：带合法文件头的密文不计分、两个字节特征的文件头（zlib / gzip / MP3）、编码成文本的密文；
   其中“98 / 65,536”由 `scripts/probe-blindspot.mjs` 在内核上全部清点得出，测试里是抽样的回归（三个首字节各 256 种取值）。“改得比窗口还慢”那一条的依据是评测数据（“实测证据”里检测不到的那种写法）。
5. **实时模式里的数字**（操作、版本、容量、时延）全部来自守护进程的 API，页面不做估算。时延面板显示的是守护进程里处理函数的耗时，
   不含请求在内核与用户态之间往返的时间，不是端到端时延。
6. **“问题”一节与相关工作表里的事实**取自背景调研稿（不随仓库发布；采用标准写在 `src/data/background.ts` 的开头），只用了标注为【一手】或【权威媒体】的条目，
   每条都有出处链接，收在各自那一节默认收起的“资料来源”里（链接只在点击时才会访问，页面本身不发请求）。

**真机回放**：构建时把 `../bench/results/demos/*.cast`（asciicast v2）内联进页面；目录为空时显示留位的空状态。
目录里有什么就内联什么——录制更新后重新构建即可。唯一的例外是 `selftest.cast`：它是录制工具的自检（在普通目录里录的，画面里没有 RewindFS），不进页面，
只在测试里用来检验页面自带的终端模拟器（`tests/vt.test.ts`）。
终端下面不放图注：各段录制的文件名、录制时间与时长由 `recordingFacts()` 交给“实测证据”末尾默认收起的“测试条件与原始数据”。

## 字体

页面内联五个字体文件（都在 `src/assets/fonts/`，由 `npm run fonts` 生成，`npm run build` 会自动重新生成）：

| 文件 | 是什么 | 怎么来的 |
|---|---|---|
| `inter-latin-var.woff2` | Inter，拉丁字符 | `@fontsource-variable/inter` 的 latin 子集，原样复制 |
| `jetbrains-mono-latin-var.woff2` | JetBrains Mono，拉丁字符 | `@fontsource-variable/jetbrains-mono` 的 latin 子集，原样复制 |
| `jetbrains-mono-symbols.woff2` | JetBrains Mono 的等宽符号：箭头、≥、●、⚠、制表符…… | 从完整版（npm 包 `jetbrains-mono`，OFL-1.1）里只抽出用到的那些，约 5 KB |
| `rewind-symbols.woff2` | 自己画的五个符号：○ ✓ ✔ ✗ ✘ | `scripts/make-symbol-font.mjs`，不到 1 KB |
| `noto-sans-sc-subset.woff2` | Noto Sans SC 的子集 | 扫描 `src/`、`index.html`、`docs/BRAND.md`、`docs/SPEC.md`、真机录制（`*.cast`）以及内核（wasm）里的中文提示与示例文件内容，收集其中所有非 ASCII 字符，从本机的 `C:/Windows/Fonts/NotoSansSC-VF.ttf` 裁出（约 320 KB） |

后两个符号文件是为“真机回放”准备的：真实的 `rewind` 命令行会打印 `✔`、`→`、`○`、`●`、`⚠` 这些符号，页面把终端输出原样显示出来。
fontsource 的 latin 子集不带它们，中文字体里要么没有、要么是全角字形（在等宽的终端里会挤占后一个格子），不处理的话它们会落到访问者机器上的系统字体，
每台机器显示得都不一样。等宽字体栈的顺序是：JetBrains Mono → 它的符号子集 → 自己画的符号 → Noto Sans SC 子集 → 系统字体（只做兜底）。

- 新增了中文文案、或者换了新的录制之后要重新构建（`npm run build` 会自动重新裁剪）。子集里没有的字会回退到系统字体，字重看起来会不一致。
- `npm run check:glyphs` 检查录制与内核里的每个字符是否都有内联字形；有落到系统字体的字符时它会列出来并以非零状态退出。
- 机器上没有 Noto Sans SC 的源字体时，构建会沿用仓库里已有的 `noto-sans-sc-subset.woff2`；
  要在别的系统上重新裁剪，用 `NOTO_SC_PATH=/path/to/NotoSansSC-VF.ttf npm run fonts`。

## 设计约定

- 色板与语义严格按 `docs/BRAND.md`：橙 = RewindFS / 现在，青 = 过去，绿 = 新增 / 恢复，红 = 删除 / 攻击，黄 = 修改 / 警告，紫 = 进程 / Agent。
- **时间轴的画法**（PPT、视频里画时间轴时请保持一致）：横轴按 seq 等距，一格一个操作；按进程树分轨道；
  新建（绿，短）和写入（黄，高度 ∝ 写入量的对数）向上，删除（红）向下，改名是基线上的点；可疑写入是红色并带一道横杠，
  被 Guardian 拒绝的操作是空心的；橙色竖线是游标（“现在”），它右边相对所看的时刻尚未发生、压暗显示；
  restore / undo 是一条从“现在”跳回目标时刻的橙色逆时针弧线；顶部的青色细带表示那一刻操作有多密。
- 图标用 lucide（1.5px 线宽），不用 emoji。动效只用于回应操作；`prefers-reduced-motion` 下全部关闭。
- **页面上不留小字附注**。“出自哪里、依据什么、数据在哪个文件、测试机是什么、哪一版、何时构建”这类交代，不以小号、弱化的字常驻在图下、卡片底部或页脚：
  - 读图必需的话（一列是什么意思、一个数是不是上界、一段结论）写进那一块的正文，用正文字号；
  - 测法收在每张图标题旁的“怎么测的”里，点了才出现在图的下面（`Region` 的 `note`）；
  - 出处与测试条件收进默认收起的展开块（`src/ui` 的 `Disclosure`，展开后是正文字号，内容只在展开后才渲染）：
    “问题”一节末尾的“资料来源”、相关工作表旁的“资料来源”、“实测证据”末尾的“测试条件与原始数据”（测试机、被测版本、数据文件、各段录制）；
  - 页脚不放构建时间。产物里也不再写入构建时间，所以同一份源码两次构建出来的 `dist/index.html` 逐字节相同。

  保留的是内容本身的标签：图例、坐标轴、单位、表头、驾驶舱里的路径与操作流、架构图里各模块对应的文件名、标明“真实内核 / 示意”的角标。
  `npm run verify` 的 notes 一组把这条约定钉住：默认状态下页面文字里没有出处、文件路径、版本哈希与构建信息，以前放小字的那些元素都不在，三个展开块默认收起，点开之后内容齐全、字号不小于正文。

## 已知限制

- 手机上可以浏览全部内容并播放场景，但驾驶舱的面板是纵向堆叠的，手动操作不如桌面方便。
- mock 驱动的去重 / 压缩统计是近似值（哈希与 LZ4 都是简化实现），Guardian 的评分公式是按 SPEC 写的近似，也没有实现 M2.3 的“按范围累计”
  （所以 Guardian 实验台里“拆成多个进程”一项在 mock 下不可用）；撤销的语义已跟上 M2.3（契约测试在两个驱动上各跑一遍），
  “先清空、再写入”按一次改写来看也已跟上 M2.4。以 wasm 驱动的结果为准。
  `?driver=mock` 会让整页（包括各实验台）都用 JS 模拟内核。
- 实时模式对着真实的 `rewind mount --http` 验收过（`npm run verify:live`，53 项全部通过；最近一次是 2026-12-02 05:27，守护进程是 M2.5 的发布版二进制，
  挂载点是服务器上 /dev/shm 里的演示挂载）。那次之后改的只是展示内容（“实测证据”、原理一节的盲区说明、真机回放、页脚、导航栏右侧的 GitHub 链接）和时延面板里一句说明的位置（从表的下面挪到上面），驱动、驾驶舱其余面板与终端的代码没有再动；
  页面这一侧每次构建都由 `npm run verify` 的 live 一组对着模拟守护进程重查。
  真机验收只在这一种环境、历史只有几十到几百个操作的挂载点上做过；操作历史很长（几十万个操作）时只载入最近 4000 个，更早的要用控制台的 `rewind log` 查。
- 实时模式下“原理”一节的实验台（CDC、Guardian）用的仍是浏览器里的独立内核，不碰挂载点；页面上有注明。
