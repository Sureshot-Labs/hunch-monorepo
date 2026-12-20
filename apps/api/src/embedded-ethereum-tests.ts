#!/usr/bin/env tsx

import assert from "node:assert/strict";
import { ethers } from "ethers";
import { POLYMARKET_PROTOCOL_CONTRACTS as CONTRACTS } from "@hunch/shared";

import { env } from "./env.js";
import {
  embeddedEvmPrepareBodySchema,
  embeddedEvmExecuteBodySchema,
} from "./schemas/embedded-wallets.js";
import {
  assertEmbeddedEvmSponsorshipAllowed,
  buildEmbeddedEvmTransactionFingerprint,
  embeddedEvmSponsorshipTestHooks,
  type EmbeddedEvmSponsorshipDependencies,
} from "./services/embedded-evm-sponsorship.js";
import {
  buildEmbeddedEthereumSendTransactionRequest,
  confirmEmbeddedEthereumExecution,
  executeEmbeddedEthereumTransactionRequests,
  prepareEmbeddedEthereumTransactionRequests,
  resolvePrivyTransactionHash,
  transactionHashFromUserOperationReceipt,
  type EmbeddedEthereumWalletContext,
} from "./services/embedded-ethereum.js";
import {
  encodePrivyTransactionIdReference,
  encodePrivyUserOperationReference,
  parsePrivyFundingTransactionReference,
} from "./funding/execution/privy-transaction-reference.js";

type TestCase = {
  name: string;
  run: () => void | Promise<void>;
};

const walletContext: EmbeddedEthereumWalletContext = {
  signer: "0x8548ed775a5F596F534815aEb8eDb92a8F3760e1",
  walletId: "wallet-id",
  walletProfile: {
    walletId: "wallet-id",
    address: "0x8548ed775a5F596F534815aEb8eDb92a8F3760e1",
    walletType: "ethereum",
    source: "embedded",
    isInternalWallet: true,
  },
};

const denyDynamicDependencies: EmbeddedEvmSponsorshipDependencies = {
  isAuthorizedDestination: async () => false,
  isKnownLimitlessMarket: async () => false,
  isKnownLimitlessNegRiskAdapter: async () => false,
  isKnownLimitlessNegRiskRedemption: async () => false,
  isSupportedBridgeToken: async () => false,
  matchesBridgeOrder: async () => false,
  matchesFundingAction: async () => false,
  matchesPositionAction: async () => false,
};

const TEST_USER_ID = "00000000-0000-0000-0000-000000000001";

const tests: TestCase[] = [
  {
    name: "Limitless fee sponsorship is scoped to the exact market's Base USDC approval",
    run: async () => {
      const module = "0x0000000000000000000000000000000000000022";
      const other = "0x0000000000000000000000000000000000000033";
      const erc20 = new ethers.Interface([
        "function approve(address,uint256)",
        "function transfer(address,uint256)",
      ]);
      const base = {
        id: "limitless-clob-approve-fee-module",
        label: "Approve Limitless fees",
        to: env.limitlessUsdcAddress,
        data: erc20.encodeFunctionData("approve", [module, 1_000_000n]),
        limitlessFeeMarketSlug: "exact-market",
      };
      const run = (change = {}, chainId = 8453) =>
        assertEmbeddedEvmSponsorshipAllowed({
          chainId,
          signer: walletContext.signer,
          userId: TEST_USER_ID,
          transactions: [{ ...base, ...change }],
          dependencies: {
            ...denyDynamicDependencies,
            isLimitlessFeeModuleForMarket: async (slug, spender) =>
              slug === "exact-market" && spender === module,
          },
        });
      await run();
      await assert.rejects(run({}, 137));
      await assert.rejects(run({ to: other }));
      await assert.rejects(
        run({ data: erc20.encodeFunctionData("approve", [other, 1n]) }),
      );
      await assert.rejects(
        run({ data: erc20.encodeFunctionData("approve", [module, 0n]) }),
      );
      await assert.rejects(
        run({ data: erc20.encodeFunctionData("transfer", [module, 1n]) }),
      );
      await assert.rejects(run({ limitlessFeeMarketSlug: "other-market" }));
      await assert.rejects(run({ value: "1" }));
    },
  },
  {
    name: "V2 interactive sponsored approvals and compatibility redemption remain canonical and caller-bound",
    run: async () => {
      const approvals = new ethers.Interface([
        "function approve(address,uint256)",
        "function setApprovalForAll(address,bool)",
      ]);
      const transactions = [
        {
          id: "v3-allowance",
          label: "V3 allowance",
          to: CONTRACTS.collateral,
          data: approvals.encodeFunctionData("approve", [
            CONTRACTS.exchangeV3,
            1n,
          ]),
        },
        {
          id: "pm-operator",
          label: "PM operator",
          to: CONTRACTS.positionManager,
          data: approvals.encodeFunctionData("setApprovalForAll", [
            CONTRACTS.router,
            true,
          ]),
        },
      ];
      const firstTransaction = transactions[0];
      assert.ok(firstTransaction);
      const run = (chainId: number, to: string, data: string, value = "0") =>
        assertEmbeddedEvmSponsorshipAllowed({
          userId: TEST_USER_ID,
          signer: walletContext.signer,
          chainId,
          transactions: [{ ...firstTransaction, to, data, value }],
          dependencies: denyDynamicDependencies,
        });
      for (const tx of transactions) await run(137, tx.to, tx.data);
      await assert.rejects(() =>
        run(8453, firstTransaction.to, firstTransaction.data),
      );
      await assert.rejects(() =>
        run(
          137,
          CONTRACTS.positionManager,
          approvals.encodeFunctionData("setApprovalForAll", [
            walletContext.signer,
            true,
          ]),
        ),
      );
      await assert.rejects(() =>
        run(
          137,
          CONTRACTS.positionManager,
          approvals.encodeFunctionData("setApprovalForAll", [
            CONTRACTS.router,
            false,
          ]),
        ),
      );
      await assert.rejects(() =>
        run(137, firstTransaction.to, firstTransaction.data, "1"),
      );
      const router = new ethers.Interface([
        "function redeem(bytes31,uint256,uint256)",
      ]);
      const redemption = router.encodeFunctionData("redeem", [
        `0x01${"00".repeat(30)}`,
        1n,
        1n,
      ]);
      await run(137, CONTRACTS.router, redemption);
      for (const [chain, target, data, value] of [
        [8453, CONTRACTS.router, redemption, "0"],
        [137, walletContext.signer, redemption, "0"],
        [137, CONTRACTS.router, redemption, "1"],
        [137, CONTRACTS.router, `${redemption}00`, "0"],
        [
          137,
          CONTRACTS.router,
          router.encodeFunctionData("redeem", [
            `0x03${"00".repeat(30)}`,
            1n,
            1n,
          ]),
          "0",
        ],
        [
          137,
          CONTRACTS.router,
          router.encodeFunctionData("redeem", [
            `0x01${"00".repeat(30)}`,
            2n,
            1n,
          ]),
          "0",
        ],
        [
          137,
          CONTRACTS.router,
          router.encodeFunctionData("redeem", [
            `0x01${"00".repeat(30)}`,
            1n,
            0n,
          ]),
          "0",
        ],
      ] as const)
        await assert.rejects(() => run(chain, target, data, value));
    },
  },
  {
    name: "embedded ethereum transaction request uses sponsored Privy RPC payload",
    run: () => {
      const request = buildEmbeddedEthereumSendTransactionRequest({
        context: walletContext,
        chainId: 8453,
        transaction: {
          id: "limitless-redemption",
          label: "Limitless redemption",
          to: "0x1111111111111111111111111111111111111111",
          data: "0xabcdef12",
          value: "1000000",
          gas: "21000",
        },
      });

      const body = request.input.body as {
        method: string;
        caip2: string;
        sponsor: boolean;
        params: {
          transaction: {
            from: string;
            to: string;
            data: string;
            value?: string;
            gas_limit?: string;
          };
        };
      };

      assert.equal(request.id, "limitless-redemption");
      assert.equal(body.method, "eth_sendTransaction");
      assert.equal(body.caip2, "eip155:8453");
      assert.equal(body.sponsor, true);
      assert.equal(
        body.params.transaction.from,
        "0x8548ed775a5F596F534815aEb8eDb92a8F3760e1",
      );
      assert.equal(
        body.params.transaction.to,
        "0x1111111111111111111111111111111111111111",
      );
      assert.equal(body.params.transaction.data, "0xabcdef12");
      assert.equal(body.params.transaction.value, "0xf4240");
      assert.equal(body.params.transaction.gas_limit, "0x5208");
    },
  },
  {
    name: "ERC-4337 receipt resolves the onchain transaction hash",
    run: () => {
      const transactionHash = `0x${"ab".repeat(32)}`;
      assert.equal(
        transactionHashFromUserOperationReceipt({
          userOpHash: `0x${"cd".repeat(32)}`,
          success: true,
          receipt: { transactionHash },
        }),
        transactionHash,
      );
      assert.equal(
        transactionHashFromUserOperationReceipt({
          success: true,
          receipt: { transactionHash: "0x1234" },
        }),
        null,
      );
      assert.equal(transactionHashFromUserOperationReceipt(null), null);
    },
  },
  {
    name: "prepare embedded ethereum transaction requests preserves ids and order",
    run: () => {
      const requests = prepareEmbeddedEthereumTransactionRequests({
        context: walletContext,
        chainId: 137,
        transactions: [
          {
            id: "approval-1",
            label: "Approval one",
            to: "0x1111111111111111111111111111111111111111",
            data: "0x01",
          },
          {
            id: "approval-2",
            label: "Approval two",
            to: "0x2222222222222222222222222222222222222222",
            data: "0x02",
            sponsor: false,
          },
        ],
      });

      assert.deepEqual(
        requests.map((entry) => entry.id),
        ["approval-1", "approval-2"],
      );
      const secondBody = requests[1]?.input.body as {
        sponsor?: boolean;
        caip2?: string;
      };
      assert.equal(secondBody.caip2, "eip155:137");
      assert.equal(secondBody.sponsor, false);
    },
  },
  {
    name: "embedded ethereum execution key binds a stable Privy idempotency key",
    run: () => {
      const prepare = (executionKey: string) =>
        prepareEmbeddedEthereumTransactionRequests({
          context: walletContext,
          chainId: 137,
          executionKey,
          transactions: [
            {
              id: "withdrawal-transfer",
              label: "Withdrawal transfer",
              to: "0x1111111111111111111111111111111111111111",
              data: "0x01",
            },
          ],
        })[0]?.input.headers["privy-idempotency-key"];

      assert.ok(prepare("funding-attempt-1"));
      assert.equal(prepare("funding-attempt-1"), prepare("funding-attempt-1"));
      assert.notEqual(
        prepare("funding-attempt-1"),
        prepare("funding-attempt-2"),
      );
    },
  },
  {
    name: "Privy pending references are versioned and round-trip safely",
    run: () => {
      const transactionReference =
        encodePrivyTransactionIdReference("transaction_123");
      const userOperationReference = encodePrivyUserOperationReference(
        `0x${"ab".repeat(32)}`,
      );
      assert.deepEqual(
        parsePrivyFundingTransactionReference(transactionReference),
        { kind: "transaction_id", value: "transaction_123" },
      );
      assert.deepEqual(
        parsePrivyFundingTransactionReference(userOperationReference),
        { kind: "user_operation", value: `0x${"ab".repeat(32)}` },
      );
      assert.equal(
        parsePrivyFundingTransactionReference("privy-transaction-v1:bad:id"),
        null,
      );
    },
  },
  {
    name: "old clients and ordinary repeated transfers keep their signed request unchanged",
    run: () => {
      const body = {
        chainId: 137,
        transactions: [
          {
            id: "transfer",
            label: "Transfer",
            to: walletContext.signer,
            data: "0x",
          },
        ],
      };
      const prepared = embeddedEvmPrepareBodySchema.parse(body);
      const executed = embeddedEvmExecuteBodySchema.parse({
        ...body,
        executionKey: "embedded-evm:existing-client-key",
        signedRequests: [{ id: "transfer", signature: "signature" }],
      });
      const requests = (input: typeof prepared) =>
        prepareEmbeddedEthereumTransactionRequests({
          ...input,
          context: walletContext,
          executionKey: input.returnOnAccepted ? input.executionKey : undefined,
        });
      assert.deepEqual(requests(prepared), requests(executed));
      assert.equal(
        requests(executed)[0]?.input.headers["privy-idempotency-key"],
        undefined,
      );
      const funding = { ...executed, returnOnAccepted: true };
      assert.ok(requests(funding)[0]?.input.headers["privy-idempotency-key"]);
      assert.deepEqual(requests(funding), requests({ ...funding }));
    },
  },
  {
    name: "a confirmed caller resolves a cached accepted response without broadcasting again",
    run: async () => {
      const hash = `0x${"ab".repeat(32)}`;
      const reads: string[] = [];
      const hashes = await confirmEmbeddedEthereumExecution(
        137,
        [{ value: "privy-transaction-v1:transaction_accepted_123" }],
        {
          transactionById: async (id) => {
            reads.push(id);
            return hash;
          },
          userOperation: async () => {
            throw new Error("unexpected user operation lookup");
          },
          receipt: async (chainId, value) => {
            assert.equal(chainId, 137);
            reads.push(value);
          },
        },
      );
      assert.deepEqual(hashes, [hash]);
      assert.deepEqual(reads, ["transaction_accepted_123", hash]);
    },
  },
  {
    name: "accepted Privy EVM execution skips unused ERC20 balance RPC and returns its durable reference",
    run: async () => {
      const originalFetch = globalThis.fetch;
      const originalSend = ethers.JsonRpcProvider.prototype.send;
      let rpcReads = 0;
      let providerPosts = 0;
      ethers.JsonRpcProvider.prototype.send = async () => {
        rpcReads++;
        throw new Error("RPC unavailable");
      };
      globalThis.fetch = async () => {
        providerPosts++;
        return new Response(
          JSON.stringify({
            data: { transaction_id: "transaction_accepted_123" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };
      try {
        const result = await executeEmbeddedEthereumTransactionRequests({
          chainId: 137,
          requests: [
            buildEmbeddedEthereumSendTransactionRequest({
              context: walletContext,
              chainId: 137,
              executionKey: "funding-attempt-accepted",
              transaction: {
                id: "withdrawal-transfer",
                label: "Funding transaction",
                to: "0x1111111111111111111111111111111111111111",
                data: new ethers.Interface([
                  "function transfer(address,uint256)",
                ]).encodeFunctionData("transfer", [
                  "0x2222222222222222222222222222222222222222",
                  7,
                ]),
              },
            }),
          ],
          signatures: [
            { id: "withdrawal-transfer", signature: "authorization-signature" },
          ],
          returnOnAccepted: true,
        });
        assert.deepEqual(result, {
          confirmationPending: true,
          transactionHashes: [],
          transactionReferences: [
            {
              kind: "provider_transaction",
              value: "privy-transaction-v1:transaction_accepted_123",
            },
          ],
        });
        assert.equal(rpcReads, 0);
        assert.equal(providerPosts, 1);
      } finally {
        globalThis.fetch = originalFetch;
        ethers.JsonRpcProvider.prototype.send = originalSend;
      }
    },
  },
  {
    name: "atomic embedded ethereum execution prepares one wallet_sendCalls request",
    run: () => {
      const requests = prepareEmbeddedEthereumTransactionRequests({
        context: walletContext,
        chainId: 137,
        executionMode: "atomic",
        transactions: [
          {
            id: "approve",
            label: "Approve",
            to: "0x1111111111111111111111111111111111111111",
            data: "0x01",
          },
          {
            id: "relay",
            label: "Relay",
            to: "0x2222222222222222222222222222222222222222",
            data: "0x02",
            value: "7",
          },
        ],
      });

      assert.equal(requests.length, 1);
      const body = requests[0]?.input.body as {
        method: string;
        caip2: string;
        sponsor: boolean;
        params: {
          calls: Array<{ to: string; data: string; value?: string }>;
        };
      };
      assert.equal(body.method, "wallet_sendCalls");
      assert.equal(body.caip2, "eip155:137");
      assert.equal(body.sponsor, true);
      assert.deepEqual(body.params.calls, [
        {
          to: "0x1111111111111111111111111111111111111111",
          data: "0x01",
        },
        {
          to: "0x2222222222222222222222222222222222222222",
          data: "0x02",
          value: "0x7",
        },
      ]);
    },
  },
  {
    name: "sponsorship rejects an arbitrary client-selected contract call",
    run: async () => {
      await assert.rejects(
        () =>
          assertEmbeddedEvmSponsorshipAllowed({
            userId: TEST_USER_ID,
            signer: walletContext.signer,
            chainId: 8453,
            transactions: [
              {
                id: "arbitrary-call",
                label: "Arbitrary call",
                to: "0x1111111111111111111111111111111111111111",
                data: "0xabcdef12",
              },
            ],
            dependencies: denyDynamicDependencies,
          }),
        /not an allowed Hunch operation/,
      );
    },
  },
  {
    name: "explicitly self-paid transactions keep the backwards-compatible generic path",
    run: async () => {
      await assert.doesNotReject(() =>
        assertEmbeddedEvmSponsorshipAllowed({
          userId: TEST_USER_ID,
          signer: walletContext.signer,
          chainId: 8453,
          transactions: [
            {
              id: "self-paid-call",
              label: "Self-paid call",
              to: "0x1111111111111111111111111111111111111111",
              data: "0xabcdef12",
              sponsor: false,
            },
          ],
          dependencies: denyDynamicDependencies,
        }),
      );
    },
  },
  {
    name: "previous frontend ERC-20 withdrawal remains sponsored to an arbitrary non-burn address",
    run: async () => {
      const token = "0x1111111111111111111111111111111111111111";
      const recipient = "0x2222222222222222222222222222222222222222";
      const data = new ethers.Interface([
        "function transfer(address recipient,uint256 amount)",
      ]).encodeFunctionData("transfer", [recipient, 2_000_000n]);
      const result = await assertEmbeddedEvmSponsorshipAllowed({
        userId: TEST_USER_ID,
        signer: walletContext.signer,
        chainId: 8453,
        executionMode: "sequential",
        transactions: [
          {
            id: "bridge-transfer",
            label: "Bridge transfer",
            to: token,
            data,
          },
        ],
        dependencies: {
          ...denyDynamicDependencies,
          isSupportedBridgeToken: async (chainId, address) =>
            chainId === 8453 && address.toLowerCase() === token.toLowerCase(),
        },
      });
      assert.equal(result.legacySponsoredWithdrawal, true);
    },
  },
  {
    name: "previous frontend native withdrawal remains sponsored to an arbitrary non-burn address",
    run: async () => {
      const result = await assertEmbeddedEvmSponsorshipAllowed({
        userId: TEST_USER_ID,
        signer: walletContext.signer,
        chainId: 137,
        executionMode: "sequential",
        transactions: [
          {
            id: "bridge-transfer",
            label: "Bridge transfer",
            to: "0x2222222222222222222222222222222222222222",
            data: "0x",
            value: "2000000000000000",
          },
        ],
        dependencies: denyDynamicDependencies,
      });
      assert.equal(result.legacySponsoredWithdrawal, true);
    },
  },
  {
    name: "previous frontend withdrawal compatibility rejects batches, arbitrary calls, and burn destinations",
    run: async () => {
      const token = "0x1111111111111111111111111111111111111111";
      const transfer = (recipient: string) =>
        new ethers.Interface([
          "function transfer(address recipient,uint256 amount)",
        ]).encodeFunctionData("transfer", [recipient, 2_000_000n]);
      const dependencies: EmbeddedEvmSponsorshipDependencies = {
        ...denyDynamicDependencies,
        isSupportedBridgeToken: async () => true,
      };
      for (const input of [
        {
          executionMode: "atomic" as const,
          transactions: [
            {
              id: "bridge-transfer",
              label: "Bridge transfer",
              to: token,
              data: transfer("0x2222222222222222222222222222222222222222"),
            },
          ],
        },
        {
          executionMode: "sequential" as const,
          transactions: [
            {
              id: "bridge-transfer",
              label: "Bridge transfer",
              to: token,
              data: "0xabcdef12",
            },
          ],
        },
        {
          executionMode: "sequential" as const,
          transactions: [
            {
              id: "bridge-transfer",
              label: "Bridge transfer",
              to: token,
              data: transfer("0x0000000000000000000000000000000000000000"),
            },
          ],
        },
      ]) {
        await assert.rejects(
          () =>
            assertEmbeddedEvmSponsorshipAllowed({
              userId: TEST_USER_ID,
              signer: walletContext.signer,
              chainId: 8453,
              executionMode: input.executionMode,
              transactions: input.transactions,
              dependencies,
            }),
          /not an allowed Hunch operation/,
        );
      }
    },
  },
  {
    name: "Polymarket wrap is sponsored only for the canonical contract and an authorized recipient",
    run: async () => {
      const recipient = walletContext.signer;
      const wrap = new ethers.Interface([
        "function wrap(address asset,address recipient,uint256 amount)",
      ]).encodeFunctionData("wrap", [
        env.polymarketUsdceAddress,
        recipient,
        1_000_000n,
      ]);
      const dependencies: EmbeddedEvmSponsorshipDependencies = {
        ...denyDynamicDependencies,
        isAuthorizedDestination: async (address) =>
          address.toLowerCase() === recipient.toLowerCase(),
      };

      await assert.doesNotReject(() =>
        assertEmbeddedEvmSponsorshipAllowed({
          userId: TEST_USER_ID,
          signer: walletContext.signer,
          chainId: 137,
          transactions: [
            {
              id: "polymarket-wrap",
              label: "Wrap pUSD",
              to: env.polymarketCollateralOnrampAddress,
              data: wrap,
            },
          ],
          dependencies,
        }),
      );
      await assert.rejects(
        () =>
          assertEmbeddedEvmSponsorshipAllowed({
            userId: TEST_USER_ID,
            signer: walletContext.signer,
            chainId: 137,
            transactions: [
              {
                id: "polymarket-wrap-wrong-recipient",
                label: "Wrap pUSD",
                to: env.polymarketCollateralOnrampAddress,
                data: new ethers.Interface([
                  "function wrap(address asset,address recipient,uint256 amount)",
                ]).encodeFunctionData("wrap", [
                  env.polymarketUsdceAddress,
                  "0x2222222222222222222222222222222222222222",
                  1_000_000n,
                ]),
              },
            ],
            dependencies,
          }),
        /not an allowed Hunch operation/,
      );
    },
  },
  {
    name: "Polymarket standard redemption pins the adapter and legacy USDC.e collateral",
    run: async () => {
      const redemptionInterface = new ethers.Interface([
        "function redeemPositions(address collateralToken,bytes32 parentCollectionId,bytes32 conditionId,uint256[] indexSets)",
      ]);
      const conditionId = `0x${"ab".repeat(32)}`;
      const redemption = (collateralToken: string) =>
        redemptionInterface.encodeFunctionData("redeemPositions", [
          collateralToken,
          ethers.ZeroHash,
          conditionId,
          [1n, 2n],
        ]);

      await assert.doesNotReject(() =>
        assertEmbeddedEvmSponsorshipAllowed({
          userId: TEST_USER_ID,
          signer: walletContext.signer,
          chainId: 137,
          transactions: [
            {
              id: "polymarket-standard-redemption",
              label: "Redeem Polymarket position",
              to: env.polymarketCtfCollateralAdapterAddress,
              data: redemption(env.polymarketUsdceAddress),
            },
          ],
          dependencies: denyDynamicDependencies,
        }),
      );
      for (const transaction of [
        {
          id: "polymarket-standard-redemption-wrong-collateral",
          label: "Redeem Polymarket position",
          to: env.polymarketCtfCollateralAdapterAddress,
          data: redemption(env.polymarketPusdAddress),
        },
        {
          id: "polymarket-standard-redemption-wrong-target",
          label: "Redeem Polymarket position",
          to: env.polymarketNegRiskCollateralAdapterAddress,
          data: redemption(env.polymarketUsdceAddress),
        },
      ]) {
        await assert.rejects(
          () =>
            assertEmbeddedEvmSponsorshipAllowed({
              userId: TEST_USER_ID,
              signer: walletContext.signer,
              chainId: 137,
              transactions: [transaction],
              dependencies: denyDynamicDependencies,
            }),
          /not an allowed Hunch operation/,
        );
      }
    },
  },
  {
    name: "Limitless BUY admission takes precedence over client locators, including at execute",
    run: async () => {
      const market = "0x3333333333333333333333333333333333333333";
      const approve = new ethers.Interface([
        "function approve(address,uint256)",
      ]).encodeFunctionData("approve", [market, 1000000n]);
      const tx = {
        id: "usdc",
        label: "Approve",
        to: env.limitlessUsdcAddress,
        data: approve,
        limitlessMarketId: "limitless:99",
      };
      const seen: (string | undefined)[] = [];
      const dependencies = {
        ...denyDynamicDependencies,
        isKnownLimitlessMarket: async (address: string, id?: string) => {
          seen.push(id);
          return address === market && id === "limitless:42";
        },
      };
      const input = {
        userId: TEST_USER_ID,
        signer: walletContext.signer,
        chainId: 8453,
        transactions: [tx],
        dependencies,
      };
      await assertEmbeddedEvmSponsorshipAllowed({
        ...input,
        admittedBuyMarketId: "limitless:42",
      });
      await assert.rejects(() => assertEmbeddedEvmSponsorshipAllowed(input));
      const amm = new ethers.Interface([
        "function buy(uint256,uint256,uint256)",
        "function sell(uint256,uint256,uint256)",
      ]);
      for (const method of ["buy", "sell"]) {
        await assertEmbeddedEvmSponsorshipAllowed({
          ...input,
          transactions: [
            {
              ...tx,
              limitlessMarketId: "limitless:42",
              to: market,
              data: amm.encodeFunctionData(method, [1000000n, 1n, 900000n]),
            },
          ],
        });
      }
      assert.deepEqual(seen, [
        "limitless:42",
        "limitless:99",
        "limitless:42",
        "limitless:42",
      ]);
    },
  },
  {
    name: "Limitless AMM call requires a Hunch-known market address",
    run: async () => {
      const market = "0x3333333333333333333333333333333333333333";
      const data = new ethers.Interface([
        "function buy(uint256 investmentAmount,uint256 outcomeIndex,uint256 minOutcomeTokens)",
      ]).encodeFunctionData("buy", [1_000_000n, 0n, 900_000n]);
      const allowedDependencies: EmbeddedEvmSponsorshipDependencies = {
        ...denyDynamicDependencies,
        isKnownLimitlessMarket: async (address) =>
          address.toLowerCase() === market.toLowerCase(),
      };

      await assert.doesNotReject(() =>
        assertEmbeddedEvmSponsorshipAllowed({
          userId: TEST_USER_ID,
          signer: walletContext.signer,
          chainId: 8453,
          transactions: [
            {
              id: "limitless-buy",
              label: "Limitless buy",
              to: market,
              data,
            },
          ],
          dependencies: allowedDependencies,
        }),
      );
      await assert.rejects(
        () =>
          assertEmbeddedEvmSponsorshipAllowed({
            userId: TEST_USER_ID,
            signer: walletContext.signer,
            chainId: 8453,
            transactions: [
              {
                id: "limitless-buy-unknown-market",
                label: "Limitless buy",
                to: "0x4444444444444444444444444444444444444444",
                data,
              },
            ],
            dependencies: allowedDependencies,
          }),
        /not an allowed Hunch operation/,
      );
    },
  },
  {
    name: "admitted Limitless SELL checks only its market for a conditional-token approval",
    run: async () => {
      const marketId = "limitless:475188";
      const adapter = "0x3333333333333333333333333333333333333333";
      const otherAdapter = "0x4444444444444444444444444444444444444444";
      const globalLookup = async () => {
        throw new Error("must not scan other Limitless markets");
      };
      const calls: string[][] = [];
      const approval = new ethers.Interface([
        "function setApprovalForAll(address operator,bool approved)",
      ]);
      const check = (operator: string, approved = true) =>
        assertEmbeddedEvmSponsorshipAllowed({
          admittedSellMarketId: marketId,
          chainId: 8453,
          userId: TEST_USER_ID,
          signer: walletContext.signer,
          transactions: [
            {
              id: "approval",
              label: "Approve adapter",
              to: env.limitlessConditionalTokensAddress,
              data: approval.encodeFunctionData("setApprovalForAll", [
                operator,
                approved,
              ]),
            },
          ],
          dependencies: {
            ...denyDynamicDependencies,
            isKnownLimitlessMarket: globalLookup,
            isKnownLimitlessNegRiskAdapter: globalLookup,
            isLimitlessApprovalOperatorForMarket: async (id, candidate) => {
              calls.push([id, candidate]);
              return id === marketId && candidate === adapter;
            },
          },
        });
      await assert.doesNotReject(() => check(adapter));
      await assert.rejects(
        () => check(otherAdapter),
        /not an allowed Hunch operation/,
      );
      await assert.rejects(
        () => check(adapter, false),
        /not an allowed Hunch operation/,
      );
      assert.deepEqual(calls, [
        [marketId, adapter],
        [marketId, otherAdapter],
      ]);
    },
  },
  {
    name: "Limitless neg-risk redemption requires the exact adapter and condition",
    run: async () => {
      const adapter = "0x3333333333333333333333333333333333333333";
      const conditionId = `0x${"ab".repeat(32)}`;
      const approvalData = new ethers.Interface([
        "function setApprovalForAll(address operator,bool approved)",
      ]).encodeFunctionData("setApprovalForAll", [adapter, true]);
      const data = new ethers.Interface([
        "function redeemPositions(bytes32 conditionId,uint256[] amounts)",
      ]).encodeFunctionData("redeemPositions", [conditionId, [6_305_257n, 0n]]);
      const allowedDependencies: EmbeddedEvmSponsorshipDependencies = {
        ...denyDynamicDependencies,
        isKnownLimitlessNegRiskAdapter: async (candidateAdapter) =>
          candidateAdapter.toLowerCase() === adapter.toLowerCase(),
        isKnownLimitlessNegRiskRedemption: async (
          candidateAdapter,
          candidateConditionId,
        ) =>
          candidateAdapter.toLowerCase() === adapter.toLowerCase() &&
          candidateConditionId.toLowerCase() === conditionId.toLowerCase(),
      };

      await assert.doesNotReject(() =>
        assertEmbeddedEvmSponsorshipAllowed({
          userId: TEST_USER_ID,
          signer: walletContext.signer,
          chainId: 8453,
          transactions: [
            {
              id: "approve-limitless-neg-risk-redemption",
              label: "Approve Limitless redemption",
              to: env.limitlessConditionalTokensAddress,
              data: approvalData,
            },
            {
              id: "limitless-neg-risk-redeem",
              label: "Limitless redemption",
              to: adapter,
              data,
            },
          ],
          dependencies: allowedDependencies,
        }),
      );
      await assert.rejects(
        () =>
          assertEmbeddedEvmSponsorshipAllowed({
            userId: TEST_USER_ID,
            signer: walletContext.signer,
            chainId: 8453,
            transactions: [
              {
                id: "approve-unknown-limitless-neg-risk-redemption",
                label: "Approve Limitless redemption",
                to: env.limitlessConditionalTokensAddress,
                data: new ethers.Interface([
                  "function setApprovalForAll(address operator,bool approved)",
                ]).encodeFunctionData("setApprovalForAll", [
                  "0x4444444444444444444444444444444444444444",
                  true,
                ]),
              },
            ],
            dependencies: allowedDependencies,
          }),
        /not an allowed Hunch operation/,
      );
      for (const transaction of [
        {
          id: "limitless-neg-risk-redeem-wrong-adapter",
          label: "Limitless redemption",
          to: "0x4444444444444444444444444444444444444444",
          data,
        },
        {
          id: "limitless-neg-risk-redeem-wrong-condition",
          label: "Limitless redemption",
          to: adapter,
          data: new ethers.Interface([
            "function redeemPositions(bytes32 conditionId,uint256[] amounts)",
          ]).encodeFunctionData("redeemPositions", [
            `0x${"cd".repeat(32)}`,
            [6_305_257n, 0n],
          ]),
        },
      ]) {
        await assert.rejects(
          () =>
            assertEmbeddedEvmSponsorshipAllowed({
              userId: TEST_USER_ID,
              signer: walletContext.signer,
              chainId: 8453,
              transactions: [transaction],
              dependencies: allowedDependencies,
            }),
          /not an allowed Hunch operation/,
        );
      }
    },
  },
  {
    name: "server-frozen funding and bridge transactions pass without widening protocol allowlists",
    run: async () => {
      for (const dependency of [
        "matchesFundingAction",
        "matchesBridgeOrder",
      ] as const) {
        await assert.doesNotReject(() =>
          assertEmbeddedEvmSponsorshipAllowed({
            userId: TEST_USER_ID,
            signer: walletContext.signer,
            chainId: 42161,
            transactions: [
              {
                id: `exact-${dependency}`,
                label: "Exact server transaction",
                to: "0x5555555555555555555555555555555555555555",
                data: "0xabcdef12",
              },
            ],
            dependencies: {
              ...denyDynamicDependencies,
              [dependency]: async () => true,
            },
          }),
        );
      }
    },
  },
  {
    name: "server-frozen EVM batch children match only their exact sponsored call",
    run: () => {
      const action = {
        kind: "evm_transaction_batch",
        actionId: "batch-relay",
        networkId: "evm:137",
        senderWalletId: "wallet-1",
        calls: [
          {
            actionId: "relay:quote:approve",
            to: "0x5555555555555555555555555555555555555555",
            data: "0xabcdef12",
            valueRaw: "0",
          },
          {
            actionId: "relay:quote",
            to: "0x6666666666666666666666666666666666666666",
            data: "0xabcdef34",
            valueRaw: "7",
          },
        ],
      };
      const input = {
        userId: TEST_USER_ID,
        signer: walletContext.signer,
        chainId: 137,
        transaction: {
          id: "relay:quote:approve",
          label: "Relay approval",
          to: "0x5555555555555555555555555555555555555555",
          data: "0xabcdef12",
          value: "0",
        },
      };

      assert.equal(
        embeddedEvmSponsorshipTestHooks.fundingActionMatchesTransaction(
          action,
          input,
        ),
        true,
      );
      assert.equal(
        embeddedEvmSponsorshipTestHooks.fundingActionMatchesTransaction(
          action,
          {
            ...input,
            transaction: { ...input.transaction, data: "0xabcdef13" },
          },
        ),
        false,
      );
      assert.equal(
        embeddedEvmSponsorshipTestHooks.fundingActionMatchesTransaction(
          action,
          {
            ...input,
            transaction: { ...input.transaction, gas: "21000" },
          },
        ),
        false,
      );
      assert.equal(
        embeddedEvmSponsorshipTestHooks.fundingActionMatchesTransaction(
          action,
          {
            ...input,
            transaction: {
              ...input.transaction,
              id: "relay:quote:unknown",
            },
          },
        ),
        false,
      );
    },
  },
  {
    name: "bridge exact-match check binds calldata, value, gas, target, and chain",
    run: () => {
      const transaction = {
        id: "bridge-submit",
        label: "Bridge transaction",
        to: "0x6666666666666666666666666666666666666666",
        data: "0xabcdef12",
        value: "7",
        gas: "21000",
      };
      const payload = {
        chainId: 137,
        to: transaction.to,
        data: transaction.data,
        value: "7",
        gas: "21000",
      };
      assert.equal(
        embeddedEvmSponsorshipTestHooks.exactTransactionMatches(
          137,
          transaction,
          payload,
        ),
        true,
      );
      assert.equal(
        embeddedEvmSponsorshipTestHooks.exactTransactionMatches(
          137,
          transaction,
          { ...payload, data: "0xabcdef13" },
        ),
        false,
      );
    },
  },
  {
    name: "single-flight fingerprint cannot be bypassed by changing client ids or labels",
    run: () => {
      const base = {
        to: "0x7777777777777777777777777777777777777777",
        data: "0x095ea7b3",
      };
      const first = buildEmbeddedEvmTransactionFingerprint({
        signer: walletContext.signer,
        chainId: 137,
        transactions: [{ id: "one", label: "One", ...base }],
      });
      const second = buildEmbeddedEvmTransactionFingerprint({
        signer: walletContext.signer,
        chainId: 137,
        transactions: [{ id: "two", label: "Two", ...base }],
      });
      const changed = buildEmbeddedEvmTransactionFingerprint({
        signer: walletContext.signer,
        chainId: 137,
        transactions: [
          { id: "two", label: "Two", ...base, data: "0x095ea7b4" },
        ],
      });
      assert.equal(first, second);
      assert.notEqual(first, changed);
    },
  },
  {
    name: "invalid value and excessive gas fail before Privy authorization",
    run: async () => {
      await assert.rejects(
        () =>
          assertEmbeddedEvmSponsorshipAllowed({
            userId: TEST_USER_ID,
            signer: walletContext.signer,
            chainId: 137,
            transactions: [
              {
                id: "bad-value",
                label: "Bad value",
                to: env.polymarketPusdAddress,
                data: "0x",
                value: "not-a-number",
              },
            ],
            dependencies: denyDynamicDependencies,
          }),
        /value is invalid/,
      );
      await assert.rejects(
        () =>
          assertEmbeddedEvmSponsorshipAllowed({
            userId: TEST_USER_ID,
            signer: walletContext.signer,
            chainId: 137,
            transactions: [
              {
                id: "too-much-gas",
                label: "Too much gas",
                to: env.polymarketPusdAddress,
                data: "0x",
                gas: "5000001",
              },
            ],
            dependencies: denyDynamicDependencies,
          }),
        /gas limit is too high/,
      );
    },
  },
  {
    name: "Privy polling hands off to the chain receipt as soon as a hash exists",
    run: () => {
      assert.equal(
        resolvePrivyTransactionHash(
          {
            status: "pending",
            transactionHash: "0xabc",
            transactionId: "privy-transaction-id",
          },
          "Limitless buy",
        ),
        "0xabc",
      );
      assert.equal(
        resolvePrivyTransactionHash(
          {
            status: "pending",
            transactionHash: null,
            transactionId: "privy-transaction-id",
          },
          "Limitless buy",
        ),
        null,
      );
      assert.throws(
        () =>
          resolvePrivyTransactionHash(
            {
              status: "failed",
              transactionHash: null,
              transactionId: "privy-transaction-id",
            },
            "Limitless buy",
          ),
        /failed in Privy with status failed/,
      );
    },
  },
];

let passed = 0;
for (const test of tests) {
  await test.run();
  passed += 1;
}

console.log(`[embedded-ethereum-tests] passed ${passed}/${tests.length}`);
