// Test helper (not a test): a pretend chain for several owners with nodes that are behind, answers that are empty or refused, late and
// lost sends and crashes, under the real startOne(). From the money audit (Dec 29 2026).
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path"; import { ed25519 } from "@noble/curves/ed25519"; import bs58 from "bs58"; import { Keypair } from "@solana/web3.js";
import { BIG } from "../netlify/lib/bigcoins.mjs"; import { cleanPools, oneMessage } from "../netlify/lib/onedeposit.mjs"; import { startOne } from "../guardian-src/onedeposit.mjs"; import { P } from "../guardian-src/policy.mjs";
export { BIG };
export const MIN=6e4,HOUR=36e5,DAY=864e5,RENT=0.05740608,pk=()=>Keypair.generate().publicKey.toBase58();
export function world({ owners=1, pools=5, scores=[5,4,3,2,1], rnd=Math.random }={}) {
  const POOLS=cleanPools(BIG.slice(0,pools).map(c=>({pool:pk(),mint:c.mint}))), poolOf=i=>POOLS.find(p=>p.mint===BIG[i].mint).pool, me=Keypair.generate();
  const w={ dir:mkdtempSync(join(tmpdir(),"oa-")), now:1.8e12, log:[], K:{}, bin:Object.fromEntries(POOLS.map(p=>[p.pool,1000])), scores, ready:true, fail:()=>{}, posView:null, lag:0, made:0, posts:[], sends:0, POOLS, poolOf, pend:[], landProb:null, scoreFn:null, gen:0 };
  const price=pool=>1.002**w.bin[pool]*.1;
  const settle=p=>{const b=w.bin[p.pool],all=p.y+p.x*p.c; if(b>p.hi){p.y=all;p.x=0}else if(b<p.lo){p.x=all/p.c;p.y=0}else{const f=(b-p.lo+.5)/(p.hi-p.lo+1);p.y=all*f;p.x=all*(1-f)/p.c}}; // p.c: cost price of the band
  const snap=k=>{k.hist.push({t:w.now,pos:k.pos.map(p=>({...p})),sol:k.sol,coins:{...k.coins}}); if(k.hist.length>400)k.hist.splice(0,200)};
  w.setBin=(pool,b)=>{w.bin[pool]=b;for(const k of Object.values(w.K)){for(const p of k.pos)if(p.pool===pool)settle(p);snap(k)}};
  const seen=k=>{const t=w.now-(w.lag?w.lag*rnd():0);let s=k.hist[0];for(const h of k.hist)if(h.t<=t)s=h;return s};
  const land=(k,tx)=>{ // atomic; throws when it can't be paid
    if(k.sol<5e-6)throw new Error("no SOL for the fee");
    if(tx.open){ if(k.sol<tx.l.amountY+RENT+.0009)throw new Error("insufficient lamports"); k.sol-=tx.l.amountY+RENT; const lo=tx.at+tx.l.fromOffset,hi=tx.at+tx.l.toOffset,p={id:tx.id,pool:tx.open,lo,hi,x:0,y:tx.l.amountY,c:1.002**((lo+hi)/2)*.1}; k.pos.push(p); settle(p); }
    if(tx.close){const p=k.pos.find(x=>x.id===tx.close);if(!p)throw new Error("no such position");k.pos=k.pos.filter(x=>x!==p);k.sol+=p.y+RENT;const m=POOLS.find(x=>x.pool===p.pool).mint;k.coins[m]=(k.coins[m]||0)+p.x;if(p.x>0){k.closedWithCoin++;w.log.push(`CLOSED WITH COIN x=${p.x} at bin ${w.bin[p.pool]} hi ${p.hi}, sent for bin ${tx.b}`)}}
    if(tx.coin){k.home.coins[tx.coin]=(k.home.coins[tx.coin]||0)+(k.coins[tx.coin]||0);k.coins[tx.coin]=0}
    if(tx.unwrap){k.sol+=k.wsol;k.wsol=0}
    if(tx.solOut){if(tx.solOut>k.sol-5e-6+1e-9)throw new Error("insufficient lamports");const x=Math.min(tx.solOut,k.sol-5e-6);k.sol-=x;k.home.sol+=x}
    k.sol-=5e-6; w.sends++; snap(k); };
  const pass=ms=>{w.now+=ms;for(const e of w.pend.filter(e=>e.at<=w.now)){w.pend.splice(w.pend.indexOf(e),1);try{land(e.k,e.tx);e.ok=true}catch(x){e.err=x}}};
  const wait=async ms=>pass(ms);
  w.boot=()=>{ const gen=++w.gen, alive=()=>{if(gen!==w.gen)throw new Error("DEAD")}; const sent=new Map(), K=r=>w.K[r.keeper];
    const send=async(rec,tx)=>{alive();w.fail("send",tx,rec);const k=K(rec),t0=w.now;sent.set(rec.keeper,t0);
      const mode=w.landProb?w.landProb(rnd):"ok"; if(mode==="preflight")throw new Error("simulation failed"); if(mode==="lost"){pass(9e4);throw new Error("couldn't confirm")}
      if(mode==="rawTimeoutLate"){w.pend.push({k,tx,at:w.now+20e3+rnd()*45e3});pass(2e4);throw new Error("timeout")}
      if(mode==="late"){const e={k,tx,at:w.now+5e3+rnd()*55e3};w.pend.push(e);while(w.now-t0<9e4){pass(1500);if(e.err){sent.delete(rec.keeper);throw e.err}if(e.ok)break}}else{pass(1500);land(k,tx)}
      w.fail("after",tx,rec); alive(); sent.delete(rec.keeper);return "s"+w.sends};
    const chain={ send, lastSent:k=>sent.get(k)||0, basket:async l=>l.map(x=>({...x,program:P.TOKEN,decimals:8})),
      bins:async l=>{w.fail("bins");return new Map(l.map(p=>[p,{bin:w.bin[p],binStep:20}]))}, lamports:async k=>{w.fail("lamports");return Math.round((w.solView?.(w.K[k])??seen(w.K[k]).sol)*1e9)},
      positions:async r=>{alive();w.fail("positions",r);const l=seen(K(r)).pos;return (w.posView?w.posView(l,r):l).map(p=>({id:p.id,pool:p.pool,rent:RENT*1e9,hi:p.hi,empty:false}))},
      live:async ids=>{w.fail("live");const l=Object.values(w.K).flatMap(k=>seen(k).pos);return l.filter(p=>ids.includes(p.id)).map(p=>({id:p.id,pool:p.pool,rent:RENT*1e9,hi:p.hi,empty:false}))}, wrapped:async r=>K(r).wsol>0,
      wall:async(r,pool,ids)=>{w.fail("wall",pool);const l=seen(K(r)).pos.filter(p=>ids.includes(p.id));if(l.length!==ids.length)throw new Error("the walls changed");const S=(f)=>l.reduce((t,p)=>t+f(p),0);return{bin:w.bin[pool],binStep:20,lo:Math.min(...l.map(p=>p.lo)),hi:Math.max(...l.map(p=>p.hi)),x:S(p=>p.x),y:S(p=>p.y),fx:0,fy:0}},
      coins:async r=>Object.entries(seen(K(r)).coins).filter(([,a])=>a>0).map(([mint,amount])=>({mint,amount,raw:1n})),
      openTxs:async(r,pool,legs)=>{w.fail("openTxs",pool);return{bin:w.bin[pool],txs:legs.map(l=>{const id=pk();return{tx:{open:pool,l,at:w.bin[pool],id},key:1,id}})}},
      closeTxs:async(r,pool,id,{solOnly}={})=>{w.fail("closeTxs",pool);const p=seen(K(r)).pos.find(p=>p.id===id);if(solOnly&&p?.x>0)throw Object.assign(new Error("the price came back"),{fell:true});return p?[{close:id,b:w.bin[pool]}]:[]},
      coinHome:async(r,m)=>{w.fail("coinHome",m);return seen(K(r)).coins[m]>0?send(r,{coin:m}):null}, unwrap:async r=>{w.fail("unwrap");return K(r).wsol>0?send(r,{unwrap:1}):null},
      someSolHome:(r,l)=>send(r,{solOut:l/1e9}), solHome:async r=>{w.fail("solHome");const s=seen(K(r)).sol;return s>5e-6?send(r,{solOut:s-5e-6}):null},
      deposits:async(_k,_c,f)=>({sol:f||6,cursor:"x"}), market:async l=>new Map(l.map(m=>[m,price(POOLS.find(x=>x.mint===m).pool)])),
      make:async o=>{if(w.makeHang)await w.makeHang;w.made++;const keeper=pk();w.K[keeper]={sol:0,wsol:0,pos:[],coins:{},home:{sol:0,coins:{}},hist:[],closedWithCoin:0,owner:o.owner};snap(w.K[keeper]);return{subOrgId:"sub",keeper}}, subOrgs:async()=>["sub"], adopt:async o=>({keeper:o.keeper,subOrgId:"sub"}) };
    const api={list:async()=>w.recs.map(u=>u.k).filter(Boolean),coins:async()=>BIG.slice(0,pools).map((c,i)=>({...c,pool:poolOf(i),bins:60,score:(w.scoreFn?w.scoreFn(w):w.scores)[i],at:w.now-1000})),
      post:async b=>{w.posts.push(b.update);const u=w.recs.find(u=>u.o===b.update.owner);if(u?.k)u.k={...u.k,status:b.update.status,keeper:b.update.keeper||undefined};u.last=b.update}};
    w.one=startOne({dir:w.dir,cfg:{site:"x"},me,say:m=>w.log.push(`${((w.now-1.8e12)/MIN).toFixed(1)}m ${m}`),chain,api,ready:()=>w.ready,now:()=>w.now,wait:async ms=>{alive();pass(ms)},loop:false}); };
  w.recs=Array.from({length:owners},()=>{const kp=Keypair.generate();return{kp,o:kp.publicKey.toBase58(),k:null}});
  w.ask=(u,action)=>{const m=oneMessage(action,{owner:u.o,at:w.now,pools:POOLS});u.k={owner:u.o,status:action==="start"?"creating":"withdrawing",pools:POOLS,keeper:u.k?.keeper,signed:{action,owner:u.o,at:w.now,...(action==="start"?{pools:POOLS}:{}),sig:bs58.encode(ed25519.sign(new TextEncoder().encode(m),u.kp.secretKey.slice(0,32)))}}};
  w.run=async(n,ms=MIN)=>{for(let i=0;i<n;i++){await w.one.tick();pass(ms)}};
  w.of=u=>w.K[u.k?.keeper]; w.fund=(u,s)=>{w.of(u).sol+=s;snap(w.of(u))}; w.snap=snap;
  w.start=async(sol=6)=>{w.boot();for(const u of w.recs)w.ask(u,"start");await w.run(1);for(const u of w.recs)w.fund(u,sol);await w.run(25)};
  w.dups=k=>{const c={};for(const p of k.pos)c[p.pool]=(c[p.pool]||0)+1;return Object.values(c).some(n=>n>3)};
  w.show=u=>{const k=w.of(u);return{status:u.last?.status,note:u.last?.note,keeperSol:+k.sol.toFixed(5),wsol:k.wsol,positions:k.pos.length,inPools:+k.pos.reduce((t,p)=>t+p.y+p.x*p.c,0).toFixed(3),coins:Object.values(k.coins).filter(Boolean).length,homeSol:+k.home.sol.toFixed(4)}};
  w.end=()=>rmSync(w.dir,{recursive:true,force:true}); return w;
}
