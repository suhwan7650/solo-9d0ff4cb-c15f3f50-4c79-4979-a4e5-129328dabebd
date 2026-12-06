// 前端 DOM 冒烟：两批并发交错 + 缓存批次 + 结果来源/错误展示。
// 用法：node tests/jsdom_burst_cross.mjs （需 SMOKE_BASE 上的真实后端）
import fs from "node:fs";

const JSDOM_PATH = process.env.JSDOM_PATH || "/tmp/jsdom-smoke/node_modules/jsdom/lib/api.js";
const { JSDOM, VirtualConsole } = await import(JSDOM_PATH);

const BASE = process.env.SMOKE_BASE || "http://127.0.0.1:8000";
const HTML_PATH = "/workspace/web/templates/index.html";
const JS_PATH = "/workspace/web/static/app.js";

let failures = 0;
const ok = (name, cond, detail = "") => {
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${name}${detail ? ` — ${detail}` : ""}`);
  if (!cond) failures += 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 独立的 DOM 实例 = 独立“标签页”
function makePage() {
  const template = fs.readFileSync(HTML_PATH, "utf8");
  const html = template.replace(
    /<script id="bootstrap" type="application\/json">[\s\S]*?<\/script>/,
    '<script id="bootstrap" type="application/json">{"auth_dns_endpoint":"127.0.0.1:5353/udp","auth_ctrl_url":"http://127.0.0.1:8081","dns_timeout_s":2.0}</script>'
  );
  const vc = new VirtualConsole();
  const errors = [];
  vc.on("jsdomError", (e) => errors.push(e.message));
  const dom = new JSDOM(html, { url: `${BASE}/`, runScripts: "outside-only", virtualConsole: vc });
  const { window } = dom;
  window.addEventListener("error", (e) => errors.push(e.message));
  window.fetch = (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.url, BASE).toString();
    return globalThis.fetch(url, init);
  };
  window.eval(fs.readFileSync(JS_PATH, "utf8"));
  return { window, errors };
}

const putConfig = (cfg) => globalThis.fetch(`${BASE}/api/source/config`, {
  method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(cfg),
});
const clearCache = () => globalThis.fetch(`${BASE}/api/cache/clear`, { method: "POST" });
const resetStats = () => globalThis.fetch(`${BASE}/api/stats/reset`, { method: "POST" });

function summaryText(window) {
  return window.document.querySelector("#burst-area .burst-summary")?.textContent.replace(/\s+/g, " ") || "";
}
function burstAreaText(window) {
  return window.document.querySelector("#burst-area")?.textContent.replace(/\s+/g, " ") || "";
}

async function main() {
  await sleep(2200); // 首轮轮询

  const run = Date.now() % 100000;
  const nameA = `tpa${run}.lan`;
  const nameB = `tpb${run}.lan`;
  const nameCached = `tpc${run}.lan`;
  // 这些是页面向导/默认以外的独立名字；A/B 不存在 -> NXDOMAIN，C 预先缓存
  await putConfig({
    delay_ms: 400, negative_ttl: 8, record_ttl: 60,
    records: {
      "demo.lan": { A: ["10.0.0.11"], AAAA: ["fd00:10::11"] },
      [nameCached]: { A: ["10.84.0.81"], AAAA: [] },
    },
  });

  console.log("[burst-cross] 两个标签页同时并发不同名字");
  const pageA = makePage();
  const pageB = makePage();
  pageA.window.document.querySelector("#q-name").value = nameA;
  pageB.window.document.querySelector("#q-name").value = nameB;
  pageA.window.document.querySelector("#burst-n").value = "3";
  pageB.window.document.querySelector("#burst-n").value = "3";

  await clearCache();
  await resetStats();
  // 同时点击两个“标签页”的并发按钮
  const [sA, sB] = await Promise.all([
    (async () => { pageA.window.document.querySelector("#burst-btn").click(); return sleep(3000); })(),
    (async () => { pageB.window.document.querySelector("#burst-btn").click(); return sleep(3000); })(),
  ]);

  const sumA = summaryText(pageA.window);
  const sumB = summaryText(pageB.window);
  ok("标签页 A 汇总显示本批回源 Δ = 1", sumA.includes("本批回源 Δ = 1"), sumA.slice(0, 240));
  ok("标签页 B 汇总显示本批回源 Δ = 1", sumB.includes("本批回源 Δ = 1"), sumB.slice(0, 240));
  ok("两页汇总都给出单飞结论且未互相污染", sumA.includes("同名同类并发未命中只回源一次")
    && sumB.includes("同名同类并发未命中只回源一次"), `${sumA.slice(0, 120)} || ${sumB.slice(0, 120)}`);
  ok("标签页 A 明细每行都显示查询来源", pageA.window.document.querySelectorAll("#burst-area tbody tr .badge-src, #burst-area tbody tr .badge-src-cache, #burst-area tbody tr .badge-src-coal, #burst-area tbody tr .badge-rcode-fail").length >= 3);
  ok("标签页 B 明细每行都显示查询来源", pageB.window.document.querySelectorAll("#burst-area tbody tr .badge-src, #burst-area tbody tr .badge-src-cache, #burst-area tbody tr .badge-src-coal, #burst-area tbody tr .badge-rcode-fail").length >= 3);
  const idsA = burstAreaText(pageA.window);
  const idsB = burstAreaText(pageB.window);
  ok("汇总列出本批唯一回源 id", idsA.includes("本批回源 id：#") && idsB.includes("本批回源 id：#"),
    `${idsA.slice(-70)} || ${idsB.slice(-70)}`);

  console.log("[burst-cross] 全缓存批次：不再误报回源");
  const pageC = makePage();
  pageC.window.document.querySelector("#q-name").value = nameCached;
  pageC.window.document.querySelector("#burst-n").value = "4";
  await globalThis.fetch(`${BASE}/api/query`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: nameCached, type: "A" }),
  });
  pageC.window.document.querySelector("#burst-btn").click();
  await sleep(1500);
  const sumC = summaryText(pageC.window);
  ok("全缓存批次汇总显示 Δ = 0 且为“全部命中缓存”",
    sumC.includes("本批回源 Δ = 0") && sumC.includes("全部命中缓存，本批零回源"), sumC.slice(0, 220));

  console.log("[burst-cross] 页面运行期错误");
  const errs = [...pageA.errors, ...pageB.errors, ...pageC.errors];
  ok("三个页面实例均无脚本错误", errs.length === 0, errs.slice(0, 2).join(" | "));

  console.log(`\n=== jsdom burst-cross: ${failures === 0 ? "ALL PASS" : `${failures} FAILURES`} ===`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error("harness 异常：", e); process.exit(2); });
