# 항목 파일 쓰기 도우미. mk(...) 가 items/<id>.json 을 씀.
import json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dart
ITEMS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "items")


def ev(rno, quote):
    return {"source_id": rno, "url": f"https://dart.fss.or.kr/dsaf001/main.do?rcpNo={rno}", "quote": quote}


def mk(id, sc, od, asof, rt, memo, verdict, evidence, note):
    cc, name = dart.corp_map()[sc]
    it = {"id": id, "stock_code": sc, "stock_name": name, "corp_code": cc, "order_date": od, "as_of": asof,
          "side": "buy", "reason_type": rt, "reason_memo": memo,
          "gold": {"verdict": verdict, "evidence": evidence, "note": note}}
    os.makedirs(ITEMS, exist_ok=True)
    with open(os.path.join(ITEMS, f"{id}.json"), "w", encoding="utf-8", newline="\n") as f:
        json.dump(it, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print("wrote", id, name, verdict)
