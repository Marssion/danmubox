import type { CleaningRunReport, ComplianceAuditEntry } from '../types/danmu';
import { formatSeconds } from './danmuFormats';
import { GENRE_PROFILES } from './danmuCleaner';

function escHtml(input: string | number | undefined | null): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function auditCategoryLabel(cat: ComplianceAuditEntry['category']): string {
  switch (cat) {
    case 'like_stripped':
      return '第一步 · 点赞数剥离';
    case 'repeat_stripped':
      return '第一步 · 复读计数剥离';
    case 'sticker_stripped':
      return '第一步 · 方括号表情码剥离';
    case 'like_only':
      return '纯点赞/数字';
    case 'platform_term':
      return '平台特征词';
    case 'iptv_noncompliant':
      return 'IPTV 大屏不合规';
    case 'spam_noise':
      return '广告/无效噪声';
    case 'gate1Similarity':
      return '检查1 · 过于相似';
    case 'gate2Drift':
      return '检查2 · 语义跑偏';
    case 'gate3Assertion':
      return '检查3 · 改变剧情含义';
    case 'gate4AiTone':
      return '检查4 · 书面语/标记泄漏';
    case 'gate5EntityOrLen':
      return '检查5 · 合规/实体/字数';
    case 'llm_audit_removed':
      return '大模型终审 · 剔除漏网';
    case 'llm_audit_fixed':
      return '大模型终审 · 纠错修正';
  }
}

export function clusteringMethodText(
  method: CleaningRunReport['usage']['clusteringMethod']
): string {
  if (method === 'embedding') return '向量语义模型聚类';
  if (method === 'llm') return 'LLM 直接语义窗口聚类';
  return '本地词法 + 实体规则聚类';
}

export function generateCleaningAuditHtml(report: CleaningRunReport): string {
  const s = report.stepStats;
  const g = report.gateStats;
  const u = report.usage;
  const totalTokens =
    u.totalTokens ?? u.promptTokens + u.completionTokens + u.embeddingTokens;
  const preCleanTotal = s.s01PreCleanedSymbols ?? s.s02LikeStripped;
  const likeStripped = s.s01LikeStripped ?? s.s02LikeStripped;
  const repeatStripped = s.s01RepeatStripped ?? 0;
  const stickerStripped = s.s01StickerStripped ?? 0;
  const generatedAt = new Date(report.createdAt || Date.now()).toLocaleString('zh-CN', {
    hour12: false,
  });
  const durationMin = (report.episodeDurationSec / 60).toFixed(1);
  const genreLabel = GENRE_PROFILES[report.strategyAnalysis.resolvedGenre]?.label || '自动';

  const entityRows = report.entityStats
    .map(
      (e, idx) => `
      <tr>
        <td class="mono muted">${String(idx + 1).padStart(2, '0')}</td>
        <td class="bold">${escHtml(e.name)}</td>
        <td class="mono">${e.count} 次</td>
        <td>${
          e.source === 'custom'
            ? '手动白名单'
            : e.source === 'show'
              ? '剧集专名库'
              : e.source === 'ai'
                ? '弹幕 AI 甄别'
                : '规则高频提取'
        }</td>
      </tr>`
    )
    .join('');

  const sourceTagLabel = (src: string) =>
    src === 'ai'
      ? 'AI原创'
      : src === 'meme'
        ? '热梗直留'
        : src === 'template'
          ? '模板池'
          : '原句保底';

  const beforeAfterRows = report.moments
    .filter((m) => m.generated.length > 0)
    .slice(0, 60)
    .map((m) => {
      const origHtml = m.sampleTexts
        .slice(0, 3)
        .map((t) => `<div class="sample-line">• ${escHtml(t)}</div>`)
        .join('');
      const outHtml = m.generated
        .map(
          (c) =>
            `<div class="out-line"><span class="src-tag src-${c.source}">${sourceTagLabel(
              c.source
            )}</span> ${escHtml(c.text)}</div>`
        )
        .join('');
      return `
      <tr>
        <td class="mono">
          <div class="bold">${escHtml(m.id)} · ${m.tier}级</div>
          <div class="muted">${formatSeconds(m.minTime)}–${formatSeconds(m.maxTime)}</div>
          <div class="muted">热度 ${m.rawCount}</div>
        </td>
        <td>
          <div class="bold">${escHtml(m.eventCard?.event || m.representativeText)}</div>
          <div class="muted mono">${escHtml(m.eventCard?.emotion || '')} · ${escHtml(m.eventCard?.target || '')} · ${escHtml(m.eventCard?.assertion || '')}</div>
        </td>
        <td>${origHtml}</td>
        <td>${outHtml}</td>
      </tr>`;
    })
    .join('');

  const auditRows = report.complianceAuditLogs
    .map(
      (log, idx) => `
      <tr>
        <td class="mono muted">${idx + 1}</td>
        <td class="mono">${formatSeconds(log.time)}</td>
        <td><span class="audit-cat cat-${log.stage}">${escHtml(auditCategoryLabel(log.category))}</span></td>
        <td>
          <div>${escHtml(log.originalText)}</div>
          ${log.cleanedText ? `<div class="cleaned-arrow">→ 清洗后：${escHtml(log.cleanedText)}</div>` : ''}
        </td>
        <td class="muted">${escHtml(log.reason)}${log.momentId ? ` (${escHtml(log.momentId)})` : ''}</td>
      </tr>`
    )
    .join('');

  const commentRows = report.finalComments
    .map(
      (c, idx) => `
      <tr>
        <td class="mono muted">${idx + 1}</td>
        <td class="mono">${formatSeconds(c.time)}</td>
        <td class="mono muted">${c.time.toFixed(3)}</td>
        <td class="bold">${escHtml(c.text)}</td>
        <td><span class="src-tag src-${c.source}">${sourceTagLabel(c.source)}</span></td>
        <td class="muted">${escHtml(c.momentId)} · ${escHtml(c.eventSummary)}</td>
      </tr>`
    )
    .join('');

  const mp = report.strategyAnalysis.mediaProfile;
  const pb = report.strategyAnalysis.promptPlaybook;
  const preciseGenresText =
    report.strategyAnalysis.preciseGenres && report.strategyAnalysis.preciseGenres.length > 0
      ? report.strategyAnalysis.preciseGenres.join(' · ')
      : mp?.genres && mp.genres.length > 0
        ? mp.genres.join(' · ')
        : '';
  const playbookHtml = pb
    ? `
    <div class="kpi-box" style="margin-top:12px;background:#f5f3ff;border-color:#ddd6fe;">
      <div class="kpi-label" style="color:#6d28d9;font-weight:700;">本集定向清洗策略简报（已自动注入改写与终审 Prompt）</div>
      ${pb.toneGuidance ? `<div style="margin-top:6px;font-size:12px;color:#1e293b;"><b>弹幕口吻与雷区指引：</b>${escHtml(pb.toneGuidance)}</div>` : ''}
      ${pb.memeAndCrossoverNotes ? `<div style="margin-top:5px;font-size:12px;color:#1e293b;"><b>热梗 / 谐音梗与联动提醒：</b>${escHtml(pb.memeAndCrossoverNotes)}</div>` : ''}
      ${
        pb.typoPairs && pb.typoPairs.length > 0
          ? `<div style="margin-top:5px;font-size:12px;color:#1e293b;"><b>本片易错专名纠偏：</b>${escHtml(
              pb.typoPairs.map((p) => `${p.wrong}→${p.right}`).join('、')
            )}</div>`
          : ''
      }
      ${
        pb.plotSafeExemptions && pb.plotSafeExemptions.length > 0
          ? `<div style="margin-top:5px;font-size:12px;color:#1e293b;"><b>本片正常剧情豁免词（不放宽红线）：</b>${escHtml(
              pb.plotSafeExemptions.join('、')
            )}</div>`
          : ''
      }
      ${
        pb.episodeNoiseTerms && pb.episodeNoiseTerms.length > 0
          ? `<div style="margin-top:5px;font-size:12px;color:#1e293b;"><b>本集自动诊断非剧情杂讯词（仅对本集生效）：</b>${escHtml(
              pb.episodeNoiseTerms.join('、')
            )}</div>`
          : ''
      }
      ${
        pb.aliasGroups && pb.aliasGroups.length > 0
          ? `<div style="margin-top:5px;font-size:12px;color:#1e293b;"><b>角色 / 译名等价别名组：</b>${escHtml(
              pb.aliasGroups.map((g) => g.join('=')).join('；')
            )}</div>`
          : ''
      }
    </div>`
    : '';
  const dossierHtml =
    mp || report.strategyAnalysis.showBackgroundBrief || pb
      ? `
  <!-- 0. Verified Media Dossier -->
  <section class="section">
    <div class="section-head">
      <h2>影视作品与当集核实档案</h2>
      <span class="muted">${
        mp?.userVerified ? '工作台已人工核实修改' : mp?.matched ? `联网检索来源：${escHtml(mp.sources?.join(' / ') || '多源检索')}` : '本地规则识别'
      }</span>
    </div>
    <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;">
      <div class="kpi-box">
        <div class="kpi-label">匹配作品 / 年代 / 地区 / 细分题材</div>
        <div style="font-weight:700;margin-top:4px;">${escHtml(mp?.matchedTitle || report.title)}${mp?.year ? ` (${escHtml(mp.year)})` : ''}</div>
        <div class="kpi-sub">${escHtml([mp?.countries?.join(' / '), preciseGenresText].filter(Boolean).join(' · ') || genreLabel)}</div>
        ${mp?.settingNotes ? `<div style="margin-top:6px;font-size:12px;color:#0f172a;"><b>设定边界：</b>${escHtml(mp.settingNotes)}</div>` : ''}
        ${report.strategyAnalysis.showBackgroundBrief ? `<div style="margin-top:6px;font-size:12px;color:#334155;"><b>核验摘要：</b>${escHtml(report.strategyAnalysis.showBackgroundBrief)}</div>` : ''}
      </div>
      <div class="kpi-box">
        <div class="kpi-label">当集剧情简介与核实关键词</div>
        ${mp?.episodeTitle ? `<div style="font-weight:700;margin-top:4px;">${escHtml(mp.episodeTitle)}</div>` : ''}
        ${mp?.episodeSynopsis ? `<div style="margin-top:4px;font-size:12px;color:#334155;">${escHtml(mp.episodeSynopsis)}</div>` : mp?.synopsis ? `<div style="margin-top:4px;font-size:12px;color:#334155;">${escHtml(mp.synopsis.slice(0, 260))}</div>` : '<div class="kpi-sub">未填写当集简介</div>'}
        ${mp?.keywords && mp.keywords.length > 0 ? `<div style="margin-top:6px;font-size:11px;color:#475569;"><b>核实关键词：</b>${escHtml(mp.keywords.join('、'))}</div>` : ''}
      </div>
    </div>
    ${playbookHtml}
  </section>`
      : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>弹幕清洗审核与溯源报告 - ${escHtml(report.title)} ${escHtml(report.episode)}</title>
<style>
  :root {
    --bg: #f8fafc;
    --card: #ffffff;
    --border: #e2e8f0;
    --text: #0f172a;
    --muted: #64748b;
    --blue: #2563eb;
    --orange: #ea580c;
    --green: #059669;
    --navy: #0f172a;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif;
    background: var(--bg);
    color: var(--text);
    line-height: 1.55;
    font-size: 13px;
  }
  .container { max-width: 1220px; margin: 0 auto; padding: 28px 24px 64px; }
  .header {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 22px 24px;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    margin-bottom: 22px;
  }
  .title-bar { display: flex; align-items: center; gap: 10px; }
  .accent-bar { width: 5px; height: 26px; border-radius: 3px; background: var(--orange); }
  h1 { margin: 0; font-size: 20px; font-weight: 700; }
  .subtitle { color: var(--muted); font-size: 12px; margin-top: 4px; }
  .print-btn {
    border: 1px solid var(--border);
    background: var(--navy);
    color: #fff;
    padding: 8px 16px;
    border-radius: 8px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }
  .section {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 20px 22px;
    margin-bottom: 20px;
  }
  .section-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 14px;
  }
  h2 {
    margin: 0;
    font-size: 16px;
    font-weight: 700;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  h2::before {
    content: "";
    display: inline-block;
    width: 4px;
    height: 16px;
    border-radius: 2px;
    background: var(--orange);
  }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-variant-numeric: tabular-nums; }
  .muted { color: var(--muted); }
  .bold { font-weight: 600; }

  /* 14-Step Pipeline Grid */
  .step-rows { display: flex; flex-direction: column; gap: 10px; }
  .step-row { display: grid; grid-template-columns: 128px 1fr; gap: 10px; align-items: stretch; }
  .row-badge {
    border-radius: 10px;
    padding: 12px 10px;
    color: #fff;
    display: flex;
    flex-direction: column;
    justify-content: center;
    align-items: center;
    text-align: center;
  }
  .row-badge .rb-title { font-weight: 700; font-size: 13px; }
  .row-badge .rb-sub { font-size: 11px; opacity: 0.85; margin-top: 2px; }
  .badge-1 { background: #0f172a; }
  .badge-2 { background: #2563eb; }
  .badge-3 { background: #ea580c; }
  .badge-4 { background: #059669; }
  .row-cards { display: grid; gap: 8px; }
  .cols-4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .cols-5 { grid-template-columns: repeat(5, minmax(0, 1fr)); }
  .cols-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .cols-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .step-card {
    border-radius: 10px;
    border: 1px solid var(--border);
    padding: 10px 12px;
    background: #fff;
  }
  .step-card.tint-blue { background: #eff6ff; border-color: #bfdbfe; }
  .step-card.tint-orange { background: #fff7ed; border-color: #fed7aa; }
  .step-card.tint-green { background: #ecfdf5; border-color: #a7f3d0; }
  .step-num { font-weight: 700; margin-right: 4px; }
  .tint-blue .step-num, .step-card.plain .step-num { color: var(--blue); }
  .tint-orange .step-num { color: var(--orange); }
  .tint-green .step-num { color: var(--green); }
  .step-title { font-weight: 700; font-size: 13px; margin-bottom: 4px; }
  .step-metric { font-size: 12px; color: #334155; }

  /* KPI Compare Grid */
  .kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
  .kpi-box {
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 14px;
    background: #f8fafc;
  }
  .kpi-label { font-size: 11px; color: var(--muted); }
  .kpi-val { font-size: 20px; font-weight: 700; margin-top: 4px; }
  .kpi-sub { font-size: 11px; color: var(--muted); margin-top: 4px; }

  /* Machine Check Cards */
  .gate-grid { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 12px; }
  .gate-card {
    border: 1px solid var(--border);
    border-top: 4px solid var(--blue);
    border-radius: 10px;
    padding: 14px;
    background: #fff;
  }
  .gate-card.warn { border-top-color: var(--orange); }
  .gate-card.ok { border-top-color: var(--green); }
  .gate-idx { font-size: 11px; font-weight: 700; color: var(--blue); }
  .gate-card.warn .gate-idx { color: var(--orange); }
  .gate-card.ok .gate-idx { color: var(--green); }
  .gate-name { font-size: 14px; font-weight: 700; margin: 4px 0 6px; }
  .gate-desc { font-size: 12px; color: #475569; }
  .gate-count { margin-top: 10px; font-size: 12px; font-weight: 700; color: var(--text); }

  /* Tables */
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th {
    text-align: left;
    padding: 9px 10px;
    background: #f1f5f9;
    color: #475569;
    font-weight: 600;
    border-bottom: 1px solid var(--border);
  }
  td {
    padding: 8px 10px;
    border-bottom: 1px solid #eef2f7;
    vertical-align: top;
  }
  .sample-line { color: #64748b; margin-bottom: 3px; }
  .out-line { margin-bottom: 4px; }
  .src-tag {
    display: inline-block;
    font-size: 10px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 4px;
    margin-right: 4px;
  }
  .src-ai { background: #dbeafe; color: #1d4ed8; }
  .src-meme { background: #ede9fe; color: #6d28d9; }
  .src-template { background: #f1f5f9; color: #475569; }
  .src-original { background: #fef3c7; color: #b45309; }
  .audit-cat {
    display: inline-block;
    font-size: 11px;
    font-weight: 600;
    padding: 2px 7px;
    border-radius: 4px;
    white-space: nowrap;
  }
  .cat-stage1_like_strip { background: #e0f2fe; color: #0369a1; }
  .cat-stage1_filter { background: #fee2e2; color: #b91c1c; }
  .cat-stage4_gate { background: #ffedd5; color: #c2410c; }
  .cat-stage5_llm_audit { background: #f3e8ff; color: #7e22ce; }
  .cleaned-arrow { font-size: 11px; color: #059669; margin-top: 3px; }

  @media (max-width: 960px) {
    .step-row { grid-template-columns: 1fr; }
    .cols-4, .cols-5, .cols-3, .cols-2, .kpi-grid, .gate-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  @media print {
    body { background: #fff; }
    .print-btn { display: none; }
    .section, .header { break-inside: avoid; }
  }
</style>
</head>
<body>
<div class="container">
  <header class="header">
    <div>
      <div class="title-bar">
        <div class="accent-bar"></div>
        <h1>弹幕清洗审核与溯源报告：${escHtml(report.title)} · ${escHtml(report.episode)}</h1>
      </div>
      <div class="subtitle mono">
        生成时间：${escHtml(generatedAt)} · 剧集时长：${durationMin} 分钟 · 题材档位：${escHtml(genreLabel)}（滑窗 ${report.strategyAnalysis.windowSec}s）· 聚类方式：${escHtml(clusteringMethodText(report.usage.clusteringMethod))} · 耗时：${(report.elapsedMs / 1000).toFixed(1)}s
      </div>
    </div>
    <button class="print-btn" onclick="window.print()">打印 / 另存为 PDF</button>
  </header>
  ${dossierHtml}

  <!-- 1. 14-Step Pipeline -->
  <section class="section">
    <div class="section-head">
      <h2>处理流程：从原始弹幕到上屏的 15 道工序</h2>
      <span class="muted">单集全流程溯源指标 · 输出规范 iptv-danmu-raw/v1</span>
    </div>
    <div class="step-rows">
      <div class="step-row">
        <div class="row-badge badge-1"><div class="rb-title">第一步<br/>清洗去重</div><div class="rb-sub">4 阶段</div></div>
        <div class="row-cards cols-4">
          <div class="step-card plain"><div class="step-title"><span class="step-num">01</span>归一化与符号预清理</div><div class="step-metric mono">${s.s01Normalized} 条 · 预清理 ${preCleanTotal} 条（赞 ${likeStripped} / 复读 ${repeatStripped} / 表情码 ${stickerStripped}）</div></div>
          <div class="step-card plain"><div class="step-title"><span class="step-num">02</span>规则过滤</div><div class="step-metric mono">剔除 ${s.s02NoiseFiltered} 条（平台词 ${s.s02PlatformRemoved} / 不合规 ${s.s02IptvNonCompliantRemoved}）</div></div>
          <div class="step-card plain"><div class="step-title"><span class="step-num">03</span>精确去重</div><div class="step-metric mono">${s.s01Normalized - s.s02NoiseFiltered} → ${s.s03AfterExactDedup} 组</div></div>
          <div class="step-card plain"><div class="step-title"><span class="step-num">04</span>近似去重</div><div class="step-metric mono">${s.s03AfterExactDedup} → ${s.s04AfterNearDedup} 组</div></div>
        </div>
      </div>
      <div class="step-row">
        <div class="row-badge badge-2"><div class="rb-title">第二步<br/>归类整理</div><div class="rb-sub">5 阶段</div></div>
        <div class="row-cards cols-5">
          <div class="step-card tint-blue"><div class="step-title"><span class="step-num">05</span>专有名词</div><div class="step-metric mono">锁定 ${s.s05LockedEntityCount} 个实体/人名</div></div>
          <div class="step-card tint-blue"><div class="step-title"><span class="step-num">06</span>语义编码</div><div class="step-metric mono">${s.s06EncodedCount} 单元 (${report.usage.clusteringMethod.toUpperCase()})</div></div>
          <div class="step-card tint-blue"><div class="step-title"><span class="step-num">07</span>语义聚类</div><div class="step-metric mono">归成 ${s.s07SemanticGroups} 组</div></div>
          <div class="step-card tint-blue"><div class="step-title"><span class="step-num">08</span>按时间聚类</div><div class="step-metric mono">→ ${s.s08TimeMoments} 个瞬间</div></div>
          <div class="step-card tint-blue"><div class="step-title"><span class="step-num">09</span>合并重复</div><div class="step-metric mono">→ ${s.s09MergedEvents} 个事件${(s.s095AiPreScreenDropped ?? 0) > 0 ? ` · AI语义预筛 -${s.s095AiPreScreenDropped}` : ''}</div></div>
        </div>
      </div>
      <div class="step-row">
        <div class="row-badge badge-3"><div class="rb-title">第三步<br/>AI 写作</div><div class="rb-sub">2 阶段</div></div>
        <div class="row-cards cols-2">
          <div class="step-card tint-orange"><div class="step-title"><span class="step-num">10</span>意图结构化</div><div class="step-metric mono">覆盖 ${s.s10IntentEvents} 个观影事件（A级 ${report.tierACount} / B级 ${report.tierBCount} / C级 ${report.tierCCount}）</div></div>
          <div class="step-card tint-orange"><div class="step-title"><span class="step-num">11</span>AI 原创生成</div><div class="step-metric mono">${s.s09MergedEvents} 个事件 → ${s.s11AiRawGenerated} 条候选 · 消耗 ${totalTokens.toLocaleString()} Tokens</div></div>
        </div>
      </div>
      <div class="step-row">
        <div class="row-badge badge-4"><div class="rb-title">第四步<br/>检查把关</div><div class="rb-sub">4 阶段</div></div>
        <div class="row-cards cols-4">
          <div class="step-card tint-green"><div class="step-title"><span class="step-num">12</span>机器检查</div><div class="step-metric mono">通过 ${s.s12MachinePassed} 条 · 退回 ${s.s12MachineRejected} 条</div></div>
          <div class="step-card tint-green"><div class="step-title"><span class="step-num">13</span>数量补足</div><div class="step-metric mono">为 ${s.s13ReplenishedGroups} 组补足 ${s.s13ReplenishedCount} 条</div></div>
          <div class="step-card tint-green"><div class="step-title"><span class="step-num">14</span>大模型终审</div><div class="step-metric mono">${(s.s135LlmAuditChecked ?? 0) > 0 ? `复核 ${s.s135LlmAuditChecked} · 剔除 ${s.s135LlmAuditRemoved ?? 0} · 纠错 ${s.s135LlmAuditFixed ?? 0}${(s.s136EditorialPolished ?? 0) > 0 || (s.s136EditorialDeduped ?? 0) > 0 ? `（二轮精修 ${s.s136EditorialPolished ?? 0} / 去重 ${s.s136EditorialDeduped ?? 0}）` : ''}` : '未启用 / 离线跳过'}</div></div>
          <div class="step-card tint-green"><div class="step-title"><span class="step-num">15</span>排入时间轴</div><div class="step-metric mono">${s.s14FinalOnScreen} 条上屏（${report.actualPerMinute} 条/分）</div></div>
        </div>
      </div>
    </div>
  </section>

  <!-- 2. Before / After Comparison & Compliance Summary -->
  <section class="section">
    <div class="section-head">
      <h2>处理前后对比与大屏合规清洗汇总</h2>
      <span class="muted">指定目标密度 ${report.strategyAnalysis.recommendedDensity} 条/分钟 · 实际成片密度 ${report.actualPerMinute} 条/分钟</span>
    </div>
    <div class="kpi-grid">
      <div class="kpi-box">
        <div class="kpi-label">处理前原始弹幕 → 处理后上屏</div>
        <div class="kpi-val mono">${report.stage0InputCount} → ${report.finalComments.length}</div>
        <div class="kpi-sub">去重聚合为 ${report.moments.length} 个观影事件</div>
      </div>
      <div class="kpi-box">
        <div class="kpi-label">第一步预清理（赞 / 复读 / 表情码）</div>
        <div class="kpi-val mono">${preCleanTotal} 条</div>
        <div class="kpi-sub">点赞 ${likeStripped} · 复读 xN ${repeatStripped} · 方括号表情码 ${stickerStripped}</div>
      </div>
      <div class="kpi-box">
        <div class="kpi-label">平台特征词与大屏 IPTV 不合规拦截</div>
        <div class="kpi-val mono">平台词 ${s.s02PlatformRemoved} · 不合规 ${s.s02IptvNonCompliantRemoved}</div>
        <div class="kpi-sub">其他广告/短句噪声 ${s.s02SpamRemoved} 条</div>
      </div>
      <div class="kpi-box">
        <div class="kpi-label">成片来源构成</div>
        <div class="kpi-val mono">AI ${report.sourceBreakdown.ai} · 热梗 ${report.sourceBreakdown.meme ?? 0} · 模板 ${report.sourceBreakdown.template}</div>
        <div class="kpi-sub">原句保底 ${report.sourceBreakdown.original} 条（合计 ${report.finalComments.length} 条）</div>
      </div>
    </div>
  </section>

  <!-- 2.5 Token Consumption & Model Cost Statistics -->
  <section class="section">
    <div class="section-head">
      <h2>Token 消耗与模型成本统计</h2>
      <span class="muted">模型：${escHtml(u.modelName || '未记录')} · LLM 请求 ${u.llmRequests} 次${u.embeddingRequests > 0 ? ` · 向量请求 ${u.embeddingRequests} 次` : ''}${u.budgetTriggered ? ' · 已触发预算熔断' : ''}</span>
    </div>
    <div class="kpi-grid">
      <div class="kpi-box">
        <div class="kpi-label">总 Token 消耗（输入 + 输出 + 向量）</div>
        <div class="kpi-val mono">${totalTokens.toLocaleString()}</div>
        <div class="kpi-sub">平均每条上屏弹幕约 ${report.finalComments.length > 0 ? Math.round(totalTokens / report.finalComments.length) : 0} Tokens</div>
      </div>
      <div class="kpi-box">
        <div class="kpi-label">输入 Token (Prompt) / 缓存命中</div>
        <div class="kpi-val mono">${u.promptTokens.toLocaleString()}</div>
        <div class="kpi-sub">前缀缓存命中 ${u.cachedTokens.toLocaleString()} Tokens（命中率 ${u.cacheHitRate}%）</div>
      </div>
      <div class="kpi-box">
        <div class="kpi-label">输出 Token (Completion)</div>
        <div class="kpi-val mono">${u.completionTokens.toLocaleString()}</div>
        <div class="kpi-sub">向量编码 Token：${u.embeddingTokens.toLocaleString()}</div>
      </div>
      <div class="kpi-box">
        <div class="kpi-label">估算单集模型费用</div>
        <div class="kpi-val mono">¥${u.estimatedCostYuan.toFixed(4)}</div>
        <div class="kpi-sub">${u.degradedToRules ? '含规则/模板池降级段' : '全流程 AI 正常执行'}</div>
      </div>
    </div>
  </section>

  <!-- 3. Machine Audit Gates -->
  <section class="section">
    <div class="section-head">
      <h2>机器检查把关明细（检查 1 ~ 检查 5）</h2>
      <span class="muted">共通过 ${g.passed} 条 · 退回 ${s.s12MachineRejected} 条 · 避坑重写 ${g.feedbackRewrites} 轮</span>
    </div>
    <div class="gate-grid">
      <div class="gate-card">
        <div class="gate-idx">检查 1</div>
        <div class="gate-name">和原句不能太像</div>
        <div class="gate-desc">如果新文案和原句太像（只是换了几个词），直接判定不合格、退回。</div>
        <div class="gate-count mono">本次退回：${g.gate1Similarity} 条</div>
      </div>
      <div class="gate-card">
        <div class="gate-idx">检查 2</div>
        <div class="gate-name">意思不能太偏</div>
        <div class="gate-desc">情绪极性或语义偏离原意太远不合格；必须贴合该时间点观众情绪。</div>
        <div class="gate-count mono">本次退回：${g.gate2Drift} 条</div>
      </div>
      <div class="gate-card warn">
        <div class="gate-idx">检查 3</div>
        <div class="gate-name">不能改变剧情含义</div>
        <div class="gate-desc">观众在猜测，不能写成确定事实；观众在提问，不能写成肯定答案。</div>
        <div class="gate-count mono">本次退回：${g.gate3Assertion} 条</div>
      </div>
      <div class="gate-card">
        <div class="gate-idx">检查 4</div>
        <div class="gate-name">不能有书面语</div>
        <div class="gate-desc">拦截「这一幕」「令人」「扣人心弦」等书面腔及模型内部字段标记。</div>
        <div class="gate-count mono">本次退回：${g.gate4AiTone} 条</div>
      </div>
      <div class="gate-card ok">
        <div class="gate-idx">检查 5</div>
        <div class="gate-name">专有名词与大屏合规</div>
        <div class="gate-desc">拦截跨窗角色幻觉、超长文本、平台特征词及 IPTV 大屏不合规词。</div>
        <div class="gate-count mono">本次退回：${g.gate5EntityOrLen} 条</div>
      </div>
    </div>
  </section>

  <!-- 4. High-Frequency Proper Nouns -->
  <section class="section">
    <div class="section-head">
      <h2>高频专有名词（角色 / 演员 / 关键实体白名单）</h2>
      <span class="muted">共锁定 ${report.entityStats.length} 个实体 · ${escHtml(report.strategyAnalysis.genreReason)}</span>
    </div>
    ${
      report.entityStats.length > 0
        ? `<table>
            <thead><tr><th style="width:60px">排名</th><th>专有名词</th><th style="width:120px">原文出现频次</th><th style="width:150px">锁定来源</th></tr></thead>
            <tbody>${entityRows}</tbody>
          </table>${
            report.strategyAnalysis.rejectedCandidates &&
            report.strategyAnalysis.rejectedCandidates.length > 0
              ? `<p class="muted" style="margin-top:8px;font-size:12px;">已自动排除的高频非专名短语：${escHtml(report.strategyAnalysis.rejectedCandidates.slice(0, 18).join('、'))}</p>`
              : ''
          }`
        : `<p class="muted">本集未提取到高频专有名词。</p>`
    }
  </section>

  <!-- 5. Viewing Events & Original Danmaku (Before/After Comparison) -->
  <section class="section">
    <div class="section-head">
      <h2>观影事件与原创弹幕（处理前后对照）</h2>
      <span class="muted">展示前 ${Math.min(60, report.moments.filter((m) => m.generated.length > 0).length)} 个核心观影事件（共 ${report.moments.length} 个）</span>
    </div>
    <table>
      <thead>
        <tr>
          <th style="width:130px">事件 / 时间段</th>
          <th style="width:220px">观影事件卡</th>
          <th style="width:34%">处理前 · 原始弹幕样本</th>
          <th>处理后 · 原创上屏弹幕</th>
        </tr>
      </thead>
      <tbody>${beforeAfterRows}</tbody>
    </table>
  </section>

  <!-- 6. Compliance & Machine Audit Details -->
  <section class="section">
    <div class="section-head">
      <h2>审核明细与回溯日志（点赞清洗 / 合规剔除 / 机审退回）</h2>
      <span class="muted">记录 ${report.complianceAuditLogs.length} 条可回溯审核明细</span>
    </div>
    ${
      report.complianceAuditLogs.length > 0
        ? `<table>
            <thead>
              <tr>
                <th style="width:50px">#</th>
                <th style="width:76px">时间</th>
                <th style="width:150px">审核分类</th>
                <th>原文 / 候选文案</th>
                <th style="width:260px">处置原因</th>
              </tr>
            </thead>
            <tbody>${auditRows}</tbody>
          </table>`
        : `<p class="muted">本集未触发合规剔除或机审退回记录。</p>`
    }
  </section>

  <!-- 7. Full Output Danmaku List -->
  <section class="section">
    <div class="section-head">
      <h2>完整上屏弹幕列表（iptv-danmu-raw/v1）</h2>
      <span class="muted">共 ${report.finalComments.length} 条 · 已按 p[1] 升序排列</span>
    </div>
    <table>
      <thead>
        <tr>
          <th style="width:56px">#</th>
          <th style="width:74px">时间码</th>
          <th style="width:86px">p[1](秒)</th>
          <th>成片弹幕文案 (m)</th>
          <th style="width:86px">来源</th>
          <th style="width:240px">关联观影事件</th>
        </tr>
      </thead>
      <tbody>${commentRows}</tbody>
    </table>
  </section>
</div>
</body>
</html>`;
}
