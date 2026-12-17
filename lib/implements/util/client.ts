import type { Client } from "../../common/dcapi";
import { Libp2pGrpcClient } from "grpc-libp2p-client";
import { dcnet } from "../../proto/dcnet_proto";
import { DCContext } from "../../../lib/interfaces/DCContext";
import { Errors } from "../../common/error";

export class UtilClient {
  client: Client;
  context: DCContext;

  constructor(dcClient: Client, context: DCContext) {
    this.client = dcClient;
    this.context = context;
  }

  async setAppInfo(
    appId: Uint8Array,
    owner: Uint8Array,
    rewarder: Uint8Array,
    domain: Uint8Array,
    blockHeight: number,
    peerId: string,
    fid: string,
    signature: Uint8Array
  ): Promise<void> {
    if (this.client.p2pNode == null) {
      throw new Error("p2pNode is null");
    }
    const { publicKey, ethAddress, userInfo } = this.context;
    if (!publicKey) throw Errors.NO_USER_INFO;
    const hostAppId = this.context.appInfo.appId;
    const assertSession = () => {
      if (this.context.publicKey !== publicKey || this.context.ethAddress !== ethAddress ||
          this.context.userInfo !== userInfo || this.context.appInfo.appId !== hostAppId ||
          this.context.connectedDc.client !== this.client) {
        throw Errors.NO_USER_INFO;
      }
    };
    assertSession();

    const message = new dcnet.pb.SetAppInfoRequest();
    message.appId = appId;
    message.ownerAccount = owner;
    message.rewardAccount = rewarder;
    message.domain = domain;
    message.blockheight = blockHeight;
    message.peerid = new TextEncoder().encode(peerId);
    message.fid = new TextEncoder().encode(fid);
    message.signature = signature;
    const bytes = dcnet.pb.SetAppInfoRequest.encode(message).finish();
    const send = (token: string) => new Libp2pGrpcClient(
      this.client.p2pNode, this.client.peerAddr, token, this.client.protocol,
    ).unaryCall("/dcnet.pb.Service/SetAppInfo", bytes, 30000);

    const sentToken = this.client.token;
    try {
      await send(sentToken);
    } catch (error) {
      // 节点在写入前校验令牌。只有明确拒绝令牌时才重试，超时不能重放。
      if (!(error instanceof Error) || error.message.trim() !== Errors.INVALID_TOKEN.message) {
        throw error;
      }
      assertSession();
      // GetToken 会命中旧缓存。其他请求已开始刷新时，共用它的新令牌。
      if (this.client.token === sentToken) await this.client.ClearToken();
      assertSession();
      const token = await this.client.GetToken(hostAppId, publicKey.string(), async payload => {
        assertSession();
        return this.context.sign(payload);
      });
      assertSession();
      if (!token || token === sentToken || token !== this.client.token) throw Errors.INVALID_TOKEN;
      await send(token);
    }
  }
}
