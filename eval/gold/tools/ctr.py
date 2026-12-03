import sys, os, re
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dart
n = 1500
args = sys.argv[1:]
if args and args[0].startswith("-n"):
    n = int(args[0][2:]); args = args[1:]
for r in args:
    t = re.sub(r"\s+", " ", " ".join(dart.plain(x) for _, x in dart.document_texts(r)))
    i = t.find("}", t.rfind("text-decoration"))
    i = t.find("}", t.find("xforms_input")) + 1
    print("##", r, t[i:i+n], "\n")
