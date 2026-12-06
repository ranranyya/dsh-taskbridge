/**
 * Self-contained offline HTML generator for TaskBridge General Benchmark leaderboards.
 *
 * Emits a crisp 12px compact 8-column Benchmark Table (with Host USD vs Baseline + All-Generations Overview)
 * using pure inline CSS (zero external CDN dependencies, supports light & dark mode).
 */

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj).replace(/<\//g, '<\\/');
}

export function renderLeaderboardHtml(payload) {
  const title = `TaskBridge Benchmark · ${payload.hostLabel} (${payload.updatedAt ?? ''})`;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      --bg: #ffffff;
      --surface: #f6f8fa;
      --fg: #1f2328;
      --muted: #656d76;
      --border: #d0d7de;
      --row-border: #eaeef2;
      --primary: #0969da;
      --primary-fg: #ffffff;
      --success: #1a7f37;
      --error: #cf222e;
      --warn-bg: #fff8c5;
      --warn-border: #d4a72c;
      --warn-fg: #6f4e00;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0d1117;
        --surface: #161b22;
        --fg: #e6edf3;
        --muted: #8b949e;
        --border: #30363d;
        --row-border: #21262d;
        --primary: #2f81f7;
        --primary-fg: #ffffff;
        --success: #3fb950;
        --error: #f85149;
        --warn-bg: #3b2e00;
        --warn-border: #9e6a03;
        --warn-fg: #f0c14b;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px 20px;
      background: var(--bg);
      color: var(--fg);
      font: 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    .wrap { max-width: 1120px; margin: 0 auto; }
    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding-bottom: 10px;
      margin-bottom: 8px;
      border-bottom: 1px solid var(--border);
    }
    .title { font-size: 13px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
    .badge {
      display: inline-block;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      background: var(--primary);
      color: var(--primary-fg);
    }
    .tabs { display: flex; flex-wrap: wrap; gap: 4px; }
    .tab {
      border: 1px solid transparent;
      background: transparent;
      color: var(--muted);
      padding: 3px 8px;
      border-radius: 5px;
      font-size: 11px;
      cursor: pointer;
    }
    .tab:hover { color: var(--fg); background: var(--surface); }
    .tab.active {
      background: var(--surface);
      color: var(--fg);
      border-color: var(--border);
      font-weight: 600;
    }
    .table-wrap { width: 100%; overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; font-variant-numeric: tabular-nums; }
    thead th {
      padding: 6px 8px;
      border-bottom: 1px solid var(--border);
      font-size: 11px;
      font-weight: 500;
      color: var(--muted);
      white-space: nowrap;
    }
    tbody td, tfoot td {
      padding: 6px 8px;
      white-space: nowrap;
    }
    tbody tr { border-bottom: 1px solid var(--row-border); }
    tbody tr.clickable { cursor: pointer; }
    tbody tr.clickable:hover { background: var(--surface); }
    tbody tr.base-row { background: var(--surface); }
    tfoot { border-top: 1px solid var(--border); font-weight: 600; }
    tfoot tr + tr td { border-top: 1px solid var(--row-border); }
    .l { text-align: left; }
    .c { text-align: center; }
    .r { text-align: right; }
    .b { font-weight: 600; }
    .n { font-weight: 400; }
    .muted { color: var(--muted); }
    .ok { color: var(--success); font-weight: 600; }
    .err { color: var(--error); }
    .warn-banner {
      margin: 0 0 8px 0;
      padding: 6px 10px;
      border-radius: 6px;
      border: 1px solid var(--warn-border);
      background: var(--warn-bg);
      color: var(--warn-fg);
      font-size: 11px;
    }
    .foot {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 8px;
      margin-top: 8px;
      font-size: 11px;
      color: var(--muted);
    }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="topbar">
      <div class="title">
        <span class="badge" id="host-badge"></span>
        <span>Benchmark Table · 宿主美元账单 vs 基线</span>
      </div>
      <div class="tabs" id="view-tabs"></div>
    </div>
    <div id="warn-slot"></div>
    <div class="table-wrap" id="table-wrap"></div>
    <div class="foot" id="footnote"></div>
  </div>
  <script>
    const DATA = ${safeJsonForScript(payload)};
    let currentView = DATA.defaultView || "overview";

    const fmtInt = (n) => Number(n || 0).toLocaleString("en-US");
    const fmtUsd = (n, d = 4) => n == null ? "N/A" : "$" + Number(n).toFixed(d);
    const sumOrNull = (rows, getter) => {
      if (!rows.length) return null;
      let total = 0;
      for (const r of rows) {
        const v = getter(r);
        if (typeof v !== "number" || !Number.isFinite(v)) return null;
        total += v;
      }
      return total;
    };
    const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const avgScore = (rows) => {
      const nums = rows.map((r) => r.score).filter((x) => typeof x === "number" && Number.isFinite(x));
      return nums.length ? (nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(2) : "—";
    };
    const fmtSave = (baseUsd, curUsd, d = 4) => {
      if (baseUsd == null || curUsd == null || baseUsd <= 0) return { text: "—", cls: "muted n" };
      const saved = baseUsd - curUsd;
      const pct = (saved / baseUsd) * 100;
      const s = saved >= 0 ? "+" : "-";
      const ps = pct >= 0 ? "+" : "";
      return { text: s + "$" + Math.abs(saved).toFixed(d) + " (" + ps + pct.toFixed(2) + "%)", cls: saved >= 0 ? "ok" : "err" };
    };

    function renderOverview() {
      const baseRows = DATA.baseRows || [];
      let trs = "";
      if (baseRows.length) {
        const bUsd = sumOrNull(baseRows, (r) => r.curUsd);
        const bTurns = baseRows.reduce((a, r) => a + (r.curTurns || 0), 0);
        const bPass = baseRows.filter((r) => r.passed).length;
        trs += \`<tr class="base-row">
          <td class="l b">\${DATA.baselineKey || "baseline"}</td>
          <td class="c">\${bPass}/\${baseRows.length} <span class="muted">(均 \${avgScore(baseRows)})</span></td>
          <td class="c">\${bTurns} / \${bTurns}</td>
          <td class="r">\${fmtInt(baseRows.reduce((a, r) => a + r.uncached, 0))}</td>
          <td class="r">\${fmtInt(baseRows.reduce((a, r) => a + r.cacheRead, 0))}</td>
          <td class="r">\${fmtInt(baseRows.reduce((a, r) => a + r.output, 0))}</td>
          <td class="c">\${fmtUsd(bUsd, 2)} / \${fmtUsd(bUsd, 2)}</td>
          <td class="r muted">基线 (0%)</td>
        </tr>\`;
      }
      for (const g of DATA.gens) {
        const paired = g.rows.filter((r) => r.hasBaseline);
        const passCnt = g.rows.filter((r) => r.passed).length;
        const pBT = paired.reduce((a, r) => a + (r.baseTurns || 0), 0);
        const pCT = paired.reduce((a, r) => a + (r.curTurns || 0), 0);
        const pBU = sumOrNull(paired, (r) => r.baseUsd);
        const pCU = sumOrNull(paired, (r) => r.curUsd);
        const allCU = sumOrNull(g.rows, (r) => r.curUsd);
        const sav = fmtSave(pBU, pCU, 2);
        const tag = paired.map((r) => r.task).join("/");
        trs += \`<tr class="clickable" onclick="selectView('\${g.gen.replace(/'/g, "\\\\'")}')">
          <td class="l b">\${g.gen}\${g.shortSha ? ' <span class="n muted">(' + g.shortSha + ')</span>' : ''}</td>
          <td class="c">\${passCnt}/\${g.rows.length} <span class="muted">(均 \${avgScore(g.rows)})</span></td>
          <td class="c">\${paired.length ? pBT + ' / ' + pCT : '—'}</td>
          <td class="r">\${fmtInt(paired.reduce((a, r) => a + r.uncached, 0))}</td>
          <td class="r">\${fmtInt(paired.reduce((a, r) => a + r.cacheRead, 0))}</td>
          <td class="r">\${fmtInt(paired.reduce((a, r) => a + r.output, 0))}</td>
          <td class="c">\${paired.length ? fmtUsd(pBU, 2) + ' / ' + fmtUsd(pCU, 2) : '— / ' + fmtUsd(allCU, 2)}</td>
          <td class="r \${sav.cls}">\${sav.text}\${tag ? ' <span class="n muted">(' + tag + ')</span>' : ''}</td>
        </tr>\`;
      }
      return \`<table>
        <thead><tr>
          <th class="l">版本 (点击查看逐题)</th>
          <th class="c">通过 (均分)</th>
          <th class="c">同题基线 / 基准轮次</th>
          <th class="r">未缓存输入</th>
          <th class="r">缓存读取</th>
          <th class="r">输出 (含思考)</th>
          <th class="c">同题基线 / 基准费用 (USD)</th>
          <th class="r">对比基线省钱</th>
        </tr></thead>
        <tbody>\${trs}</tbody>
      </table>\`;
    }

    function renderDetail(g) {
      let body = "";
      for (const r of g.rows) {
        const sav = fmtSave(r.baseUsd, r.curUsd, 4);
        const turns = (r.baseTurns != null ? r.baseTurns : "—") + " / " + (r.curTurns != null ? r.curTurns : "—");
        const auxTag = r.auxUsd > 0 ? ' <span class="muted">(含辅 ' + fmtUsd(r.auxUsd, 4) + ')</span>' : '';
        const fee = (r.hasBaseline ? fmtUsd(r.baseUsd, 4) : "—") + " / " + fmtUsd(r.curUsd, 4) + auxTag;
        const scCls = r.passed ? "" : "err";
        body += \`<tr>
          <td class="l b">\${r.task}</td>
          <td class="c \${scCls}">\${r.score != null ? r.score : "N/A"}\${r.cases ? ' <span class="muted">(' + r.cases + ')</span>' : ''}</td>
          <td class="c">\${turns}</td>
          <td class="r">\${fmtInt(r.uncached)}</td>
          <td class="r">\${fmtInt(r.cacheRead)}</td>
          <td class="r">\${fmtInt(r.output)}</td>
          <td class="c">\${fee}</td>
          <td class="r \${sav.cls}">\${sav.text}</td>
        </tr>\`;
      }
      const paired = g.rows.filter((r) => r.hasBaseline);
      let foot = "";
      if (paired.length) {
        const pBT = paired.reduce((a, r) => a + (r.baseTurns || 0), 0);
        const pCT = paired.reduce((a, r) => a + (r.curTurns || 0), 0);
        const pBU = sumOrNull(paired, (r) => r.baseUsd);
        const pCU = sumOrNull(paired, (r) => r.curUsd);
        const sav = fmtSave(pBU, pCU, 4);
        const pLabel = paired.length === 5 && paired[0].task === "G3" && paired[4].task === "L1"
          ? "编码 5 题合计 (G3–L1)"
          : "配对 " + paired.length + " 题合计 (" + paired.map((r) => r.task).join("/") + ")";
        foot += \`<tr>
          <td class="l">\${pLabel}</td>
          <td class="c n">均分 \${avgScore(paired)}</td>
          <td class="c">\${pBT} / \${pCT}</td>
          <td class="r">\${fmtInt(paired.reduce((a, r) => a + r.uncached, 0))}</td>
          <td class="r">\${fmtInt(paired.reduce((a, r) => a + r.cacheRead, 0))}</td>
          <td class="r">\${fmtInt(paired.reduce((a, r) => a + r.output, 0))}</td>
          <td class="c">\${fmtUsd(pBU, 4)} / \${fmtUsd(pCU, 4)}</td>
          <td class="r \${sav.cls}">\${sav.text}</td>
        </tr>\`;
      }
      if (g.rows.length > paired.length) {
        const aCT = g.rows.reduce((a, r) => a + (r.curTurns || 0), 0);
        const aCU = sumOrNull(g.rows, (r) => r.curUsd);
        const aLabel = g.rows.length === 7 ? "全部 7 题合计 (G1–L1)" : "全部 " + g.rows.length + " 题合计";
        foot += \`<tr>
          <td class="l">\${aLabel}</td>
          <td class="c n">均分 \${avgScore(g.rows)}</td>
          <td class="c">— / \${aCT}</td>
          <td class="r">\${fmtInt(g.rows.reduce((a, r) => a + r.uncached, 0))}</td>
          <td class="r">\${fmtInt(g.rows.reduce((a, r) => a + r.cacheRead, 0))}</td>
          <td class="r">\${fmtInt(g.rows.reduce((a, r) => a + r.output, 0))}</td>
          <td class="c">— / \${fmtUsd(aCU, 4)}</td>
          <td class="r muted n">—</td>
        </tr>\`;
      }
      return \`<table>
        <thead><tr>
          <th class="l">题目</th>
          <th class="c">得分 (用例)</th>
          <th class="c">基线 / 基准主轮次</th>
          <th class="r">未缓存输入</th>
          <th class="r">缓存读取</th>
          <th class="r">输出 (含思考)</th>
          <th class="c">基线 / 基准费用 (USD)</th>
          <th class="r">对比基线省钱</th>
        </tr></thead>
        <tbody>\${body}</tbody>
        <tfoot>\${foot}</tfoot>
      </table>\`;
    }

    window.selectView = (v) => { currentView = v; render(); };

    function render() {
      document.getElementById("host-badge").textContent = DATA.hostLabel;
      const warnSlot = document.getElementById("warn-slot");
      if (Array.isArray(DATA.missingModels) && DATA.missingModels.length > 0) {
        warnSlot.innerHTML = \`<div class="warn-banner">⚠️ 缺失宿主模型单价：<strong>\${esc(DATA.missingModels.join(", "))}</strong> — 请补充至 <code>config/pricing.json</code> 后重跑 <code>bench.mjs compare</code>，否则受影响题目与合计账单将显示 N/A。</div>\`;
      } else {
        warnSlot.innerHTML = "";
      }
      const pills = [{ id: "overview", label: "历代总览" }, ...DATA.gens.map((g) => ({ id: g.gen, label: g.pill }))];
      document.getElementById("view-tabs").innerHTML = pills.map((p) => {
        const active = currentView === p.id ? " active" : "";
        return \`<button class="tab\${active}" onclick="selectView('\${p.id.replace(/'/g, "\\\\'")}')">\${p.label}</button>\`;
      }).join("");

      const wrap = document.getElementById("table-wrap");
      const fn = document.getElementById("footnote");
      if (currentView === "overview") {
        wrap.innerHTML = renderOverview();
        fn.innerHTML = \`<span>基线：\${DATA.baselineKey || "无"} · 核价日 \${DATA.updatedAt || "未标注"}</span><span>\${DATA.rateNote}</span>\`;
      } else {
        const g = DATA.gens.find((x) => x.gen === currentView) || DATA.gens[0];
        wrap.innerHTML = g ? renderDetail(g) : renderOverview();
        const gBase = (g && g.baselineKey) || DATA.baselineKey || "无";
        fn.innerHTML = \`<span>\${g ? g.gen + (g.shortSha ? " (" + g.shortSha + ")" : "") : ""} · 基线：\${gBase}</span><span>\${DATA.rateNote}</span>\`;
      }
    }
    render();
  </script>
</body>
</html>
`;
}
