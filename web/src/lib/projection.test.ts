import { describe, expect, it } from "vitest";
import { projectTurns, summarizeTools, latestThoughtLine, type TurnEvent } from "./projection";

describe("Event Projection (Single Source of Truth)", () => {
  it("deduplicates replayed seqs so duplicate bubbles and trace cards are impossible", () => {
    const events: TurnEvent[] = [
      { seq: 1, turn_id: "t1", type: "turn_start", user_mid: "u1", input: "检查架构", ts: 100 },
      { seq: 1, turn_id: "t1", type: "turn_start", user_mid: "u1", input: "检查架构", ts: 100 },
      { seq: 2, turn_id: "t1", type: "reasoning_delta", delta: "先看目录\n再查核心路由", ts: 101 },
      { seq: 3, turn_id: "t1", type: "tool_call", call_id: "c1", name: "read_file", arguments: '{"path":"a.py"}', ts: 102 },
      { seq: 4, turn_id: "t1", type: "tool_result", call_id: "c1", name: "read_file", result: '{"ok":true}', ts: 103 },
      { seq: 5, turn_id: "t1", type: "answer_delta", mid: "m1", delta: "结论：", ts: 104 },
      { seq: 6, turn_id: "t1", type: "done", mid: "m1", answer: "结论：已完成。", elapsed_s: 4.2, ts: 105 },
    ];
    const turns = projectTurns(events);
    expect(turns).toHaveLength(1);
    expect(turns[0].userText).toBe("检查架构");
    expect(turns[0].groups).toHaveLength(2);
    expect(turns[0].answerText).toBe("结论：已完成。");
    expect(turns[0].state).toBe("done");
    expect(latestThoughtLine(turns[0].groups[0].thinkText || "")).toBe("再查核心路由");
  });

  it("orders parallel subagents deterministically by index (never 2->3->1)", () => {
    const events: TurnEvent[] = [
      { seq: 1, turn_id: "t1", type: "turn_start", input: "并行分析" },
      { seq: 2, turn_id: "t1", type: "subagent", parent: "p2", index: 1, task: "后端", kind: "round", round: 1 },
      { seq: 3, turn_id: "t1", type: "subagent", parent: "p3", index: 2, task: "前端", kind: "round", round: 1 },
      { seq: 4, turn_id: "t1", type: "subagent", parent: "p1", index: 0, task: "数据库", kind: "round", round: 1 },
    ];
    const turns = projectTurns(events);
    const subs = turns[0].groups[0].subagents!;
    expect(subs.map((s) => `${s.index}:${s.task}`)).toEqual(["0:数据库", "1:后端", "2:前端"]);
  });

  it("classifies todo_write separately so it never counts as file edits", () => {
    expect(summarizeTools(["todo_write", "read_file", "grep", "run_bash"], true)).toBe(
      "已查阅 2 项，已执行 1 命令，已更新清单 1 次"
    );
  });

  it("clears running tool spinners automatically on done", () => {
    const events: TurnEvent[] = [
      { seq: 1, turn_id: "t1", type: "turn_start", input: "跑测" },
      { seq: 2, turn_id: "t1", type: "tool_call", call_id: "c1", name: "run_bash" },
      { seq: 3, turn_id: "t1", type: "done", answer: "完成" },
    ];
    const turns = projectTurns(events);
    expect(turns[0].groups[0].tools![0].status).toBe("ok");
  });
});
