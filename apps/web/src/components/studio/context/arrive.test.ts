import { Schema } from "@tiptap/pm/model";
import { describe, expect, it } from "vitest";
import { ARRIVE, arrivedRange, frontier, schedule, wordsIn } from "./arrive";

const schema = new Schema({ nodes: { doc: { content: "paragraph+" }, paragraph: { content: "text*" }, text: {} } });
const doc = (...ps: string[]) =>
  schema.node(
    "doc",
    null,
    ps.map((t) => schema.node("paragraph", null, t ? [schema.text(t)] : [])),
  );

describe("arrive", () => {
  it("finds the text a peer added and splits it into words", () => {
    const before = doc("Why");
    const after = doc("Why", "People keep tasks in their heads.");
    const range = arrivedRange(before, after)!;
    expect(wordsIn(after, range).map((w) => after.textBetween(w.from, w.to))).toEqual(["People ", "keep ", "tasks ", "in ", "their ", "heads."]);
  });

  it("finds words appended inside an existing paragraph", () => {
    const before = doc("Todo gives one");
    const after = doc("Todo gives one quick place");
    const range = arrivedRange(before, after)!;
    expect(wordsIn(after, range).map((w) => after.textBetween(w.from, w.to))).toEqual(["quick ", "place"]);
  });

  it("reports nothing when text was only removed or nothing changed", () => {
    expect(arrivedRange(doc("a b c"), doc("a b c"))).toBeUndefined();
    expect(arrivedRange(doc("a b c"), doc("a c"))).toBeUndefined();
  });

  it("queues a batch behind the words still appearing, and catches up when far behind", () => {
    expect(schedule(3, 0).delays).toEqual([0, ARRIVE.step, 2 * ARRIVE.step]);
    expect(schedule(2, 500).delays).toEqual([500, 500 + ARRIVE.step]);
    expect(schedule(1, 60_000).delays).toEqual([ARRIVE.backlog]);
    expect(schedule(1, -200).delays).toEqual([0]);
  });

  describe("frontier: where the agent's cursor stands", () => {
    // Three words at 1–6, 6–11 and 11–16, starting 90 ms apart from t = 1000.
    const words = [
      { from: 1, to: 6, start: 1000 },
      { from: 6, to: 11, start: 1090 },
      { from: 11, to: 16, start: 1180 },
    ];

    it("stands before the first word while nothing has started", () => {
      expect(frontier(words, 900)).toBe(1);
    });

    it("stands after the word that started last", () => {
      expect(frontier(words, 1000)).toBe(6);
      expect(frontier(words, 1100)).toBe(11);
    });

    it("stays after the last word while it is still fading in", () => {
      expect(frontier(words, 1180)).toBe(16);
      expect(frontier(words, 1180 + ARRIVE.duration - 1)).toBe(16);
    });

    it("lets go once every word has faded in", () => {
      expect(frontier(words, 1180 + ARRIVE.duration)).toBeUndefined();
      expect(frontier([], 0)).toBeUndefined();
    });
  });
});
