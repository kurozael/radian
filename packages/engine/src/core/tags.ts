/** Case-insensitive tag set (engine `GameTags` / `TagSet`). Serialized as a comma-separated string. */
export class TagSet implements Iterable<string> {
  private readonly tags = new Set<string>();

  /** Optional callback when the set changes, used by GameObject to notify its scene. */
  onChanged?: () => void;

  constructor(initial?: Iterable<string> | string) {
    if (typeof initial === "string")
      this.parse(initial);
    else if (initial)
      for (const tag of initial) this.add(tag);
  }

  add(...tags: string[]): void {
    let changed = false;
    for (const tag of tags) {
      const t = tag.trim().toLowerCase();
      if (t && !this.tags.has(t)) {
        this.tags.add(t);
        changed = true;
      }
    }

    if (changed)
      this.onChanged?.();
  }

  remove(tag: string): void {
    if (this.tags.delete(tag.trim().toLowerCase()))
      this.onChanged?.();
  }

  /** Add or remove `tag` depending on `state`. */
  set(tag: string, state: boolean): void {
    if (state)
      this.add(tag);
    else
      this.remove(tag);
  }

  toggle(tag: string): void {
    this.set(tag, !this.has(tag));
  }

  has(tag: string): boolean {
    return this.tags.has(tag.toLowerCase());
  }

  hasAny(tags: Iterable<string>): boolean {
    for (const t of tags)
      if (this.has(t)) return true;

    return false;
  }

  hasAll(tags: Iterable<string>): boolean {
    for (const t of tags)
      if (!this.has(t)) return false;

    return true;
  }

  removeAll(): void {
    if (this.tags.size === 0)
      return;

    this.tags.clear();
    this.onChanged?.();
  }

  get size(): number {
    return this.tags.size;
  }

  [Symbol.iterator](): Iterator<string> {
    return this.tags[Symbol.iterator]();
  }

  /** Replace the contents from the serialized comma-separated form. */
  parse(text: string | null | undefined): void {
    this.tags.clear();
    for (const t of (text ?? "").split(","))
      if (t.trim()) this.tags.add(t.trim().toLowerCase());

    this.onChanged?.();
  }

  toString(): string {
    return [...this.tags].join(",");
  }
}
