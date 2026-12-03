import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dart
m = dart.corp_map()
for s in sys.argv[1:]:
    print(s, m.get(s))
