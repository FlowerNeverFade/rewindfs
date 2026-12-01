// 截图目录里的 README.md（文件名 + 内容的清单）。两个脚本各产出一组截图，各自把清单存成 JSON，再由这里合成一份 README：
//   shots.mjs        → shots.json       展示版（file:// 打开构建产物，浏览器里的内核）
//   verify-live.mjs  → live-shots.json  实时模式（页面连着服务器上真实挂载的 RewindFS）
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export function saveShotList(outDir, file, meta, list) {
  writeFileSync(resolve(outDir, file), JSON.stringify({ ...meta, at: new Date().toLocaleString('zh-CN', { hour12: false }), list }, null, 2) + '\n');
}

export function writeShotsReadme(outDir) {
  const load = (file) => {
    const p = resolve(outDir, file);
    if (!existsSync(p)) return null;
    const j = JSON.parse(readFileSync(p, 'utf8'));
    j.list = j.list.filter(([name]) => existsSync(resolve(outDir, name)));
    return j.list.length ? j : null;
  };
  const table = (list) => `| 文件 | 内容 |\n|---|---|\n${list.map(([n, w]) => `| \`${n}\` | ${w} |`).join('\n')}\n`;
  const main = load('shots.json');
  const live = load('live-shots.json');
  let md = '# RewindFS 展示网页 · 界面截图\n\n除特别注明外均为 1920×1080，由真实 Chrome 截取。数字都是页面当场显示的，不是评测结果。\n';
  if (main) {
    md += `\n## 展示版（浏览器里的真实内核）\n\n由 \`rewindfs/web/scripts/shots.mjs\` 生成（${main.at}），来源是构建产物 \`web/dist/index.html\`（file:// 打开）。\n重新生成：\`cd rewindfs/web && npm run build && npm run shots\`。\n\n${table(main.list)}`;
  }
  if (live) {
    md += `\n## 实时模式（页面连着真实挂载的 RewindFS）\n\n由 \`rewindfs/web/scripts/verify-live.mjs\` 生成（${live.at}）：同一个 \`dist/index.html\` 由服务器上的 \`rewind mount --http\` 托管，\n画面里的每个操作都是在挂载点里用真实的 shell 做的（进程名、进程号、时延都是真的）。挂载点：\`${live.mountpoint ?? '?'}\`，内核 ${live.version ?? '?'}。\n重新生成的办法见 \`web/README.md\` 的“检查实时模式”。\n\n${table(live.list)}`;
  }
  writeFileSync(resolve(outDir, 'README.md'), md);
  return (main?.list.length ?? 0) + (live?.list.length ?? 0);
}
