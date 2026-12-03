import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dart
sc, y = sys.argv[1], sys.argv[2]
rc = sys.argv[3] if len(sys.argv) > 3 else "11011"
cc = dart.corp_map()[sc][0]
j = dart.jget("alotMatter.json", {"corp_code": cc, "bsns_year": y, "reprt_code": rc})
print(j.get("status"), j.get("message"))
for r in j.get("list", []):
    print(" ", r.get("rcept_no"), r.get("se"), "|", r.get("stock_knd"), "|", r.get("thstrm"), "|", r.get("frmtrm"), "|", r.get("lwfr"))
