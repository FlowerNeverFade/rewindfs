/**
 * 课程、学院、专业、小组成员与源码仓库。页脚和导航栏都从这里取；数据在 project.json（scripts/verify.mjs 也读它，核对页面上写的是不是这一份）。
 * 成员的写法与其它交付物（说明文档封面、PPT、视频片尾、海报）统一：
 *   屈浩龙（组长）· 杨皓云（技术负责人）· 向宸德 · 李殊涵 · 申雨雪（主讲）· 闻静涵
 * 网页随仓库公开在 GitHub 上，所以不放指导教师的姓名；班级、学号也不放。
 */
import data from './project.json';

export interface Member {
  name: string;
  /** 在小组里的角色（组长、技术负责人、主讲）；没有就不写括号 */
  role?: string;
}

export const COURSE: string = data.course;
export const SCHOOL: string = data.school;
export const MAJOR: string = data.major;
export const TEAM: Member[] = data.team;
export const REPO: { url: string; label: string } = data.repo;

/** 一个成员的写法：“杨皓云（技术负责人）”或“向宸德”。 */
export const memberText = (m: Member) => (m.role ? `${m.name}（${m.role}）` : m.name);

/**
 * 紧跟在 prev 后面的分隔符。前一项以全角括号结尾时，括号自带留白，只写“· ”；否则写“ · ”。
 * 这样拼出来的一行与其它交付物里的写法逐字相同。
 */
export const memberSep = (prev: Member) => (prev.role ? '· ' : ' · ');
