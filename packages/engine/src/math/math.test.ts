import { describe, expect, it } from "vitest";
import { Angles, MathX, Rotation, SystemRandom, Transform, Vector3 } from "../index.ts";

const close = (a: Vector3, b: Vector3) => expect(a.distance(b)).toBeLessThan(1e-6);

describe("Rotation (Source conventions)", () => {
  it("positive yaw turns forward toward +Y (left)", () => {
    close(Rotation.fromYaw(90).forward, Vector3.left);
  });

  it("positive pitch looks down", () => {
    close(Rotation.fromPitch(90).forward, Vector3.down);
  });

  it("positive roll banks right (left vector rises)", () => {
    close(Rotation.fromRoll(90).left, Vector3.up);
  });

  it("single-axis constructors match the general form", () => {
    for (const degrees of [-270, -45, 0, 12.5, 90, 181, 720]) {
      for (const [fast, general] of [
        [Rotation.fromYaw(degrees), Rotation.from(0, degrees, 0)],
        [Rotation.fromPitch(degrees), Rotation.from(degrees, 0, 0)],
        [Rotation.fromRoll(degrees), Rotation.from(0, 0, degrees)],
      ]) {
        expect(fast.x).toBeCloseTo(general.x, 12);
        expect(fast.y).toBeCloseTo(general.y, 12);
        expect(fast.z).toBeCloseTo(general.z, 12);
        expect(fast.w).toBeCloseTo(general.w, 12);
      }
    }
  });

  it("from(angles) equals yaw * pitch * roll", () => {
    const a = Rotation.from(30, 45, 60);
    const b = Rotation.fromYaw(45).mul(Rotation.fromPitch(30)).mul(Rotation.fromRoll(60));
    expect(Math.abs(a.dot(b))).toBeCloseTo(1, 10);
  });

  it("round-trips angles", () => {
    const angles = new Angles(20, -135, 15);
    const back = Rotation.from(angles).angles();
    expect(back.pitch).toBeCloseTo(20, 6);
    expect(back.yaw).toBeCloseTo(-135, 6);
    expect(back.roll).toBeCloseTo(15, 6);
  });

  it("lookAt faces the direction with up preserved", () => {
    const dir = new Vector3(1, 1, 0.5).normal;
    const rot = Rotation.lookAt(dir);
    close(rot.forward, dir);
    expect(rot.left.z).toBeCloseTo(0, 6);
  });

  it("composes so the right operand applies first", () => {
    const yaw = Rotation.fromYaw(90);
    const pitch = Rotation.fromPitch(90);
    close(yaw.mul(pitch).rotate(Vector3.forward), yaw.rotate(pitch.rotate(Vector3.forward)));
  });

  it("parses and prints the engine string form", () => {
    const r = Rotation.parse("0,0,0.707106769,0.707106769");
    close(r.forward, Vector3.left);
    expect(Rotation.parse(r.toString()).almostEqual(r)).toBe(true);
  });
});

describe("Transform", () => {
  it("toWorld and toLocal are inverses", () => {
    const parent = new Transform(new Vector3(100, 0, 50), Rotation.fromYaw(90), Vector3.all(2));
    const child = new Transform(new Vector3(10, 0, 0), Rotation.fromPitch(10), Vector3.one);
    const world = parent.toWorld(child);
    close(world.position, new Vector3(100, 20, 50));
    const back = parent.toLocal(world);
    close(back.position, child.position);
  });
});

describe("SystemRandom", () => {
  it("matches .NET's seeded System.Random sequence", () => {
    // Reference values captured from `new System.Random(seed)` with `dotnet fsi` on .NET 10.
    const rng = new SystemRandom(12345);
    expect(rng.next()).toBe(143337951);
    expect(rng.next()).toBe(150666398);
    expect(rng.next()).toBe(1663795458);
    expect(rng.nextDouble()).toBeCloseTo(0.511139268759, 11);

    const galaxy = new SystemRandom(197703);
    expect(galaxy.next(0, 100)).toBe(77);
    expect(galaxy.next(5)).toBe(2);
    expect(galaxy.nextDouble()).toBeCloseTo(0.790704078875, 11);
    expect(galaxy.next(-50, 50)).toBe(36);
  });

  it("wraps like C# int arithmetic for large seeds", () => {
    // Reference values captured from `new System.Random(seed)` with `dotnet fsi` on .NET 10: the 1st, 2nd, 3rd and
    // 2000th Next(), and the range over the first 2000. These seeds overflow Int32 while seeding, which once left
    // the state outside [0, MBIG) and made Int() return indices past the end of a list.
    const cases: Array<[seed: number, first: number[], last: number, min: number, max: number]> = [
      [2000000000, [224431583, 2141996799, 1553033465], 1321359241, 1248471, 2143859531],
      [1985680249, [1480097161, 976656473, 1605369034], 1321426992, 188749, 2146533874],
      [-2147483648, [1559595546, 1755192844, 1649316172], 1683673631, 280844, 2147425022],
      [1999999999, [1250015411, 1511885116, 51968186], 244615912, 110272, 2146956809],
    ];
    for (const [seed, first, last, min, max] of cases) {
      const rng = new SystemRandom(seed);
      const values = Array.from({ length: 2000 }, () => rng.next());
      expect(values.slice(0, 3)).toEqual(first);
      expect(values[1999]).toBe(last);
      expect(Math.min(...values)).toBe(min);
      expect(Math.max(...values)).toBe(max);
    }
  });

  it("int() is inclusive of both bounds", () => {
    const rng = new SystemRandom(1);
    const seen = new Set<number>();
    for (let i = 0; i < 500; i++)
      seen.add(rng.int(1, 3));

    expect([...seen].sort()).toEqual([1, 2, 3]);
  });
});

describe("MathX", () => {
  it("remaps and clamps", () => {
    expect(MathX.remap(5, 0, 10, 100, 200)).toBe(150);
    expect(MathX.clamp(15, 0, 10)).toBe(10);
    expect(MathX.normalizeDegrees(270)).toBe(-90);
  });

  it("rounds halves to even like C# Math.Round", () => {
    expect([0.5, 1.5, 2.5, -0.5, -1.5, 2.4, 2.6].map((v) => MathX.roundEven(v))).toEqual([0, 2, 2, 0, -2, 2, 3]);
  });
});

describe("float formatting", () => {
  it("writes negative zero as -0, like .NET, so engine rotations round-trip", async () => {
    const { formatNumber, formatFloatShortest } = await import("./format.ts");
    expect(formatNumber(-0)).toBe("-0");
    expect(formatFloatShortest(-0)).toBe("-0");
    expect(formatNumber(0)).toBe("0");
    expect(Rotation.parse("0,-0,-0.707106769,0.707106769").toString()).toBe("0,-0,-0.707106769,0.707106769");
  });
});
