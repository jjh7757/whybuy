# 사용: python -I doc.py <rcept_no> [찾을말 ...] [--max N]
import sys, os, re
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dart
args = sys.argv[1:]
mx = 3000
if "--max" in args:
    i = args.index("--max"); mx = int(args[i+1]); del args[i:i+2]
rno, kws = args[0], args[1:]
for n, t in dart.document_texts(rno):
    p = dart.plain(t)
    print("=== file", n, "chars", len(p))
    if not kws:
        print(p[:mx])
    else:
        for k in kws:
            for m in re.finditer(re.escape(k), p):
                s = max(0, m.start()-200); print("...", p[s:m.end()+mx//3].replace("\n", " | "), "...\n")
                break
