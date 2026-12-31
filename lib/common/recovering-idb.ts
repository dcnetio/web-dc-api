import { IDBDatastore } from "datastore-idb";

// datastore-idb wraps DOMExceptions in PutFailedError etc. and keeps only String(err).
function isClosedConnection(error: unknown): boolean {
  const text = String(error);
  return /InvalidStateError/i.test(text) &&
    /(?:database|connection).*(?:closing|closed)|close pending/i.test(text);
}

export class RecoveringIDBDatastore extends IDBDatastore {
  private active = false;
  private generation = 0;
  private opening?: Promise<void>;

  override async open() {
    if (this.opening) return this.opening;
    if (this.active) return;
    this.active = true;
    try {
      await this.connect();
    } catch (error) {
      this.active = false;
      throw error;
    }
  }

  private connect() {
    this.opening = super.open().then(() => {
      this.generation++;
    }).finally(() => {
      this.opening = undefined;
    });
    return this.opening;
  }

  override async close() {
    this.active = false;
    try {
      await this.opening;
    } finally {
      await super.close();
    }
  }

  private async run<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.opening) await this.opening;
    if (!this.active) throw new Error("Datastore needs to be opened.");
    const generation = this.generation;
    try {
      return await operation();
    } catch (error) {
      if (!this.active || signal?.aborted || !isClosedConnection(error)) throw error;
      // Concurrent failures from the old connection share one reopen, even if
      // another request already finished reopening before this catch ran.
      if (generation === this.generation) await (this.opening ?? this.connect());
      if (!this.active) throw error;
      signal?.throwIfAborted();
      return operation();
    }
  }

  override put(...args: Parameters<IDBDatastore["put"]>) {
    return this.run(() => super.put(...args), args[2]?.signal);
  }

  override get(...args: Parameters<IDBDatastore["get"]>) {
    return this.run(() => super.get(...args), args[1]?.signal);
  }

  override has(...args: Parameters<IDBDatastore["has"]>) {
    return this.run(() => super.has(...args), args[1]?.signal);
  }

  override delete(...args: Parameters<IDBDatastore["delete"]>) {
    return this.run(() => super.delete(...args), args[1]?.signal);
  }

  override batch(): ReturnType<IDBDatastore["batch"]> {
    const batch = super.batch();
    return { ...batch, commit: options => this.run(
      () => Promise.resolve(batch.commit(options)), options?.signal
    ) };
  }

  // Only restart before the first result. Replaying a partially consumed
  // iterator would duplicate records. Subsequent reads use this.get().
  private async *scan<T>(create: () => AsyncIterator<T> | Iterator<T>, signal?: AbortSignal) {
    let iterator!: AsyncIterator<T> | Iterator<T>;
    const first = await this.run(() => {
      iterator = create();
      return Promise.resolve(iterator.next());
    }, signal);
    if (first.done) return;
    try {
      yield first.value;
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
        yield next.value;
      }
    } finally {
      await iterator.return?.();
    }
  }

  override query(...args: Parameters<IDBDatastore["query"]>) {
    return this.scan(() => super.query(...args), args[1]?.signal);
  }

  override queryKeys(...args: Parameters<IDBDatastore["queryKeys"]>) {
    return this.scan(() => super.queryKeys(...args), args[1]?.signal);
  }
}
