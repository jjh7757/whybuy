# 시장 전체 수시공시에서 제목 낱말 찾기: python -I scan.py <bgn> <end> <detail_ty> 낱말...
import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dart
bgn, end, ty = sys.argv[1:4]
kws = sys.argv[4:]
page = 1
while True:
    j = dart.jget("list.json", {"bgn_de": bgn, "end_de": end, "pblntf_detail_ty": ty, "page_no": page, "page_count": 100})
    if j.get("status") != "000":
        print("status", j.get("status"), j.get("message")); break
    if page == 1:
        print("total", j["total_count"], "pages", j["total_page"])
    for x in j["list"]:
        if any(k in x["report_nm"] for k in kws):
            print(" ", x["rcept_dt"], x["rcept_no"], x["corp_cls"], x["stock_code"], x["corp_name"], x["report_nm"].strip())
    if page >= j["total_page"]:
        break
    page += 1
