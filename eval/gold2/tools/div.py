# 배당결정 공시 목록과 주당배당금: python -I div.py <sc> [bgn end]
import sys, os, re
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dart
sc = sys.argv[1]
bgn = sys.argv[2] if len(sys.argv) > 2 else "20220101"
end = sys.argv[3] if len(sys.argv) > 3 else "20260131"
cc, name = dart.corp_map()[sc]
L = []
# list.json 은 기간 3개월 제한이 corp_code 있으면 없음
L = dart.list_all(cc, bgn, end, pblntf_ty="I")
print("##", name, sc, cc)
for x in sorted(L, key=lambda x: x["rcept_no"]):
    nm = x["report_nm"]
    if "배당" in nm and "결정" in nm:
        txt = " ".join(dart.plain(t) for _, t in dart.document_texts(x["rcept_no"]))
        t = re.sub(r"\s+", " ", txt)
        m = re.search(r"배당구분 (\S+)", t)
        k = re.search(r"배당종류 (\S+)", t)
        d = re.search(r"1주당 배당금\(원\) 보통주식 ([\d,\-]+)", t)
        r = re.search(r"배당기준일 ([\d\-\.]+)", t)
        print("  ", x["rcept_dt"], x["rcept_no"], nm.strip(), "|", m and m.group(1), k and k.group(1), "DPS", d and d.group(1), "기준일", r and r.group(1))
