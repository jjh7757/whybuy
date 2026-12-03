# 사용: python -I earn.py <stock_code> <order_date YYYY-MM-DD> <as_of YYYY-MM-DD>
import sys, os, datetime as dt, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dart

RES_KW = ("분기보고서", "반기보고서", "사업보고서", "잠정", "손익구조", "실적")
RC = {"1분기": "11013", "반기": "11012", "3분기": "11014", "사업": "11011"}


def d(s):
    return dt.date.fromisoformat(s)


def window_list(cc, od, asof):
    b = (d(od) + dt.timedelta(days=1)).strftime("%Y%m%d")
    e = d(asof).strftime("%Y%m%d")
    return dart.list_all(cc, b, e)


def op_rows(cc, year, rc):
    j = dart.jget("fnlttSinglAcnt.json", {"corp_code": cc, "bsns_year": str(year), "reprt_code": rc})
    out = []
    for r in j.get("list", []):
        if r["account_nm"] in ("영업이익", "매출액", "영업이익(손실)", "당기순이익", "당기순이익(손실)"):
            out.append((r["fs_div"], r["account_nm"], r.get("thstrm_nm"), r.get("thstrm_amount"), r.get("thstrm_add_amount"), r.get("frmtrm_nm"), r.get("frmtrm_amount"), r.get("frmtrm_q_amount"), r.get("frmtrm_add_amount"), r.get("rcept_no")))
    return j.get("status"), out


if __name__ == "__main__":
    sc, od, asof = sys.argv[1:4]
    cc, name = dart.corp_map()[sc]
    print(name, cc)
    L = window_list(cc, od, asof)
    for x in sorted(L, key=lambda x: x["rcept_dt"]):
        if any(k in x["report_nm"] for k in RES_KW):
            print(" ", x["rcept_dt"], x["rcept_no"], x["report_nm"].strip(), x.get("rm", ""))
    if len(sys.argv) > 5:
        st, rows = op_rows(cc, sys.argv[4], sys.argv[5])
        print("fnltt", st)
        for r in rows:
            print("   ", r)
