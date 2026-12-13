import { createHmac, pbkdf2Sync } from "crypto";
import { Address, beginCell, internal, SendMode, toNano } from "@ton/core";
import { keyPairFromSeed, mnemonicToPrivateKey, type KeyPair } from "@ton/crypto";
import { JettonMaster, TonClient, WalletContractV4, WalletContractV5R1 } from "@ton/ton";

const JETTON_MASTER = Address.parse(
  process.env.JETTON_MASTER || "EQC3EbQyeUPx0zpS4W_bGNR333kUpg7Sw8-gwgpzOUMVXXDx"
);

const TONCENTER_ENDPOINT =
  process.env.TONCENTER_ENDPOINT || "https://toncenter.com/api/v2/jsonRPC";

function getMnemonicWords(): string[] {
  const raw = (process.env.WITHDRAW_WALLET_MNEMONIC || "").trim();
  if (!raw) return [];
  return raw.split(/\s+/).filter(Boolean);
}

export function hasAutoPayout(): boolean {
  const words = getMnemonicWords();
  return words.length === 12 || words.length === 24;
}

function deriveSlip10Ed25519(words: string[]): KeyPair {
  const phrase = words.join(" ").normalize("NFKD");
  const seed = pbkdf2Sync(phrase, "mnemonic", 2048, 64, "sha512");

  let I = createHmac("sha512", "ed25519 seed").update(seed).digest();
  let IL = I.subarray(0, 32);
  let IR = I.subarray(32, 64);

  for (const idx of [44, 607, 0]) {
    const buf = Buffer.alloc(37);
    buf[0] = 0x00;
    IL.copy(buf, 1);
    buf.writeUInt32BE((idx | 0x80000000) >>> 0, 33);
    I = createHmac("sha512", IR).update(buf).digest();
    IL = I.subarray(0, 32);
    IR = I.subarray(32, 64);
  }

  return keyPairFromSeed(IL);
}

async function getKeyPairFromEnv(): Promise<KeyPair> {
  const words = getMnemonicWords();
  if (words.length === 12) {
    return deriveSlip10Ed25519(words);
  }
  if (words.length === 24) {
    return mnemonicToPrivateKey(words);
  }
  throw new Error("عدد كلمات محفظة السحب يجب أن يكون 12 أو 24 كلمة");
}

function createClient(): TonClient {
  return new TonClient({
    endpoint: TONCENTER_ENDPOINT,
    apiKey: process.env.TONCENTER_API_KEY || undefined,
  });
}

async function retry429<T>(fn: () => Promise<T>, retries = 4): Promise<T> {
  let lastErr: any;
  for (let i = 0; i < retries; i++) {
    try {
      return await fn();
    } catch (err: any) {
      lastErr = err;
      const status = err?.response?.status ?? err?.status;
      const msg = String(err?.message || "");
      if ((status === 429 || msg.includes("429")) && i < retries - 1) {
        await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function getWalletTonBalance(client: TonClient, address: Address): Promise<bigint> {
  try {
    const res = await fetch(
      `https://tonapi.io/v2/accounts/${encodeURIComponent(address.toRawString())}`,
      { headers: { Accept: "application/json" } }
    );
    if (res.ok) {
      const data: any = await res.json();
      if (data && data.balance !== undefined && data.balance !== null) {
        return BigInt(data.balance);
      }
    }
  } catch {
    // Fallback to Toncenter below
  }
  return retry429(() => client.getBalance(address));
}

async function resolveActiveWallet(client: TonClient, publicKey: Buffer) {
  const v5 = WalletContractV5R1.create({ workchain: 0, publicKey });
  const v4 = WalletContractV4.create({ workchain: 0, publicKey });

  const v5Bal = await getWalletTonBalance(client, v5.address);
  if (v5Bal > 0n) {
    return { wallet: v5, balance: v5Bal };
  }

  const v4Bal = await getWalletTonBalance(client, v4.address);
  if (v4Bal > 0n) {
    return { wallet: v4, balance: v4Bal };
  }

  return { wallet: v5, balance: v5Bal };
}

export async function sendPyroJetton(toAddressStr: string, amountPyro: number): Promise<string> {
  if (!hasAutoPayout()) {
    throw new Error("WITHDRAW_WALLET_MNEMONIC غير مضبوط بشكل صحيح");
  }

  const keyPair = await getKeyPairFromEnv();
  const client = createClient();
  const { wallet, balance } = await resolveActiveWallet(client, keyPair.publicKey);

  const friendlySender = wallet.address.toString({ urlSafe: true, bounceable: false });
  const minGas = toNano("0.08");
  if (balance < minGas) {
    throw new Error(`رصيد TON للغاز غير كافٍ في محفظة السحب (${friendlySender})`);
  }

  const destination = Address.parse(toAddressStr);
  const jettonMaster = client.open(JettonMaster.create(JETTON_MASTER));
  const senderJettonWallet = await retry429(() =>
    jettonMaster.getWalletAddress(wallet.address)
  );

  const jettonAmount = BigInt(Math.round(amountPyro)) * 1_000_000_000n;
  const forwardPayload = beginCell()
    .storeUint(0, 32)
    .storeStringTail("PyroTON Payout")
    .endCell();

  const transferBody = beginCell()
    .storeUint(0x0f8a7ea5, 32)
    .storeUint(0, 64)
    .storeCoins(jettonAmount)
    .storeAddress(destination)
    .storeAddress(wallet.address)
    .storeBit(0)
    .storeCoins(toNano("0.001"))
    .storeBit(1)
    .storeRef(forwardPayload)
    .endCell();

  const opened: any = client.open(wallet as any);
  const seqno: number = await retry429(() => opened.getSeqno());

  await retry429(() =>
    opened.sendTransfer({
      seqno,
      secretKey: keyPair.secretKey,
      sendMode: SendMode.PAY_GAS_SEPARATELY | SendMode.IGNORE_ERRORS,
      messages: [
        internal({
          to: senderJettonWallet,
          value: toNano("0.05"),
          bounce: true,
          body: transferBody,
        }),
      ],
    })
  );

  return destination.toString({ urlSafe: true, bounceable: false });
      }
