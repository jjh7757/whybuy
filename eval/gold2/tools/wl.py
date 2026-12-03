# 구간 안 공시 목록 전부: python -I wl.py <sc> <order> <asof>
import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dart, earn
sc, od, asof = sys.argv[1:4]
cc, name = dart.corp_map()[sc]
L = sorted(earn.window_list(cc, od, asof), key=lambda x: (x["rcept_dt"], x["rcept_no"]))
print("##", name, cc, len(L))
flt = sys.argv[4:] 
for x in L:
    if not flt or any(k in x["report_nm"] for k in flt):
        print("  ", x["rcept_dt"], x["rcept_no"], x["report_nm"].strip())
