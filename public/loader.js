(()=>{const S=sessionStorage;const K='__tl_run_key__',T='__tl_run_at__',I='__tl_run_iv__',C='__tl_run_ct__',N='__tl_run_nonce__';
const U=t=>{const d=document.createElement('div');d.style.cssText='position:fixed;inset:0;display:grid;place-items:center;background:#080b1c;color:#9df0d0;font:14px ui-monospace,Consolas,monospace;z-index:999';d.textContent=t;document.body.appendChild(d);return d};
const SP=t=>t.split(':');const R=u=>Uint8Array.from(atob(u),c=>c.charCodeAt(0));
// WebCrypto AES-GCM：认证标签必须拼接在密文尾部作为 data，不能作为独立 tag 参数传入
const D=(k,iv,tag,ct)=>{const a=R(ct),b=R(tag),d=new Uint8Array(a.length+b.length);d.set(a);d.set(b,a.length);return crypto.subtle.decrypt({name:'AES-GCM',iv},k,d).then(x=>new Uint8Array(x))};
const GZ=b=>new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
(async()=>{
 const d=U('连接云端 · 下发密文 · 文件比对…');
 document.body.innerHTML='';
 // GitHub Pages 静态部署时由 config.js 预先注入后端地址；同源部署则为空
 let base=(window.__TL_API_BASE__||'').trim().replace(/\/+$/,'');
 let cfg={};
 try{cfg=await (await fetch((base||'')+'/config',{cache:'no-store'})).json()}catch(_){}
 if(!base&&cfg.apiBase)base=cfg.apiBase.replace(/\/+$/,'');
 window.__TL_API_BASE__=base;
 const t0=performance.now();
 const keyRaw=await (await fetch(base+'/cloud/key',{cache:'no-store'})).arrayBuffer();
 const key=await crypto.subtle.importKey('raw',keyRaw,{name:'AES-GCM'},false,['decrypt']);
 const sigTok=await (await fetch(base+'/cloud/sig',{cache:'no-store'})).text();
 if(!sigTok.includes(':'))throw new Error('云端密文接口不可用: '+(base||location.origin));
 const [iv,tag,ct]=SP(sigTok);
 const man=await (await fetch(base+'/cloud/manifest',{cache:'no-store'})).json();
 const vr=await (await fetch(base+'/cloud/verify',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sig:man.sig,ms:Math.round(performance.now()-t0)})})).json();
 if(!vr.ok||vr.sig!==man.sig)throw new Error('云端文件比对未通过: vrOk='+vr.ok+' vrSig='+(vr.sig||'').slice(0,8)+' manSig='+(man.sig||'').slice(0,8)+' err='+(vr.error||''));
 S.setItem(K,btoa(String.fromCharCode(...new Uint8Array(keyRaw))));
 S.setItem(T,String(Date.now()));S.setItem(I,iv);S.setItem(C,ct);S.setItem(N,vr.nonce);
 let css='';
 if(man.html){const hq=SP(man.html);document.body.innerHTML=await GZ(await D(key,R(hq[0]),hq[1],hq[2]));}
 for(const tk of man.css.split('\n').filter(Boolean)){const q=SP(tk);css+=await GZ(await D(key,R(q[0]),q[1],q[2]))+'\n'}
 document.head.appendChild(Object.assign(document.createElement('style'),{textContent:css}));
 const tmp={};
 for(const [p,tk] of Object.entries(man.modules)){
   const q=SP(tk);tmp[p]=URL.createObjectURL(new Blob([await GZ(await D(key,R(q[0]),q[1],q[2]))],{type:'text/javascript'}));
 }
 // 两阶段：先取全部源码，按依赖拓扑逐个改写导入并生成最终 blob URL
 const srcMap={};
 for(const [p,u] of Object.entries(tmp)) srcMap[p]=await (await fetch(u)).text();
 const urls={};
 const resolveSpec=(spec)=>{
   if(spec.startsWith('blob:')) return null;
   const clean=spec.replace(/^(\.\.?\/)+/,'').replace(/^\//,'');
   const name=clean.endsWith('.js')?clean:clean+'.js';
   return Object.keys(tmp).find(k=>k===name||k.endsWith('/'+name))||null;
 };
 let pending=Object.keys(srcMap);
 for(let pass=0;pass<8 && pending.length;pass++){
   const next=[];
   for(const p of pending){
     let src=srcMap[p];
     const specs=[...src.matchAll(/(from\s*)(['"])([^'"]+)\2/g)].map(m=>m[3]);
     const rels=specs.map(resolveSpec).filter(Boolean);
     // 依赖必须全部已生成最终 URL 才能改写
     if(rels.some(r=>!urls[r])){next.push(p);continue;}
     src=src.replace(/(from\s*)(['"])([^'"]+)\2/g,(m,pre,q,spec)=>{
       const full=resolveSpec(spec);
       return full?pre+q+urls[full]+q:m;
     });
     urls[p]=URL.createObjectURL(new Blob([src],{type:'text/javascript'}));
   }
   if(next.length===pending.length)break;
   pending=next;
 }
 for(const p of pending) urls[p]=tmp[p]; // 兜底：保留原密文解密模块
 window.__tlDbg={urls,tmp};
 await import(urls['js/app.js']);
 d.remove();
})().catch(e=>{const d=document.querySelector('body>div');if(d)d.textContent='云端加载失败: '+(e&&e.message?e.message:String(e))+' @ '+(e&&e.stack?e.stack.split('\n')[1]:'')});
})();
