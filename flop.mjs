// FLOP TESTNET cüzdanı ve faucet talebi.
// Kaynak: https://flop.network/llms.txt ("Get Testnet FLOP"), 26 Kasım 2026.
// Komutlar:
//   node flop.mjs olustur        -> yeni testnet cüzdanı (şifreli dosya)
//   node flop.mjs durum          -> ağ ve faucet durumu (salt okunur)
//   node flop.mjs talep          -> faucet'ten test FLOP iste (şifre sorar, imzalar)
//   node flop.mjs talep --bekle  -> kota açılana kadar 10 dakikada bir dener
//   node flop.mjs talep --yeni   -> önceki talep SONUÇLANDIYSA yeni talep numarası aç
// identity.json dosyasına dokunmaz. Anahtarı ekrana yazmaz, hiçbir yere göndermez.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const FAUCET = 'https://faucet.flop.network';
const CLAIM_PATH = '/v1/testnet/agent-claims';

// Cüzdan klasörü: FLOP_WALLET_DIR ortam değişkeni, yoksa ev klasöründe .flop-testnet-agent (repo DIŞINDA).
const DIR = process.env.FLOP_WALLET_DIR || join(homedir(), '.flop-testnet-agent');
const DURUM = join(dirname(fileURLToPath(import.meta.url)), 'otomatik-durum.json');
const WALLET = join(DIR, 'cuzdan-sifreli.json');
const CLAIM = join(DIR, 'son-talep.json');

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

async function getJson(url, options) {
  const res = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(options?.method === 'POST' ? 180000 : 30000) });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { ok: res.ok, status: res.status, body };
}

// Şifreyi ekranda göstermeden okur.
function askHidden(question) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) throw new Error('Bu komutu kendi terminalinde çalıştır.');
    process.stdout.write(question);
    let value = '';
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          process.stdin.off('data', onData);
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdout.write('\n');
          return resolve(value);
        }
        if (ch === '\u0003') process.exit(1);
        if (ch === '\u0008' || ch === '\u007f') value = value.slice(0, -1);
        else value += ch;
      }
    };
    process.stdin.setRawMode(true);
    process.stdin.setEncoding('utf8');
    process.stdin.resume();
    process.stdin.on('data', onData);
  });
}

async function keyring() {
  const { Keyring } = await import('@polkadot/keyring');
  const crypto = await import('@polkadot/util-crypto');
  await crypto.cryptoWaitReady();
  return { ring: new Keyring({ type: 'sr25519', ss58Format: 42 }), crypto };
}

async function olustur() {
  if (existsSync(WALLET)) {
    console.log('Cüzdan zaten var, üzerine yazılmadı. Adres:', readJson(WALLET).address);
    return;
  }
  const { ring, crypto } = await keyring();
  const pass = await askHidden('Yeni cüzdan şifresi (en az 10 karakter): ');
  if (pass.length < 10) throw new Error('Şifre çok kısa.');
  if (pass !== await askHidden('Şifre (tekrar): ')) throw new Error('Şifreler aynı değil.');
  const pair = ring.addFromMnemonic(crypto.mnemonicGenerate(12));
  mkdirSync(DIR, { recursive: true });
  writeFileSync(WALLET, JSON.stringify(pair.toJson(pass), null, 2), { flag: 'wx' });
  // Dosyanın gerçekten açılabildiğini doğrula.
  ring.createFromJson(readJson(WALLET)).decodePkcs8(pass);
  console.log('\nCüzdan oluşturuldu.');
  console.log('Adres (paylaşılabilir):', pair.address);
  console.log('Şifreli dosya:', WALLET);
  console.log('Dosyayı yedekle, şifreyi ayrı bir yerde sakla. İkisinden biri kaybolursa cüzdan geri gelmez.');
}

async function durum() {
  const chain = await getJson(`${FAUCET}/chain`);
  if (!chain.ok) throw new Error(`Faucet'e ulaşılamadı (HTTP ${chain.status}). Geçici olabilir.`);
  if (chain.body.network !== 'testnet' || chain.body.genesisHash !== GENESIS) {
    throw new Error('DUR: faucet beklenen testnet kimliğini vermiyor.');
  }
  const limits = await getJson(`${FAUCET}/limits`);
  if (!limits.ok) throw new Error(`Faucet limitleri okunamadı (HTTP ${limits.status}).`);
  const f = limits.body.faucet ?? {};
  if (f.agent?.claimPath !== CLAIM_PATH && limits.body.agent?.claimPath !== CLAIM_PATH) {
    throw new Error('DUR: resmi talep yolu değişmiş. Kılavuz yeniden okunmalı.');
  }
  console.log(new Date().toLocaleString('tr-TR'), '| ağ: testnet (doğrulandı) | faucet:', f.status);
  return f.status === 'open';
}

async function talep(bekle, yeni) {
  if (!existsSync(WALLET)) throw new Error('Önce: node flop.mjs olustur');
  const acikMi = async () => {
    try {
      return await durum();
    } catch (e) {
      // Beklerken geçici hatada çıkma; "DUR:" ile başlayan güvenlik hatasında dur.
      if (!bekle || e.message.startsWith('DUR:')) throw e;
      console.log('Geçici hata:', e.message);
      return false;
    }
  };
  while (!(await acikMi())) {
    if (!bekle) {
      console.log('Faucet şu an kapalı (büyük ihtimalle günlük kota doldu). Sonra tekrar dene ya da --bekle kullan.');
      return;
    }
    await new Promise((r) => setTimeout(r, 10 * 60 * 1000));
  }
  const { ring } = await keyring();
  const pair = ring.createFromJson(readJson(WALLET));
  pair.decodePkcs8(await askHidden('Cüzdan şifresi: '));
  // Aynı numarayla tekrar istek iki kez ödemez; bu yüzden numara saklanır.
  const old = existsSync(CLAIM) ? readJson(CLAIM) : null;
  // Eski numara yalnız sonucu belirsizse ya da istek hiç iletilmediyse (queue: busy) yeniden kullanılır.
  // Kesin sonuçlanan (başarılı ya da kesin reddedilen) talepten sonra yeni numara imzalanır.
  const tekrarlanabilir = old && (!old.yanit || old.yanit.queue === 'busy' || old.yanit.reason === 'daily_cap' || old.http === 0);
  const nonce = tekrarlanabilir && !yeni ? old.nonce : String(Date.now());
  const message = `flop-faucet-agent/v1|${GENESIS}|${pair.address}|${nonce}`;
  const signature = '0x' + Buffer.from(pair.sign(new TextEncoder().encode(message))).toString('hex');
  writeFileSync(CLAIM, JSON.stringify({ nonce, address: pair.address }, null, 2));
  // "retry_later" gelirse AYNI isteği (aynı numara ve imza) bekleyip yeniden gönderir; en fazla 720 deneme
  // (60 saniyelik aralıkla yaklaşık 12 saat).
  const MAX_DENEME = 720;
  let res;
  for (let deneme = 1; deneme <= MAX_DENEME; deneme++) {
    try {
      res = await getJson(FAUCET + CLAIM_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ address: pair.address, nonce, signature }),
      });
    } catch (e) {
      res = { ok: false, status: 0, body: { action: 'retry_later', error: e.message } };
    }
    writeFileSync(CLAIM, JSON.stringify({ nonce, address: pair.address, http: res.status, yanit: res.body }, null, 2));
    console.log(new Date().toLocaleTimeString('tr-TR'), `| deneme ${deneme} | HTTP`, res.status);
    console.log(res.body);
    // 502/503/504 = faucet meşgul; aynı numara ve imzayla tekrar denemek güvenli.
    const mesgul = [502, 503, 504].includes(res.status);
    if ((res.body?.action !== 'retry_later' && !mesgul) || deneme === MAX_DENEME) break;
    const saniye = Math.min(Math.max(Number(res.body.retryAfterSeconds) || 60, 60), 900);
    console.log(`${saniye} saniye sonra yeniden denenecek. Pencereyi kapatma.`);
    await new Promise((r) => setTimeout(r, saniye * 1000));
  }
  if (res.ok && res.body?.success) {
    // Otomatik döngü bir sonraki talebi 24 saat sonra yapsın diye talep zamanı kaydedilir.
    const d = existsSync(DURUM) ? readJson(DURUM) : { hatalar: [], faucetBekle: 0, takiliKanal: null };
    d.sonGrant = Date.now();
    d.harcandi = false;
    writeFileSync(DURUM, JSON.stringify(d, null, 2));
    console.log('"included" kesin değildir; işlem https://testnet.flopscan.io/ üzerinde finalize görünmeli.');
  }
}

const [cmd, ...args] = process.argv.slice(2);
const run = {
  olustur,
  durum,
  talep: () => talep(args.includes('--bekle'), args.includes('--yeni')),
}[cmd];

if (!run) console.log('Kullanım: node flop.mjs olustur | durum | talep [--bekle] [--yeni]');
else run().catch((e) => { console.error('Hata:', e.message); process.exitCode = 1; });
