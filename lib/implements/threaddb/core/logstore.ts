import { ThreadID } from '@textile/threads-id';
import type { PeerId, PrivateKey, PublicKey } from "@libp2p/interface";
import { Ed25519PrivKey } from "../../../common/dc-key/ed25519"; 
import { SymKey, IThreadInfo, IThreadLogInfo } from "./core";
import type { Multiaddr } from "@multiformats/multiaddr";
import { multiaddr } from '@multiformats/multiaddr';
import { Head } from './head'; 
import { Key } from 'interface-datastore'  


// 异常定义  
export class ErrThreadExists extends Error {  
  constructor() { super('thread already exists'); }  
}  




// 接口定义  
export interface IThreadMetadata {  
  getInt64(t: ThreadID, key: string): Promise<number | null>;  
  putInt64(t: ThreadID, key: string, val: number): Promise<void>;  
  getString(t: ThreadID, key: string): Promise<string | null>;  
  putString(t: ThreadID, key: string, val: string): Promise<void>;  
  getBool(t: ThreadID, key: string): Promise<boolean | null>;  
  putBool(t: ThreadID, key: string, val: boolean): Promise<void>;  
  getBytes(t: ThreadID, key: string): Promise<Uint8Array | null>;  
  putBytes(t: ThreadID, key: string, val: Uint8Array): Promise<void>;  
  clearMetadata(t: ThreadID): Promise<void>;  
  dumpMeta(): Promise<DumpMetadata>;  
  restoreMeta(book: DumpMetadata): Promise<void>;  
}  

export interface KeyBook {  
  pubKey(threadId: ThreadID, peerId: PeerId): Promise<PublicKey | undefined>;  
  addPubKey(threadId: ThreadID, peerId: PeerId, key: PublicKey): Promise<void>;  
  privKey(threadId: ThreadID, peerId: PeerId): Promise<PrivateKey | null>;  
  addPrivKey(threadId: ThreadID, peerId: PeerId, key: PrivateKey): Promise<void>;  
  readKey(threadId: ThreadID): Promise<SymKey|undefined>;  
  addReadKey(threadId: ThreadID, key: SymKey): Promise<void>;  
  serviceKey(threadId: ThreadID): Promise<SymKey | undefined>;  
  addServiceKey(threadId: ThreadID, key: SymKey): Promise<void>;  
  clearKeys(threadId: ThreadID): Promise<void>;  
  clearLogKeys(threadId: ThreadID, peerId: PeerId): Promise<void>;  
  logsWithKeys(threadId: ThreadID): Promise<PeerId[]>;  
  threadsFromKeys(): Promise<ThreadID[]>;  
  dumpKeys(): Promise<DumpKeyBook>;  
  restoreKeys(book: DumpKeyBook): Promise<void>;  
}  





export interface AddrBook {  
  addAddr(threadId: ThreadID, peerId: PeerId, addr: Multiaddr, ttl: number): Promise<void>;  
  addAddrs(threadId: ThreadID, peerId: PeerId, addrs: Multiaddr[], ttl: number): Promise<void>;  
  setAddr(threadId: ThreadID, peerId: PeerId, addr: Multiaddr, ttl: number): Promise<void>;  
  setAddrs(threadId: ThreadID, peerId: PeerId, addrs: Multiaddr[], ttl: number): Promise<void>;  
  updateAddrs(threadId: ThreadID, peerId: PeerId, oldTTL: number, newTTL: number): Promise<void>;  
  addrs(threadId: ThreadID, peerId: PeerId): Promise<Multiaddr[]>;   
  clearAddrs(threadId: ThreadID, peerId: PeerId): Promise<void>;  
  logsWithAddrs(threadId: ThreadID): Promise<PeerId[]>;  
  threadsFromAddrs(): Promise<ThreadID[]>;  
  addrsEdge(threadId: ThreadID,exceptPeerId?:string): Promise<bigint>;  
  dumpAddrs(): Promise<DumpAddrBook>;  
  restoreAddrs(book: DumpAddrBook): Promise<void>;  
}  

export interface HeadBook {  
  addHead(threadId: ThreadID, peerId: PeerId, head: Head): Promise<void>;  
  addHeads(threadId: ThreadID, peerId: PeerId, heads: Head[]): Promise<void>;  
  setHead(threadId: ThreadID, peerId: PeerId, head: Head, expected?: Head, queuePush?: boolean, queueApply?: boolean): Promise<void>;
  setHeads(threadId: ThreadID, peerId: PeerId, heads: Head[], expected?: Head, queuePush?: boolean, queueApply?: boolean): Promise<void>;
  pendingApplications(threadId: ThreadID): Promise<Array<{ logId: string; head: Head }>>;
  acknowledgeApplication(threadId: ThreadID, peerId: PeerId, cid: string): Promise<void>;
  pendingPushes(threadId: ThreadID): Promise<Array<{ logId: string; head: Head }>>;
  acknowledgePush(threadId: ThreadID, peerId: PeerId, cid: string): Promise<void>;
  heads(threadId: ThreadID, peerId: PeerId): Promise<Head[]>;  
  clearHeads(threadId: ThreadID, peerId: PeerId): Promise<void>;  
  headsEdge(threadId: ThreadID): Promise<bigint>;  
  dumpHeads(): Promise<DumpHeadBook>;  
  restoreHeads(book: DumpHeadBook): Promise<void>;  
}  

export interface ILogstore {
  metadata: IThreadMetadata;
  keyBook: KeyBook;
  addrBook: AddrBook;
  headBook: HeadBook;
  close(): Promise<void>;  
  threads(): Promise<ThreadID[]>;  
  addThread(info: IThreadInfo): Promise<void>;  
  getThread(threadId: ThreadID, strict?: boolean): Promise<IThreadInfo>;
  deleteThread(threadId: ThreadID): Promise<void>;  
  addLog(threadId: ThreadID, logInfo: IThreadLogInfo): Promise<void>;  
  getLog(threadId: ThreadID, peerId: PeerId): Promise<IThreadLogInfo>;  
  getManagedLogs(threadId: ThreadID): Promise<IThreadLogInfo[]>;  
  deleteLog(threadId: ThreadID, peerId: PeerId): Promise<void>;  
}  




// Dump 结构定义  
export interface ExpiredAddress {  
  addr: Multiaddr;  
  expires: Date;  
}  

export interface DumpHeadBook {  
  data: Record<string, Record<string, Head[]>>;  
}  

export interface DumpAddrBook {  
  data: Record<string, Record<string, ExpiredAddress[]>>;  
}  

export interface DumpKeyBook {  
  data: {  
    public: Record<string, Record<string, PublicKey>>;  
    private: Record<string, Record<string, PrivateKey>>;  
    read: Record<string, Uint8Array>;  
    service: Record<string, Uint8Array>;  
  };  
}  

export interface MetadataKey {  
  t: ThreadID;  
  k: string;  
}  

export interface DumpMetadata {  
  data: {  
    int64: Record<string, Record<string, number>>;   
    bool: Record<string, Record<string, boolean>>;  
    string: Record<string, Record<string, string>>;  
    bytes: Record<string, Record<string, Uint8Array>>;  
  };  
}