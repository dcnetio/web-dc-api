// Package logstore provides local store for thread logs. The subpackages provide creators for different types of store implementations.

import { Mutex } from 'async-mutex';
import { KeyBook, AddrBook, IThreadMetadata, HeadBook, ILogstore } from '../core/logstore';
import {IThreadInfo,IThreadLogInfo} from '../core/core';
import {SymmetricKey} from './key';
import { ThreadID } from '@textile/threads-id'; 
import type { PeerId } from "@libp2p/interface";
import { compareByteArrays } from '../../../util/utils';
import {Key as ThreadKey} from './key';
import {ThreadInfo} from '../core/core';
import {Errors} from '../core/db';

export const PermanentAddrTTL = 2**53-1; 


const managedSuffix = "/managed";


// NewLogstore creates a new log store from the given books.
 export function newLogstore(kb: KeyBook, ab: AddrBook, hb: HeadBook, md: IThreadMetadata): ILogstore {
    return new Logstore(kb, ab, hb, md);
}

// logstore is a collection of books for storing thread logs.
class Logstore implements ILogstore {
    private mutex = new Mutex();

    constructor(
        public keyBook: KeyBook,
        public addrBook: AddrBook,
        public headBook: HeadBook,
        public metadata: IThreadMetadata
    ) {}
  

    // Close the logstore.
    async close(): Promise<void> {
        const errs: Error[] = [];
        const weakClose = async (name: string, c: any) => {
            if (c && typeof c.close === 'function') {
                try {
                    await c.close();
                } catch (err) {
                    errs.push(new Error(`${name} error: ${err}`));
                }
            }
        };

        await weakClose("keybook", this.keyBook);
        await weakClose("addressbook", this.addrBook);
        await weakClose("headbook", this.headBook);
        await weakClose("threadmetadata", this.metadata);

        if (errs.length > 0) {
            throw new Error(`failed while closing logstore; err(s): ${errs.map(e => e.message).join(', ')}`);
        }
    }

    // Threads returns a list of the thread IDs in the store.
    async threads(): Promise<ThreadID[]> {
        return this.mutex.runExclusive(async () => {
            const set: Set<ThreadID> = new Set();
            const threadsFromKeys = await this.keyBook.threadsFromKeys();
            threadsFromKeys.forEach(t => set.add(t));
            const threadsFromAddrs = await this.addrBook.threadsFromAddrs();
            threadsFromAddrs.forEach(t => set.add(t));
            return Array.from(set);
        });
    }

    // AddThread adds a thread with keys.
    async addThread(info: IThreadInfo): Promise<void> {
            if (!info.key?.service()) {
                throw new Error("a service-key is required to add a thread");
            }
            const sk = await this.keyBook.serviceKey(info.id);
            const symKey =  await info.key.service()?.toSymKey();
            if (!sk) {
                if (!symKey) {
                    throw new Error("service-key is required");
                }
                await this.keyBook.addServiceKey(info.id, symKey);
            } else if (!symKey || !compareByteArrays(symKey.raw, sk.raw)) {
                throw new Error("service-key mismatch");
            }
            if (info.key.canRead()) {
                const rk = await this.keyBook.readKey(info.id);
                const readKey =  await info.key.read()?.toSymKey();
                if (!rk) {
                    if (!readKey) {
                        throw new Error("read-key is required");
                    }
                    await this.keyBook.addReadKey(info.id, readKey);
                } else if (!readKey  || !compareByteArrays(readKey.raw, rk.raw)) {
                    throw new Error("read-key mismatch");
                }
            }
        
    }

    // GetThread returns thread info of the given id.
    async getThread(id: ThreadID, strict = false): Promise<IThreadInfo> {
            const sk = await this.keyBook.serviceKey(id);
            if (!sk) {
                throw Errors.ErrThreadNotFound
            }
            const rk = await this.keyBook.readKey(id);
            const set = await this.getLogIDs(id);
            const logs: IThreadLogInfo[] = [];
            for (const l of set) {
                try{
                    const i = await this.getLog(id, l);
                    logs.push(i);
                }catch(err) {
                    if (strict) throw err;
                    console.log(err);
                }
            }
            let threadKey = new ThreadKey(SymmetricKey.fromSymKey(sk));
            if(rk) {
                threadKey = new ThreadKey(SymmetricKey.fromSymKey(sk), SymmetricKey.fromSymKey(rk));
            }
            const threadInfo = new ThreadInfo(id, logs, [], threadKey );
            return threadInfo;
    
    }

    private async getLogIDs(id: ThreadID): Promise<Set<PeerId>> {
        const set = new Set<PeerId>();
        const existing = new Set<string>();

        const addUnique = (pid: PeerId) => {
            if (!pid) return;
            const pidStr = pid.toString();
            if (!existing.has(pidStr)) {
                existing.add(pidStr);
                set.add(pid);
            }
        };

        const logsWithKeys = await this.keyBook.logsWithKeys(id);
        logsWithKeys.forEach(addUnique);
        
        const logsWithAddrs = await this.addrBook.logsWithAddrs(id);
        logsWithAddrs.forEach(addUnique);
        
        return set;
    }

    // DeleteThread deletes a thread.
    async deleteThread(id: ThreadID): Promise<void> {
            // Key-only logs must be included when clearing outstanding pushes.
            const set = await this.getLogIDs(id);
            await this.keyBook.clearKeys(id);
            await this.metadata.clearMetadata(id);
            for (const l of set) {
                await this.addrBook.clearAddrs(id, l);
                await this.headBook.clearHeads(id, l);
            }
    }

    // AddLog adds a log under the given thread.
    async addLog(id: ThreadID, lg: IThreadLogInfo): Promise<void> {
        if (lg.privKey) {
            const pk = await this.keyBook.privKey(id, lg.id);
            if (pk) {
                throw Errors.ErrLogExists;
            }
            await this.keyBook.addPrivKey(id, lg.id, lg.privKey);
        }
        if (!lg.pubKey) {
            throw new Error("public key is required");
        }
        await this.keyBook.addPubKey(id, lg.id, lg.pubKey);
        await this.addrBook.addAddrs(id, lg.id, lg.addrs, PermanentAddrTTL);
        if (lg.head?.id) {
            // Registration can only seed an empty log. A concurrent append
            // takes precedence over the advertised preload snapshot.
            await this.headBook.setHead(id, lg.id, lg.head, { counter: 0 });
        }
        if (lg.managed || lg.privKey) {
            await this.metadata.putBool(id, lg.id.toString() + managedSuffix, true);
        }
        return;
    }

    // GetLog returns info about the given thread.
    async getLog(id: ThreadID, lid: PeerId): Promise<IThreadLogInfo> {
        return this.getLogInternal(id, lid);
    }

    private async getLogInternal(id: ThreadID, lid: PeerId): Promise<IThreadLogInfo> {
        const pk = await this.keyBook.pubKey(id, lid);
        if (!pk) {
            throw Errors.ErrLogNotFound;
        }
        const sk = await this.keyBook.privKey(id, lid);
        const addrs = await this.addrBook.addrs(id, lid);
        const heads = await this.headBook.heads(id, lid);
        const managed = await this.metadata.getBool(id, lid.toString() + managedSuffix);
        return {
            id: lid,
            pubKey: pk,
            ...(sk ? { privKey: sk } : {}),
            addrs,
            ...(heads.length > 0 ? { head: heads[0] } : {}),
            managed: managed || false
        };
    }

    // GetManagedLogs returns the logs the host is 'managing' under the given thread.
    async getManagedLogs(id: ThreadID): Promise<IThreadLogInfo[]> {
        const logs = await this.keyBook.logsWithKeys(id);
        const managed: IThreadLogInfo[] = [];
        for (const lid of logs) {
            const lg = await this.getLog(id, lid);
            if (lg.managed || lg.privKey) {
                managed.push(lg);
            }
        }
        return managed;
    }

    // DeleteLog deletes a log.
    async deleteLog(id: ThreadID, lid: PeerId): Promise<void> {
        return this.mutex.runExclusive(async () => {
            await this.keyBook.clearLogKeys(id, lid);
            await this.addrBook.clearAddrs(id, lid);
            await this.headBook.clearHeads(id, lid);
        });
    }

}

export default Logstore;
