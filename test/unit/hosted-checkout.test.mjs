import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

// Exercise PayModule without starting the browser or libp2p transports.
const source = readFileSync(new URL("../../lib/modules/pay-module.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
});
const sdk = {};
// Keep the actual request fields visible while replacing the protobuf transport.
const pb = {
  AmountInfo: { create: fields => fields },
  CreateOrderRequest: { create: fields => fields, encode: request => ({ finish: () => request }) },
  CreateOrderResponse: { decode: response => response },
};
new Function("exports", "require", outputText)(sdk, () => ({
  pb,
  CoreModuleName: { PAY: "pay" },
  createLogger: () => ({}),
}));

const options = {
  account: "customer", packageCode: "11", packageName: "合同订单", amountCents: 1,
  priceKey: "order+1", outTradeNo: "trade-1", returnUrl: "https://shop.example/?a=1&b=2#order",
};

test("checkout carries the current app ID and preserves order and return parameters", async () => {
  const pay = new sdk.PayModule();
  await pay.initialize({ appInfo: { appId: "contract" } });
  pay.config({ hostedPayBaseUrl: "https://pay.example/pay" });
  const params = new URL(pay.buildHostedCheckoutUrl(options)).searchParams;
  assert.deepEqual(params.getAll("dappid"), ["contract"]);
  assert.equal(params.get("price_key"), options.priceKey);
  assert.equal(params.get("out_trade_no"), options.outTradeNo);
  assert.equal(params.get("return_url"), options.returnUrl);
});

test("explicit order app ID overrides the caller and stale URL values exactly once", async () => {
  const pay = new sdk.PayModule();
  await pay.initialize({ appInfo: { appId: "wallet" } });
  pay.config({ hostedPayBaseUrl: "https://pay.example/pay?dappid=old" });
  const url = pay.buildHostedCheckoutUrl({ ...options, dappid: " contract " });
  assert.deepEqual(new URL(url).searchParams.getAll("dappid"), ["contract"]);
});

for (const [appId, dappid] of [["contract", undefined], [" contract ", "  "], ["wallet", " contract "]]) {
  test(`order and checkout agree for appId=${appId}, dappid=${dappid}`, async () => {
    const pay = new sdk.PayModule();
    await pay.initialize({ appInfo: { appId } });
    pay.config({ hostedPayBaseUrl: "https://pay.example/pay" });
    let order;
    pay.getPayGrpcClient = async () => ({
      async unaryCall(path, request) {
        assert.equal(path, "/pb.PayService/CreateOrder");
        order = request;
        return { code: 0, data: { outTradeNo: "trade-1" } };
      },
    });
    const outTradeNo = await pay.createPayOrder({
      ...options, packageId: options.packageCode, attach: "CONTRACT_ORDER:pkg", dappid,
    });
    const url = new URL(pay.buildHostedCheckoutUrl({ ...options, outTradeNo, dappid }));
    assert.equal(order.dappid, "contract");
    assert.deepEqual(url.searchParams.getAll("dappid"), [order.dappid]);
  });
}

test("flexible pricing rejects missing app ID before contacting the gateway or redirecting", async () => {
  const pay = new sdk.PayModule();
  await pay.initialize({ appInfo: { appId: " " } });
  pay.config({ hostedPayBaseUrl: "https://pay.example/pay?dappid=stale" });
  await assert.rejects(pay.createPayOrder({ ...options, packageId: "11" }), /appInfo.appId/);
  assert.throws(() => pay.buildHostedCheckoutUrl(options), /appInfo.appId/);
});
