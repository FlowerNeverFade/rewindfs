/**
 * 架构与代码地图的数据：每个模块的职责、关键数据结构、对应源码路径。
 * 结构取自 docs/SPEC.md 第 3 节；类型名与文件名以 crates/ 下已有的源码为准。
 *
 * 源码路径已对照 crates/ 下的实际文件核对过（2026-12-01：rewind-core 14 个模块、rewind-fuse 8 个文件、rewind-wasm/src/lib.rs）。
 * 仍属推断、未逐行核对的两点：“ino / 句柄映射”“虚拟目录”两个模块的职责描述取自 SPEC 的一行说明；
 * 内核态模块引用的 Linux 源码位置（fs/fuse/dev.c 等）来自公开的内核源码结构，不在本仓库内。
 */

export type LayerId = 'app' | 'kernel' | 'fuse' | 'core' | 'storage' | 'browser';

export const LAYERS: Record<LayerId, { name: string; where: string }> = {
  app: { name: '应用', where: '用户态' },
  kernel: { name: 'Linux 内核', where: '内核态' },
  fuse: { name: 'rewind-fuse', where: '用户态' },
  core: { name: 'rewind-core', where: '用户态' },
  storage: { name: '存储', where: '用户态 → 磁盘' },
  browser: { name: '浏览器', where: '演示与仪表盘' },
};

export interface SourceRef {
  path: string;
  /** 文件还不存在，路径是按 SPEC 的职责划分推测的 */
  tentative?: boolean;
  /** 不在本仓库里：Linux 内核源码树 / fuser crate */
  external?: 'linux' | 'fuser';
}

export interface ArchModule {
  id: string;
  title: string;
  /** SPEC 第 3 节里 rewind-core 各模块的编号 ①–⑦ */
  num?: number;
  /** 标题是否整体用等宽字体（路径、crate 名） */
  mono?: boolean;
  layer: LayerId;
  summary: string;
  duties: string[];
  structures: { name: string; note: string }[];
  sources: SourceRef[];
  /** 直接相连的模块 id（界面上按双向关系处理） */
  links: string[];
  /** 卡片上不显示文件名（这个模块不是一段代码，比如磁盘上的目录） */
  noFile?: boolean;
}

const core = (file: string): SourceRef => ({ path: `crates/rewind-core/src/${file}` });
const fuse = (file: string): SourceRef => ({ path: `crates/rewind-fuse/src/${file}` });
const linux = (path: string): SourceRef => ({ path, external: 'linux' });

export const MODULES: ArchModule[] = [
  // ------------------------------------------------------------------ 应用
  {
    id: 'procs',
    title: '用户进程',
    layer: 'app',
    summary: 'bash、vim、cargo、AI Agent，也包括恶意软件。它们用普通的系统调用读写挂载点，不需要为 RewindFS 做任何改动。',
    duties: [
      '通过 open / read / write / unlink / rename 等系统调用访问挂载点',
      '用 ls、cat、diff、cp 直接读 <mnt>/.rewind/at/<when>/ 下的历史，不需要专用工具',
    ],
    structures: [{ name: 'pid', note: '每个 FUSE 请求都带着发起进程的 pid，“这是谁改的”由此而来' }],
    sources: [],
    links: ['vfs'],
  },

  // ------------------------------------------------------------------ 内核态
  {
    id: 'vfs',
    title: 'VFS',
    layer: 'kernel',
    summary: 'Linux 的虚拟文件系统层：把系统调用翻译成对具体文件系统的操作，路径解析与权限检查都在这里完成。',
    duties: [
      '逐级解析路径：先查 dentry 缓存，查不到才向下询问文件系统',
      '把 read / write 交给页缓存，或者直接交给文件系统',
    ],
    structures: [{ name: 'inode / dentry / file', note: '内核里的三种对象；FUSE 请求里的 nodeid 指的就是其中的 inode' }],
    sources: [linux('fs/namei.c'), linux('fs/read_write.c')],
    links: ['fusekmod', 'pagecache'],
  },
  {
    id: 'fusekmod',
    title: 'fuse.ko',
    mono: true,
    layer: 'kernel',
    summary: '内核里的 FUSE 模块。它自己不保存任何数据，只负责把 VFS 的调用打包成请求，然后等用户态的守护进程回复。',
    duties: [
      '把一次 VFS 调用编码成一条 FUSE 请求：操作码、参数、数据',
      '让发起调用的进程睡眠，直到守护进程写回应答',
      '按守护进程给出的有效期缓存属性与目录项，减少绕路的次数',
    ],
    structures: [{ name: 'fuse_in_header', note: '请求头：长度、操作码、unique、nodeid，以及发起进程的 uid / gid / pid' }],
    sources: [linux('fs/fuse/file.c'), linux('fs/fuse/dir.c'), linux('include/uapi/linux/fuse.h')],
    links: ['queue', 'pagecache'],
  },
  {
    id: 'queue',
    title: '请求队列',
    layer: 'kernel',
    summary: '尚未被取走的 FUSE 请求在这里排队。每个请求有一个唯一的编号，应答靠它找回正在等待的进程。',
    duties: ['挂起等待应答的请求', '多个事件循环线程并发地从队列里取请求'],
    structures: [{ name: 'unique', note: '请求的 64 位编号，应答时原样带回' }],
    sources: [linux('fs/fuse/dev.c')],
    links: ['devfuse'],
  },
  {
    id: 'devfuse',
    title: '/dev/fuse',
    mono: true,
    layer: 'kernel',
    summary: '一个字符设备，是内核与守护进程之间唯一的通道：守护进程 read() 它取走请求，write() 它送回应答。',
    duties: [
      'read()：取走一条请求，从内核态切到用户态',
      'write()：送回应答，唤醒等待的进程',
      '同一条通道也用来反向通知内核：NOTIFY_INVAL_INODE / NOTIFY_INVAL_ENTRY',
    ],
    structures: [{ name: 'FUSE 协议（ABI 7.x）', note: 'LOOKUP、GETATTR、READ、WRITE … 每种操作一个操作码' }],
    sources: [linux('fs/fuse/dev.c')],
    links: ['adapter', 'inval'],
  },
  {
    id: 'pagecache',
    title: '页缓存 / dentry 缓存',
    layer: 'kernel',
    summary: '内核缓存住最近读过的文件内容和查过的目录项。命中缓存的 read 和 stat 根本不会进入 FUSE，这是 FUSE 文件系统性能的关键。',
    duties: [
      '页缓存：重复读同一段内容时不再发 READ 请求',
      'dentry 缓存：重复解析同一条路径时不再发 LOOKUP 请求',
      '副作用：RewindFS 在内核背后改了文件（restore / undo）之后，必须主动让这些缓存失效',
    ],
    structures: [{ name: 'entry_valid / attr_valid', note: '守护进程在应答里给出的缓存有效期' }],
    sources: [linux('mm/filemap.c'), linux('fs/dcache.c')],
    links: ['inval'],
  },

  // ------------------------------------------------------------------ rewind-fuse
  {
    id: 'adapter',
    title: 'fuser::Filesystem 适配',
    layer: 'fuse',
    summary: '实现 fuser 的 Filesystem trait：把每个 FUSE 请求翻译成一次对 rewind-core 的调用，再把结果写回应答。',
    duties: [
      'N 个事件循环线程并发处理请求；trait 方法只拿到 &self，可变状态靠内部可变性',
      'write 只进写缓冲，flush / fsync / release 才触发提交',
      '每次调用都带上 Ctx：当前时间，以及发起进程对应的 Actor',
    ],
    structures: [
      { name: 'fuser::Filesystem', note: 'fuser 0.19 的 trait：Send + Sync，方法取 &self' },
      { name: 'Ctx { now, actor, uid, gid }', note: '内核不读时钟、不认识进程，这些全部由调用方传入' },
    ],
    sources: [fuse('fsimpl.rs'), core('types.rs')],
    links: ['inomap', 'attrib', 'vdir', 'inval', 'ns', 'wbuf'],
  },
  {
    id: 'inomap',
    title: 'ino / 句柄映射',
    layer: 'fuse',
    summary: '内核用 64 位的 ino 和文件句柄指代对象。这一层维护它们与 rewind-core 里的 inode、打开状态之间的对应关系。',
    duties: [
      '根目录的 ino 固定为 1，与 FUSE_ROOT_ID 一致',
      'open 返回的句柄标识一次打开；同一个 inode 的写入进同一份写缓冲',
      '时间机器目录里的对象是某个时刻的只读副本，需要与实时对象区分开的 ino',
    ],
    structures: [
      { name: 'Ino = u64', note: 'ROOT_INO = 1' },
      { name: 'INodeNo / FileHandle', note: 'fuser 0.19 里 ino 与句柄的类型' },
    ],
    sources: [fuse('fsimpl.rs'), fuse('shared.rs')],
    links: ['ns', 'wbuf', 'vdir'],
  },
  {
    id: 'attrib',
    title: '进程归因',
    layer: 'fuse',
    summary: '每个 FUSE 请求都带着发起进程的 pid。这一层读 /proc/<pid> 把它变成一个 Actor，并沿父进程链建出进程树。',
    duties: [
      '读 /proc/<pid>：comm、exe、cmdline、启动时间、父进程',
      'pid 会被复用，所以用“pid + 启动时间”标识一个进程',
      'Actor 的身份写进事务日志，之后每个操作只记一个 ActorId',
      'rewind run --name 给一棵进程树起会话名',
    ],
    structures: [
      { name: 'ActorInfo', note: 'id、pid、start_ms、comm、exe、cmdline、parent、root、label' },
      { name: 'ActorId = u32', note: '0 表示“系统 / 未知”' },
    ],
    sources: [fuse('sys.rs'), fuse('shared.rs'), core('state.rs')],
    links: ['wal', 'guardian'],
  },
  {
    id: 'vdir',
    title: '虚拟目录 /.rewind',
    layer: 'fuse',
    summary: '挂载点里的时间机器目录：/.rewind/at/5m/ 就是五分钟前的整棵树，用普通的 ls、cat、diff、cp 就能读历史。',
    duties: [
      '把 at/ 后面那一段解析成一个 seq：5m、@1042、2026-12-01T16:00:00、标签名',
      '之后的查找与读取都带着这个 seq 走，全部只读',
      '另有 status、log、endpoint 三个虚拟文件',
    ],
    structures: [{ name: 'When', note: '时间点的写法："@123"、"30s"、ISO 时间、标签名；解析结果都是一个 seq' }],
    sources: [fuse('fsimpl.rs'), fuse('fmt.rs')],
    links: ['travel'],
  },
  {
    id: 'inval',
    title: '内核缓存失效通知',
    layer: 'fuse',
    summary: 'restore 和 undo 是 RewindFS 自己动手改的文件，内核并不知情。改完之后必须主动通知内核丢掉对应的页缓存和目录项缓存。',
    duties: [
      '内核每次修改都产出一份失效清单：哪些 inode 的内容变了、哪些目录项变了',
      '经 /dev/fuse 发出 NOTIFY_INVAL_INODE / NOTIFY_INVAL_ENTRY',
      '少了这一步，应用会继续读到恢复之前的旧内容',
    ],
    structures: [
      { name: 'Inval', note: 'Inode(ino) 或 Entry(parent, name)：需要通知内核失效的缓存项' },
      { name: 'fuser::Notifier', note: 'inval_inode / inval_entry' },
    ],
    sources: [fuse('fsimpl.rs'), fuse('mount.rs')],
    links: ['travel'],
  },
  {
    id: 'cli',
    title: 'CLI',
    layer: 'fuse',
    summary: '二进制名 rewind。mount 启动守护进程，其余子命令是 JSON API 的薄封装。',
    duties: [
      'rewind mount <store> <mountpoint>：挂载并启动事件循环',
      'status / log / versions / diff / restore / undo / actors / guard / tag / gc',
      'rewind run -- <command>：把一条命令作为可撤销的会话运行，结束后打印改动清单',
    ],
    structures: [{ name: '<mnt>/.rewind/endpoint', note: '守护进程的访问地址，以虚拟文件的形式放在挂载点里' }],
    sources: [fuse('main.rs'), fuse('mount.rs'), fuse('cli.rs')],
    links: ['api', 'http'],
  },
  {
    id: 'http',
    title: 'HTTP API + 仪表盘',
    layer: 'fuse',
    summary: '守护进程顺带起一个 HTTP 服务：POST /api 接 JSON API，同时托管这个网页，作为真实挂载点的实时仪表盘。',
    duties: [
      'POST /api：请求体是 {method, params}，带 Bearer 令牌',
      '页面发现同源的 /api 可用，就切到 live 驱动',
      '实时模式下 fs.* 与 sim.* 一律拒绝（EPERM）：真实的文件操作只走 FUSE',
    ],
    structures: [{ name: '{"ok": true, "result": …}', note: '失败时是 {"ok": false, "error": {code, message}}，HTTP 状态码仍为 200' }],
    sources: [fuse('http.rs'), { path: 'web/src/drivers/index.ts' }],
    links: ['api', 'web'],
  },

  // ------------------------------------------------------------------ rewind-core
  {
    id: 'ns',
    num: 1,
    title: '命名空间 + MVCC 元数据',
    layer: 'core',
    summary: '每个 inode 一条版本链，每个目录项带一个 [born, died) 生存区间。修改从不覆盖旧状态，只在链尾追加。',
    duties: [
      '查“现在”：取最新版本、取存活的目录项',
      '查时刻 S：取 seq ≤ S 的最后一个版本、取 born ≤ S < died 的目录项',
      '所有修改只经过 apply_prim 一个入口：正常运行与崩溃后重放日志，走的是同一段代码',
    ],
    structures: [
      { name: 'Inode { versions, links, dir }', note: '版本链按 seq 递增' },
      { name: 'Version', note: 'seq、time、actor、op、nlink、attr、size、content；nlink = 0 表示此刻已被删除，内容仍然留在版本里' },
      { name: 'DirData { live, dead }', note: '存活与已消亡的目录项分开存，正常路径上的查找不受历史长短影响' },
      { name: 'SEQ_LIVE', note: '生存区间右端点的哨兵：至今仍然存活' },
    ],
    sources: [core('state.rs'), core('types.rs')],
    links: ['wbuf', 'wal', 'travel'],
  },
  {
    id: 'wbuf',
    num: 2,
    title: '写缓冲 + 提交',
    layer: 'core',
    summary: 'write() 不立刻产生版本：数据先进每个 inode 一份的写缓冲，等到 close、fsync、缓冲超限或空闲超时，才一次性提交成一个版本。',
    duties: [
      '缓冲期间的读能看到尚未提交的数据（read-your-writes）',
      '提交：脏区间 → 4 MiB 逻辑区 → FastCDC 切块 → BLAKE3 → 去重 → LZ4',
      '增量重分块：只从第一个脏字节所在的块开始重切，切点与旧版本重新对齐之后，其余旧块原样复用',
    ],
    structures: [
      { name: 'WriteBuf', note: '一组互不重叠的脏区间，外加一份字节直方图（提交时顺便得到熵）' },
      { name: 'REGION_SIZE', note: '4 MiB：每个逻辑区独立分块，未修改的区在版本之间直接共享' },
      { name: 'ChunkParams::DEFAULT', note: 'min 4 KiB / avg 16 KiB / max 64 KiB' },
      { name: 'rechunk_region', note: '增量重分块；结果与“从头完整分块”逐块相同' },
    ],
    sources: [core('wbuf.rs'), core('cdc.rs')],
    links: ['cas', 'wal', 'guardian'],
  },
  {
    id: 'cas',
    num: 3,
    title: '内容寻址块仓库',
    layer: 'core',
    summary: '块以 BLAKE3 哈希为地址，相同内容永远只存一份。落盘形式是只追加的段文件，写入永远是顺序 I/O。',
    duties: [
      'put：仓库里已有的哈希直接跳过，新块压缩后追加进当前段',
      'get：查内存索引 → 读段文件 → 校验 CRC32 → 解压',
      '解压后的块放进分片的 CLOCK 缓存',
      'gc：把仍然存活的块搬进新段，回收死块多的旧段',
    ],
    structures: [
      { name: 'Hash', note: '32 字节的 BLAKE3 内容哈希，同时是块在仓库里的地址' },
      { name: '内存索引', note: '哈希 →（段号、偏移、长度），挂载时由段文件或它的旁路索引重建' },
      { name: '记录头（46 字节）', note: 'magic、codec、原始长度、落盘长度、CRC32、哈希' },
    ],
    sources: [core('chunkstore.rs')],
    links: ['travel', 'backend'],
  },
  {
    id: 'wal',
    num: 4,
    title: '事务日志（WAL）',
    layer: 'core',
    summary: '元数据全部在内存里，持久化靠一份只追加的日志：每个操作是一个带全局序号 seq 的事务，挂载时从头重放即可恢复。',
    duties: [
      '每提交一个事务追加一条记录：长度、CRC32、postcard 编码的内容',
      '崩溃之后截掉尾部没写完或校验不过的记录',
      '恢复出来的状态一定是已提交历史的一个前缀，不会出现半个事务',
    ],
    structures: [
      { name: 'JRec', note: '五种记录：Genesis、Txn、Actor、Alert、AlertState' },
      { name: 'Txn { head, prims, sum }', note: '若干条底层原语，加一份摘要' },
      { name: 'Prim', note: 'NewInode、Link、Unlink、SetAttr、SetContent、CopyVersion、Tag' },
    ],
    sources: [core('journal.rs'), core('state.rs')],
    links: ['guardian', 'backend'],
  },
  {
    id: 'travel',
    num: 5,
    title: '时间旅行',
    layer: 'core',
    summary: '任意 seq 的只读视图、两个时刻之间的 diff、把文件或整棵子树 restore 回去、只撤销某一棵进程树的改动。',
    duties: [
      '只读视图：拿 seq 去过滤版本链和目录项，不拷贝任何东西',
      'restore 与 undo 本身是一个新事务，所以可以再被撤销',
      '恢复只复制对旧版本的引用，不复制数据',
      'undo --actor：别的进程之后又改过同一个对象时，记为冲突并跳过',
    ],
    structures: [
      { name: 'Seq', note: '“时间点”在系统内部就是一个 seq，墙上时间只是它的标签' },
      { name: 'Prim::CopyVersion', note: '把 inode 的内容设成 (from_ino, from_seq) 那个版本的' },
      { name: 'Change', note: 'diff、restore、undo 共用的结果项：added、deleted、modified、renamed' },
    ],
    sources: [core('timetravel.rs'), core('state.rs')],
    links: ['api'],
  },
  {
    id: 'guardian',
    num: 6,
    title: 'Guardian',
    layer: 'core',
    summary: '在提交路径上观察每一次写入：一棵进程树在很短时间内把许多已有文件改写成与旧版本毫不相似的高熵内容，就告警并熔断它的写权限。',
    duties: [
      '信号：写入内容的熵、与上一版本的共享率、文件类型（magic）是否丢失、涉及的文件数与速率',
      '以进程树为单位在滑动窗口里累计评分，超过阈值即告警',
      'freeze：之后它的写入一律 EROFS；rollback：再自动撤销它已经做的改动',
      '带合法容器头部（gzip、zip、png …）的高熵内容视为正常，避免把批量压缩误判成加密',
    ],
    structures: [
      { name: 'GuardConfig', note: '默认：窗口 10 秒、阈值 8、至少 5 个文件、高熵 ≥ 7.2 bit/byte' },
      { name: 'Observation → Verdict', note: '一次已提交操作的观测值，以及据此得出的结论' },
      { name: 'Alert', note: '判定理由、涉及的文件数、样例路径、状态' },
    ],
    sources: [core('guardian.rs'), core('entropy.rs')],
    links: ['api', 'travel'],
  },
  {
    id: 'api',
    num: 7,
    title: 'JSON API',
    layer: 'core',
    summary: '一个分发器：call(method, params) → result。CLI、HTTP、WebAssembly 三个入口共用它，所以三处的行为完全一致。',
    duties: [
      '只读查询：info、stats、tree、read、versions、chunks、log、events、timeline、diff …',
      '变更：restore、undo、tag、guardian.*、gc',
      '仿真专用的 fs.* 与 sim.*：浏览器里始终可用，实时模式下拒绝',
    ],
    structures: [
      { name: '{"method", "params"}', note: '请求；应答是 {ok, result}，或 {ok: false, error: {code, message}}' },
      { name: 'Errno', note: '错误码的数值与 Linux errno 一致，FUSE 适配层可以直接回传给内核' },
    ],
    sources: [core('api.rs'), core('types.rs'), { path: 'docs/SPEC.md' }],
    links: ['ns', 'wasm'],
  },

  // ------------------------------------------------------------------ 存储
  {
    id: 'backend',
    title: 'Backend trait',
    mono: true,
    layer: 'storage',
    summary: '内核对存储的全部要求只是一个极小的“追加写 + 随机读”对象接口，底下是磁盘目录、内存还是浏览器，它并不关心。',
    duties: [
      'DirBackend：宿主文件系统上的一个目录，真正挂载时使用',
      'MemBackend：纯内存，用于单元测试与浏览器演示',
      'FaultyBackend：故障注入包装器，模拟任意时刻掉电，用来验证崩溃一致性',
    ],
    structures: [{ name: 'trait Backend', note: 'list、read_at、append、put、truncate、remove、sync' }],
    sources: [core('backend.rs')],
    links: ['store', 'wasm'],
  },
  {
    id: 'store',
    title: 'store/',
    mono: true,
    layer: 'storage',
    summary: '落在磁盘上的全部内容：数据块的段文件和事务日志，两者都只追加。',
    duties: [
      'chunks-NNNNNN.seg：数据块的段文件；旁边的 .idx 是它的旁路索引',
      'journal-NNNNNN.log：事务日志；checkpoint-NNNNNN.ckpt：检查点，有了它重放只需从检查点之后开始',
      'rewind fsck <store>：重算每个块的 BLAKE3，校验“地址即内容”',
    ],
    structures: [
      { name: '段记录', note: '46 字节记录头 + 压缩后的块' },
      { name: '日志记录', note: '[len: u32] [crc32: u32] [payload]' },
    ],
    sources: [core('chunkstore.rs'), core('journal.rs')],
    links: [],
    noFile: true,
  },

  // ------------------------------------------------------------------ 浏览器
  {
    id: 'wasm',
    title: 'rewind-wasm',
    mono: true,
    layer: 'browser',
    summary: '同一份 rewind-core 编译到 wasm32：导出三个 C ABI 函数，没有任何 import。存储用的是 MemBackend。',
    duties: [
      'rw_alloc / rw_free：在线性内存里分配与释放',
      'rw_call：JSON 进、JSON 出，背后就是 JSON API 的分发器',
      '浏览器里没有系统时钟，由宿主页面通过 sim.clock 设置与推进时间',
      '浏览器版把分块参数调得很小：几十 KB 的示例工程也能切出许多块，去重和块布局才看得见',
    ],
    structures: [{ name: 'rw_call(ptr, len) → u64', note: '返回值是 (resp_ptr << 32) | resp_len' }],
    sources: [{ path: 'crates/rewind-wasm/src/lib.rs' }],
    links: ['web'],
  },
  {
    id: 'web',
    title: '这个网页',
    layer: 'browser',
    summary: '你正在看的页面。同一套前端有三种驱动，对上面的面板、终端、场景脚本来说都只是一个 call(method, params)。',
    duties: [
      'wasm：rewind-core 编译成 WebAssembly，内联在这个 HTML 里运行',
      'live：页面由守护进程托管时，连接真实挂载的文件系统',
      'mock：JS 写的模拟内核，只在真实内核加载失败时兜底',
    ],
    structures: [{ name: 'Driver', note: 'kind、label、canSimulate、call()' }],
    sources: [{ path: 'web/src/drivers/index.ts' }, { path: 'web/src/api/types.ts' }, { path: 'web/src/core/session.ts' }],
    links: [],
  },
];

export const MODULE_BY_ID: Record<string, ArchModule> = Object.fromEntries(MODULES.map((m) => [m.id, m]));

/** 双向的邻接表：A 列了 B，B 也就连着 A。 */
export const NEIGHBORS: Record<string, string[]> = (() => {
  const sets: Record<string, Set<string>> = Object.fromEntries(MODULES.map((m) => [m.id, new Set<string>()]));
  for (const m of MODULES) {
    for (const other of m.links) {
      if (!sets[other]) throw new Error(`architecture.ts: ${m.id} 连着一个不存在的模块 ${other}`);
      sets[m.id].add(other);
      sets[other].add(m.id);
    }
  }
  // 保持 MODULES 里的顺序（自上而下），界面上列出来才稳定
  return Object.fromEntries(MODULES.map((m) => [m.id, MODULES.filter((o) => sets[m.id].has(o.id)).map((o) => o.id)]));
})();

/** 同一份内核的三个去处：时间与进程都由调用方传入（Ctx），所以换个宿主不需要改内核。 */
export const HOSTS: { where: string; crate: string; backend: string; clock: string; actors: string }[] = [
  {
    where: 'FUSE 守护进程',
    crate: 'rewind-fuse',
    backend: 'DirBackend：磁盘上的一个目录',
    clock: '系统时钟',
    actors: '读 /proc/<pid> 得到的真实进程',
  },
  {
    where: 'WebAssembly（本页）',
    crate: 'rewind-wasm',
    backend: 'MemBackend：浏览器的内存',
    clock: '页面用 sim.clock 设置与推进',
    actors: '页面用 sim.actor 注册的模拟进程',
  },
  {
    where: '单元测试与性质测试',
    crate: 'rewind-core',
    backend: 'MemBackend，以及注入掉电的 FaultyBackend',
    clock: '确定性的模拟时钟',
    actors: '测试自己指定的 ActorId',
  },
];
