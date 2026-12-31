#!/usr/bin/env python3
"""How often does "or more" win? Replays Polaris's old and new rule for placing
a round's line over real hourly XLM/USDC trades on Stellar (public Horizon API,
no key needed). Run: python3 scripts/strike-backtest.py

One 24-hour round starts every hour, so neighbouring rounds overlap: thousands
of rounds here are only about 180 independent days. Horizon sometimes drops a
page of trades, so the count moves a little between runs.
"""
import json,math,subprocess,time,concurrent.futures as c
U='https://horizon.stellar.org/trade_aggregations?base_asset_type=native&counter_asset_type=credit_alphanum4&counter_asset_code=USDC&counter_asset_issuer=GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN&resolution=3600000&limit=200&order=desc'
now=int(time.time())//3600*3600
def get(i):
    e=now-i*200*3600; u=f'{U}&start_time={(e-200*3600)*1000}&end_time={e*1000}'
    for _ in range(4):
        r=subprocess.run(['curl','-s','-m','20',u],capture_output=True,text=True).stdout
        try: return json.loads(r)['_embedded']['records']
        except Exception: time.sleep(3)
    print('a page of trades is missing from this run'); return []
with c.ThreadPoolExecutor(6) as ex: rows=[x for r in ex.map(get,range(22)) for x in r]
p={int(x['timestamp'])//1000:float(x['close'])*100 for x in rows}; H=86400
ts=[t for t in sorted(p) if t+H in p]; print(len(p),'hours of trades,',round(min(p.values()),1),'to',round(max(p.values()),1),'cents')
rules={'old: nearest cent':lambda s:math.floor(s+.5),'new: nearest line':lambda s:math.floor(s)+1}
for lab,sel in (('all',ts),('last 60 days',[t for t in ts if t>now-60*H])):
    for n,rule in rules.items():
        w=[p[t+H]>=rule(p[t])-.5 for t in sel]; d=[p[t]-rule(p[t])+.5 for t in sel]
        fav=[(p[t+H]>=rule(p[t])-.5)==(p[t]>=rule(p[t])-.5) for t in sel]
        print(f'{lab:13}{n:19} n={len(w)} "or more" wins {100*sum(w)/len(w):.0f}%, start gap avg {sum(d)/len(d):+.2f}c furthest {max(map(abs,d)):.2f}c, side ahead at start wins {100*sum(fav)/len(fav):.0f}%')
