# items/h*.json 을 묶어 gold_set.json(version 2) 을 만듭니다.
import glob, json, os
HERE = os.path.dirname(os.path.abspath(__file__))
G = os.path.join(HERE, "..")
items = [json.load(open(p, encoding="utf-8")) for p in sorted(glob.glob(os.path.join(G, "items", "h*.json")))]
out = {"version": 2, "created_at": "2026-12-03", "made_by": "Claude Opus subagent (사람 확인 안 함)",
       "criteria": "docs/report_agent_design.md 5.2.1", "items": items}
with open(os.path.join(G, "gold_set.json"), "w", encoding="utf-8", newline="\n") as f:
    json.dump(out, f, ensure_ascii=False, indent=2)
    f.write("\n")
print("bundled", len(items))
