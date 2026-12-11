import { describe, expect, it } from "vitest";
import { TupleMap, TupleSet } from "./tuple-collections.ts";

describe("TupleMap", () => {
  it("finds tuple keys by their elements, like C# ValueTuple keys", () => {
    const map = new TupleMap<[number, string], number>();
    map.set([1, "a"], 10).set([1, "b"], 11).set([2, "a"], 20);
    expect(map.get([1, "a"])).toBe(10);
    expect(map.get([1, "b"])).toBe(11);
    expect(map.has([2, "b"])).toBe(false);
    map.set([1, "a"], 12);
    expect(map.size).toBe(3);
    expect([...map.keys()]).toEqual([[1, "a"], [1, "b"], [2, "a"]]);
    expect(map.delete([1, "a"])).toBe(true);
    expect(map.get([1, "a"])).toBeUndefined();
    expect([...map.values()]).toEqual([11, 20]);
  });

  it("compares class elements by identity", () => {
    class A {}
    class B {}
    const map = new TupleMap<[Function, string], string>([[[A, "x"], "ax"]]);
    expect(map.get([A, "x"])).toBe("ax");
    expect(map.get([B, "x"])).toBeUndefined();
  });

  it("allows deleting while iterating", () => {
    const set = new TupleSet<[number, number]>([[1, 2], [3, 4]]);
    for (const item of set)
      set.delete(item);
    expect(set.size).toBe(0);
  });
});
