import { TypedDataEncoder, hexlify } from "ethers";
import { PublicKey } from "@solana/web3.js";

// Wire fields and ordering: Relay settlement SDK v1 getOrderId (hashStruct,
// not a domain-separated wallet signature). Solana destinations; encode SVM mints as raw bytes.
const fields = (list: string) =>
  list.split(" ").map((f) => {
    const [name, type] = f.split(":");
    if (!name || !type) throw Error("Invalid Relay field");
    return { name, type };
  });
const orderTypes = {
  Order: fields(
    "version:string solverChainId:string solver:address salt:uint256 inputs:Input[] output:Output fees:Fee[]",
  ),
  Input: fields("payment:InputPayment refunds:InputRefund[]"),
  InputPayment: fields(
    "chainId:string currency:bytes amount:uint256 weight:uint256",
  ),
  InputRefund: fields(
    "chainId:string recipient:bytes currency:bytes minimumAmount:uint256 deadline:uint32 extraData:bytes",
  ),
  Output: fields(
    "chainId:string payments:OutputPayment[] deadline:uint32 calls:bytes[] extraData:bytes",
  ),
  OutputPayment: fields(
    "recipient:bytes currency:bytes minimumAmount:uint256 expectedAmount:uint256",
  ),
  Fee: fields(
    "recipientChainId:string recipient:bytes currencyChainId:string currency:bytes amount:uint256",
  ),
};

type Payment = { currency: string; recipient: string };
const svm = (p: Payment) => ({
  ...p,
  recipient: hexlify(new PublicKey(p.recipient).toBytes()),
  currency: hexlify(new PublicKey(p.currency).toBytes()),
});
export function worldOrderId(order: {
  inputs: {
    payment?: { chainId: string; currency: string };
    refunds: (Payment & { chainId: string })[];
  }[];
  output: { payments: Payment[] };
}) {
  return TypedDataEncoder.hashStruct("Order", orderTypes, {
    ...order,
    inputs: order.inputs.map((i) => ({
      ...i,
      ...(i.payment?.chainId === "solana"
        ? {
            payment: {
              ...i.payment,
              currency: hexlify(new PublicKey(i.payment.currency).toBytes()),
            },
          }
        : {}),
      refunds: i.refunds.map((r) => (r.chainId === "solana" ? svm(r) : r)),
    })),
    output: { ...order.output, payments: order.output.payments.map(svm) },
  });
}
