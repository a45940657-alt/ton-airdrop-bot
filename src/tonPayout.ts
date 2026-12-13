import { Address, beginCell } from "@ton/core";
import { mnemonicToPrivateKey } from "@ton/crypto";
import { internal, JettonMaster, SendMode, TonClient, toNano, WalletContractV4, WalletContractV5R1 } from "@ton/ton";

const TOKEN_CONTRACT = process.env.JETTON_MASTER_ADDRESS || "EQC3EbQyeUPx0zpS4W_bGNR333kUpg7Sw8-gwgpzOUMVXXDx";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function retry429<T>(fn: () => Promise<T>, tries = 4): Promise<T> {
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e: any) {
      const msg = String(e?.message || "");
      const status = e?.response?.status || e?.status;
      if ((status === 429 || msg.includes("429")) && i < tries - 1) {
        await sleep(1500 * (i + 1));
        continue;
      }
      throw e;
    }
  }
  throw new Error("Toncenter rate limit");
}

async function getTonApiBalance(addr: Address): Promise<bigint> {
  try {
    const r = await fetch(`https://tonapi.io/v2/accounts/${encodeURIComponent(addr.toRawString())}`, {
      signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) return BigInt(0);
    const d = (await r.json()) as { balance?: string | number };
    return BigInt(d?.balance || 0);
  } catch {
    return BigInt(0);
  }
}

export function hasAutoPayout(): boolean {
  const m = (process.env.WITHDRAW_WALLET_MNEMONIC || "").trim();
  return m.split(/\s+/).filter(Boolean).length >= 12;
}

export async function sendPyroJetton(toAddress: string, amountPyro: number) {
  const mnemonic = (process.env.WITHDRAW_WALLET_MNEMONIC || "").trim().split(/\s+/).filter(Boolean);
  if (mnemonic.length < 12) throw new Error("WITHDRAW_WALLET_MNEMONIC غير مضبوط");

  const apiKey = (process.env.TONCENTER_API_KEY || "").trim() || undefined;
  const client = new TonClient({ endpoint: "https://toncenter.com/api/v2/jsonRPC", apiKey });

  const keyPair = await mnemonicToPrivateKey(mnemonic);
  const v5 = WalletContractV5R1.create({ workchain: 0, publicKey: keyPair.publicKey });
  const v4 = WalletContractV4.create({ workchain: 0, publicKey: keyPair.publicKey });

  const ver = (process.env.WITHDRAW_WALLET_VERSION || "auto").toLowerCase();
  let useV4 = ver === "v4";
  let tonBalance = BigInt(0);
  if (ver === "v5") {
    tonBalance = await getTonApiBalance(v5.address);
  } else if (ver === "v4") {
    tonBalance = await getTonApiBalance(v4.address);
  } else {
    const [b5, b4] = await Promise.all([getTonApiBalance(v5.address), getTonApiBalance(v4.address)]);
    if (b4 > b5) {
      useV4 = true;
      tonBalance = b4;
    } else {
      tonBalance = b5;
    }
  }

  const wallet = useV4 ? v4 : v5;
  if (tonBalance < toNano("0.06")) {
    throw new Error(`رصيد TON للغاز غير كافٍ في محفظة السحب (${wallet.address.toString({ bounceable: false })})`);
  }

  const jettonMaster = client.open(JettonMaster.create(Address.parse(TOKEN_CONTRACT)));
  const senderJettonWallet = await retry429(() => jettonMaster.getWalletAddress(wallet.address));
  if (!apiKey) await sleep(1200);

  const opened: any = client.open(wallet as any);
  const seqno = await retry429(() => opened.getSeqno());
  if (!apiKey) await sleep(1200);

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

  await retry429(() => opened.send(transfer));
  return { fromWallet: wallet.address.toString({ bounceable: false }) };
  }
