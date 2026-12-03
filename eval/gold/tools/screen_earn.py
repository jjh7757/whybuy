# 사용: python -I screen_earn.py "<sc> <order> <asof>" ...
import sys, os, re
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dart, earn

def rc_of(nm):
    m = re.search(r"(분기보고서|반기보고서|사업보고서) \((\d{4})\.(\d{2})\)", nm)
    if not m: return None
    y, mo = m.group(2), m.group(3)
    if m.group(1) == "사업보고서": return y, "11011"
    if m.group(1) == "반기보고서": return y, "11012"
    return y, {"03": "11013", "09": "11014"}.get(mo)

def num(s):
    if s in (None, "", "-"): return None
    return int(s.replace(",", ""))

for a in sys.argv[1:]:
    sc, od, asof = a.split()
    cc, name = dart.corp_map()[sc]
    L = sorted(earn.window_list(cc, od, asof), key=lambda x: (x["rcept_dt"], x["rcept_no"]))
    hits = [x for x in L if any(k in x["report_nm"] for k in earn.RES_KW)]
    print(f"## {name} {sc} {cc} {od}~{asof}")
    for x in hits[:6]:
        print("   ", x["rcept_dt"], x["rcept_no"], x["report_nm"].strip())
    per = [x for x in hits if rc_of(x["report_nm"]) and "정정" not in x["report_nm"]]
    if per:
        y, rc = rc_of(per[0]["report_nm"])
        st, rows = earn.op_rows(cc, y, rc)
        for r in rows:
            if r[1].startswith(("영업이익", "매출액")):
                fs, acc, _, cur, cura, _, prv, prvq, prva, _ = r
                c, p = num(cur), num(prv)
                ca, pa = num(cura), num(prva)
                def pct(x, y):
                    return f"{(x-y)/abs(y)*100:+.1f}%" if x is not None and y else "?"
                print(f"     {fs} {acc} 3M {cur} vs {prv} {pct(c,p)} | 누적 {cura} vs {prva} {pct(ca,pa)}")
