import { Key, Query, Batch, Pair, KeyQuery } from 'interface-datastore'  
import { IDBDatastore } from "datastore-idb";
import {  QueryExt, QueryResult, Transaction, TransactionCommitCheck, TxnDatastoreExtended } from '../core/db'
import { AbortOptions } from '@libp2p/interface';
type AwaitIterable<T> = AsyncIterable<T> | Iterable<T>;  


class IDBDatastoreAdapter implements TxnDatastoreExtended {  
    private store: IDBDatastore;  
    private txn: any; 
  
    constructor(store: IDBDatastore) {  
      this.store = store;  
      this.txn = null; 
    }  
  
    async *queryKeys(
      query: KeyQuery,
      options?: AbortOptions
    ): AsyncGenerator<Key> {
      const indexedStore = this.store as unknown as {
        db?: import('idb').IDBPDatabase;
        location: string;
      };
      if (!indexedStore.db) throw new Error('Datastore needs to be opened');
      options?.signal?.throwIfAborted();
      // Restrict directory scans to the requested thread even in a large DB.
      const range = query.prefix?.endsWith("/") && typeof IDBKeyRange !== "undefined"
        ? IDBKeyRange.bound(query.prefix, query.prefix.slice(0, -1) + "0", false, true)
        : undefined;
      const storedKeys = await indexedStore.db.getAllKeys(indexedStore.location, range);
      let keys = storedKeys
        .filter((key) => query.prefix == null || key.toString().startsWith(query.prefix))
        .map((key) => new Key(key.toString()));
      for (const filter of query.filters || []) keys = keys.filter(filter);
      for (const order of query.orders || []) keys.sort(order);
      const offset = query.offset || 0;
      const selected = keys.slice(offset, query.limit == null ? undefined : offset + query.limit);
      for (const key of selected) {
        options?.signal?.throwIfAborted();
        yield key;
      }
    }

    async *query(
      query: Query,
      options?: AbortOptions
    ): AsyncGenerator<Pair> {
      try {
        
        // 获取迭代器
        const storeQuery = this.store.query(query);
        
        // 检查异步迭代器协议
        if (!storeQuery || typeof (storeQuery as any)[Symbol.asyncIterator] !== 'function') {
          return;
        }
        
        let count = 0;
        // 手动迭代，而不是使用 yield*
        for await (const entry of storeQuery) {
          count++;
          
          // 验证返回值格式
          if (!entry || !entry.key) {
            continue;
          }
          
          yield entry;
        }
        

      } catch (err) {
        throw err; // 重新抛出以便上层处理
      }
    }
  
    // 扩展查询方法  
    
  // 修改 queryExtended 的实现  
  async *queryExtended(  
    q: QueryExt  
  ): AsyncIterable<QueryResult> {  
    const { prefix, filters = [] } = q;  

    const queryOptions: Query = {};
    if (prefix !== undefined) {
      queryOptions.prefix = prefix;
    }
    for await (const entry of this.store.query(queryOptions)) {  
      let match = true;  
      
      // 应用所有过滤器  
      for (const filter of filters) {  
        if (!filter(entry)) {  
          match = false;  
          break;  
        }  
      }  

      if (match) {  
        yield {  
          key: entry.key.toString(),  
          value: entry.value,  
          size: entry.value.length  
        };  
      }  
    }  
  }  
  
    // 其他批量操作方法  
    async *putMany(  
      source: AwaitIterable<Pair>,  
      options?: AbortOptions  
    ): AsyncGenerator<Key> {  
      const batch = this.batch();  
      
      for await (const entry of source) {  
        const key = entry.key;  
        batch.put(key, entry.value);  
        yield key;  
      }  
      
      await batch.commit();  
    }  
  
    async *getMany(  
      source: AwaitIterable<Key>,  
      options?: AbortOptions  
    ): AsyncGenerator<Pair> {  
      for await (const key of source) {  
        try {  
          const value = await this.get(key);  
          yield {  
            key: key,  
            value  
          };  
        } catch (err) {  
          console.warn(`Error getting key ${key}:`, err);  
        }  
      }  
    }  
  
    async *deleteMany(  
      source: AwaitIterable<Key>,  
      options?: AbortOptions  
    ): AsyncGenerator<Key> {  
      const batch = this.batch();  
      
      for await (const key of source) {  
        batch.delete(key);  
        yield key;  
      }  
      
      await batch.commit();  
    }  
  
    // 基本操作方法  
    async put(key: Key, value: Uint8Array): Promise<Key> {  
      return this.store.put(key, value);  
    }  
  
    async get(key: Key): Promise<Uint8Array> {  
      return this.store.get(key);  
    }  
  
    async has(key: Key): Promise<boolean> {  
      return this.store.has(key);  
    }  
  
    async delete(key: Key): Promise<void> {  
      return this.store.delete(key);  
    }  
  
    batch(): Batch {  
      return this.store.batch();  
    }  
  

  // 实现 TxnDatastoreExtended 接口的方法  
  async newTransactionExtended(readOnly: boolean): Promise<Transaction> {
    const store = this.store;
    // datastore-idb's public batch method swallows transaction failures.
    // Use its existing IDB connection so failed commits remain observable.
    const indexedStore = store as unknown as {
      db?: import('idb').IDBPDatabase;
      location: string;
    };
    const changes = new Map<string, Uint8Array | null>();
    let finished = false;
    const assertWritable = () => {
      if (finished) throw new Error('Transaction is closed');
      if (readOnly) throw new Error('Transaction is read-only');
    };
    const queryEntries = async function* (query: Query): AsyncGenerator<Pair> {
      // Scan a single directory in one IndexedDB snapshot. The default
      // datastore query enumerates the entire app and fetches values one by
      // one, which also races acknowledgements from another browser tab.
      if (indexedStore.db && typeof IDBKeyRange !== "undefined" &&
          !changes.size && query.prefix?.endsWith("/") && !query.filters?.length &&
          !query.orders?.length && !query.offset && query.limit == null) {
        const range = IDBKeyRange.bound(query.prefix, query.prefix.slice(0, -1) + "0", false, true);
        const tx = indexedStore.db.transaction(indexedStore.location, "readonly");
        const [keys, values] = await Promise.all([
          tx.store.getAllKeys(range), tx.store.getAll(range), tx.done,
        ]);
        for (let i = 0; i < keys.length; i++) {
          yield { key: new Key(keys[i].toString()), value: values[i] };
        }
        return;
      }
      if (changes.size === 0) {
        yield* store.query(query);
        return;
      }
      const entries = new Map<string, Pair>();
      for await (const entry of store.query({ prefix: query.prefix })) {
        entries.set(entry.key.toString(), entry);
      }
      for (const [path, value] of changes) {
        if (value === null) entries.delete(path);
        else if (!query.prefix || path.startsWith(query.prefix)) {
          entries.set(path, { key: new Key(path), value });
        }
      }
      let values = Array.from(entries.values());
      for (const filter of query.filters || []) values = values.filter(filter);
      if (query.orders?.length) {
        values.sort((a, b) => {
          for (const order of query.orders!) {
            const compared = order(a, b);
            if (compared) return compared;
          }
          return 0;
        });
      }
      const offset = query.offset || 0;
      yield* values.slice(offset, query.limit == null ? undefined : offset + query.limit);
    };
    const queryExtended = async function* (query: QueryExt): AsyncIterable<QueryResult> {
      for await (const entry of queryEntries(query as Query)) {
        yield { key: entry.key.toString(), value: entry.value, size: entry.value.length };
      }
    };
    return {
      put: async (key: Key, value: Uint8Array): Promise<Key> => {
        assertWritable();
        changes.set(key.toString(), value);
        return key;
      },
      get: async (key: Key): Promise<Uint8Array | undefined> => {
        const path = key.toString();
        if (changes.has(path)) {
          const value = changes.get(path);
          if (value === null) {
            throw Object.assign(new Error('Key not found'), { code: 'ERR_NOT_FOUND' });
          }
          return value;
        }
        return store.get(key);
      },
      has: async (key: Key): Promise<boolean> => {
        const path = key.toString();
        return changes.has(path) ? changes.get(path) !== null : store.has(key);
      },
      delete: async (key: Key): Promise<void> => {
        assertWritable();
        changes.set(key.toString(), null);
      },
      query: queryExtended,
      queryExtended,
      commit: async (check?: TransactionCommitCheck): Promise<void> => {
        if (finished) throw new Error('Transaction is closed');
        if (changes.size > 0 || check) {
          if (!indexedStore.db) throw new Error('Datastore needs to be opened');
          const tx = indexedStore.db.transaction(indexedStore.location, 'readwrite');
          const completed = tx.done;
          try {
            if (check) {
              const keys = [check.key, ...(check.additionalKeys ?? [])];
              const stored = await Promise.all(keys.map(key => tx.store.get(key.toString())));
              for (const value of stored) check.validate(value);
            }
            const operations = Array.from(changes, async ([path, value]) =>
              value === null ? tx.store.delete(path) : tx.store.put(value, path));
            await Promise.all([...operations, completed]);
          } catch (error) {
            try { tx.abort(); } catch { /* The failed transaction may already be closed. */ }
            await completed.catch(() => undefined);
            throw error;
          }
        }
        finished = true;
        changes.clear();
      },
      discard: (): void => {
        finished = true;
        changes.clear();
      },
    };
  }  
}  

// 工厂函数  
export async function createTxnDatastore(location: string): Promise<TxnDatastoreExtended> {  
  const levelStore = new IDBDatastore(location);  
  await levelStore.open();
  const adapter = new IDBDatastoreAdapter(levelStore);  
  return adapter;

}  
