# python -I grepdoc.py <rcept_no> <낱말> [폭]
import sys, os, re
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dart
r, k = sys.argv[1], sys.argv[2]
w = int(sys.argv[3]) if len(sys.argv) > 3 else 300
t = re.sub(r"\s+", " ", " ".join(dart.plain(x) for _, x in dart.document_texts(r)))
n = 0
for m in re.finditer(re.escape(k), t):
    print("...", t[max(0, m.start()-w): m.end()+w], "...\n"); n += 1
    if n >= 4: break
print("hits", n)
