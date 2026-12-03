import sys, os, re
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dart
for r in sys.argv[1:]:
    for n, t in dart.document_texts(r):
        p = dart.plain(t)
        i = p.find("단위")
        s = re.sub(r"\s*\n\s*", " | ", p[max(0,i-300): i+900])
        print("##", r, s, "\n")
