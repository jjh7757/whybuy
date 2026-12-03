# 2차 정답 세트 검사: python -I eval/gold2/tools/check_gold.py [--set eval/gold2/gold_set.json]
# 기본은 items/*.json 을 읽고, --set 을 주면 묶은 파일을 읽습니다.
# 출처마다 DART list.json 을 새로 불러(캐시 안 씀) 접수번호가 그 회사 · 구간 안에 있는지 봅니다.
import collections
import datetime as dt
import glob
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import dart  # noqa: E402

TYPES = {"earnings": 6, "dividend": 10, "industry": 7, "news": 7}
# 판정 섞임 목표(대략). 목표와 ±1 까지 허용합니다.
MIX = {
    "earnings": {"confirmed": 2, "contradicted": 2, "unknown": 2},
    "dividend": {"confirmed": 4, "contradicted": 3, "unknown": 3},
    "industry": {"confirmed": 3, "contradicted": 2, "unknown": 2},
    "news": {"confirmed": 3, "contradicted": 2, "unknown": 2},
}
SET1 = os.path.join(HERE, "..", "..", "gold", "gold_set.json")
VERDICTS = {"confirmed", "contradicted", "unknown"}


def load():
    if "--set" in sys.argv:
        p = sys.argv[sys.argv.index("--set") + 1]
        d = json.load(open(p, encoding="utf-8"))
        if d.get("version") != 2 or d.get("criteria") != "docs/report_agent_design.md 5.2.1":
            print("실패: 묶음 파일 version 2 · criteria 5.2.1 이 아님"); sys.exit(1)
        return d["items"]
    return [json.load(open(p, encoding="utf-8")) for p in sorted(glob.glob(os.path.join(HERE, "..", "items", "h*.json")))]


def main():
    items = load()
    errs = []
    cm = dart.corp_map()
    d = dt.date.fromisoformat

    if len(items) != 30:
        errs.append(f"항목 수 {len(items)} (30 이어야 함)")
    ids = [it["id"] for it in items]
    if ids != [f"h{i:02d}" for i in range(1, len(items) + 1)]:
        errs.append(f"id 순서 · 이름이 h01.. 꼴이 아님: {ids}")

    cnt = collections.Counter(it["reason_type"] for it in items)
    for t, n in TYPES.items():
        if cnt.get(t, 0) != n:
            errs.append(f"reason_type {t} {cnt.get(t, 0)}건 (목표 {n})")
    mix = collections.defaultdict(collections.Counter)
    for it in items:
        mix[it["reason_type"]][it["gold"]["verdict"]] += 1
    for g, want in MIX.items():
        for v, n in want.items():
            if abs(mix[g][v] - n) > 1:
                errs.append(f"{g} {v} {mix[g][v]}건 (목표 약 {n})")

    comp = collections.Counter(it["stock_code"] for it in items)
    for sc, n in comp.items():
        if n > 1:
            errs.append(f"{sc} 가 {n}번 나옴(2차 세트는 회사당 1번)")
    s1 = json.load(open(SET1, encoding="utf-8"))["items"]
    used1 = {x["stock_code"] for x in s1} | {x["corp_code"] for x in s1}
    for it in items:
        if it["stock_code"] in used1 or it["corp_code"] in used1:
            errs.append(f"{it['id']}: {it['stock_name']} 는 1차 세트에 나온 회사")

    calls = 0
    for it in items:
        i = it["id"]
        for k in ("stock_code", "stock_name", "corp_code", "order_date", "as_of", "side", "reason_type", "reason_memo", "gold"):
            if k not in it:
                errs.append(f"{i}: {k} 없음")
        if it.get("side") != "buy":
            errs.append(f"{i}: side 가 buy 가 아님")
        if it["reason_type"] not in TYPES:
            errs.append(f"{i}: reason_type {it['reason_type']}")
        if not it["reason_memo"].strip():
            errs.append(f"{i}: 메모 비어 있음")
        if cm.get(it["stock_code"], [None])[0] != it["corp_code"]:
            errs.append(f"{i}: stock_code {it['stock_code']} 와 corp_code {it['corp_code']} 가 안 맞음")
        od, ao = d(it["order_date"]), d(it["as_of"])
        if not (d("2023-01-01") <= od <= d("2025-06-30")):
            errs.append(f"{i}: order_date {od} 범위 밖")
        if not (od + dt.timedelta(days=30) <= ao <= od + dt.timedelta(days=200)):
            errs.append(f"{i}: as_of {ao} 가 order_date+30 ~ +200 밖 ({(ao - od).days}일)")
        if ao > d("2026-11-30"):
            errs.append(f"{i}: as_of {ao} 가 2026-11-30 뒤")
        g = it["gold"]
        v = g.get("verdict")
        if v not in VERDICTS:
            errs.append(f"{i}: verdict {v}")
        if not g.get("note", "").strip():
            errs.append(f"{i}: note 비어 있음")
        ev = g.get("evidence", [])
        if v in ("confirmed", "contradicted") and not ev:
            errs.append(f"{i}: {v} 인데 출처 없음")
        if not ev:
            continue
        bgn = (od + dt.timedelta(days=1)).strftime("%Y%m%d")
        end = ao.strftime("%Y%m%d")
        listed = {x["rcept_no"]: x for x in dart.list_all(it["corp_code"], bgn, end, use_cache=False)}
        calls += 1
        for e in ev:
            r = e.get("source_id", "")
            if not re.fullmatch(r"\d{14}", r):
                errs.append(f"{i}: source_id {r} 가 14자리 아님")
                continue
            if e.get("url") != f"https://dart.fss.or.kr/dsaf001/main.do?rcpNo={r}":
                errs.append(f"{i}: url 이 source_id 와 안 맞음")
            if not e.get("quote", "").strip():
                errs.append(f"{i}: {r} quote 비어 있음")
            x = listed.get(r)
            if not x:
                errs.append(f"{i}: {r} 가 {it['corp_code']} 의 구간({bgn}~{end}) 공시 목록에 없음")
                continue
            if not (bgn <= x["rcept_dt"] <= end):
                errs.append(f"{i}: {r} 접수일 {x['rcept_dt']} 가 구간 밖")

    print("항목", len(items), "| 유형", dict(cnt))
    for g in MIX:
        print(" ", g, dict(mix[g]))
    print("출처 확인 위해 부른 목록 조회(항목 단위)", calls)
    if errs:
        print("실패", len(errs))
        for e in errs:
            print("  -", e)
        sys.exit(1)
    print("통과: 모든 출처가 해당 회사 · 구간 안 DART 공시로 확인됨")


if __name__ == "__main__":
    main()
