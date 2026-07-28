export class RequestSequence {
  #latest = 0;

  begin(): number {
    this.#latest += 1;
    return this.#latest;
  }

  isLatest(sequence: number): boolean {
    return sequence === this.#latest;
  }
}
