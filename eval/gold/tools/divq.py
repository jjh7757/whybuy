import sys, os, re
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dart
for r in sys.argv[1:]:
    t = re.sub(r"\s+", " ", " ".join(dart.plain(x) for _, x in dart.document_texts(r)))
    i = t.find("배당구분")
    print("##", r, t[i:i+700], "\n")
