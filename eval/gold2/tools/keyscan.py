# 키 값이 eval/gold 아래 어떤 파일에도 없는지 확인(키는 출력하지 않음)
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dart
k = dart._key().encode()
hit = 0; n = 0
for root, _, files in os.walk(os.path.join(dart.HERE, "..")):
    for f in files:
        n += 1
        if k in open(os.path.join(root, f), "rb").read():
            hit += 1; print("키가 들어 있는 파일:", os.path.join(root, f))
print("검사한 파일", n, "키 발견", hit)
