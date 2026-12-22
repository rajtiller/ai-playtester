// A tiny two-player "game" with known mistakes, for the integration tests.
import http from "node:http";
const page = `<!DOCTYPE html><meta name="viewport" content="width=device-width"><body style="margin:0">
<h1 id="n">0</h1><button id="up">Count up</button><button id="dead">Broken</button>
<button id="boom">Boom</button><input id="name" aria-label="Name"><select id="s"><option value="">Pick</option><option>red</option><option>blue</option></select>
<div id="pad" role="application" aria-label="Pad" style="width:300px;height:200px;background:#ccc;touch-action:none"></div><p id="moves">0</p><b id="secret"></b>
<script>
let n=0,m=0;up.onclick=()=>document.getElementById("n").textContent=++n;
boom.onclick=()=>{fetch("/api/fail");throw new Error("kaboom")};
pad.onpointermove=e=>{if(e.buttons||e.pointerType==="touch")moves.textContent=++m};
const id=Math.random();fetch("/api/word?id="+id).then(r=>r.json()).then(d=>{secret.textContent=d.word;setTimeout(()=>fetch("/api/state?id="+id),200)});
</script>`;
const words = ["ice cream", "tooth"], given = new Map();
http.createServer((q, r) => {
  const u = new URL(q.url, "http://x"), id = u.searchParams.get("id");
  if (u.pathname === "/api/fail") return r.writeHead(500).end("no");
  if (u.pathname === "/api/word") { given.set(id, words[given.size % 2]); return r.end(JSON.stringify({ word: given.get(id) })); }
  if (u.pathname === "/api/state") return r.end(JSON.stringify({ all: [...given.values()] })); // leaks everyone's word
  r.writeHead(200, { "content-type": "text/html" }).end(page);
}).listen(process.env.PORT);
