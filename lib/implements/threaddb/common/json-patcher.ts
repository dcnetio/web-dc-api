// json-patcher.ts - 完整实现  
import { name,code, encode, decode } from '@ipld/dag-cbor';  
import { sha256 } from 'multiformats/hashes/sha2';  
import * as Block from 'multiformats/block';  
import { Key } from 'interface-datastore';
import * as dagCBOR from '@ipld/dag-cbor';
import * as cbornode from '../cbor/node';
import {       
  IndexFunc,    
  Transaction,  
  TxnDatastoreExtended
} from '../core/db'; 
import {   
  EventCodec,  
  Action,  
  Event,  
  ReduceAction,  
  InstanceID,     
  CoreActionType
} from '../core/db';  
import { IPLDNode } from '../core/core';

// ==================== 核心数据结构 ====================  
interface Operation {  //当前命名方式,大小写与golang一致
  type: CoreActionType; 
  instanceID: InstanceID;  
  jSONPatch: Uint8Array ; 
}  

interface PatchEvent {  //当前命名方式大小写与golang一致
  timestamp: BigInt;  
  iD: InstanceID;  
  collectionName?: string; 
  patch: Operation;  
}  

interface RecordEvents {  
  patches: PatchEvent[];  
}  

// ==================== JSON PATCHER 实现 ====================  
// 定义codec对象，确保包含name字段  
const DAG_CBOR_CODEC = {  
    name, 
    code,  
    encode,  
    decode  
  };
export class JsonPatcher implements EventCodec {
  private lastTimestamp?: bigint;
  private static readonly ENCODER_SETTINGS = {  
    codec: DAG_CBOR_CODEC,  
    hasher: sha256,  
    cidVersion: 1 as const  
  };  

  async create(actions: Action[]): Promise<[Event[], IPLDNode ]> {  
    const events = this.convertActions(actions);  
    const recordEvents = { patches: events };
    const obj = await cbornode.wrapObject(recordEvents);
    // const block = await Block.encode({  
    //   value: objValue,  
    //   ...JsonPatcher.ENCODER_SETTINGS  
    // });  
    return [this.wrapEvents(events), obj];  
  }  

  async reduce(  
    events: Event[],  
    store: TxnDatastoreExtended,  
    baseKey: Key,  
    indexFunc: IndexFunc  
  ): Promise<ReduceAction[]> {  
    const txn = await store.newTransactionExtended(false);  
    try {  
      const actions: ReduceAction[] = [];
      const batchRevisions = new Map<string, string>();
      for (const rawEvent of this.sortEvents(events)) {  
        const event = await this.parseEvent(rawEvent);  
        const documentKey = JSON.stringify([event.collectionName, event.iD]);
        const timestamp = event.timestamp.toString();
        await this.processEvent(
          event, baseKey, txn, indexFunc, batchRevisions.get(documentKey) === timestamp
        );
        batchRevisions.set(documentKey, timestamp);
        actions.push({  
          type: event.patch.type,  
          collection: event.collectionName|| 'default',  
          instanceID: event.iD  
        });  
      }  
      await txn.commit();  
      return actions;  
    } catch (err) {  
       txn.discard();  
      throw this.wrapError(err as Error);  
    }  
  }  

  async eventsFromBytes(data: Uint8Array): Promise<Event[]> {  
    let block = await dagCBOR.decode(data);
    if (block &&  typeof block === 'object'  &&'patches' in block && Array.isArray(block.patches)) {
      return this.wrapEvents(block.patches);  
    }
    throw new Error('Invalid block format: expected RecordEvents with patches array'); 
  }  

  // ==================== 私有方法 ====================  
  private convertActions(actions: Action[]): PatchEvent[] {  
    const now = BigInt(Date.now()) * 1000000n + BigInt(Math.floor(Math.random() * 1000000));
    const timestamp = now > (this.lastTimestamp || 0n) ? now : this.lastTimestamp! + 1n;
    this.lastTimestamp = timestamp;
    return actions.map(action => ({  
      timestamp: timestamp,
      iD: action.instanceID,  
      collectionName: action.collectionName || 'default',  
      patch: action.current ?{  
        type: action.type,  
        instanceID: action.instanceID,  
        jSONPatch: action.current  
      }  : {  
        type: action.type,  
        instanceID: action.instanceID,
        jSONPatch: new Uint8Array()
      }
    }));  
  }  

  private wrapEvents(patches: PatchEvent[]): Event[] {  
    if (!patches || patches.length === 0) {
      return [];  
    }
    return patches.map(p => ({  
      collection:  p.collectionName || 'default',  
      instanceID: p.iD || p.patch.instanceID,  
      timestamp: p.timestamp,  
      payload:  p.patch.jSONPatch ? p.patch.jSONPatch : new Uint8Array(),  
      marshal: async () => this.marshalPatchEvent(p)  
    }));  
  }  

  private async marshalPatchEvent(event: PatchEvent): Promise<Uint8Array> {  
   
    return encode({  
      t: event.timestamp,  
      i: event.iD || event.iD,  
      c: event.collectionName,  
      op: {  
        type: event.patch.type,  
        id: event.patch.instanceID,  
        patch:  event.patch.jSONPatch ? event.patch.jSONPatch : new Uint8Array() 
      }
    });  
  }  

  private sortEvents(events: Event[]): Event[] {  
    return [...events].sort((a, b) => {
      if (a.timestamp < b.timestamp) return -1;
      if (a.timestamp > b.timestamp) return 1;
      return 0;
    });  
  } 

  private async parseEvent(event: Event): Promise<PatchEvent> {  
    const data = decode(await event.marshal()) as any;  
    return {  
      timestamp: data.t,  
      iD: data.i,  
      collectionName: data.c,  
      patch: {  
        type: data.op.type,  
        instanceID: data.op.id,  
        jSONPatch: data.op.patch ? encode(data.op.patch) : new Uint8Array()  
      }  
    };  
  }  

  private async processEvent(  
    event: PatchEvent,  
    baseKey: Key,  
    txn: Transaction,  
    indexFunc: IndexFunc,
    sameBatchRevision = false
  ): Promise<void> {  
    const recordKey = baseKey.child(new Key(event.collectionName || 'default')).child(new Key(event.iD));  

    const readOptional = async (key: Key) => {
      try {
        return await txn.get(key);
      } catch (error: any) {
        if (error.code === "ERR_NOT_FOUND") return undefined;
        throw error;
      }
    };
    const oldData = await readOptional(recordKey);
    const revisionKey = baseKey.parent().child(new Key("event-revisions"))
      .child(new Key(event.collectionName || "default")).child(new Key(event.iD));
    const revision = await readOptional(revisionKey);
    const timestamp = BigInt(event.timestamp.toString());
    if (timestamp > (this.lastTimestamp || 0n)) this.lastTimestamp = timestamp;
    if (revision) {
      const previous = BigInt(new TextDecoder().decode(revision));
      if (previous > timestamp || (previous === timestamp && !sameBatchRevision)) return;
    }
    if (!revision && oldData) {
      const current = JSON.parse(new TextDecoder().decode(oldData));
      // Older snapshots only carry _mod, whose sub-millisecond random part
      // differs from the event timestamp. Compare their millisecond portions.
      const mod = String(current._mod || "");
      if (/^[0-9]+$/.test(mod) && BigInt(mod) / 1000000n > timestamp / 1000000n) return;
    }
    const newData = event.patch.type === CoreActionType.Delete  
      ? undefined   
      : event.patch.jSONPatch;  

    await indexFunc(  
      event.collectionName|| 'default',  
      recordKey,  
      txn ,  
      oldData,  
      newData
    );  

    if (event.patch.type === CoreActionType.Delete) {  
      await txn.delete(recordKey);  
    } else if (newData) {  
      const decoded = dagCBOR.decode<Uint8Array>(newData);
      if (!decoded) {  
        throw new Error('Failed to decode JSON patch');  
      }
      await txn.put(recordKey, decoded);  
    }  
    // Persist versions for deletes as well, so retries cannot resurrect them.
    await txn.put(revisionKey, new TextEncoder().encode(timestamp.toString()));
  }  

  private wrapError(err: Error): Error {  
    return new Error(`JSONPATCHER_ERROR: ${err.message}`);  
  }  
}