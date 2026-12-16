#!/usr/bin/env node
/**
 * 静态博客生成器
 *
 *   node build.mjs            正式构建（忽略 draft: true 的文章）
 *   node build.mjs --drafts   连草稿一起生成
 *
 * 输入：posts/*.md、content/*.md、src/assets/*
 * 输出：dist/
 */

import { readFile, writeFile, mkdir, rm, readdir, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderMarkdown, parseFrontMatter, toPlainText, slugify } from './src/markdown.mjs';
import {
  renderHome,
  renderPost,
  renderArchive,
  renderMonthPage,
  renderTags,
  renderTagPage,
  renderModule,
  renderPage,
  render404,
  renderFeed,
  yearOf,
} from './src/templates.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const POSTS_DIR = path.join(ROOT, 'posts');
const PAGES_DIR = path.join(ROOT, 'content');
const ASSETS_DIR = path.join(ROOT, 'src', 'assets');
const OUT_DIR = path.join(ROOT, 'dist');

const includeDrafts = process.argv.includes('--drafts');

/** 每次都重新读配置，配合 serve.mjs 的热重建，改配置也能立刻生效 */
async function loadSite() {
  const mod = await import(`./site.config.mjs?v=${Date.now()}`);
  return mod.default;
}

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

/**
 * 递归列出目录下所有 .md 文件（含子目录）。
 *
 * 子文件夹只是本地的整理方式，URL 仍然按文件名生成，不受目录层级影响。
 * 以 . 或 _ 开头的目录和文件会被跳过（如 .obsidian、_drafts 草稿区）。
 */
async function listMarkdown(dir) {
  const files = [];

  async function walk(current) {
    let entries = [];
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('_') || entry.name.startsWith('.')) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        files.push(full);
      }
    }
  }

  await walk(dir);
  return files.sort();
}

async function writeOut(relative, contents) {
  const target = path.join(OUT_DIR, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, contents, 'utf8');
  return target;
}

/* ------------------------------------------------------------------ */
/* 文章图片                                                            */
/* ------------------------------------------------------------------ */

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.avif', '.bmp']);

/**
 * 递归扫描 posts/ 与 content/ 下的图片，建立「文件名 → 绝对路径」索引。
 *
 * 这样文章里无论写 `![[DVWA_1.png]]`（Obsidian wiki 语法）
 * 还是 `![](图片/DVWA_1.png)`（标准语法），都能找到同一个文件，
 * 不必关心图片实际放在哪个子目录里。
 */
async function scanImages() {
  const byName = new Map(); // 文件名（小写）→ 绝对路径
  const byRel = new Map(); // 相对 posts/ 的路径（小写）→ 绝对路径

  async function walk(dir, base = dir) {
    let entries = [];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, base);
        continue;
      }
      if (!IMAGE_EXT.has(path.extname(entry.name).toLowerCase())) continue;

      const rel = path.relative(base, full).split(path.sep).join('/');
      byRel.set(rel.toLowerCase(), full);
      byName.set(entry.name.toLowerCase(), full);
      // 同名文件以先出现的为准，冲突时给出提示
      if (byName.has(entry.name.toLowerCase()) && byName.get(entry.name.toLowerCase()) !== full) {
        byName.set(entry.name.toLowerCase(), full);
      }
    }
  }

  await walk(POSTS_DIR);
  await walk(PAGES_DIR);
  return { byName, byRel };
}

/**
 * 把文章里引用的图片挑出来并复制到 dist/images/。
 *
 * 支持两种写法：
 *   ![[DVWA_1.png]]            按文件名在全库找
 *   ![说明](图片/DVWA_1.png)   相对 posts/ 的路径
 * 外链（http/https）原样保留，不复制。
 */
/**
 * 剥掉围栏代码块与行内代码。
 *
 * 代码块里出现的 ![](x.png) 通常是「如何写图片」的示例文本，
 * 不是真的要引用那个文件，所以扫描图片前必须先剔除，
 * 否则样例文章会不断报「图片找不到」。
 */
function stripCode(markdown) {
  return String(markdown)
    .replace(/^```[\s\S]*?^```/gm, '')
    .replace(/^~~~[\s\S]*?^~~~/gm, '')
    .replace(/`[^`\n]*`/g, '');
}

async function collectAndCopyImages(posts, warnings) {
  const { byName, byRel } = await scanImages();
  const refRe = /!\[\[([^\]|]+?)(?:\|[^\]]*)?\]\]|!\[[^\]]*\]\(([^)\s]+)\)/g;
  const copied = new Map(); // 源绝对路径 → dist 内的相对路径
  let missing = 0;

  await mkdir(path.join(OUT_DIR, 'images'), { recursive: true });

  for (const post of posts) {
    const refs = [];
    let m;
    refRe.lastIndex = 0;
    const scannable = stripCode(post.body);
    while ((m = refRe.exec(scannable)) !== null) refs.push((m[1] ?? m[2] ?? '').trim());

    for (const raw of refs) {
      if (!raw || /^(https?:)?\/\//i.test(raw) || raw.startsWith('data:')) continue;

      const cleaned = decodeURIComponent(raw).replace(/^\.\//, '');
      const key = cleaned.toLowerCase();
      const file = byRel.get(key) ?? byName.get(path.basename(key));

      if (!file) {
        warnings.push(`${post.file}.md 引用的图片找不到：${raw}`);
        missing++;
        continue;
      }
      if (copied.has(file)) continue;

      // 用原名放进 dist/images/，重名时加短哈希前缀避免互相覆盖
      let name = path.basename(file);
      const taken = new Set([...copied.values()].map((p) => path.basename(p)));
      if (taken.has(name)) {
        const stem = path.basename(name, path.extname(name));
        name = `${stem}-${Buffer.from(file).toString('hex').slice(0, 4)}${path.extname(name)}`;
      }
      const dest = path.join(OUT_DIR, 'images', name);
      await copyFile(file, dest);
      copied.set(file, `images/${name}`);
    }
  }

  return { copied, missing };
}

/** 把渲染结果里的图片地址改写成 dist 内的真实路径 */
function rewriteImageSrc(html, copied) {
  const byName = new Map([...copied.keys()].map((abs) => [path.basename(abs).toLowerCase(), copied.get(abs)]));
  return html.replace(/<img src="([^"]+)"/g, (whole, src) => {
    if (/^(https?:)?\/\//i.test(src) || src.startsWith('data:')) return whole;
    const key = decodeURIComponent(src).replace(/^\.\//, '');
    const hit = byName.get(path.basename(key).toLowerCase());
    return hit ? `<img src="../${hit}"` : whole;
  });
}

/** 中文按字计、英文按词计，取一个粗糙但够用的阅读时长 */
function readingMinutes(plainText) {
  const cjk = (plainText.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) || []).length;
  const words = (plainText.replace(/[\u3400-\u4dbf\u4e00-\u9fff]/g, ' ').match(/[A-Za-z0-9_'’-]+/g) || []).length;
  return Math.max(1, Math.round(cjk / 350 + words / 220));
}

function truncate(text, max = 88) {
  const value = text.trim();
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

function normalizeDate(value, fallbackFromName) {
  const raw = String(value ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  if (fallbackFromName) return fallbackFromName;
  return new Date().toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------ */
/* 读取文章                                                            */
/* ------------------------------------------------------------------ */

async function loadPosts() {
  const files = await listMarkdown(POSTS_DIR);
  const posts = [];
  const warnings = [];

  for (const file of files) {
    const base = path.basename(file, '.md');
    // 相对 posts/ 的路径（去掉 .md），只用于提示信息里区分同名文件
    const rel = path.relative(POSTS_DIR, file).split(path.sep).join('/').replace(/\.md$/, '');
    const raw = await readFile(file, 'utf8');
    const { data, body } = parseFrontMatter(raw);

    const dateFromName = /^(\d{4}-\d{2}-\d{2})/.exec(base)?.[1];
    const date = normalizeDate(data.date, dateFromName);

    if (data.draft === true && !includeDrafts) continue;
    if (!data.title) warnings.push(`${rel}.md 缺少 title，已用文件名代替`);
    if (!data.date && !dateFromName) warnings.push(`${rel}.md 缺少 date，已用今天代替`);

    const title = data.title ? String(data.title) : base;
    // 文件名里的日期前缀不进 URL，保持短链接
    const slugSource = data.slug ? String(data.slug) : base.replace(/^\d{4}-\d{2}-\d{2}-?/, '') || base;
    const slug = slugify(slugSource);

    const { html, headings } = renderMarkdown(body);
    const plain = toPlainText(body);

    const tags = (Array.isArray(data.tags) ? data.tags : data.tags ? [data.tags] : []).map((name) => String(name).trim()).filter(Boolean);

    // 内容模块与小分类：module 决定归入左侧栏的哪一块，sub 是块内的小分类
    // （sub 万一被写成数组也取第一个，不让小分类静默丢失）
    const moduleName = data.module ? String(data.module).trim() : '';
    const rawSub = Array.isArray(data.sub) ? data.sub[0] : data.sub;
    const subName = rawSub ? String(rawSub).trim() : '';

    posts.push({
      file: rel,
      slug,
      title,
      date,
      summary: data.summary ? String(data.summary) : truncate(plain, 96),
      tags,
      moduleName,
      subName,
      // 置顶：pinned: true（也接受 top / sticky 两种写法）
      pinned: data.pinned === true || data.top === true || data.sticky === true,
      draft: data.draft === true,
      minutes: readingMinutes(plain),
      html,
      headings,
      body,
      url: `posts/${slug}.html`,
    });
  }

  // 日期倒序；同一天按标题稳定排序
  posts.sort((a, b) => (a.date === b.date ? a.title.localeCompare(b.title, 'zh') : a.date < b.date ? 1 : -1));

  // slug 去重
  const used = new Map();
  for (const post of posts) {
    const count = used.get(post.slug) ?? 0;
    used.set(post.slug, count + 1);
    if (count > 0) {
      post.slug = `${post.slug}-${count + 1}`;
      post.url = `posts/${post.slug}.html`;
      warnings.push(`slug 重复：${post.file}.md 已改为 ${post.slug}`);
    }
  }

  return { posts, warnings };
}

/** 汇总标签，返回 [{ name, slug, count }]，按文章数倒序 */
function collectTags(posts) {
  const map = new Map();
  const slugSeen = new Map();

  for (const post of posts) {
    post.tags = post.tags.map((name) => {
      if (!map.has(name)) {
        let slug = slugify(name);
        const seen = slugSeen.get(slug) ?? 0;
        slugSeen.set(slug, seen + 1);
        if (seen > 0) slug = `${slug}-${seen + 1}`;
        map.set(name, { name, slug, count: 0 });
      }
      const tag = map.get(name);
      tag.count += 1;
      return { name: tag.name, slug: tag.slug };
    });
  }

  return [...map.values()].sort((a, b) => (b.count === a.count ? a.name.localeCompare(b.name, 'zh') : b.count - a.count));
}

/* ------------------------------------------------------------------ */
/* 内容模块与小分类                                                    */
/* ------------------------------------------------------------------ */

/**
 * 把文章归入模块。
 *
 * 模块清单以 site.config.mjs 里的 modules 为骨架（决定顺序和描述），
 * 文章里出现配置中没有的模块时会自动补到末尾，所以加新模块只要在文章里写
 * module: 新模块名 就行，不必先改配置。
 */
function collectModules(posts, site) {
  const warningList = [];
  const modules = [];
  const byName = new Map();

  const create = (key, name, desc = '') => {
    const mod = {
      key,
      name,
      desc,
      posts: [],
      subs: [], // [{ name, count }]
      subIndex: new Map(),
      months: [],
    };
    modules.push(mod);
    byName.set(name, mod);
    return mod;
  };

  // 1) 先按配置铺好骨架
  const usedKeys = new Set();
  for (const entry of site.modules ?? []) {
    let key = slugify(String(entry.key || entry.name));
    while (usedKeys.has(key)) key = `${key}-2`;
    usedKeys.add(key);
    const mod = create(key, String(entry.name), entry.desc ? String(entry.desc) : '');
    mod.declaredSubs = (entry.subs ?? []).map((s) => String(s));
  }

  // 2) 再把文章挂上去
  const defaultName = site.defaultModule || '未分类';
  for (const post of posts) {
    const name = post.moduleName || defaultName;
    if (!byName.has(name)) {
      let key = slugify(name);
      while (usedKeys.has(key)) key = `${key}-2`;
      usedKeys.add(key);
      const mod = create(key, name);
      mod.declaredSubs = [];
      if (post.moduleName) warningList.push(`模块「${name}」不在 site.config.mjs 的 modules 中，已自动加入左侧栏`);
    }

    const mod = byName.get(name);
    post.module = { name: mod.name, key: mod.key, url: mod.url };
    mod.posts.push(post);

    // 小分类计数：没写 sub 的归入「未分类」，但它不进筛选条
    const subName = post.subName || '';
    post.sub = subName;
    if (subName) {
      if (!mod.subIndex.has(subName)) {
        const sub = { name: subName, count: 0 };
        mod.subIndex.set(subName, sub);
        mod.subs.push(sub);
      }
      mod.subIndex.get(subName).count += 1;
    }
  }

  // 3) 小分类排序：配置里列出的优先，其余按文章数倒序
  for (const mod of modules) {
    const order = new Map((mod.declaredSubs ?? []).map((name, i) => [name, i]));
    mod.subs.sort((a, b) => {
      const oa = order.has(a.name) ? order.get(a.name) : Number.MAX_SAFE_INTEGER;
      const ob = order.has(b.name) ? order.get(b.name) : Number.MAX_SAFE_INTEGER;
      if (oa !== ob) return oa - ob;
      return b.count === a.count ? a.name.localeCompare(b.name, 'zh') : b.count - a.count;
    });
    delete mod.declaredSubs;
  }

  return { modules, warningList };
}

/* ------------------------------------------------------------------ */
/* 按月分组                                                            */
/* ------------------------------------------------------------------ */

const MONTH_NAMES = ['一月', '二月', '三月', '四月', '五月', '六月', '七月', '八月', '九月', '十月', '十一月', '十二月'];

function monthKeyOf(date) {
  return String(date).slice(0, 7); // '2026-08'
}

function monthMeta(key) {
  const [year, month] = key.split('-');
  const idx = Number(month) - 1;
  return {
    key,
    year,
    month,
    label: `${year} 年 ${MONTH_NAMES[idx] ?? `${Number(month)} 月`}`,
    url: `pages/${key}.html`,
  };
}

/** 把一组文章按自然月切块，返回 [{ key, label, url, posts }]（从新到旧） */
function groupByMonth(list) {
  const months = [];
  const indexOf = new Map();
  for (const post of list) {
    const key = monthKeyOf(post.date);
    if (!indexOf.has(key)) {
      indexOf.set(key, months.length);
      months.push({ ...monthMeta(key), posts: [] });
    }
    months[indexOf.get(key)].posts.push(post);
  }
  return months;
}

/* ------------------------------------------------------------------ */
/* 构建                                                                */
/* ------------------------------------------------------------------ */

export async function build() {
  const started = Date.now();
  const site = await loadSite();
  await rm(OUT_DIR, { recursive: true, force: true });
  await mkdir(OUT_DIR, { recursive: true });

  const { posts, warnings } = await loadPosts();
  const tagCloud = collectTags(posts);
  const postsByTag = new Map(tagCloud.map((t) => [t.name, []]));
  for (const post of posts) for (const tag of post.tags) postsByTag.get(tag.name)?.push(post);

  // --- 内容模块：左侧栏的骨架 + 每个模块自己的按月分组 ---
  const { modules, warningList } = collectModules(posts, site);
  warnings.push(...warningList);
  for (const mod of modules) {
    mod.url = `modules/${mod.key}.html`;
    // 置顶文章单独成组放在最前，不再重复出现在月份分组里
    mod.pinned = mod.posts.filter((p) => p.pinned);
    mod.months = groupByMonth(mod.posts.filter((p) => !p.pinned));
  }
  // 没有文章的空模块不进左侧栏，避免点进去是空的
  const visibleModules = modules.filter((m) => m.posts.length > 0);
  const moduleNav = {
    modules: visibleModules.map((m) => ({
      key: m.key,
      name: m.name,
      url: m.url,
      count: m.posts.length,
    })),
    total: posts.length,
  };

  // --- 按月分组：posts 已按日期倒序，所以 months 天然是从新到旧 ---
  const months = groupByMonth(posts);

  // --- 文章图片：复制进 dist/images/ 并把正文里的地址改成真实路径 ---
  const { copied: imageMap, missing: missingImages } = await collectAndCopyImages(posts, warnings);
  if (imageMap.size) {
    for (const post of posts) post.html = rewriteImageSrc(post.html, imageMap);
  }

  // --- 首页：置顶文章单独成组，其余按月分块 ---
  const pinnedPosts = posts.filter((p) => p.pinned);
  // 首页的月份分组要排除置顶文章，否则同一篇会出现两次
  const unpinnedMonths = groupByMonth(posts.filter((p) => !p.pinned));

  const monthsOnHome = Number(site.postsOnHome) || 0;
  const homeMonths = monthsOnHome > 0 ? unpinnedMonths.slice(0, monthsOnHome) : unpinnedMonths;
  const folded = monthsOnHome > 0 ? unpinnedMonths.slice(monthsOnHome) : [];

  // 月份 chips 要覆盖「首页上真的看得到的月份」：
  // 已展开的分组 + 置顶文章所属的月份（否则那个月点不到）。
  const chipKeys = new Set(homeMonths.map((m) => m.key));
  for (const post of pinnedPosts) chipKeys.add(String(post.date).slice(0, 7));
  const chipMonths = months.filter((m) => chipKeys.has(m.key));

  const blocks = [
    ...(pinnedPosts.length
      ? [{ key: 'pinned', pinned: true, heading: { label: '置顶' }, posts: pinnedPosts }]
      : []),
    ...homeMonths.map((m) => ({
      key: m.key,
      heading: { label: m.label, datetime: m.key, href: m.url },
      posts: m.posts,
    })),
  ];

  await writeOut(
    'index.html',
    renderHome({
      site,
      prefix: '',
      blocks,
      total: posts.length,
      // chips 覆盖已展开的月份与置顶文章所属月份；总月数按全部文章算
      months: chipMonths,
      monthCount: months.length,
      newestMonth: months[0]?.key ?? '',
      moduleNav,
      olderLink: folded.length
        ? {
            url: folded[0].url,
            label: `${folded[0].label} 起 ${folded.reduce((n, m) => n + m.posts.length, 0)} 篇`,
          }
        : null,
    }),
  );

  // --- 模块页：模块 → 小分类 → 按月展示 ---
  await Promise.all(
    visibleModules.map((mod) =>
      writeOut(
        mod.url,
        renderModule({
          site,
          prefix: '../',
          mod,
          moduleNav,
          months: mod.months,
        }),
      ),
    ),
  );

  // 文章页（prefix 用 ../，这样直接双击 dist 里的文件也能打开）
  await Promise.all(
    posts.map((post, index) =>
      writeOut(
        post.url,
        // prev = 更早的一篇，next = 更新的一篇
        renderPost({ site, prefix: '../', post, prev: posts[index + 1], next: posts[index - 1], moduleNav }),
      ),
    ),
  );

  // --- 归档 + 每个月一个独立页面 ---
  const groups = [];
  for (const month of months) {
    const year = month.year;
    let group = groups.find((g) => g.year === year);
    if (!group) groups.push((group = { year, months: [], count: 0 }));
    group.months.push(month);
    group.count += month.posts.length;
  }
  await writeOut('archive.html', renderArchive({ site, prefix: '', groups, total: posts.length, moduleNav }));

  await Promise.all(
    months.map((month, index) =>
      writeOut(
        month.url,
        renderMonthPage({
          site,
          prefix: '../',
          month,
          posts: month.posts,
          newer: months[index - 1], // 更新的一个月
          older: months[index + 1], // 更早的一个月
          moduleNav,
        }),
      ),
    ),
  );

  // 标签
  await writeOut('tags/index.html', renderTags({ site, prefix: '../', tagCloud, moduleNav }));
  for (const tag of tagCloud) {
    await writeOut(
      `tags/${tag.slug}.html`,
      renderTagPage({ site, prefix: '../', tag, posts: postsByTag.get(tag.name), moduleNav }),
    );
  }

  // 独立页面（content/*.md）
  const pageFiles = await listMarkdown(PAGES_DIR);
  const pageKeys = { about: 'about', index: 'about' };
  for (const file of pageFiles) {
    const base = path.basename(file, '.md');
    if (base === 'index') continue;
    const raw = await readFile(file, 'utf8');
    const { data, body } = parseFrontMatter(raw);
    const { html, headings } = renderMarkdown(body);
    const title = data.title ? String(data.title) : base;
    await writeOut(
      `${base}.html`,
      renderPage({
        site,
        prefix: '',
        pageKey: pageKeys[base] ?? '',
        title,
        description: data.summary ? String(data.summary) : '',
        html,
        headings,
        moduleNav,
      }),
    );
  }

  // 404 与 RSS（RSS 里也带上按月归档页）
  await writeOut('404.html', render404({ site, prefix: '', moduleNav }));
  await writeOut(
    'feed.xml',
    renderFeed({
      site,
      posts,
      months: months.map((m) => ({
        url: m.url,
        title: `${m.label}的文章`,
        summary: `${m.label}一共写了 ${m.posts.length} 篇。`,
      })),
    }),
  );

  // 静态资源
  const assets = await readdir(ASSETS_DIR, { withFileTypes: true });
  await mkdir(path.join(OUT_DIR, 'assets'), { recursive: true });
  for (const asset of assets) {
    if (!asset.isFile()) continue;
    await copyFile(path.join(ASSETS_DIR, asset.name), path.join(OUT_DIR, 'assets', asset.name));
  }

  // GitHub Pages 默认会拿 Jekyll 处理站点，遇到以 _ 开头的文件或目录会直接拒绝上传。
  // 放一个空的 .nojekyll 就能关掉 Jekyll，让 _ 开头的资源也能正常发布。
  await writeOut('.nojekyll', '');

  const ms = Date.now() - started;
  console.log(
    `\n  ${site.title} 构建完成 → dist/  (${posts.length} 篇文章 · ${months.length} 个月 · ${tagCloud.length} 个标签 · ${ms}ms)\n`,
  );
  for (const warning of warnings) console.log(`  ! ${warning}`);
  if (warnings.length) console.log('');
  // 由 serve.mjs 调用时它自己会打印地址，这里就不重复了
  if (invokedDirectly) console.log(`  预览：npm run dev   然后打开 http://localhost:4321\n`);
}

// 直接运行时才执行构建；被 serve.mjs 导入时只导出 build()
const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  build().catch((err) => {
    console.error('\n构建失败：', err);
    process.exit(1);
  });
}
