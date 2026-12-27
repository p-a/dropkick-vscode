/** Reverse edges include transitive reads and unresolved lookups from the VFS. */
export class Dependencies<T> {
  private inputs = new Map<T, Set<string>>();
  private consumers = new Map<string, Set<T>>();

  replace(owner: T, files: string[]): void {
    this.remove(owner);
    const unique = new Set(files);
    this.inputs.set(owner, unique);
    unique.forEach((file) => {
      const owners = this.consumers.get(file) ?? new Set<T>();
      owners.add(owner);
      this.consumers.set(file, owners);
    });
  }

  remove(owner: T): void {
    this.inputs.get(owner)?.forEach((file) => {
      const owners = this.consumers.get(file);
      owners?.delete(owner);
      if (!owners?.size) this.consumers.delete(file);
    });
    this.inputs.delete(owner);
  }

  affected(file: string): T[] {
    return Array.from(this.consumers.get(file) ?? []);
  }
}
