# DART Open API 도우미. 키는 .env.local 의 DART_API_KEY 하나만 읽고, 출력 · 저장하지 않습니다.
# 응답은 cache/ 에 키 없이 저장합니다(파일 이름은 키를 뺀 인자로 만듦).
import hashlib
import io
import json
import os
import sys
import time
import urllib.parse
import urllib.request
import zipfile

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
CACHE = os.path.join(HERE, "cache")
COUNT = os.path.join(HERE, "cache", "_calls.txt")
BASE = "https://opendart.fss.or.kr/api/"


def _key():
    with open(os.path.join(ROOT, ".env.local"), encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line.startswith("DART_API_KEY="):
                v = line.split("=", 1)[1].strip().strip('"').strip("'")
                return v
    raise SystemExit("DART_API_KEY 없음")


_KEY = None


def _bump():
    n = 0
    if os.path.exists(COUNT):
        n = int(open(COUNT).read().strip() or 0)
    open(COUNT, "w").write(str(n + 1))


def raw(endpoint, params, use_cache=True):
    """endpoint 예: 'list.json'. 바이트를 돌려줌."""
    global _KEY
    os.makedirs(CACHE, exist_ok=True)
    tag = endpoint + "?" + urllib.parse.urlencode(sorted(params.items()))
    h = hashlib.sha1(tag.encode()).hexdigest()[:16]
    ext = endpoint.rsplit(".", 1)[-1]
    path = os.path.join(CACHE, f"{endpoint.split('.')[0]}_{h}.{ext}")
    if use_cache and os.path.exists(path):
        return open(path, "rb").read()
    if _KEY is None:
        _KEY = _key()
    q = dict(params)
    q["crtfc_key"] = _KEY
    url = BASE + endpoint + "?" + urllib.parse.urlencode(q)
    for attempt in range(3):
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                data = r.read()
            break
        except Exception as e:  # 키가 든 url 을 찍지 않음
            if attempt == 2:
                raise RuntimeError(f"DART 호출 실패: {endpoint} {type(e).__name__}") from None
            time.sleep(2)
    _bump()
    time.sleep(0.3)
    if use_cache:
        open(path, "wb").write(data)
    return data


def jget(endpoint, params, use_cache=True):
    return json.loads(raw(endpoint, params, use_cache).decode("utf-8"))


def list_all(corp_code, bgn, end, pblntf_ty=None, use_cache=True):
    out = []
    page = 1
    while True:
        p = {"corp_code": corp_code, "bgn_de": bgn, "end_de": end, "page_no": page, "page_count": 100}
        if pblntf_ty:
            p["pblntf_ty"] = pblntf_ty
        j = jget("list.json", p, use_cache)
        if j.get("status") != "000":
            break
        out += j.get("list", [])
        if page >= int(j.get("total_page", 1)):
            break
        page += 1
    return out


def document_texts(rcept_no):
    """document.xml(zip) 안 파일들을 (이름, 글) 목록으로."""
    data = raw("document.xml", {"rcept_no": rcept_no})
    try:
        z = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile:
        return [("error", data[:500].decode("utf-8", "replace"))]
    out = []
    for n in z.namelist():
        b = z.read(n)
        for enc in ("utf-8", "euc-kr", "cp949"):
            try:
                t = b.decode(enc)
                break
            except UnicodeDecodeError:
                continue
        else:
            t = b.decode("utf-8", "replace")
        out.append((n, t))
    return out


def plain(text):
    import re
    t = re.sub(r"<[^>]+>", " ", text)
    t = re.sub(r"&nbsp;|&#160;", " ", t)
    t = re.sub(r"[ \t\r]+", " ", t)
    t = re.sub(r"\n\s*\n+", "\n", t)
    return t


def corp_map():
    """stock_code -> (corp_code, corp_name)"""
    path = os.path.join(HERE, "corpcode.json")
    if os.path.exists(path):
        return json.load(open(path, encoding="utf-8"))
    data = raw("corpCode.xml", {}, use_cache=False)
    z = zipfile.ZipFile(io.BytesIO(data))
    import xml.etree.ElementTree as ET
    root = ET.fromstring(z.read(z.namelist()[0]))
    m = {}
    for el in root.iter("list"):
        sc = (el.findtext("stock_code") or "").strip()
        if sc:
            m[sc] = [el.findtext("corp_code").strip(), el.findtext("corp_name").strip()]
    json.dump(m, open(path, "w", encoding="utf-8"), ensure_ascii=False)
    return m


if __name__ == "__main__":
    m = corp_map()
    print("상장 법인 수", len(m))
