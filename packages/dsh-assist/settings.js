const parts = [];
parts.push('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>全向助手 · 设置</title>');
parts.push('<style>');
parts.push('body{margin:0;background:#0f1115;color:#e6e8ec;font:14px/1.55 "Microsoft YaHei",system-ui,sans-serif}');
parts.push('header{display:flex;align-items:center;gap:12px;padding:14px 18px;border-bottom:1px solid #242935;background:#151922;position:sticky;top:0;z-index:2}');
parts.push('header h1{font-size:16px;margin:0;font-weight:600}');
parts.push('a.mini,button{font:13px/1.4 inherit;color:#cfd3da;background:#1e232e;border:1px solid #2c3341;border-radius:8px;padding:6px 12px;cursor:pointer;text-decoration:none}');
parts.push('button.primary{background:#2f6df6;border-color:#2f6df6;color:#fff}');
parts.push('button:disabled{opacity:.5;cursor:default}');
parts.push('main{padding:18px;max-width:860px;margin:0 auto;display:flex;flex-direction:column;gap:16px}');
parts.push('section{background:#151922;border:1px solid #242935;border-radius:12px;padding:14px 16px}');
parts.push('h2{font-size:14px;margin:0 0 10px;font-weight:600;color:#c7cdd6}');
parts.push('label{display:inline-flex;align-items:center;gap:6px;margin:0 14px 8px 0;color:#aeb6c2}');
parts.push('input[type=number]{width:70px;background:#0f1115;color:#e6e8ec;border:1px solid #2c3341;border-radius:6px;padding:4px 6px}');
parts.push('select{background:#0f1115;color:#e6e8ec;border:1px solid #2c3341;border-radius:6px;padding:4px 6px;max-width:340px}');
parts.push('textarea{width:100%;box-sizing:border-box;min-height:64px;background:#0f1115;color:#e6e8ec;border:1px solid #2c3341;border-radius:6px;padding:6px 8px;font:13px/1.5 Consolas,monospace}');
parts.push('.row{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:10px}');
parts.push('.row b{width:52px;color:#8f97a3;font-weight:600;font-size:13px}');
parts.push('.hint{color:#7f8794;font-size:12px;margin-top:6px}');
parts.push('.code{font:12px/1.5 Consolas,monospace;color:#9fd0ff;word-break:break-all}');
parts.push('#status{color:#7f8794;font-size:12px;margin-left:8px}');
parts.push('</style></head><body>');
parts.push('<header><h1>全向助手 · 设置</h1><a class="mini" href="/dsh-assist/ui">返回对话</a><button id="save" class="primary">保存设置</button><span id="status"></span></header>');
parts.push('<main>');
parts.push('<section><h2>插件位置</h2><div class="code">F:\\dsh\\机器人\\assist\\plugin</div>');
parts.push('<div class="hint">插件代码：index.js（对话/微信/记忆）、memory.js（档案）、settings.js（本页）；配置文件：data/model-router.json。修改模型路由后无需重启，下一条消息生效。</div></section>');

parts.push('<section><h2>模型路由</h2>');
parts.push('<div class="row"><label><input type="checkbox" id="enabled">启用自动路由（关闭则全部用轻档）</label>');
parts.push('<label>中档门槛 <input type="number" id="mediumChars" min="0" step="10"> 字</label>');
parts.push('<label>重档门槛 <input type="number" id="heavyChars" min="0" step="10"> 字</label></div>');
parts.push('<div class="hint">消息长度超过门槛就升档；也可以靠关键词直接升档。</div>');
for (const tier of ['light', 'medium', 'heavy']) {
  parts.push('<div class="row"><b>' + tier.toUpperCase() + '</b>');
  parts.push('<select id="' + tier + '_provider"></select><select id="' + tier + '_model"></select><select id="' + tier + '_effort"></select></div>');
}
parts.push('<div class="hint">模型下拉框来自本机实际可用模型（/dsh-assist/models 自动识别）；切档会按 provider/model/effort 精确选择。</div></section>');

parts.push('<section><h2>关键词升档</h2>');
parts.push('<div>中档关键词（逗号或换行分隔）：</div><textarea id="mediumKeywords"></textarea>');
parts.push('<div style="margin-top:10px">重档关键词：</div><textarea id="heavyKeywords"></textarea>');
parts.push('<div class="hint">命中任一词即升到对应档位；智能插话 @/关键词判断与此无关。</div></section>');

parts.push('<section><h2>生图 / 识图模型</h2>');
parts.push('<div>生图模型（一行一个，按顺序尝试）：</div><textarea id="imageModels"></textarea>');
parts.push('<div style="margin-top:10px">识图模型：</div><textarea id="visionModels"></textarea>');
parts.push('<div class="hint">这些走 OpenRouter；失败会自动尝试下一个。可填官方模型 id，例如 google/gemini-2.5-flash-image。</div></section>');

parts.push('<section><h2>白名单 / 档案 / 免打扰</h2>');
parts.push('<div class="hint">白名单（群或人、观察/回复/插话方式）和群友档案在对话页「白名单」「群友档案」面板里管理；免打扰时段也在一起。</div></section>');
parts.push('</main>');

const script = [];
script.push('const state={model:null,providers:[]};');
script.push('const $=id=>document.getElementById(id);');
script.push('function status(t,ms){$("status").textContent=t;if(ms)setTimeout(()=>{$("status").textContent=""},ms);}');
script.push('async function getJSON(url,opt){const r=await fetch(url,Object.assign({cache:"no-store"},opt||{}));const j=await r.json();if(!j.ok&&j.ok!==undefined)throw new Error(j.error||"请求失败");return j;}');
script.push('function splitList(v){return String(v||"").split(/[,\\n，]/).map(s=>s.trim()).filter(Boolean);}');
script.push('function fillProviders(){const sel=$("light_provider");let first=true;for(const p of state.providers){for(const t of ["light","medium","heavy"]){const el=$(t+"_provider");const o=document.createElement("option");o.value=p.id;o.textContent=p.name||p.id;el.appendChild(o);}first=false;}if(first){const o=document.createElement("option");o.textContent="（没有可用模型，请检查 DSH 模型配置）";for(const t of ["light","medium","heavy"]){$(t+"_provider").appendChild(o);}}}');
script.push('function modelsOf(pid){const p=state.providers.find(x=>x.id===pid);return p?p.models:[];}');
script.push('function fillModels(tier){const pid=$(tier+"_provider").value;const ms=modelsOf(pid);const el=$(tier+"_model");el.innerHTML="";for(const m of ms){const o=document.createElement("option");o.value=m.id;o.textContent=(m.name||m.id)+" ("+m.id+")";el.appendChild(o);}fillEfforts(tier);}');
script.push('function fillEfforts(tier){const pid=$(tier+"_provider").value;const mid=$(tier+"_model").value;const m=modelsOf(pid).find(x=>x.id===mid);const el=$(tier+"_effort");el.innerHTML="";const list=(m&&m.reasoning&&m.reasoning.length)?m.reasoning:["low","medium","high"];for(const e of list){const o=document.createElement("option");o.value=e;o.textContent=e;el.appendChild(o);}if(m&&m.defaultEffort){el.value=m.defaultEffort;}}');
script.push('function setTier(tier,cfg){const elp=$(tier+"_provider");const elm=$(tier+"_model");const settings=cfg||{};const pid=settings.provider||"";if(pid&&!Array.from(elp.options).some(o=>o.value===pid)){const o=document.createElement("option");o.value=pid;o.textContent=pid+"（当前不可用）";elp.appendChild(o);}elp.value=pid||elp.options[0]&&elp.options[0].value||"";fillModels(tier);if(settings.model&&!Array.from(elm.options).some(o=>o.value===settings.model)){const o=document.createElement("option");o.value=settings.model;o.textContent=settings.model+"（当前不可用）";elm.appendChild(o);}if(settings.model)elm.value=settings.model;fillEfforts(tier);if(settings.reasoningEffort){const e=$(tier+"_effort");if(Array.from(e.options).some(o=>o.value===settings.reasoningEffort))e.value=settings.reasoningEffort;}}');
script.push('function readTier(tier){return {provider:$(tier+"_provider").value,model:$(tier+"_model").value,reasoningEffort:$(tier+"_effort").value};}');
script.push('async function load(){const [models,data]=await Promise.all([getJSON("/dsh-assist/models"),getJSON("/dsh-assist/settings/data")]);state.providers=models.providers||[];fillProviders();const r=data.router||{};');
script.push('$("enabled").checked=!!r.enabled;const th=r.thresholds||{};$("mediumChars").value=th.mediumChars??80;$("heavyChars").value=th.heavyChars??240;');
script.push('setTier("light",r.light);setTier("medium",r.medium);setTier("heavy",r.heavy);');
script.push('$("mediumKeywords").value=(r.mediumKeywords||[]).join("，");$("heavyKeywords").value=(r.heavyKeywords||[]).join("，");');
script.push('$("imageModels").value=(r.imageModels||[]).join("\\n");$("visionModels").value=(r.visionModels||[]).join("\\n");');
script.push('status("已加载",1500);}');
script.push('for(const t of ["light","medium","heavy"]){$(t+"_provider").addEventListener("change",()=>{fillModels(t);});$(t+"_model").addEventListener("change",()=>{fillEfforts(t);});}');
script.push('$("save").addEventListener("click",async()=>{const router={enabled:$("enabled").checked,thresholds:{mediumChars:Number($("mediumChars").value)||0,heavyChars:Number($("heavyChars").value)||0},light:readTier("light"),medium:readTier("medium"),heavy:readTier("heavy"),mediumKeywords:splitList($("mediumKeywords").value),heavyKeywords:splitList($("heavyKeywords").value),imageModels:splitList($("imageModels").value),visionModels:splitList($("visionModels").value)};');
script.push('$("save").disabled=true;status("保存中…");try{const j=await getJSON("/dsh-assist/settings",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({router})});status("已保存 · 下一条消息生效",2500);}catch(e){status("保存失败："+e.message,4000);}finally{$("save").disabled=false;}});');
script.push('load().catch(e=>status("加载失败："+e.message,8000));');

parts.push('<script>');
parts.push(script.join('\n'));
parts.push('</' + 'script>');
parts.push('</body></html>');

export const SETTINGS_HTML = parts.join('\n');
