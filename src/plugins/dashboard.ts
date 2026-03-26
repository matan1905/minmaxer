import type { IPluginContext, ITreeNode } from "../types";
import { gitExec } from "../worker";

interface IExperimentEvent {
  nodeId: string;
  score: number | null;
  description: string;
  source: string;
  status: string;
  timestamp: string;
}

async function getNodeFiles(projectDir: string, node: ITreeNode) {
  if (node.branchName === "main") return [];
  try {
    const raw = await gitExec(projectDir, ["diff", "--name-status", "main..." + node.branchName]);
    if (!raw.trim()) return [];
    return raw.trim().split("\n").map((line) => {
      const [status, ...parts] = line.split("\t");
      return { status: status.trim(), path: parts.join("\t") };
    });
  } catch {
    return [];
  }
}

async function getNodeFileDiff(projectDir: string, node: ITreeNode, filePath: string) {
  if (node.branchName === "main") return "";
  try {
    return await gitExec(projectDir, ["diff", "main..." + node.branchName, "--", filePath]);
  } catch {
    return "";
  }
}

async function getNodeFileContent(projectDir: string, node: ITreeNode, filePath: string) {
  try {
    return await gitExec(projectDir, ["show", node.branchName + ":" + filePath]);
  } catch {
    return "";
  }
}

export default function (ctx: IPluginContext) {
  const port = (ctx.pluginConfig.port as number) ?? 3400;
  const events: IExperimentEvent[] = [];
  let server: any = null;

  ctx.onInstall(async () => {
    return { config: { port: 3400 } };
  });

  ctx.on("onRunStart", async () => {
    server = Bun.serve({
      port,
      async fetch(req) {
        const url = new URL(req.url);

        if (url.pathname === "/api/tree") {
          const nodes = ctx.tree.getAllNodes();
          const best = ctx.tree.bestNode;
          return Response.json({
            nodes,
            rootId: ctx.tree.root?.id ?? null,
            bestNodeId: best?.id ?? null,
            totalExperiments: ctx.tree.totalExperiments,
          });
        }

        if (url.pathname === "/api/events") {
          return Response.json(events.slice(-200));
        }

        if (url.pathname === "/api/scores") {
          const completed = ctx.tree.getCompletedNodes()
            .filter((n) => n.completedAt)
            .sort((a, b) => a.completedAt!.localeCompare(b.completedAt!))
            .map((n) => ({
              nodeId: n.id,
              score: n.score,
              description: n.description,
              timestamp: n.completedAt,
            }));
          return Response.json(completed);
        }

        if (url.pathname === "/api/files") {
          const nodeId = url.searchParams.get("node");
          if (!nodeId) return Response.json({ error: "missing node param" }, { status: 400 });
          const node = ctx.tree.getNode(nodeId);
          if (!node) return Response.json({ error: "node not found" }, { status: 404 });
          return Response.json(await getNodeFiles(ctx.projectDir, node));
        }

        if (url.pathname === "/api/file-diff") {
          const nodeId = url.searchParams.get("node");
          const filePath = url.searchParams.get("file");
          if (!nodeId || !filePath) return Response.json({ error: "missing params" }, { status: 400 });
          const node = ctx.tree.getNode(nodeId);
          if (!node) return Response.json({ error: "node not found" }, { status: 404 });
          return Response.json({ diff: await getNodeFileDiff(ctx.projectDir, node, filePath) });
        }

        if (url.pathname === "/api/file-content") {
          const nodeId = url.searchParams.get("node");
          const filePath = url.searchParams.get("file");
          if (!nodeId || !filePath) return Response.json({ error: "missing params" }, { status: 400 });
          const node = ctx.tree.getNode(nodeId);
          if (!node) return Response.json({ error: "node not found" }, { status: 404 });
          return Response.json({ content: await getNodeFileContent(ctx.projectDir, node, filePath) });
        }

        return new Response(DASHBOARD_HTML, { headers: { "Content-Type": "text/html" } });
      },
    });

    console.log(`\n📊 Dashboard running at http://localhost:${port}\n`);
  });

  ctx.on("onNodeCreated", async ({ node }: { node: ITreeNode }) => {
    events.push({
      nodeId: node.id,
      score: null,
      description: node.description,
      source: node.source,
      status: "created",
      timestamp: new Date().toISOString(),
    });
  });

  ctx.on("onNodeCompleted", async ({ node, result }: { node: ITreeNode; result: any }) => {
    events.push({
      nodeId: node.id,
      score: result?.score ?? node.score,
      description: node.description,
      source: node.source,
      status: node.status,
      timestamp: new Date().toISOString(),
    });
  });

  ctx.on("onRunStop", async () => {
    if (server) {
      server.stop();
      console.log("Dashboard stopped.");
    }
  });
}

const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>minmaxer dashboard</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: 'SF Mono', 'Fira Code', 'JetBrains Mono', monospace; background: #0a0a0a; color: #e0e0e0; }
  .header { padding: 20px 24px; border-bottom: 1px solid #222; display: flex; align-items: center; gap: 16px; }
  .header h1 { font-size: 18px; font-weight: 600; color: #fff; }
  .stats { display: flex; gap: 24px; font-size: 13px; color: #888; }
  .stats .val { color: #4fc3f7; font-weight: 600; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; grid-template-rows: 1fr 1fr; height: calc(100vh - 61px); }
  .panel { border: 1px solid #222; overflow: auto; padding: 16px; }
  .panel-title { font-size: 12px; text-transform: uppercase; letter-spacing: 1px; color: #666; margin-bottom: 12px; display: flex; align-items: center; gap: 8px; }
  .panel-title .subtitle { font-size: 11px; color: #4fc3f7; text-transform: none; letter-spacing: 0; }
  .tree-node { font-size: 12px; line-height: 1.6; white-space: pre; }
  .tree-node .best { color: #ffd54f; }
  .tree-node .completed { color: #81c784; }
  .tree-node .failed { color: #e57373; }
  .tree-node .running { color: #4fc3f7; }
  .tree-node .pruned { color: #666; }
  .tree-node .pending { color: #999; }
  .tree-node .node-link { cursor: pointer; text-decoration: none; }
  .tree-node .node-link:hover { text-decoration: underline; }
  .event { font-size: 12px; padding: 6px 0; border-bottom: 1px solid #1a1a1a; display: flex; gap: 8px; }
  .event .time { color: #666; min-width: 60px; }
  .event .id { color: #4fc3f7; min-width: 70px; cursor: pointer; }
  .event .id:hover { text-decoration: underline; }
  .event .score { color: #81c784; min-width: 80px; }
  .event .desc { color: #bbb; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .chart-container { width: 100%; height: calc(100% - 30px); position: relative; }
  canvas { width: 100% !important; height: 100% !important; }
  .file-list { list-style: none; }
  .file-item { font-size: 12px; padding: 5px 8px; cursor: pointer; border-radius: 3px; display: flex; align-items: center; gap: 8px; }
  .file-item:hover { background: #1a1a1a; }
  .file-item.active { background: #1a2a3a; }
  .file-status { font-size: 10px; font-weight: 700; min-width: 14px; text-align: center; }
  .file-status.M { color: #ffd54f; }
  .file-status.A { color: #81c784; }
  .file-status.D { color: #e57373; }
  .file-path { color: #ccc; }
  .diff-view { font-size: 11px; line-height: 1.5; white-space: pre; overflow-x: auto; background: #111; border-radius: 4px; padding: 12px; margin-top: 8px; tab-size: 2; }
  .diff-view .diff-add { color: #81c784; }
  .diff-view .diff-del { color: #e57373; }
  .diff-view .diff-hunk { color: #4fc3f7; }
  .diff-view .diff-meta { color: #666; }
  .file-header { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
  .file-header .back-btn { font-size: 11px; color: #4fc3f7; cursor: pointer; padding: 2px 8px; border: 1px solid #333; border-radius: 3px; background: none; }
  .file-header .back-btn:hover { background: #1a1a1a; }
  .file-header .filename { font-size: 13px; color: #fff; }
  .view-tabs { display: flex; gap: 0; margin-bottom: 8px; }
  .view-tab { font-size: 11px; padding: 4px 12px; cursor: pointer; border: 1px solid #333; background: none; color: #888; }
  .view-tab:first-child { border-radius: 3px 0 0 3px; }
  .view-tab:last-child { border-radius: 0 3px 3px 0; }
  .view-tab.active { background: #1a2a3a; color: #4fc3f7; border-color: #4fc3f7; }
  .empty-state { color: #555; font-size: 12px; padding: 20px 0; text-align: center; }
</style>
</head>
<body>
<div class="header">
  <h1>minmaxer</h1>
  <div class="stats">
    <span>experiments: <span class="val" id="total">0</span></span>
    <span>best: <span class="val" id="best-score">-</span></span>
    <span>nodes: <span class="val" id="node-count">0</span></span>
  </div>
</div>
<div class="grid">
  <div class="panel">
    <div class="panel-title">Experiment Tree</div>
    <div id="tree" class="tree-node"></div>
  </div>
  <div class="panel" id="right-panel">
    <div class="panel-title">Score Progression</div>
    <div class="chart-container"><canvas id="chart"></canvas></div>
  </div>
  <div class="panel" style="grid-column: span 2;">
    <div class="panel-title">Live Feed</div>
    <div id="feed"></div>
  </div>
</div>
<script>
const POLL_MS = 2000;
let selectedNodeId = null;
let selectedFile = null;
let fileViewMode = 'diff';

async function fetchJSON(path) {
  const res = await fetch(path);
  return res.json();
}

function selectNode(nodeId) {
  selectedNodeId = nodeId;
  selectedFile = null;
  fileViewMode = 'diff';
  loadFileExplorer();
}

async function loadFileExplorer() {
  const panel = document.getElementById('right-panel');
  if (!selectedNodeId) {
    panel.innerHTML = '<div class="panel-title">Score Progression</div><div class="chart-container"><canvas id="chart"></canvas></div>';
    return;
  }

  panel.innerHTML = '<div class="panel-title">File Explorer <span class="subtitle">[' + selectedNodeId + ']</span></div><div class="empty-state">Loading...</div>';

  try {
    const files = await fetchJSON('/api/files?node=' + selectedNodeId);

    if (!files.length) {
      panel.innerHTML = '<div class="panel-title">File Explorer <span class="subtitle">[' + selectedNodeId + ']</span> <button class="back-btn" onclick="closeExplorer()" style="margin-left:auto;font-size:11px;color:#4fc3f7;cursor:pointer;padding:2px 8px;border:1px solid #333;border-radius:3px;background:none;">✕ close</button></div><div class="empty-state">No changed files (baseline or branch not found)</div>';
      return;
    }

    let html = '<div class="panel-title">File Explorer <span class="subtitle">[' + selectedNodeId + ']</span> <button onclick="closeExplorer()" style="margin-left:auto;font-size:11px;color:#4fc3f7;cursor:pointer;padding:2px 8px;border:1px solid #333;border-radius:3px;background:none;">✕ close</button></div>';
    html += '<ul class="file-list">';
    files.forEach(function(f) {
      html += '<li class="file-item" onclick="selectFile(\\'' + escHtml(f.path) + '\\')">';
      html += '<span class="file-status ' + f.status + '">' + f.status + '</span>';
      html += '<span class="file-path">' + escHtml(f.path) + '</span>';
      html += '</li>';
    });
    html += '</ul>';
    panel.innerHTML = html;
  } catch {
    panel.innerHTML = '<div class="panel-title">File Explorer <span class="subtitle">[' + selectedNodeId + ']</span></div><div class="empty-state">Failed to load files</div>';
  }
}

function closeExplorer() {
  selectedNodeId = null;
  selectedFile = null;
  const panel = document.getElementById('right-panel');
  panel.innerHTML = '<div class="panel-title">Score Progression</div><div class="chart-container"><canvas id="chart"></canvas></div>';
}

async function selectFile(filePath) {
  selectedFile = filePath;
  fileViewMode = 'diff';
  await renderFileView();
}

async function setViewMode(mode) {
  fileViewMode = mode;
  await renderFileView();
}

async function renderFileView() {
  const panel = document.getElementById('right-panel');
  let html = '<div class="file-header"><button class="back-btn" onclick="loadFileExplorer()">← files</button><span class="filename">' + escHtml(selectedFile) + '</span></div>';
  html += '<div class="view-tabs"><div class="view-tab ' + (fileViewMode === 'diff' ? 'active' : '') + '" onclick="setViewMode(\\'diff\\')">Diff</div><div class="view-tab ' + (fileViewMode === 'content' ? 'active' : '') + '" onclick="setViewMode(\\'content\\')">Content</div></div>';

  try {
    if (fileViewMode === 'diff') {
      const data = await fetchJSON('/api/file-diff?node=' + selectedNodeId + '&file=' + encodeURIComponent(selectedFile));
      html += '<div class="diff-view">' + renderDiff(data.diff || '(no diff)') + '</div>';
    } else {
      const data = await fetchJSON('/api/file-content?node=' + selectedNodeId + '&file=' + encodeURIComponent(selectedFile));
      html += '<div class="diff-view">' + escHtml(data.content || '(empty)') + '</div>';
    }
  } catch {
    html += '<div class="diff-view">(failed to load)</div>';
  }

  panel.innerHTML = html;
}

function renderDiff(diffText) {
  return diffText.split('\\n').map(function(line) {
    if (line.startsWith('@@')) return '<span class="diff-hunk">' + escHtml(line) + '</span>';
    if (line.startsWith('+')) return '<span class="diff-add">' + escHtml(line) + '</span>';
    if (line.startsWith('-')) return '<span class="diff-del">' + escHtml(line) + '</span>';
    if (line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('---') || line.startsWith('+++')) return '<span class="diff-meta">' + escHtml(line) + '</span>';
    return escHtml(line);
  }).join('\\n');
}

function renderTree(nodes, rootId, bestId) {
  if (!rootId || !nodes.length) return '(waiting for experiments...)';
  const nodeMap = {};
  nodes.forEach(n => nodeMap[n.id] = n);
  function render(node, prefix, connector) {
    const scoreStr = node.score !== null ? 'score=' + node.score.toFixed(4) : 'pending';
    const cls = node.id === bestId ? 'best' : node.status;
    const bestMark = node.id === bestId ? ' ★' : '';
    const selClass = node.id === selectedNodeId ? ' style="background:#1a2a3a;padding:0 4px;border-radius:2px;"' : '';
    const line = connector + '<span class="node-link ' + cls + '"' + selClass + ' onclick="selectNode(\\'' + node.id + '\\')">[' + node.id + '] ' + scoreStr + bestMark + '</span> ' + escHtml(node.description);
    const children = (node.children || []).map(id => nodeMap[id]).filter(Boolean);
    const childLines = children.map((child, i) => {
      const isLast = i === children.length - 1;
      return render(child, prefix + (isLast ? '    ' : '│   '), prefix + (isLast ? '└── ' : '├── '));
    });
    return [line, ...childLines].join('\\n');
  }
  const root = nodeMap[rootId];
  return root ? render(root, '', '') : '(no root)';
}

function escHtml(s) { return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }

function renderChart(scores) {
  const canvas = document.getElementById('chart');
  if (!canvas) return;
  const ctx2d = canvas.getContext('2d');
  const w = canvas.parentElement.clientWidth;
  const h = canvas.parentElement.clientHeight;
  canvas.width = w * 2; canvas.height = h * 2;
  ctx2d.scale(2, 2);
  ctx2d.clearRect(0, 0, w, h);
  if (scores.length < 2) { ctx2d.fillStyle = '#666'; ctx2d.fillText('Waiting for data...', 20, h/2); return; }
  const vals = scores.map(s => s.score);
  const min = Math.min(...vals); const max = Math.max(...vals);
  const range = max - min || 1;
  const padX = 50; const padY = 20;
  const chartW = w - padX - 10; const chartH = h - padY * 2;
  ctx2d.strokeStyle = '#222'; ctx2d.lineWidth = 0.5;
  for (let i = 0; i <= 4; i++) {
    const y = padY + chartH * (1 - i / 4);
    ctx2d.beginPath(); ctx2d.moveTo(padX, y); ctx2d.lineTo(padX + chartW, y); ctx2d.stroke();
    ctx2d.fillStyle = '#555'; ctx2d.font = '10px monospace';
    ctx2d.fillText((min + range * i / 4).toFixed(3), 2, y + 3);
  }
  ctx2d.beginPath(); ctx2d.strokeStyle = '#4fc3f7'; ctx2d.lineWidth = 1.5;
  vals.forEach((v, i) => {
    const x = padX + (i / (vals.length - 1)) * chartW;
    const y = padY + chartH * (1 - (v - min) / range);
    if (i === 0) ctx2d.moveTo(x, y); else ctx2d.lineTo(x, y);
  });
  ctx2d.stroke();
  let bestSoFar = -Infinity;
  const bestLine = vals.map(v => { bestSoFar = Math.max(bestSoFar, v); return bestSoFar; });
  ctx2d.beginPath(); ctx2d.strokeStyle = '#ffd54f'; ctx2d.lineWidth = 1; ctx2d.setLineDash([4, 4]);
  bestLine.forEach((v, i) => {
    const x = padX + (i / (vals.length - 1)) * chartW;
    const y = padY + chartH * (1 - (v - min) / range);
    if (i === 0) ctx2d.moveTo(x, y); else ctx2d.lineTo(x, y);
  });
  ctx2d.stroke(); ctx2d.setLineDash([]);
}

function renderFeed(events) {
  return events.slice().reverse().slice(0, 100).map(e => {
    const time = e.timestamp ? e.timestamp.slice(11, 19) : '';
    const score = e.score !== null ? e.score.toFixed(6) : '-';
    return '<div class="event"><span class="time">' + time + '</span><span class="id" onclick="selectNode(\\'' + e.nodeId + '\\')">[' + e.nodeId + ']</span><span class="score">' + score + '</span><span class="desc">' + escHtml(e.description) + '</span></div>';
  }).join('');
}

async function update() {
  try {
    const [treeData, scores, events] = await Promise.all([fetchJSON('/api/tree'), fetchJSON('/api/scores'), fetchJSON('/api/events')]);
    document.getElementById('total').textContent = treeData.totalExperiments;
    document.getElementById('node-count').textContent = treeData.nodes.length;
    const best = treeData.nodes.find(n => n.id === treeData.bestNodeId);
    document.getElementById('best-score').textContent = best ? best.score.toFixed(6) : '-';
    document.getElementById('tree').innerHTML = renderTree(treeData.nodes, treeData.rootId, treeData.bestNodeId);
    if (!selectedNodeId) renderChart(scores);
    document.getElementById('feed').innerHTML = renderFeed(events);
  } catch {}
}

update();
setInterval(update, POLL_MS);
</script>
</body>
</html>`;
