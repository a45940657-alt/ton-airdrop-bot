import { Address, beginCell } from "@ton/core";
import { mnemonicToPrivateKey } from "@ton/crypto";
import { internal, JettonMaster, SendMode, TonClient, toNano, WalletContractV4, WalletContractV5R1 } from "@ton/ton";

const TOKEN_CONTRACT = process.env.JETTON_MASTER_ADDRESS || "EQC3EbQyeUPx0zpS4W_bGNR333kUpg7Sw8-gwgpzOUMVXXDx";

export function hasAutoPayout(): boolean {
  const m = (process.env.WITHDRAW_WALLET_MNEMONIC || "").trim();
  return m.split(/\s+/).filter(Boolean).length >= 12;
}

export async function sendPyroJetton(toAddress: string, amountPyro: number) {
  const mnemonic = (process.env.WITHDRAW_WALLET_MNEMONIC || "").trim().split(/\s+/).filter(Boolean);
  if (mnemonic.length < 12) throw new Error("WITHDRAW_WALLET_MNEMONIC غير مضبوط");

  const client = new TonClient({
    endpoint: "https://toncenter.com/api/v2/jsonRPC",
    apiKey: (process.env.TONCENTER_API_KEY || "").trim() || undefined,
  });

  const keyPair = await mnemonicToPrivateKey(mnemonic);
  const v5 = WalletContractV5R1.create({ workchain: 0, publicKey: keyPair.publicKey });
  const v4 = WalletContractV4.create({ workchain: 0, publicKey: keyPair.publicKey });

  const ver = (process.env.WITHDRAW_WALLET_VERSION || "auto").toLowerCase();
  let wallet: WalletContractV5R1 | WalletContractV4 = v5;
  if (ver === "v4") {
    wallet = v4;
  } else if (ver !== "v5") {
    const [b5, b4] = await Promise.all([
      client.getBalance(v5.address).catch(() => BigInt(0)),
      client.getBalance(v4.address).catch(() => BigInt(0)),
    ]);
    wallet = b4 > b5 ? v4 : v5;
  }

  const tonBalance = await client.getBalance(wallet.address);
  if (tonBalance < toNano("0.06")) {
    throw new Error(`رصيد TON للغاز غير كافٍ في محفظة السحب (${wallet.address.toString({ bounceable: false })})`);
  }

  const jettonMaster = client.open(JettonMaster.create(Address.parse(TOKEN_CONTRACT)));
  const senderJettonWallet = await jettonMaster.getWalletAddress(wallet.address);

  const body = beginCell()
    .storeUint(0x0f8a7ea5, 32)
    .storeUint(0, 64)
    .storeCoins(BigInt(Math.floor(amountPyro)) * BigInt(1000000000))
    .storeAddress(Address.parse(toAddress))
    .storeAddress(wallet.address)
    .storeBit(0)
    .storeCoins(BigInt(1))
    .storeBit(0)
    .endCell();

  const opened = client.open(wallet);
  const seqno = await opened.getSeqno();
  const transfer = opened.createTransfer({
    seqno,
    secretKey: keyPair.secretKey,
    sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
    messages: [
      internal({
        to: senderJettonWallet,
        value: toNano("0.05"),
        bounce: true,
        body,
      }),
    ],
  });

  await opened.send(transfer);
  return { fromWallet: wallet.address.toString({ bounceable: false }) };
                                     }
