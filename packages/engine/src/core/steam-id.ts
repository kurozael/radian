/**
 * A player's platform identity (engine `SteamId`). The web version signs players in through its backend, so the
 * identity is the backend account id string (`acc_...`, or `dev:<name>` with `--auth dev`) that
 * `Connection.accountId` (alias `steamId`) carries; the empty string is the empty id (C#'s `SteamId` 0).
 *
 * Ported code keys players, characters, owners and ledgers by it exactly where the C# keys them by `SteamId`. The
 * porting tool types `SteamId` members as this, and also every 64-bit integer the C# names as a steam id
 * (`ulong OwnerSteamId`), so ownership comparisons, persistence keys and network fields keep working with account
 * ids. Saves and wire formats store it as a string.
 */
export type SteamId = string;

/** Helpers for {@link SteamId} values. */
export const SteamId = {
  /** The empty id (C#'s `default(SteamId)` / 0). */
  empty: "" as SteamId,

  /** Whether an id is set (engine `SteamId.IsValid`). */
  isValid(id: SteamId | null | undefined): boolean {
    return !!id;
  },
};
