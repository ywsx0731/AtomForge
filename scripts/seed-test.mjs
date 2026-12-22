import { createClient } from "@libsql/client";
const db = createClient({ url: "file:./local.db" });
const pid = "yxlpBi4vibq0";
const now = Math.floor(Date.now() / 1000);

const v1 = `<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8"><title>番茄钟</title>
<style>body{font-family:system-ui;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;background:#111827;color:#fff;margin:0}
.t{font-size:72px;font-weight:700;font-variant-numeric:tabular-nums}
button{margin:8px;padding:10px 24px;border:0;border-radius:8px;background:#7c5cff;color:#fff;font-size:15px;cursor:pointer}</style></head>
<body><h1>番茄钟 v1</h1><div class="t" id="t">25:00</div>
<button onclick="start()">开始</button><script>
let s=1500,timer=null;function render(){document.getElementById('t').textContent=String(Math.floor(s/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0')}
function start(){if(timer)return;timer=setInterval(()=>{s--;render();if(s<=0){clearInterval(timer);timer=null;s=1500;alert('时间到！')}},1000)}
render()</script></body></html>`;

const v2 = v1.replace("番茄钟 v1", "番茄钟 v2 · 带进度环").replace("#111827", "#0b1020");

await db.batch([
  { sql: "INSERT INTO artifacts (id, project_id, version, html, created_at) VALUES (?,?,?,?,?)", args: ["art1", pid, 1, v1, now] },
  { sql: "INSERT INTO artifacts (id, project_id, version, html, created_at) VALUES (?,?,?,?,?)", args: ["art2", pid, 2, v2, now + 1] },
  { sql: "INSERT INTO messages (id, project_id, role, content, artifact_version, created_at) VALUES (?,?,?,?,?,?)", args: ["msg1", pid, "user", "做一个番茄钟", null, now] },
  { sql: "INSERT INTO messages (id, project_id, role, content, artifact_version, created_at) VALUES (?,?,?,?,?,?)", args: ["msg2", pid, "assistant", "实现一个基础番茄钟：25 分钟倒计时、开始按钮、结束提醒。", 1, now + 1] },
  { sql: "INSERT INTO messages (id, project_id, role, content, artifact_version, created_at) VALUES (?,?,?,?,?,?)", args: ["msg3", pid, "user", "加深色背景和进度显示", null, now + 2] },
  { sql: "INSERT INTO messages (id, project_id, role, content, artifact_version, created_at) VALUES (?,?,?,?,?,?)", args: ["msg4", pid, "assistant", "调整为深色主题并加入版本标记。", 2, now + 3] },
  { sql: "UPDATE projects SET current_version=2, updated_at=? WHERE id=?", args: [now + 3, pid] },
]);
console.log("seeded");
