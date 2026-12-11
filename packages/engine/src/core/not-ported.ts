/**
 * Placeholder body for code the porting tool (tools/port) emitted without translating its C# body. It throws, so a
 * missing port fails loudly where it is reached instead of quietly misbehaving. `member` names the C# member and,
 * for a construct the tool could not translate, what it was: `notPorted("ShipHull.DroneControl")`,
 * `notPorted("Market.Buy: LINQ query syntax")`.
 */
export function notPorted(member: string): never {
  throw new Error(`Not ported yet: ${member}`);
}
