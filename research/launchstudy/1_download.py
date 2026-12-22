"""Step 1. Unbiased sample of pump.fun graduations + candles. Cached in cache/, safe to stop and rerun.
Frame: every transaction of pump.fun's public migration account (one per graduation), from Solana's public RPC.
A seeded random order over ALL graduations 73 h to DAYS days old is then downloaded; nothing about the coin's later life is used.
Candles: GeckoTerminal public API, price in SOL, PumpSwap pool."""
import json,os,random,sys,time,threading,urllib.request,urllib.error
DAYS=24; H=os.path.dirname(os.path.abspath(__file__)); C=os.path.join(H,"cache"); LIMIT=float(sys.argv[1]) if len(sys.argv)>1 else 25
T0=time.time(); left=lambda:T0+LIMIT*60-time.time()
MIG="39azUYFWPz3VHgKCf3VChUwbpURdCHRxjWVowf5jUJjg"; WSOL="So11111111111111111111111111111111111111112"; PUMP="6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"
for d in ("tx","c5","c1"): os.makedirs(os.path.join(C,d),exist_ok=True)
def save(p,o):
    with open(p+".t","w") as f: json.dump(o,f)
    os.replace(p+".t",p)
def rpc(m,p):
    for i in range(8):
        try:
            r=urllib.request.Request("https://api.mainnet-beta.solana.com",data=json.dumps({"jsonrpc":"2.0","id":1,"method":m,"params":p}).encode(),headers={"Content-Type":"application/json","User-Agent":"Mozilla/5.0"})
            j=json.loads(urllib.request.urlopen(r,timeout=30).read())
            if "result" in j: return j["result"]
        except Exception as e: pass
        time.sleep(2+3*i)
    return None
fp=os.path.join(C,"frame.json")
if os.path.exists(fp): fr=json.load(open(fp))
else:
    now=int(time.time()); sig=[]; before=None
    while True:
        s=rpc("getSignaturesForAddress",[MIG,{"limit":1000,**({"before":before} if before else {})}])
        if not s: break
        sig+=[(x["signature"],x["blockTime"]) for x in s if not x["err"]]; before=s[-1]["signature"]
        print("frame",len(sig),round((now-s[-1]["blockTime"])/86400,1),"days",flush=True)
        if s[-1]["blockTime"]<now-DAYS*86400: break
        time.sleep(.6)
    el=sorted(x for x in sig if now-DAYS*86400<x[1]<now-73*3600); random.Random(20261222).shuffle(el)
    fr={"now":now,"n":len(el),"list":el}; save(fp,fr)
print("graduation transactions in frame",fr["n"],flush=True)
q=[]; done=[False]
def txs():
    for k,(s,t) in enumerate(fr["list"]):
        if left()<60 or len(q)>500: break
        p=os.path.join(C,"tx",s[:40]+".json")
        if os.path.exists(p): o=json.load(open(p))
        else:
            r=rpc("getTransaction",[s,{"encoding":"jsonParsed","maxSupportedTransactionVersion":1}]); time.sleep(.25)
            if not r: continue
            ins=list(r["transaction"]["message"]["instructions"])
            for i in r["meta"].get("innerInstructions") or []: ins+=i["instructions"]
            logs=" ".join(r["meta"].get("logMessages") or []); o={"k":k,"sig":s,"t":t,"mint":None,"quote":None,"pool":None,"mig":"Migrate" in logs and "CreatePool" in logs}
            bal={}
            for b in r["meta"]["postTokenBalances"]: bal.setdefault(b.get("owner"),{})[b["mint"]]=b["uiTokenAmount"]["uiAmount"]
            pre=[a for i in ins if i.get("programId")==PUMP for a in i.get("accounts",[])]
            if o["mig"]:
                acc=next((i["accounts"] for i in ins if i.get("programId")==PUMP and len(i.get("accounts",[]))>15),[])
                o["mint"]=acc[2] if acc else None
                PA="pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA"; i=acc.index(PA) if PA in acc else -1
                cand=[a for a in acc if a in bal and o["mint"] in bal[a] and (bal[a][o["mint"]] or 0)>0 and len([m for m,v in bal[a].items() if v])>=2]
                if cand:
                    o["pool"]=cand[0]; o["quote"]=next(m for m in bal[cand[0]] if m!=o["mint"]); o["quoteAmt"]=bal[cand[0]][o["quote"]]; o["baseAmt"]=bal[cand[0]][o["mint"]]
            save(p,o)
        if o["pool"] and o["quote"]==WSOL and (o.get("quoteAmt") or 0)>=30: q.append(o) # full-size graduations only (known at graduation); pools seeded with <1 SOL are left out
    done[0]=True; print("tx thread done",len(q),flush=True)
threading.Thread(target=txs,daemon=True).start()
gap=[8]; n429=0; calls=0
def gecko(u):
    global n429,calls
    for i in range(6):
        if left()<10: return None
        time.sleep(gap[0]); calls+=1
        try: return json.loads(urllib.request.urlopen(urllib.request.Request(u,headers={"Accept":"application/json","User-Agent":"Mozilla/5.0"}),timeout=25).read())
        except urllib.error.HTTPError as e:
            if e.code==429: n429+=1; gap[0]=min(12,gap[0]*1.1); time.sleep(15)
            elif e.code in(404,422,400): return {"missing":e.code}
            else: time.sleep(4)
        except Exception: time.sleep(4)
    return None
i=0
while left()>15:
    if i>=len(q):
        if done[0]: break
        time.sleep(1); continue
    o=q[i]; base=f"https://api.geckoterminal.com/api/v2/networks/solana/pools/{o['pool']}/ohlcv/minute?currency=token&token=base&limit=1000"
    for d,agg,span in (("c5",5,72*3600+600),)+((("c1",1,16*3600),) if i%5==0 and i<=40 else ()):
        p=os.path.join(C,d,o["pool"]+".json")
        if os.path.exists(p): continue
        j=gecko(f"{base}&aggregate={agg}&before_timestamp={o['t']+span}")
        if j is None: continue
        L=[] if "missing" in j else j["data"]["attributes"]["ohlcv_list"]
        save(p,{**o,"missing":j.get("missing"),"candles":sorted(L)})
    i+=1
    if i%10==0: print(i,"coins",calls,"calls",n429,"x429 gap",round(gap[0],1),"queue",len(q),int(time.time()-T0),"s",flush=True)
print("END",i,"coins",calls,"calls",n429,"429s",flush=True)
